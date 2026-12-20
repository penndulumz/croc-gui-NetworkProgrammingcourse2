/**
 * engine-types.ts — Các kiểu dữ liệu kết quả trả về từ protocol worker.
 *
 * Những kiểu này được định nghĩa riêng (tách khỏi engine.ts) để cả phía main
 * thread (engine.ts) lẫn phía worker (operations.ts/pake.ts) dùng chung mà
 * không tạo phụ thuộc vòng. Dữ liệu giữa hai phía được truyền dạng có cấu
 * trúc (structured clone) qua postMessage.
 */

/**
 * PakeStart — Kết quả khởi tạo một phiên PAKE trong worker.
 * - `handle`: số định danh ngữ cảnh PAKE (không bao giờ rời khỏi worker nào
 *   sở hữu nó — mỗi worker có bảng handle riêng, xem operations.ts).
 * - `bytes`: thông điệp gửi đi đầu tiên của vai trò hiện tại (định dạng JSON
 *   đặc biệt mô tả U/V/X/Y,... của SPAKE2; xem Pake.bytes() trong pake.ts).
 */
export interface PakeStart {
  handle: number;
  bytes: Uint8Array;
}

/**
 * PakeFinish — Kết quả sau khi xử lý thông điệp PAKE của đối phương (pakeUpdate).
 * - `bytes`: thông điệp hồi đáp để gửi cho đối phương (vai trò responder tạo Y,
 *   vai trò initiator có thể trả lại bản cập nhật).
 * - `key`: khóa phiên thô do PAKE tính = SHA-256(transcript), chưa qua PBKDF2;
 *   sẽ được đưa vào derivePeerKeys (hoặc PBKDF2 với relay) để dẫn xuất khóa thật.
 */
export interface PakeFinish {
  bytes: Uint8Array;
  key: Uint8Array;
}

/**
 * PeerKeys — Bộ khóa dẫn xuất từ khóa PAKE cho một phiên peer (sau HKDF 96 byte).
 * - `key`: 32 byte đầu — khóa AES-256-GCM để mã hóa thông điệp/chunk.
 * - `confirmationA`: 32 byte HMAC(32..64) trên transcript — dùng xác nhận một phía.
 * - `confirmationB`: 32 byte HMAC(64..96) trên transcript — xác nhận phía còn lại.
 * Hai confirmation được trao đổi trong thông điệp "pake-confirm" để chống
 * tấn công xen giữa/MITM (cả hai phía chứng minh cùng biết khóa phiên).
 */
export interface PeerKeys {
  key: Uint8Array;
  confirmationA: Uint8Array;
  confirmationB: Uint8Array;
}

/**
 * CodeComponents — Kết quả phân tích codephrase (room + passphrase + định dạng).
 * - `room`: SHA-256(selector || "croc") hex — tên phòng trên relay.
 * - `passphrase`: mật khẩu dùng cho PAKE/PBKDF2.
 * - `format`: cách codephrase được phân tích ("legacy" | "three-word" | "four-word").
 */
export interface CodeComponents {
  room: string;
  passphrase: string;
  format: "legacy" | "three-word" | "four-word";
}

/**
 * SSHCodeComponents — Biến thể cho luồng SSH: chỉ cần room và passphrase,
 * không cần thông tin định dạng.
 */
export interface SSHCodeComponents {
  room: string;
  passphrase: string;
}
