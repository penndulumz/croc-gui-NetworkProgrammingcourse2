/**
 * hash.ts — Băm nội dung tệp để kiểm tra toàn vẹn và cache kết quả băm.
 *
 * Bối cảnh giao thức croc:
 * - Mỗi tệp gửi kèm hash (mặc định XXH64 8 byte, hoặc SHA-256 nếu người gửi
 *   chọn HashAlgorithm = "sha256", tương thích croc CLI). Bên nhận băm lại nội
 *   dung nhận được và so khớp để phát hiện lỗi/hỏng/giả mạo.
 * - `hashFileContents`: chọn nhánh SHA-256 (worker chuyên dụng qua sha256.ts)
 *   hoặc XXH64 (qua protocolEngine → worker ProtocolOperations giữ ngữ cảnh
 *   XXH64 theo handle). Với XXH64, đọc Blob theo từng chunk stream để bộ nhớ
 *   không phình theo kích thước tệp; có kiểm tra AbortSignal trước/sau mỗi lần
 *   đọc và dọn dẹp reader + release handle trong `finally`.
 * - `waitForHash`: bọc promise băm để có thể hủy theo AbortSignal (reject ngay
 *   DOMException AbortError khi signal abort).
 * - `FileHashCache`: cache promise băm theo cặp (File, thuật toán). Vì cùng một
 *   tệp có thể được nhiều nơi (UI hiển thị tiến độ, bước kiểm tra gửi đi, ...)
 *   hỏi hash cùng lúc, cache gộp các yêu cầu trùng thành một phép băm duy nhất.
 *   Các phép băm được xếp hàng tuần tự theo THUẬT TOÁN (không phải theo tệp):
 *   lý do — worker XXH64 xử lý hashUpdate/hashFinal tuần tự toàn cục, còn mỗi
 *   SHA-256 worker riêng cũng có giới hạn; xếp hàng tránh tranh chấp/ngốn CPU
 *   và giữ thứ tự ổn định. Nếu một phép băm lỗi/bị hủy, entry được xóa khỏi
 *   cache để lần sau thử lại; retain()/clear() hủy các phép băm của tệp không
 *   còn được giữ (giải phóng worker/ngữ cảnh khi đổi danh sách tệp chờ gửi).
 */

import { protocolEngine } from "./engine";
import { hashSHA256Blob } from "./sha256";

/** Thuật toán băm tệp hỗ trợ: XXH64 (mặc định croc) hoặc SHA-256. */
export type FileHashAlgorithm = "xxhash" | "sha256";
/** Hàm băm một File trả hash dạng byte. */
export type FileHashProvider = (file: File) => Promise<Uint8Array>;

// Một phép băm đang chạy trong cache: controller để hủy + promise kết quả.
type HashOperation = {
  controller: AbortController;
  promise: Promise<Uint8Array>;
};

// Chữ ký hàm băm nội bộ của FileHashCache (cho phép inject bản thay thế khi test).
type HashFile = (
  file: File,
  algorithm: FileHashAlgorithm,
  signal?: AbortSignal,
) => Promise<Uint8Array>;

/** abortError — Tạo DOMException chuẩn AbortError ("Transfer cancelled"). */
function abortError() {
  return new DOMException("Transfer cancelled", "AbortError");
}

/** checkAbort — Ném AbortError nếu signal đã bị hủy (điểm kiểm tra đồng bộ). */
function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError();
}

/**
 * hashFileContents — Băm toàn bộ nội dung Blob/File bằng thuật toán chỉ định.
 *
 * Đầu vào: `file` (Blob), `algorithm` ("xxhash" | "sha256"), `signal` (tùy chọn).
 * Đầu ra: Promise<Uint8Array> digest (8 byte big-endian cho XXH64, 32 byte cho SHA-256).
 *
 * Các bước:
 * 1. Kiểm tra abort sớm.
 * 2. Nếu SHA-256 ⇒ giao cho hashSHA256Blob (worker riêng, streaming).
 * 3. XXH64: lấy protocolEngine (dùng chung), hashInit(signal) tạo handle.
 * 4. Đọc Blob theo stream chunks; mỗi chunk kiểm tra abort rồi hashUpdate.
 * 5. Khi hết dữ liệu ⇒ đánh dấu finalized và hashFinal(handle) lấy digest.
 * 6. finally: hủy + mở khóa reader; nếu chưa finalized (lỗi/abort giữa chừng)
 *    thì hashRelease(handle) để giải phóng ngữ cảnh trong worker.
 */
export async function hashFileContents(
  file: Blob,
  algorithm: FileHashAlgorithm,
  signal?: AbortSignal,
) {
  checkAbort(signal);
  // Nhánh SHA-256: dùng nhân băm riêng (bounded memory, worker độc lập).
  if (algorithm === "sha256") return hashSHA256Blob(file, signal);
  // Nhánh XXH64: dùng handle ngữ cảnh trong protocol worker.
  const engine = protocolEngine();
  const handle = await engine.hashInit(signal);
  const reader = file.stream().getReader();
  let finalized = false;
  try {
    for (;;) {
      // Kiểm tra hủy trước và sau mỗi lần đọc chunk.
      checkAbort(signal);
      const { done, value } = await reader.read();
      checkAbort(signal);
      if (done) break;
      await engine.hashUpdate(handle, value);
    }
    // Đánh dấu đã hoàn tất để finally không release handle (hashFinal đã xóa handle).
    finalized = true;
    return await engine.hashFinal(handle);
  } finally {
    // Luôn dọn reader và (nếu băm dở dang) giải phóng ngữ cảnh XXH64 trong worker.
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    if (!finalized) {
      await engine.hashRelease(handle).catch(() => undefined);
    }
  }
}

/**
 * waitForHash — Chờ một promise hash với khả năng hủy qua AbortSignal.
 * - Không có signal ⇒ trả nguyên promise.
 * - Có signal: reject ngay AbortError khi signal abort (promise gốc vẫn chạy
 *   nhưng kết quả bị bỏ; bỏ listener khi promise gốc xong để tránh rò rỉ).
 */
export function waitForHash(hash: Promise<Uint8Array>, signal?: AbortSignal) {
  checkAbort(signal);
  if (!signal) return hash;
  return new Promise<Uint8Array>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    void hash.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort);
    });
  });
}

/**
 * FileHashCache — Bộ nhớ đệm các phép băm tệp, gộp yêu cầu trùng và cho phép hủy.
 *
 * Cấu trúc:
 * - `operations`: Map<File, Map<algorithm, HashOperation>> — các phép băm
 *   đang/đã chạy của từng tệp theo từng thuật toán.
 * - `tails`: Map<algorithm, Promise<void>> — con trỏ cuối hàng đợi tuần tự
 *   cho từng thuật toán; phép băm mới chờ phép trước (cùng thuật toán) xong
 *   rồi mới bắt đầu (dù thành công hay lỗi).
 */
export class FileHashCache {
  private operations = new Map<File, Map<FileHashAlgorithm, HashOperation>>();
  private tails = new Map<FileHashAlgorithm, Promise<void>>();

  // `hashFile` mặc định là hashFileContents; có thể inject để test.
  constructor(private hashFile: HashFile = hashFileContents) {}

  /**
   * hash — Lấy promise băm cho (file, algorithm), tạo mới nếu chưa có.
   *
   * Các bước:
   * 1. Lấy/tạo Map thuật toán cho file trong `operations`.
   * 2. Nếu đã có phép băm cho thuật toán này ⇒ trả lại đúng promise cũ (gộp
   *    yêu cầu trùng, không băm lại).
   * 3. Tạo AbortController riêng cho phép băm này.
   * 4. Nối vào hàng đợi tuần tự của thuật toán: chờ `previous` (tail cũ) xong,
   *    kiểm tra chưa abort, rồi gọi hashFile(file, algorithm, signal).
   * 5. Cập nhật tail mới (nuốt lỗi để hàng đợi không bị kẹt).
   * 6. Lưu operation vào cache; nếu promise reject ⇒ xóa entry khỏi cache
   *    (chỉ khi đúng entry này) và xóa Map file nếu rỗng, để lần gọi sau thử lại.
   * 7. Trả promise.
   */
  hash(file: File, algorithm: FileHashAlgorithm) {
    let algorithms = this.operations.get(file);
    if (!algorithms) {
      algorithms = new Map();
      this.operations.set(file, algorithms);
    }
    // Bước 2: Cache hit ⇒ dùng chung promise.
    const existing = algorithms.get(algorithm);
    if (existing) return existing.promise;

    // Bước 3-4: Tạo controller và xếp phép băm vào sau tail của thuật toán.
    const controller = new AbortController();
    const previous = this.tails.get(algorithm) ?? Promise.resolve();
    const promise = previous.then(() => {
      checkAbort(controller.signal);
      return this.hashFile(file, algorithm, controller.signal);
    });
    // Bước 5: Cập nhật tail (bỏ qua lỗi để phép sau vẫn chạy tiếp).
    this.tails.set(
      algorithm,
      promise.then(
        () => undefined,
        () => undefined,
      ),
    );
    // Bước 6: Lưu cache và tự dọn khi lỗi.
    const hashOp: HashOperation = { controller, promise };
    algorithms.set(algorithm, hashOp);
    void promise.catch(() => {
      const current = this.operations.get(file);
      if (current?.get(algorithm) !== hashOp) return;
      current.delete(algorithm);
      if (current.size === 0) this.operations.delete(file);
    });
    // Bước 7: Trả promise cho caller.
    return promise;
  }

  /**
   * prime — Chủ động khởi động băm trước (prefetch) cho danh sách tệp với
   * thuật toán cho trước; kết quả nằm sẵn trong cache khi cần.
   */
  prime(files: File[], algorithm: FileHashAlgorithm) {
    for (const file of files) this.hash(file, algorithm);
  }

  /**
   * retain — Chỉ giữ các phép băm của những file trong danh sách `files`;
   * với mọi file khác: abort controller (hủy phép băm đang chờ/chạy) và xóa
   * entry khỏi cache — tránh rò rỉ băm tệp không còn được quan tâm.
   */
  retain(files: File[]) {
    const retained = new Set(files);
    for (const [file, algorithms] of this.operations) {
      if (retained.has(file)) continue;
      for (const hashOp of algorithms.values()) hashOp.controller.abort();
      this.operations.delete(file);
    }
  }

  /** clear — Xóa toàn bộ cache và hủy mọi phép băm đang có (retain([])). */
  clear() {
    this.retain([]);
  }
}
