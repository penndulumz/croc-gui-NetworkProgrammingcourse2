/**
 * framing.ts — Đóng gói/giải khung (framing) cho luồng byte của croc relay.
 *
 * Vì sao cần framing: WebSocket/bridge là luồng byte (stream) không bảo toàn
 * ranh giới thông điệp — một lần đọc có thể chứa nửa khung hoặc nhiều khung
 * dính nhau (coalesce). Định dạng khung croc:
 *
 *   +----------------+---------------------+------------------+
 *   | MAGIC (4 byte) | LENGTH (4 byte LE)  | PAYLOAD (N byte) |
 *   +----------------+---------------------+------------------+
 *
 * - MAGIC = 0x63 0x72 0x6f 0x63 = ASCII "croc" ⇒ nhận diện đúng luồng croc,
 *   phát hiện sai giao thức/byte rác ngay từ đầu.
 * - LENGTH = uint32 little-endian (DataView.setUint32(..., true)), cho biết độ
 *   dài payload (không tính 8 byte header). Giới hạn MAX_FRAME_SIZE = 64 MiB
 *   để chặn kẻ tấn công khai báo độ dài khổng lồ gây cấp phát/tốn RAM (DoS).
 * - Header cố định 8 byte.
 */

import { concatBytes } from "./bytes";

/** Giới hạn kích thước payload tối đa của một khung: 64 MiB (64 * 1024 * 1024). */
export const MAX_FRAME_SIZE = 64 * 1024 * 1024;
/** 4 byte "croc" (0x63 0x72 0x6f 0x63) đánh dấu đầu mỗi khung. */
const MAGIC = new Uint8Array([0x63, 0x72, 0x6f, 0x63]);

/**
 * encodeFrame — Bọc payload thành một khung croc hoàn chỉnh.
 *
 * Các bước:
 * 1. Kiểm tra payload không vượt MAX_FRAME_SIZE (ném lỗi nếu quá lớn).
 * 2. Cấp mảng 8 + N byte.
 * 3. Ghi MAGIC vào offset 0.
 * 4. Ghi độ dài payload dạng uint32 little-endian vào offset 4.
 * 5. Copy payload vào offset 8.
 * Trả về Uint8Array khung hoàn chỉnh.
 */
export function encodeFrame(payload: Uint8Array) {
  if (payload.byteLength > MAX_FRAME_SIZE) {
    throw new Error(`Message is too large (${payload.byteLength} bytes)`);
  }
  const frame = new Uint8Array(8 + payload.byteLength);
  frame.set(MAGIC, 0);
  new DataView(frame.buffer).setUint32(4, payload.byteLength, true);
  frame.set(payload, 8);
  return frame;
}

/**
 * FrameDecoder — Bộ giải khung có trạng thái cho một luồng byte.
 *
 * `buffer` giữ các byte chưa tạo thành khung hoàn chỉnh (dữ liệu dở dang giữa
 * các lần `push`). Nhờ vậy có thể nạp từng chunk nhỏ tùy ý từ WebSocket.
 *
 * Có hai chế độ:
 * - push(chunk): giải NHIỀU khung trong chunk, trả mảng các payload (dùng cho
 *   giai đoạn điều khiển có khung, ví dụ PAKE/control).
 * - pushOne(chunk): giải TỐI ĐA MỘT khung và trả lại phần byte dư (remainder)
 *   nguyên vẹn. Dùng khi kết nối croc chuyển sang luồng SSH thô: relay có thể
 *   gộp khung điều khiển cuối cùng + SSH banner trong cùng một lần đọc; phần dư
 *   chính là SSH bytes không được bóc khung.
 */
export class FrameDecoder {
  // Byte đệm cho các khung chưa hoàn chỉnh.
  private buffer: Uint8Array<ArrayBufferLike> = new Uint8Array();

  /**
   * push — Nạp chunk byte mới và trích xuất mọi khung hoàn chỉnh.
   *
   * Các bước:
   * 1. Gộp buffer cũ + chunk mới (nếu buffer rỗng thì nhận thẳng chunk).
   * 2. Lặp khi còn >= 8 byte header:
   *    a. Kiểm tra 4 byte MAGIC; sai ⇒ xóa buffer, ném lỗi sai framing.
   *    b. Đọc LENGTH uint32 LE (dùng view có offset để tôn trọng byteOffset của subarray).
   *    c. Nếu LENGTH > MAX_FRAME_SIZE ⇒ xóa buffer, ném lỗi khung quá lớn.
   *    d. Nếu chưa đủ LENGTH + 8 byte ⇒ dừng, chờ chunk tiếp theo.
   *    e. Lấy payload (subarray, không copy) và đẩy vào danh sách kết quả.
   * 3. Giữ lại phần byte chưa xử lý (subarray) hoặc xóa buffer nếu đã xử lý hết.
   * Trả về mảng payload các khung hoàn chỉnh tìm được trong lần push này.
   */
  push(chunk: Uint8Array) {
    this.buffer =
      this.buffer.byteLength === 0 ? chunk : concatBytes(this.buffer, chunk);
    const messages: Uint8Array[] = [];
    let offset = 0;

    // Bước 2: Bóc tối đa các khung hoàn chỉnh còn trong buffer.
    while (this.buffer.byteLength - offset >= 8) {
      // 2a. Xác thực magic "croc".
      for (let index = 0; index < MAGIC.byteLength; index += 1) {
        if (this.buffer[offset + index] !== MAGIC[index]) {
          this.buffer = new Uint8Array();
          throw new Error("Relay stream did not start with croc framing");
        }
      }
      // 2b. Đọc độ dài payload (little-endian).
      const length = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset + offset,
        this.buffer.byteLength - offset,
      ).getUint32(4, true);
      // 2c. Chặn độ dài bất thường vượt giới hạn.
      if (length > MAX_FRAME_SIZE) {
        this.buffer = new Uint8Array();
        throw new Error(`Relay frame is too large (${length} bytes)`);
      }
      // 2d. Chưa đủ dữ liệu cho toàn bộ khung ⇒ chờ thêm byte.
      if (this.buffer.byteLength - offset < length + 8) break;
      // 2e. Đủ dữ liệu: cắt payload (view, không copy) và tiến con trỏ.
      messages.push(this.buffer.subarray(offset + 8, offset + length + 8));
      offset += length + 8;
    }

    // Bước 3: Dọn buffer: giữ phần dư (nếu có) để ghép với chunk sau.
    this.buffer =
      offset === this.buffer.byteLength
        ? new Uint8Array()
        : this.buffer.subarray(offset);

    return messages;
  }

  // Decodes at most one frame and returns every byte after it untouched. This
  // is used when a croc control connection becomes a raw SSH byte stream; the
  // relay may coalesce the final control frame and the SSH banner in one read.
  /**
   * pushOne — Giải tối đa một khung, trả về { message?, remainder? }.
   *
   * Khác push():
   * - Nếu chưa đủ 8 byte header hoặc chưa đủ toàn bộ payload ⇒ trả {} và GIỮ
   *   buffer lại cho lần sau.
   * - Khi giải xong một khung: trả `message` (payload) và `remainder` là mọi
   *   byte sau khung đó (nguyên vẹn, không giải khung tiếp). Buffer nội bộ được
   *   xóa rỗng vì phần dư đã giao cho caller (chuyển sang chế độ raw).
   * Cùng kiểm tra magic và giới hạn MAX_FRAME_SIZE như push().
   */
  pushOne(chunk: Uint8Array) {
    this.buffer =
      this.buffer.byteLength === 0 ? chunk : concatBytes(this.buffer, chunk);
    // Chưa đủ header 8 byte ⇒ chờ thêm.
    if (this.buffer.byteLength < 8) return {};
    // Kiểm tra magic "croc" ở đầu buffer.
    for (let index = 0; index < MAGIC.byteLength; index += 1) {
      if (this.buffer[index] !== MAGIC[index]) {
        this.buffer = new Uint8Array();
        throw new Error("Relay stream did not start with croc framing");
      }
    }
    // Đọc độ dài payload little-endian.
    const length = new DataView(
      this.buffer.buffer,
      this.buffer.byteOffset,
      this.buffer.byteLength,
    ).getUint32(4, true);
    if (length > MAX_FRAME_SIZE) {
      this.buffer = new Uint8Array();
      throw new Error(`Relay frame is too large (${length} bytes)`);
    }
    // Chưa đủ payload ⇒ chờ thêm chunk.
    if (this.buffer.byteLength < length + 8) return {};
    // Đủ khung: tách payload và phần dư sau khung.
    const message = this.buffer.subarray(8, length + 8);
    const remainder = this.buffer.subarray(length + 8);
    this.buffer = new Uint8Array();
    return { message, remainder };
  }
}
