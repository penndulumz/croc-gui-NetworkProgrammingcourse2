/**
 * compression.ts — Nén/giải nén deflate-raw dùng Web Streams API của trình duyệt.
 *
 * Vì sao deflate-raw: croc dùng DEFLATE không header/zlib wrapper (raw DEFLATE)
 * cho từng chunk/thông điệp, tương thích với thư viện nén phía Go. API
 * CompressionStream("deflate-raw") / DecompressionStream("deflate-raw") có sẵn
 * trong trình duyệt hiện đại nên không cần thư viện ngoài.
 *
 * An toàn: giải nén luôn có giới hạn kích thước đầu ra (limit) để chống "nén bom"
 * (decompression bomb) — dữ liệu nén nhỏ nhưng phình thành hàng trăm MB có thể
 * làm treo/tràn bộ nhớ trình duyệt hoặc worker.
 */

/**
 * transform — Hàm lõi dùng chung cho cả nén và giải nén.
 *
 * Tham số:
 * - `input`: dữ liệu nguồn.
 * - `decompress`: false ⇒ nén; true ⇒ giải nén.
 * - `limit`: giới hạn byte đầu ra (chỉ có ý nghĩa với giải nén; nén luôn dùng
 *   Number.MAX_SAFE_INTEGER).
 * Trả về: Promise<Uint8Array> gom toàn bộ các chunk đầu ra thành một mảng liền.
 *
 * Các bước:
 * 1. Kiểm tra `limit` hợp lệ (số nguyên an toàn không âm).
 * 2. Tạo stream nén/giải nén deflate-raw; đẩy input qua bằng Blob.stream() để có
 *    ReadableStream (input.slice() để tách khỏi buffer gốc của caller).
 * 3. Đọc lần lượt từng chunk; cộng dồn `total`. Nếu vượt `limit` ⇒ hủy reader
 *    (cancel) và ném lỗi ngay, không đợi stream hoàn tất (tránh tiêu tốn RAM).
 * 4. Ghép tất cả chunk thành một Uint8Array kích thước đúng bằng `total`.
 * 5. `finally`: luôn releaseLock() trên reader để giải phóng khóa stream.
 */
async function transform(
  input: Uint8Array,
  decompress: boolean,
  limit = Number.MAX_SAFE_INTEGER,
) {
  // Bước 1: Xác thực giới hạn đầu ra trước khi làm bất cứ việc gì.
  if (!Number.isSafeInteger(limit) || limit < 0)
    throw new Error(
      "Decompress byte limit must be a non-negative safe integer",
    );
  // Bước 2: Khởi tạo stream theo chiều nén/giải nén và lấy reader.
  const stream = decompress
    ? new DecompressionStream("deflate-raw")
    : new CompressionStream("deflate-raw");
  const reader = new Blob([input.slice()])
    .stream()
    .pipeThrough(stream)
    .getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    // Bước 3: Đọc từng chunk, kiểm tra giới hạn kích thước tích lũy.
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > limit) {
        await reader.cancel("Decompressed output exceeds limit");
        throw new Error("Decompressed output exceeds limit");
      }
      chunks.push(value);
    }
    // Bước 4: Gộp các chunk thành một mảng liền mạch.
    const output = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
      output.set(chunk, at);
      at += chunk.length;
    }
    return output;
  } finally {
    // Bước 5: Luôn mở khóa reader (kể cả khi lỗi/vượt giới hạn).
    reader.releaseLock();
  }
}
/** compress — Nén dữ liệu bằng raw DEFLATE (không giới hạn đầu ra). */
export const compress = (input: Uint8Array) => transform(input, false);
/**
 * decompress — Giải nén raw DEFLATE kèm giới hạn byte đầu ra bắt buộc.
 * Caller phải truyền `limit` dựa trên ngữ cảnh (MAX_FRAME_SIZE cho thông điệp
 * điều khiển, kích thước chunk mong đợi cho dữ liệu tệp, ...).
 */
export const decompress = (input: Uint8Array, limit: number) =>
  transform(input, true, limit);

/**
 * checkProtocolCapabilities — Kiểm tra môi trường có đủ Web Crypto và
 * CompressionStream/DecompressionStream("deflate-raw") hay không.
 *
 * Vì sao cần: luồng truyền trực tiếp yêu cầu cả mã hóa (crypto.subtle) lẫn nén
 * raw DEFLATE. Nếu thiếu (trình duyệt cũ, ngữ cảnh không bảo mật không có
 * crypto.subtle trên HTTP không phải localhost), ném lỗi hướng dẫn người dùng
 * dùng trình duyệt hiện đại trên HTTPS hoặc localhost.
 */
export function checkProtocolCapabilities() {
  try {
    if (!globalThis.crypto?.subtle) throw new Error("Web Crypto unavailable");
    // Chỉ cần khởi tạo thử thành công là đủ xác nhận hỗ trợ deflate-raw.
    new CompressionStream("deflate-raw");
    new DecompressionStream("deflate-raw");
  } catch {
    throw new Error(
      "Direct transfers require Web Crypto and raw DEFLATE support. Use a current browser on HTTPS or localhost.",
    );
  }
}
