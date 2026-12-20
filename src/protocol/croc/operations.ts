/**
 * operations.ts — Tập thao tác giao thức chạy BÊN TRONG protocol worker.
 *
 * Kiến trúc handle:
 * - Mỗi ProtocolOperations thuộc về đúng một worker (comment gốc: "One instance
 *   belongs to one worker. Context handles never escape that owner.").
 * - Các ngữ cảnh có trạng thái (Pake, CryptoKey AES-GCM, bộ băm XXH64) được
 *   lưu trong Map riêng, đánh số handle tăng dần. Main thread (engine.ts) chỉ
 *   giữ số handle và gọi method qua postMessage; đối tượng thật/khóa không bao
 *   giờ rời worker — CryptoKey non-extractable vốn không clone được sang main
 *   thread, và việc giữ khóa trong worker giảm bề mặt rò rỉ khóa.
 * - Vì worker xử lý message tuần tự (xem engine-worker.ts), cùng một handle
 *   luôn được thao tác đúng thứ tự.
 *
 * Các nhóm chức năng: PAKE (pakeInit/pakeUpdate/pakeRelease), dẫn xuất khóa
 * (deriveKey/derivePeerKeys/confirmPeerKey), mã hóa một lần (encrypt/decrypt),
 * nén (compress/decompress), chunk cipher (cipherInit/cipherRelease/encodeChunk/
 * decodeChunk), băm XXH64 (hashInit/hashUpdate/hashFinal/hashRelease).
 */

import { Pake } from "./pake";
import { XXH64 } from "./xxh64";
import { compress, decompress } from "./compression";
import {
  deriveKey,
  derivePeerKeys,
  confirmPeerKey,
  encryptAEAD,
  decryptAEAD,
  importCipher,
} from "./key";

// One instance belongs to one worker. Context handles never escape that owner.
export class ProtocolOperations {
  // Bộ đếm handle dùng chung cho mọi loại ngữ cảnh (PAKE, cipher, hash) —
  // đơn giản và đảm bảo handle không trùng giữa các bảng.
  private next = 1;
  // Các bảng ngữ cảnh đang sống, khóa là handle.
  private pakes = new Map<number, Pake>();
  private ciphers = new Map<number, CryptoKey>();
  private hashes = new Map<number, XXH64>();

  /**
   * pakeInit — Tạo phiên PAKE không ràng buộc danh tính (dùng cho relay hoặc
   * trường hợp tương thích cũ). Trả { handle, bytes } qua `start`.
   */
  pakeInit(password: Uint8Array, role: 0 | 1, curve: string) {
    return this.start(new Pake(password, role, curve));
  }

  /**
   * pakeInitWithIdentities — Tạo phiên PAKE có ràng buộc identity (purpose +
   * room) cho giao tiếp peer-to-peer/SSH (transcript gắn danh tính hai phía).
   */
  pakeInitWithIdentities(
    password: Uint8Array,
    role: 0 | 1,
    curve: string,
    purpose: string,
    room: string,
  ) {
    return this.start(new Pake(password, role, curve, purpose, room));
  }

  /**
   * start — Cấp handle mới, lưu đối tượng Pake vào bảng `pakes`, trả về
   * { handle, bytes } với bytes là thông điệp PAKE đầu tiên (Pake.bytes()).
   */
  private start(pake: Pake) {
    const handle = this.next++;
    this.pakes.set(handle, pake);
    return { handle, bytes: pake.bytes() };
  }

  /**
   * pakeUpdate — Xử lý thông điệp PAKE của đối phương cho handle đã cho.
   *
   * Các bước:
   * 1. Tra Pake theo handle (ném nếu không tồn tại).
   * 2. Xóa handle khỏi bảng ngay (PAKE chỉ dùng một lần: init + update).
   * 3. Gọi pake.update(bytes) → { bytes, key }.
   * 4. `finally`: luôn pake.release() để xóa mật khẩu/bí mật khỏi bộ nhớ
   *    (zero-fill) kể cả khi update lỗi (ví dụ điểm không hợp lệ).
   */
  async pakeUpdate(handle: number, bytes: Uint8Array) {
    const pake = this.get(this.pakes, handle);
    this.pakes.delete(handle);
    try {
      return await pake.update(bytes);
    } finally {
      pake.release();
    }
  }

  /**
   * pakeRelease — Giải phóng phiên PAKE còn treo theo handle (ví dụ khi bị hủy
   * trước khi pakeUpdate); gọi release() để zero hóa bí mật rồi xóa handle.
   */
  pakeRelease(handle: number) {
    this.pakes.get(handle)?.release();
    this.pakes.delete(handle);
  }

  // Các hàm dẫn xuất/kiểm tra khóa thuần (chạy trực tiếp không cần bảng handle).
  deriveKey = deriveKey;
  derivePeerKeys = derivePeerKeys;
  confirmPeerKey = confirmPeerKey;

  /**
   * encrypt — Mã hóa AES-GCM một lần với khóa thô: import khóa rồi encryptAEAD
   * (sinh IV ngẫu nhiên 12 byte, trả IV||ciphertext||tag).
   */
  async encrypt(bytes: Uint8Array, key: Uint8Array) {
    return encryptAEAD(bytes, await importCipher(key));
  }

  /** decrypt — Giải mã AES-GCM một lần với khóa thô. */
  async decrypt(bytes: Uint8Array, key: Uint8Array) {
    return decryptAEAD(bytes, await importCipher(key));
  }

  // Nén/giải nén deflate-raw (hàm thuần từ compression.ts).
  compress = compress;
  decompress = decompress;

  /**
   * cipherInit — Import khóa AES-GCM một lần và giữ CryptoKey trong worker,
   * trả handle để tái sử dụng cho nhiều chunk (tối ưu cho truyền tệp lớn).
   */
  async cipherInit(key: Uint8Array) {
    const cipher = await importCipher(key);
    const handle = this.next++;
    this.ciphers.set(handle, cipher);
    return handle;
  }

  /** cipherRelease — Bỏ CryptoKey khỏi bảng cipher theo handle. */
  cipherRelease(handle: number) {
    this.ciphers.delete(handle);
  }

  /**
   * encodeChunk — Chuẩn bị một chunk tệp để gửi:
   * 1. Tra CryptoKey theo handle cipher.
   * 2. Nếu `compressed` ⇒ nén deflate-raw trước (nén trên plaintext).
   * 3. Mã hóa AES-GCM (IV ngẫu nhiên) ⇒ IV||ciphertext||tag.
   */
  async encodeChunk(handle: number, bytes: Uint8Array, compressed: boolean) {
    const cipher = this.get(this.ciphers, handle);
    return encryptAEAD(compressed ? await compress(bytes) : bytes, cipher);
  }

  /**
   * decodeChunk — Xử lý một chunk tệp nhận được:
   * 1. Giải mã AES-GCM (xác thực tag trước).
   * 2. Nếu `compressed` ⇒ giải nén với giới hạn đầu ra `limit`.
   * 3. Nếu không nén ⇒ vẫn kiểm tra `limit` hợp lệ (số nguyên không âm) và
   *    plain.length <= limit; vượt quá ném "Chunk exceeds output limit".
   * Trả plaintext của chunk.
   */
  async decodeChunk(
    handle: number,
    bytes: Uint8Array,
    compressed: boolean,
    limit: number,
  ) {
    const plain = await decryptAEAD(bytes, this.get(this.ciphers, handle));
    if (compressed) return decompress(plain, limit);
    if (!Number.isSafeInteger(limit) || limit < 0 || plain.length > limit)
      throw new Error("Chunk exceeds output limit");
    return plain;
  }

  /** hashInit — Cấp handle mới cho bộ băm XXH64 (seed 0). */
  hashInit() {
    const handle = this.next++;
    this.hashes.set(handle, new XXH64());
    return handle;
  }

  /** hashUpdate — Nạp thêm byte vào bộ băm XXH64 theo handle. */
  hashUpdate(handle: number, bytes: Uint8Array) {
    this.get(this.hashes, handle).update(bytes);
  }

  /** hashFinal — Lấy digest 8 byte big-endian rồi xóa handle khỏi bảng. */
  hashFinal(handle: number) {
    const hash = this.get(this.hashes, handle);
    this.hashes.delete(handle);
    return hash.digest();
  }

  /** hashRelease — Bỏ ngữ cảnh băm theo handle mà không lấy digest. */
  hashRelease(handle: number) {
    this.hashes.delete(handle);
  }

  /**
   * get — Tra ngữ cảnh theo handle trong bảng tương ứng; ném lỗi
   * "Unknown protocol context" nếu handle không tồn tại/đã bị release.
   */
  private get<T>(map: Map<number, T>, handle: number) {
    const value = map.get(handle);
    if (!value) throw new Error("Unknown protocol context");
    return value;
  }
}
