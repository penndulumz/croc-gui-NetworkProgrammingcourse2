/**
 * codec.ts — Mã hóa/giải mã thông điệp điều khiển croc (CrocMessage).
 *
 * Tổng quan đường truyền:
 * Thông điệp điều khiển của croc (pake, fileinfo, recipientready, ...) được
 * tuần tự hóa thành JSON với các khóa viết tắt (t, v, m, b, b2, n, f). Dữ liệu
 * nhị phân (`Uint8Array`) được chuyển thành Base64 để nhúng vào JSON.
 *
 * Quy trình mã hóa (encodeMessage):
 *   CrocMessage → WireMessage JSON → UTF-8 bytes → nén deflate-raw
 *   → (tùy chọn) mã hóa AES-GCM → frame gửi qua CrocSocket.
 *
 * Quy trình giải mã (decodeMessage) làm ngược lại:
 *   payload → (tùy chọn) giải mã AES-GCM → giải nén (có giới hạn kích thước)
 *   → parse JSON → kiểm tra trường t → chuyển Base64 về bytes.
 *
 * Trình tự nén-trước-rồi-mã-hóa đảm bảo dữ liệu được nén trên plaintext (hiệu
 * quả cao hơn) và bản mã không bị lộ cấu trúc nén cho kẻ nghe lén.
 */

import {
  base64ToBytes,
  bytesToBase64,
  textDecoder,
  textEncoder,
} from "./bytes";
import { MAX_FRAME_SIZE } from "./framing";
import type { CrocMessage } from "./types";
import type { CrocProtocolEngine } from "./engine";
import { BUNDLE_MAX_CONTROL_BYTES } from "./bundle";

/**
 * WireMessage — Dạng JSON rút gọn của CrocMessage trên đường truyền.
 *
 * Vì sao viết tắt khóa: tiết kiệm byte trên từng gói điều khiển (tương thích
 * với định dạng của croc CLI gốc):
 * - t: loại thông điệp (bắt buộc)
 * - v: phiên bản (tùy chọn, ví dụ phiên bản giao thức reconnect)
 * - m: thông điệp dạng chuỗi (ví dụ thông báo trạng thái/lỗi)
 * - b, b2: hai trường dữ liệu nhị phân tùy ý, mã hóa Base64 khi lên dây
 * - n: số nguyên (ví dụ kích thước, mã lỗi, ...)
 * - f: danh sách tên tệp/thư mục (mảng chuỗi)
 */
type WireMessage = {
  t: CrocMessage["t"];
  v?: number;
  m?: string;
  b?: string;
  b2?: string;
  n?: number;
  f?: string[];
};

/**
 * encodeMessage — Chuyển CrocMessage thành payload byte sẵn sàng gửi qua relay.
 *
 * Đầu vào:
 * - `protocolEngine`: engine thực thi nén/mã hóa (trong worker).
 * - `message`: thông điệp điều khiển cần gửi.
 * - `key`: khóa AES-GCM tùy chọn; nếu có thì mã hóa payload sau khi nén.
 * Đầu ra: Promise<Uint8Array> — payload đã nén (và có thể đã mã hóa).
 *
 * Lỗi: ném lỗi nếu thông điệp thuộc nhóm "bundle-" có kích thước JSON vượt
 * BUNDLE_MAX_CONTROL_BYTES (16 KiB) — giới hạn để tránh lạm dụng kênh điều
 * khiển cho dữ liệu lớn và giữ giao thức bundle gọn nhẹ.
 */
export async function encodeMessage(
  protocolEngine: CrocProtocolEngine,
  message: CrocMessage,
  key?: Uint8Array,
) {
  // Bước 1: Dựng đối tượng wire chỉ gồm các trường có mặt/khác rỗng.
  // Chỉ đưa trường khi có giá trị nhằm giữ payload nhỏ và tránh gửi dữ liệu thừa.
  const wire: WireMessage = { t: message.t };
  if (message.v) wire.v = message.v;
  if (message.m) wire.m = message.m;
  // Trường byte rỗng (0 byte) không được gửi; byte khác rỗng được Base64.
  if (message.b?.byteLength) wire.b = bytesToBase64(message.b);
  if (message.b2?.byteLength) wire.b2 = bytesToBase64(message.b2);
  if (message.n) wire.n = message.n;
  if (message.f?.length) wire.f = message.f;
  // Bước 2: JSON hóa rồi mã hóa UTF-8.
  let bytes: Uint8Array = textEncoder.encode(JSON.stringify(wire));
  // Bước 3: Thực thi giới hạn kích thước khung điều khiển của giao thức bundle.
  // Kiểm tra trên kích thước JSON gốc (trước nén) để giới hạn mang tính xác định.
  if (
    wire.t.startsWith("bundle-") &&
    bytes.byteLength > BUNDLE_MAX_CONTROL_BYTES
  )
    throw new Error("Bundle control exceeds 16 KiB");
  // Bước 4: Nén deflate-raw (chạy trong worker để không chặn UI).
  bytes = await protocolEngine.compress(bytes);
  // Bước 5: Nếu có khóa, mã hóa AES-GCM (kèm IV ngẫu nhiên) sau khi nén.
  if (key) bytes = await protocolEngine.encrypt(bytes, key);
  return bytes;
}

/**
 * decodeMessage — Giải mã payload nhận từ relay thành CrocMessage.
 *
 * Đầu vào:
 * - `protocolEngine`: engine thực thi giải mã/giải nén.
 * - `payload`: dữ liệu thô trên dây (có thể đã mã hóa/nén).
 * - `key`: khóa AES-GCM tùy chọn, phải khớp với bên gửi.
 * - `maxOutputSize`: giới hạn kích thước đầu ra sau giải nén (chống nén bom,
 *   mặc định MAX_FRAME_SIZE = 64 MiB).
 * Đầu ra: Promise<CrocMessage> với các trường byte đã giải Base64.
 *
 * Thứ tự bước: giải mã (nếu có key) → giải nén (có giới hạn) → parse JSON →
 * kiểm tra kiểu → chuyển đổi trường nhị phân.
 */
export async function decodeMessage(
  protocolEngine: CrocProtocolEngine,
  payload: Uint8Array,
  key?: Uint8Array,
  maxOutputSize = MAX_FRAME_SIZE,
) {
  let bytes = payload;
  // Bước 1: Giải mã AES-GCM nếu thông điệp được bảo vệ bằng khóa phiên.
  if (key) bytes = await protocolEngine.decrypt(bytes, key);
  // Bước 2: Giải nén với giới hạn đầu ra để chống payload nén phình to bất thường.
  bytes = await protocolEngine.decompress(bytes, maxOutputSize);
  // Bước 3: Parse JSON (UTF-8) thành WireMessage.
  const wire = JSON.parse(textDecoder.decode(bytes)) as WireMessage;
  // Bước 4: Kiểm tra trường loại thông điệp bắt buộc.
  if (!wire.t) throw new Error("Peer message did not include a type");
  // Bước 5: Cùng giới hạn 16 KiB cho thông điệp điều khiển bundle sau khi giải nén.
  if (
    wire.t.startsWith("bundle-") &&
    bytes.byteLength > BUNDLE_MAX_CONTROL_BYTES
  )
    throw new Error("Bundle control exceeds 16 KiB");
  // Bước 6: Trả về CrocMessage với dữ liệu nhị phân đã giải Base64.
  return {
    t: wire.t,
    v: wire.v,
    m: wire.m,
    b: wire.b ? base64ToBytes(wire.b) : undefined,
    b2: wire.b2 ? base64ToBytes(wire.b2) : undefined,
    n: wire.n,
    f: wire.f,
  } satisfies CrocMessage;
}
