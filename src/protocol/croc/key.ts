/**
 * key.ts — Mật mã học của croc: đóng khung transcript, danh tính PAKE, PBKDF2,
 * HKDF dẫn xuất khóa + confirmation, và AES-256-GCM.
 *
 * Tổng quan luồng khóa:
 * 1. Codephrase → passphrase (xem codephrase.ts) → mật khẩu cho PAKE (SPAKE2).
 * 2. PAKE (pake.ts) cho ra shared key thô (SHA-256 transcript) — chứng minh cả
 *    hai phía biết cùng passphrase mà không lộ passphrase trên dây (SPAKE2).
 * 3. derivePeerKeys: dùng shared key + salt (32 byte) + ngữ cảnh (purpose, room,
 *    curve, danh tính hai phía, thông điệp initiator/responder) làm input cho
 *    HKDF-SHA256 (extract + expand 3 block) ⇒ 96 byte:
 *      32B khóa AES-GCM | 32B confirmationA | 32B confirmationB
 *    confirmationA/B = HMAC-SHA256(block_tương_ứng, transcript) dùng để mỗi
 *    phía xác nhận phía kia có cùng khóa (chống MITM/downgrade).
 * 4. AES-GCM: mã hóa từng thông điệp/chunk với IV ngẫu nhiên 12 byte; định dạng
 *    trên dây = IV(12) || ciphertext||tag(16) ⇒ độ dài tối thiểu 28 byte.
 *
 * Vì sao tự triển khai đóng khung (frame) với length prefix 8 byte little-endian:
 * transcript của SPAKE2/HKDF cần biểu diễn không nhập nhằng (unambiguous) các
 * trường độ dài biến đổi, đồng thời khớp từng byte với cách Go (croc gốc) đóng
 * gói dữ liệu HKDF. HKDF vì vậy tương thích hoàn toàn với croc CLI.
 */

import { bytesEqual, concatBytes, randomBytes, textEncoder } from "./bytes";

/**
 * frame — Đóng gói danh sách trường byte thành dạng không nhập nhằng:
 * với mỗi trường: 8 byte độ dài (uint64 little-endian) + nội dung trường.
 *
 * Vì sao cần: khi ghép "a"+"bc" và "ab"+"c" sẽ ra cùng byte nếu không có độ
 * dài; length-prefix giúp transcript/HKDF info phân biệt rõ ràng trường nào
 * với trường nào (chống kéo/xáo trường).
 */
export function frame(...fields: Uint8Array[]) {
  return concatBytes(
    ...fields.flatMap((field) => {
      const length = new Uint8Array(8);
      new DataView(length.buffer).setBigUint64(0, BigInt(field.length), true);
      return [length, field];
    }),
  );
}
// Phiên bản định dạng ngữ cảnh giao thức của croc: 8 byte little-endian = 2
// (uint64 value 2 => bytes [2,0,0,0,0,0,0,0]), đưa vào identities và transcript
// để tách biệt khóa giữa các phiên bản giao thức.
const version = Uint8Array.of(2, 0, 0, 0, 0, 0, 0, 0);

/**
 * identities — Sinh cặp danh tính PAKE (identity-bound) cho hai vai trò.
 *
 * Đầu vào: `purpose` — mục đích phiên ("peer-transfer" | "local-ip-probe" |
 * "peer-ssh"); `room` — tên phòng (không rỗng). Chặn purpose lạ để tránh dùng
 * nhầm ngữ cảnh.
 * Mỗi danh tính = frame("croc/spake2/participant/v2", version, purpose, room,
 *                           vai trò)
 * với vai trò "receiver" (chỉ số 0) và "sender" (chỉ số 1).
 * Trả về: [identityReceiver, identitySender].
 * Ý nghĩa: gắn khóa phiên với đúng giao thức (v2), đúng mục đích, đúng phòng
 * và đúng vai trò ⇒ không thể phát lại transcript của phiên/mục đích khác.
 */
export function identities(purpose: string, room: string) {
  if (!["peer-transfer", "local-ip-probe", "peer-ssh"].includes(purpose))
    throw new Error("Unsupported PAKE purpose");
  if (!room) throw new Error("PAKE room is required");
  const fields = [
    textEncoder.encode("croc/spake2/participant/v2"),
    version,
    textEncoder.encode(purpose),
    textEncoder.encode(room),
  ];
  return [
    frame(...fields, textEncoder.encode("receiver")),
    frame(...fields, textEncoder.encode("sender")),
  ];
}

/**
 * sha256 — Băm SHA-256 qua Web Crypto, trả mảng 32 byte.
 * `bytes.slice()` tạo bản sao tách khỏi buffer gốc trước khi digest.
 * Dùng để băm transcript PAKE thành shared key thô (bước 2 ở đầu file).
 */
export async function sha256(bytes: Uint8Array) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice()));
}

/**
 * deriveKey — Dẫn xuất khóa 32 byte từ password bằng PBKDF2-HMAC-SHA256.
 *
 * Tham số: `password` (mật khẩu, phải khác rỗng), `salt` (thường ngẫu nhiên).
 * Tham số cố định: hash SHA-256, iterations = 100, độ dài đầu ra 256 bit (32B).
 * Vì sao 100 vòng: khớp chính xác với croc CLI (Go) để hai phía suy ra cùng
 * khóa; chủ yếu dùng cho "admission" với relay: trò chuyện với relay qua PAKE
 * khóa yếu cố định (WEAK_RELAY_KEY = [1,2,3] trong relay.ts), sau đó bảo vệ
 * mật khẩu relay thật bằng khóa PBKDF2(key PAKE, salt 8 byte) này.
 * Key import với extractable=false, chỉ dùng "deriveBits" (không thể xuất lại).
 */
export async function deriveKey(password: Uint8Array, salt: Uint8Array) {
  if (!password.length) throw new Error("Passphrase is required");
  const key = await crypto.subtle.importKey(
    "raw",
    password.slice(),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", iterations: 100, salt: salt.slice() },
      key,
      256,
    ),
  );
}

/**
 * derivePeerKeys — Dẫn xuất bộ khóa peer từ shared key PAKE bằng HKDF-SHA256.
 *
 * Đầu vào:
 * - `sharedKey`: khóa thô từ PAKE (32 byte, SHA-256 transcript).
 * - `salt`: salt 32 byte (bắt buộc đúng 32).
 * - `purpose`, `room`, `curve`: ngữ cảnh phiên (phải khớp giữa hai bên).
 * - `initiator`, `responder`: thông điệp PAKE của hai phía (X/Y...) đã trao đổi.
 * Đầu ra: { key: 32B, confirmationA: 32B, confirmationB: 32B }.
 *
 * Các bước:
 * 1. Kiểm tra đủ ngữ cảnh (sharedKey/curve/initiator/responder khác rỗng, salt đúng 32B).
 * 2. Dựng danh tính receiver/sender từ identities(purpose, room).
 * 3. Dựng transcript = frame("croc/spake2/channel/v2", version, purpose, room,
 *    curve, idA, idB, initiator, responder, salt). Transcript này ràng buộc mọi
 *    tham số bắt tay ⇒ chống tấn công thay đổi/ghép nối phiên.
 * 4. HKDF (RFC 5869) tự triển khai bằng HMAC-SHA256 của Web Crypto vì một số
 *    nhà cung cấp giới hạn `info` của HKDF ở 1024 byte, trong khi transcript
 *    croc vượt giới hạn đó. Extract: PRK = HMAC(salt, sharedKey).
 * 5. Expand 3 block: T(i) = HMAC(PRK, T(i-1) || transcript || i) với i=1..3,
 *    T(0) rỗng, tham số info của HKDF chính là transcript (khớp Go, không băm
 *    hay cắt ngắn transcript) ⇒ 96 byte material.
 * 6. Cắt material: key = material[0..32), confirmationA = HMAC(material[32..64), transcript),
 *    confirmationB = HMAC(material[64..96), transcript).
 * Lưu ý bảo mật: phân tách domain bằng nhãn riêng "croc/spake2/channel/v2".
 */
export async function derivePeerKeys(
  sharedKey: Uint8Array,
  salt: Uint8Array,
  purpose: string,
  room: string,
  curve: string,
  initiator: Uint8Array,
  responder: Uint8Array,
) {
  // Bước 1: Kiểm tra tiền điều kiện ngữ cảnh.
  if (!sharedKey.length || !curve || !initiator.length || !responder.length)
    throw new Error("Incomplete PAKE key context");
  if (salt.length !== 32) throw new Error("PAKE salt must be 32 bytes");
  // Bước 2-3: Sinh danh tính và dựng transcript không nhập nhằng.
  const [idA, idB] = identities(purpose, room);
  const transcript = frame(
    textEncoder.encode("croc/spake2/channel/v2"),
    version,
    textEncoder.encode(purpose),
    textEncoder.encode(room),
    textEncoder.encode(curve),
    idA,
    idB,
    initiator,
    responder,
    salt,
  );
  // Some Web Crypto providers cap HKDF info at 1024 bytes; croc's exact
  // transcript exceeds that. RFC 5869 extract/expand via Web Crypto HMAC
  // preserves Go's HKDF output without truncating or hashing the transcript.
  // Hàm HMAC-SHA256 tiện dụng: import key thô (không extractable, chỉ sign)
  // rồi ký data; slice() để tránh vấn đề buffer gốc.
  const hmac = async (keyBytes: Uint8Array, data: Uint8Array) => {
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes.slice(),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return new Uint8Array(await crypto.subtle.sign("HMAC", key, data.slice()));
  };
  // Bước 4: HKDF-Extract: PRK = HMAC(salt, sharedKey).
  const prk = await hmac(salt, sharedKey);
  // Bước 5: HKDF-Expand 3 block (96 byte), T(0) = rỗng.
  const blocks: Uint8Array[] = [];
  let previous = new Uint8Array();
  for (let i = 1; i <= 3; i++) {
    previous = await hmac(
      prk,
      concatBytes(previous, transcript, Uint8Array.of(i)),
    );
    blocks.push(previous);
  }
  const material = concatBytes(...blocks);
  // Hàm xác nhận: HMAC-SHA256(khóa confirmation, transcript) ⇒ 32 byte.
  const confirm = async (bytes: Uint8Array) => {
    const key = await crypto.subtle.importKey(
      "raw",
      bytes.slice(),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return new Uint8Array(await crypto.subtle.sign("HMAC", key, transcript));
  };
  // Bước 6: Tách khóa AES + hai giá trị xác nhận.
  return {
    key: material.slice(0, 32),
    confirmationA: await confirm(material.subarray(32, 64)),
    confirmationB: await confirm(material.subarray(64)),
  };
}

/**
 * confirmPeerKey — Kiểm tra confirmation nhận từ đối phương có khớp giá trị
 * mong đợi không. Yêu cầu expected đúng 32 byte và so sánh hằng thời gian
 * (bytesEqual). Trả false nếu sai độ dài.
 */
export function confirmPeerKey(expected: Uint8Array, received: Uint8Array) {
  return expected.length === 32 && bytesEqual(expected, received);
}

/**
 * importCipher — Import khóa thô 32 byte thành CryptoKey AES-GCM (không
 * extractable, chỉ encrypt/decrypt) để tái sử dụng cho nhiều lần mã hóa.
 */
export function importCipher(key: Uint8Array) {
  return crypto.subtle.importKey("raw", key.slice(), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

/**
 * encryptAEAD — Mã hóa AES-256-GCM một lần (AEAD: mã hóa + xác thực toàn vẹn).
 *
 * Các bước:
 * 1. Sinh IV ngẫu nhiên 12 byte (nonce 96-bit chuẩn cho GCM; không bao giờ
 *    tái sử dụng IV với cùng khóa vì sẽ phá vỡ bảo mật GCM).
 * 2. Mã hóa input; Web Crypto trả ciphertext || tag 16 byte (AAD rỗng).
 * 3. Trả IV || ciphertext || tag ⇒ overhead 28 byte.
 */
export async function encryptAEAD(input: Uint8Array, key: CryptoKey) {
  const iv = randomBytes(12);
  return concatBytes(
    iv,
    new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, input.slice()),
    ),
  );
}

/**
 * decryptAEAD — Giải mã AES-256-GCM, làm ngược encryptAEAD.
 *
 * Kiểm tra tối thiểu 28 byte (12 IV + 16 tag) trước khi tách, nếu ngắn hơn
 * ném lỗi "Truncated AES-GCM payload" (tránh lỗi mơ hồ từ Web Crypto).
 * IV = 12 byte đầu; phần còn lại = ciphertext || tag. Nếu xác thực tag sai
 * (dữ liệu bị sửa/hỏng/sai khóa), crypto.subtle.decrypt sẽ ném lỗi.
 */
export async function decryptAEAD(input: Uint8Array, key: CryptoKey) {
  if (input.length < 28) throw new Error("Truncated AES-GCM payload");
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: input.slice(0, 12) },
      key,
      input.slice(12),
    ),
  );
}
