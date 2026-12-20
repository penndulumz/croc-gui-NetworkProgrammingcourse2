/**
 * sha256-worker.ts — Web Worker chuyên trách băm SHA-256 nội dung tệp (streaming).
 *
 * Vì sao có worker riêng thay vì dùng main thread/Web Crypto digest:
 * - crypto.subtle.digest chỉ nhận toàn bộ dữ liệu một lần (không streaming),
 *   với tệp lớn sẽ phải nạp cả file vào RAM. Ở đây dùng @noble/hashes
 *   sha256.create() (incremental): cập nhật từng chunk qua message "update",
 *   lưu state băm trong worker (không giữ toàn bộ file).
 * - Chạy trong worker để phép băm CPU-bound không làm đơ UI.
 *
 * Giao thức message với SHA256Hasher (sha256.ts):
 * - Gửi vào: { id, method: "update", bytes } hoặc { id, method: "digest" }.
 * - Trả về: { id, result } (với "update" result = undefined; với "digest"
 *   result = Uint8Array 32 byte, transfer buffer zero-copy) hoặc { id, error }.
 * Mỗi SHA256Hasher sở hữu một worker riêng nên mỗi worker chỉ có một bộ băm
 * (`hash`) tại một thời điểm — đảm bảo update/digest tuần tự đúng thứ tự.
 */

import { sha256 } from "@noble/hashes/sha2.js";

// Định kiểu tối thiểu cho ngữ cảnh worker (self) để dùng addEventListener/postMessage
// mà không phụ thuộc kiểu DOM Worker đầy đủ.
const workerSelf = self as unknown as {
  addEventListener: typeof self.addEventListener;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
};

// Bộ băm SHA-256 tăng dần (incremental) sống suốt vòng đời worker.
const hash = sha256.create();

// Lắng nghe lệnh từ main thread.
workerSelf.addEventListener(
  "message",
  (event: MessageEvent<{ id: number; method: string; bytes?: Uint8Array }>) => {
    const { id, method, bytes } = event.data;
    try {
      // Bước 1: Chỉ chấp nhận hai lệnh "update" và "digest".
      if (method === "update") hash.update(bytes!);
      else if (method !== "digest")
        throw new Error("Unknown SHA-256 operation");
      // Bước 2: Với "digest" lấy kết quả 32 byte (kết thúc bộ băm); còn lại undefined.
      const result = method === "digest" ? hash.digest() : undefined;
      // Bước 3: Trả kết quả; nếu có digest thì transfer ArrayBuffer của nó.
      workerSelf.postMessage({ id, result }, result ? [result.buffer] : []);
    } catch (error) {
      // Trả lỗi dạng chuỗi để main thread reject đúng promise theo id.
      workerSelf.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },
);
