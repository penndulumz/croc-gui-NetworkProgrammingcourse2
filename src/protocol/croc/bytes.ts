/**
 * bytes.ts — Tiện ích xử lý byte/chuỗi dùng chung cho tầng giao thức croc.
 *
 * File này gom các hàm tiện ích nền tảng (encode/decode UTF-8, nối mảng byte,
 * so sánh byte hằng thời gian, Base64, hex, định dạng kích thước, sinh byte ngẫu
 * nhiên mật mã, và trích thông điệp lỗi). Mọi mô-đun khác trong `src/protocol/croc`
 * đều dựa vào các helper này để tránh lặp code và để đảm bảo cùng một quy ước
 * mã hóa trên toàn bộ đường truyền croc.
 */

// TextEncoder/TextDecoder dùng UTF-8 mặc định; tạo một lần và tái sử dụng
// để tránh cấp phát lại đối tượng encoder/decoder ở mọi lời gọi.
export const textEncoder = new TextEncoder();
export const textDecoder = new TextDecoder();

/**
 * concatBytes — Nối nhiều Uint8Array thành một mảng mới liền mạch.
 *
 * Vì sao cần: Web Crypto, framing, HKDF và transcript PAKE đều thao tác trên
 * các chuỗi byte liên tiếp; mảng gốc có thể là view (subarray) với offset riêng.
 * Hàm tính tổng độ dài trước (một lượt), cấp phát đúng kích thước (một lần),
 * rồi copy từng phần vào vị trí tương ứng.
 *
 * Tham số: `parts` — danh sách mảng byte cần nối.
 * Trả về: Uint8Array mới chứa toàn bộ dữ liệu theo đúng thứ tự đầu vào.
 */
export function concatBytes(...parts: Uint8Array[]) {
  // Bước 1: Tính tổng số byte của tất cả các phần để cấp phát một lần.
  const length = parts.reduce((total, part) => total + part.byteLength, 0);
  const output = new Uint8Array(length);
  // Bước 2: Copy tuần tự từng phần vào vị trí con trỏ `offset`.
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

/**
 * bytesEqual — So sánh hai mảng byte theo cách gần như hằng thời gian.
 *
 * Vì sao cần: Dùng để kiểm tra message confirmation (confirmA/B) của PAKE
 * và các giá trị bí mật khác. Nếu so sánh bằng `===` theo từng phần tử và
 * thoát sớm, thời gian phản hồi có thể rò rỉ thông tin về byte khớp đầu tiên
 * (timing attack). Ở đây ta XOR dồn toàn bộ các byte rồi mới kiểm tra kết quả.
 *
 * Lưu ý: Độ dài khác nhau trả về false ngay (độ dài không bí mật). Với JS
 * không đảm bảo tuyệt đối hằng thời gian ở mức CPU/JIT, nhưng tránh nhánh thoát
 * sớm ở mức thuật toán.
 */
export function bytesEqual(left: Uint8Array, right: Uint8Array) {
  if (left.byteLength !== right.byteLength) return false;
  let difference = 0;
  // XOR tích lũy: mọi byte giống nhau ⇒ difference vẫn bằng 0.
  for (let index = 0; index < left.byteLength; index += 1) {
    difference |= left[index] ^ right[index];
  }
  return difference === 0;
}

/**
 * bytesToBase64 — Mã hóa Uint8Array sang chuỗi Base64 chuẩn (dùng trong JSON).
 *
 * Vì sao có bước chia lô: `String.fromCharCode(...bytes)` với mảng lớn có thể
 * làm tràn ngăn xếp lời gọi (spread quá nhiều đối số). Ta xử lý từng lô
 * 0x8000 byte (32 KiB) rồi nối chuỗi nhị phân, sau đó dùng `btoa`.
 *
 * Lưu ý: `btoa` chỉ nhận chuỗi Latin-1 (mỗi ký tự 1 byte 0–255), khớp với cách
 * `String.fromCharCode` tạo chuỗi từ byte.
 */
export function bytesToBase64(bytes: Uint8Array) {
  let binary = "";
  const step = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step));
  }
  return btoa(binary);
}

/**
 * base64ToBytes — Giải mã chuỗi Base64 trở lại thành Uint8Array.
 *
 * Dùng khi nhận trường `b`/`b2` (dữ liệu nhị phân như khóa PAKE, hash, ...)
 * được mã hóa Base64 bên trong khung JSON trên đường truyền.
 */
export function base64ToBytes(value: string) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  // `atob` trả mỗi ký tự Latin-1 tương ứng đúng 1 byte.
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/**
 * hex — Chuyển mảng byte thành chuỗi hex thường, mỗi byte đúng 2 ký tự.
 * Dùng để tính room ID (SHA-256 hex của selector), log/khóa cache, ...
 */
export function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * formatBytes — Định dạng số byte thành chuỗi thân thiện cho UI.
 *
 * Quy ước:
 * - Giá trị không hữu hạn hoặc âm ⇒ trả "—" (không có dữ liệu hợp lệ).
 * - Dưới 1024 ⇒ giữ đơn vị "B" (byte).
 * - Từ 1024 trở lên ⇒ chia lũy tiến 1024, đơn vị kB/MB/GB/TB/PB.
 * - Định dạng: >= 10 dùng 1 chữ số thập phân, < 10 dùng 2 chữ số thập phân.
 */
export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["kB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = -1;
  // Bước 1: Chia 1024 lặp lại cho đến khi < 1024 hoặc chạm đơn vị lớn nhất.
  do {
    value /= 1024;
    unit += 1;
  } while (value >= 1024 && unit < units.length - 1);
  // Bước 2: Làm tròn theo độ lớn và ghép đơn vị.
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unit]}`;
}

/**
 * randomBytes — Sinh `length` byte ngẫu nhiên mật mã bằng CSPRNG của nền tảng.
 *
 * Dùng cho: khóa bí mật tạm (ephemeral secret) của PAKE, IV 12 byte của AES-GCM,
 * salt 8 byte khi trao đổi khóa với relay. Không dùng Math.random vì không an toàn
 * về mật mã.
 */
export function randomBytes(length: number) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

/**
 * errorMessage — Chuẩn hóa giá trị bất kỳ thành chuỗi thông điệp lỗi.
 * Nếu là Error thì lấy `.message`; ngoài ra ép kiểu String để hiển thị/log.
 */
export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
