/**
 * engine-worker.ts — Web Worker chạy các thao tác giao thức nặng (PAKE, nén,
 * AES-GCM, XXH64) tách khỏi main thread để UI không bị đơ.
 *
 * Kiến trúc "handle":
 * - Worker sở hữu một instance ProtocolOperations duy nhất, bên trong giữ các
 *   Map handle → ngữ cảnh (Pake, CryptoKey, XXH64). Main thread chỉ cầm số
 *   handle (không cầm khóa/đối tượng CryptoKey vì non-extractable CryptoKey
 *   không clone được giữa worker và main thread).
 * - Mỗi yêu cầu là { id, method, args }; worker gọi method tương ứng trên
 *   `operations` rồi trả { id, result } hoặc { id, error }. id 0 được engine.ts
 *   dùng làm tín hiệu lỗi nghiêm trọng (fatal).
 *
 * Truyền ArrayBuffer (transfer): kết quả chứa Uint8Array được chuyển giao
 * zero-copy bằng cách đưa các `.buffer` vào danh sách transfer; sau đó buffer
 * phía worker bị detach, tiết kiệm copy bộ nhớ cho chunk lớn.
 */

import { ProtocolOperations } from "./operations";

// Một instance duy nhất cho toàn bộ vòng đời worker; các handle không bao giờ
// rời worker này (xem comment trong operations.ts).
const operations = new ProtocolOperations();

// Danh sách method cho phép gọi từ main thread: lấy tất cả tên method trên
// prototype (các hàm) cộng với các thuộc tính instance (các arrow function gán
// field như deriveKey, compress, ...). Danh sách này chặn gọi method lạ.
const methods = new Set(
  Object.getOwnPropertyNames(ProtocolOperations.prototype).concat(
    Object.keys(operations),
  ),
);

/**
 * transfers — Thu thập mọi ArrayBuffer nằm trong (các) Uint8Array của kết quả
 * theo chiều sâu (mảng/object lồng nhau) để đưa vào danh sách transfer của
 * postMessage. Nhờ vậy kết quả byte lớn được chuyển giao không cần sao chép.
 */
function transfers(value: unknown, output: ArrayBuffer[] = []): ArrayBuffer[] {
  if (value instanceof Uint8Array) output.push(value.buffer as ArrayBuffer);
  else if (value && typeof value === "object")
    for (const child of Object.values(value)) transfers(child, output);
  return output;
}

// Web Crypto và streams là bất đồng bộ: tuần tự hóa các lời gọi để giữ đúng
// thứ tự ngữ cảnh (ví dụ hashUpdate trước hashFinal, pakeInit trước pakeUpdate).
// `tail` là chuỗi Promise nối tiếp; mỗi message chờ tail xong mới chạy.
let tail = Promise.resolve();

// Lắng nghe yêu cầu từ main thread (engine.ts gửi postMessage { id, method, args }).
self.addEventListener("message", (event) => {
  const { id, method, args } = event.data;
  tail = tail.then(async () => {
    try {
      // Bước 1: Kiểm tra method nằm trong danh sách cho phép và không phải các
      // method nội bộ/khởi tạo (constructor, get, start) — chặn gọi trái phép.
      if (
        !methods.has(method) ||
        ["constructor", "get", "start"].includes(method)
      )
        throw new Error("Unknown protocol method");
      // Bước 2: Lấy hàm tương ứng và kiểm tra đúng là function.
      const fn = operations[method as keyof ProtocolOperations] as (
        ...args: unknown[]
      ) => unknown;
      if (typeof fn !== "function") throw new Error("Unknown protocol method");
      // Bước 3: Gọi hàm với đúng `this` là operations, chờ kết quả (có thể async).
      const result = await fn.apply(operations, args);
      // Bước 4: Trả kết quả về main thread, transfer các ArrayBuffer đầu ra.
      self.postMessage({ id, result }, { transfer: transfers(result) });
    } catch (error) {
      // Trả lỗi dưới dạng chuỗi để main thread reject đúng promise tương ứng.
      self.postMessage({
        id,
        error:
          (error instanceof Error
            ? error.message || error.name
            : String(error)) || "Protocol operation failed",
      });
    }
  });
});
