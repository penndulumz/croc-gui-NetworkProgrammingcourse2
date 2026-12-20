/**
 * ============================================================================
 * bundle-storage.ts — Bộ đệm (sink) nhận bundle & tách thành từng file
 * ============================================================================
 * Vai trò:
 *   Phía recipient, khi nhận một bundle (payload nối tiếp nhiều file nhỏ),
 *   ta không ghi trực tiếp vào thư mục đích ngay lúc dữ liệu đến. Thay vào
 *   đó:
 *     1. BundleSink giữ toàn bộ payload trong MỘT mảng Uint8Array có kích
 *        thước cố định (đã validate <= BUNDLE_LIMITS.maxBytes = 8 MiB) gọi là
 *        "attempt-local payload" — chỉ tồn tại trong một lần thử, bị hủy/xả
 *        sau khi tách xong, không tích lũy giữa các bundle.
 *     2. DataReceiver (client.ts) ghi từng chunk vào BundleSink qua writeAt.
 *     3. finalize() đánh dấu payload đã nhận đủ.
 *     4. verifySink(...) (client.ts) tính xxhash toàn payload và so với hash
 *        sender khai báo trong `bundle-offer`.
 *     5. commitMembers(): TRƯỚC KHI mở bất kỳ file đích nào, xác minh hash
 *        xxhash của TỪNG thành viên trên vùng subarray tương ứng; chỉ khi TẤT
 *        CẢ đều khớp mới lần lượt mở destination, ghi từng file, finalize,
 *        hash lại trên đích, commit và báo completed(index).
 *
 * Lý do thiết kế:
 *   - An toàn dữ liệu: tránh ghi file rác/hỏng ra thư mục đích nếu payload
 *     bundle bị lỗi giữa chừng hoặc sender gian lận hash thành viên.
 *   - Bounded memory: giới hạn cứng 8 MiB payload; xả `bytes` trong abort().
 *   - Hash bằng XXH64 thuần TS (không cần WASM engine) cho vùng nhớ đã có.
 */

import { bytesEqual } from "./bytes";
import { BUNDLE_LIMITS } from "./bundle";
import { XXH64 } from "./xxh64";
import type { OfferedFile, ReceiveDestination, ReceivePayload } from "./types";

/** Ném AbortError nếu signal đã bị hủy (dùng giữa các bước ghi/hash). */
function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted)
    throw new DOMException("Transfer cancelled", "AbortError");
}

// One bounded, attempt-local payload. It is discarded after its members have
// reached their ordinary destinations; completed bundles are never accumulated.
/**
 * Sink nhận toàn bộ payload bundle vào bộ nhớ (kích thước cố định).
 * Hiện thực ReceivePayload (mở rộng ReceiveSink với hash()).
 */
export class BundleSink implements ReceivePayload {
  /** Vùng nhớ payload; undefined sau abort() hoặc trước khi cấp. */
  private bytes?: Uint8Array<ArrayBuffer>;
  /** Payload đã nhận xong (finalize) chưa. */
  private finalized = false;
  /**
   * Khởi tạo với tổng kích thước bundle tính từ manifest.
   * Validate: số nguyên, > 0, <= BUNDLE_LIMITS.maxBytes (8 MiB) — chặn cấp
   * phát bộ nhớ quá lớn do peer độc hại.
   */
  constructor(size: number) {
    if (!Number.isInteger(size) || size <= 0 || size > BUNDLE_LIMITS.maxBytes)
      throw new Error("Invalid browser bundle size");
    this.bytes = new Uint8Array(size);
  }
  /**
   * Ghi một chunk tại vị trí `position` trong payload bundle.
   * Chặn: chưa có buffer, đã finalized, hoặc vượt biên [0, size].
   * Lưu ý: sao chép vào `this.bytes` qua set() (không giữ tham chiếu chunk).
   */
  async writeAt(position: number, bytes: Uint8Array) {
    if (
      !this.bytes ||
      this.finalized ||
      position < 0 ||
      position + bytes.byteLength > this.bytes.byteLength
    )
      throw new Error("Invalid bundle sink write");
    this.bytes.set(bytes, position);
  }
  /** Đánh dấu đã nhận đủ payload (cho phép verify/tách). */
  async finalize() {
    this.finalized = true;
  }
  /**
   * Hash toàn bộ payload bundle (dùng bởi verifySink trong client.ts để so
   * với hash tổng trong bundle-offer). Chỉ hỗ trợ "xxhash"; yêu cầu đã
   * finalized. Tôn trọng AbortSignal.
   */
  async hash(algorithm: "xxhash" | "sha256" = "xxhash", signal?: AbortSignal) {
    checkAbort(signal);
    if (algorithm !== "xxhash" || !this.finalized || !this.bytes)
      throw new Error("Bundle sink is not ready for verification");
    return this.hashRange(0, this.bytes.byteLength, signal);
  }
  /**
   * Tính XXH64 cho một vùng [offset, offset + size) của payload đã nhận.
   * Xử lý theo từng khối 32 KiB:
   *  - checkAbort giữa các khối để cancel kịp thời.
   *  - Cứ mỗi 256 KiB nhường main thread (setTimeout 0) để UI không đơ khi
   *    băm bundle 8 MiB.
   */
  private async hashRange(offset: number, size: number, signal?: AbortSignal) {
    if (!this.bytes) throw new Error("Bundle sink has been released");
    const hash = new XXH64();
    for (
      let position = offset;
      position < offset + size;
      position += 32 << 10
    ) {
      checkAbort(signal);
      hash.update(
        this.bytes.subarray(
          position,
          Math.min(offset + size, position + (32 << 10)),
        ),
      );
      if ((position - offset) % (256 << 10) === 0)
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
    return hash.digest();
  }
  /** Xả bộ nhớ payload (gọi khi lỗi/hủy/xong). */
  async abort() {
    this.bytes = undefined;
  }

  // Verify all members before opening even the first destination. Folder and
  // individual-download behavior is supplied by the existing destination.
  /**
   * Xác minh từng thành viên rồi "release" (ghi) từng file ra destination.
   *
   * Tham số:
   *  - files: danh sách OfferedFile của cả offer (để tra theo index)
   *  - indices: index các thành viên trong bundle
   *  - offsets: offset byte của từng thành viên trong payload bundle
   *  - destination: đích nhận (DirectoryDestination/DownloadDestination/...)
   *  - completed(index): callback báo một thành viên đã commit thành công
   *  - signal: AbortSignal phiên
   *
   * Trình tự:
   *   Bước 1: kiểm tra sink đã finalize & còn dữ liệu.
   *   Bước 2: với TẤT CẢ thành viên, tính hashRange(offsets[i], file.size)
   *           và so với file.hash (xxhash) — sai bất kỳ file nào → ném lỗi
   *           TRƯỚC khi mở destination (không để lại file dở dang).
   *   Bước 3: lần lượt từng thành viên:
   *           - Mở sink đích qua destination.openFile(file, signal).
   *           - Ghi từng khối 32 KiB từ payload vào sink (writeAt).
   *           - finalize sink, hash lại file trên đích, so với file.hash
   *             lần nữa (bảo đảm ghi đúng đích), rồi commit().
   *           - Gọi completed(index). Nếu lỗi: sink.abort() rồi ném lại lỗi.
   */
  async commitMembers(
    files: OfferedFile[],
    indices: number[],
    offsets: number[],
    destination: ReceiveDestination,
    completed: (index: number) => void,
    signal?: AbortSignal,
  ) {
    if (!this.finalized || !this.bytes)
      throw new Error("Bundle sink is not finalized");
    // Bước 2: xác minh toàn bộ thành viên trên buffer trước khi chạm đích.
    for (let i = 0; i < indices.length; i++) {
      const file = files[indices[i]];
      if (
        !bytesEqual(
          await this.hashRange(offsets[i], file.size, signal),
          file.hash,
        )
      )
        throw new Error(`Bundle member verification failed: ${file.path}`);
    }
    // Bước 3: release từng thành viên ra dest thường (file / download).
    for (let i = 0; i < indices.length; i++) {
      checkAbort(signal);
      const index = indices[i],
        file = files[index];
      const sink = await destination.openFile(file, signal);
      try {
        for (let position = 0; position < file.size; position += 32 << 10) {
          checkAbort(signal);
          await sink.writeAt(
            position,
            this.bytes.subarray(
              offsets[i] + position,
              offsets[i] + Math.min(file.size, position + (32 << 10)),
            ),
          );
        }
        checkAbort(signal);
        await sink.finalize();
        checkAbort(signal);
        // Xác minh lại trên đích (bảo đảm dữ liệu ghi ra khớp nội dung).
        if (!bytesEqual(await sink.hash("xxhash", signal), file.hash))
          throw new Error(`Destination verification failed: ${file.path}`);
        checkAbort(signal);
        await sink.commit();
        completed(index);
      } catch (error) {
        await sink.abort();
        throw error;
      }
    }
  }
}
