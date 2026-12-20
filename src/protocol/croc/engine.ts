/**
 * engine.ts — Cầu nối main thread ↔ protocol worker cho CrocProtocolEngine.
 *
 * Vai trò:
 * - Quản lý một Web Worker chạy engine-worker.ts (khởi tạo lười — chỉ tạo khi
 *   có lời gọi đầu tiên để tránh tốn tài nguyên khi chưa truyền dữ liệu).
 * - Gửi yêu cầu { id, method, args } kèm danh sách Transferable, theo dõi các
 *   promise đang chờ trong Map `pending` theo id, và phân giải kết quả khi
 *   worker trả về { id, result } hoặc { id, error }.
 * - Cung cấp API tiện dụng bọc các thao tác: PAKE (pakeInit, pakeUpdate, ...),
 *   dẫn xuất khóa (deriveKey/derivePeerKeys), mã hóa AES-GCM (encrypt/decrypt,
 *   cipherInit/cipherRelease, encodeChunk/decodeChunk), nén (compress/decompress),
 *   băm XXH64 (hashInit/hashUpdate/hashFinal/hashRelease), và các hàm thuần
 *   chạy ngay trên main thread (codeComponents, sshCodeComponents, relayIndex).
 *
 * Xử lý lỗi nghiêm trọng (fatal): nếu worker crash, gửi messageerror, trả id=0
 * kèm lỗi, hoặc bị close() ⇒ `fail()` đánh dấu engine đã chết (`closed`),
 * terminate worker, reject mọi promise đang chờ; mọi lời gọi tiếp theo bị từ
 * chối ngay. `protocolEngine()` tạo instance mới khi instance dùng chung đã chết.
 *
 * Hủy (AbortSignal): với thao tác tạo ngữ cảnh (PAKE/hash), nếu signal abort
 * sau khi worker đã tạo xong handle, `ownContext` sẽ tự gọi release để giải
 * phóng ngữ cảnh trong worker (tránh rò rỉ bộ nhớ/khóa).
 */

import type { PakeStart, PakeFinish, PeerKeys } from "./engine-types";
import { codeComponents, sshCodeComponents, relayIndex } from "./codephrase";
export type {
  PakeStart,
  PakeFinish,
  PeerKeys,
  CodeComponents,
  SSHCodeComponents,
} from "./engine-types";

// Cặp callback của một promise đang chờ worker trả kết quả, lưu theo id yêu cầu.
type Pending = {
  resolve(value: unknown): void;
  reject(reason: Error): void;
};

/**
 * CrocProtocolEngine — Bộ điều phối thao tác giao thức croc qua Web Worker.
 * Có thể dùng worker mặc định (engine-worker.ts) hoặc truyền worker sẵn có
 * vào constructor (dùng cho test/worker tùy biến).
 */
export class CrocProtocolEngine {
  private worker?: Worker;
  private nextID = 1;
  private pending = new Map<number, Pending>();
  private fatalError: Error | undefined;

  constructor(worker?: Worker) {
    if (worker) this.attach(worker);
  }

  /**
   * attach — Gắn listener cho worker và thiết lập xử lý sự kiện:
   * - "message": { id, result, error } — id === 0 là lỗi fatal; còn lại tra
   *   `pending` theo id, xóa khỏi map rồi resolve/reject tương ứng.
   * - "messageerror": dữ liệu không deserialize được ⇒ fatal.
   * - "error": worker crash ⇒ fatal.
   */
  private attach(worker: Worker) {
    this.worker = worker;
    this.worker.addEventListener("message", (event: MessageEvent) => {
      const { id, result, error } = event.data as {
        id: number;
        result?: unknown;
        error?: string;
      };
      // id === 0: tín hiệu lỗi nghiêm trọng của worker (không gắn với yêu cầu nào).
      if (id === 0) {
        this.fail(new Error(error ?? "Protocol worker failed"));
        return;
      }
      // Không tìm thấy yêu cầu (ví dụ đến sau khi đã fail/close) ⇒ bỏ qua.
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (error !== undefined)
        pending.reject(new Error(error || "Protocol operation failed"));
      else pending.resolve(result);
    });
    this.worker.addEventListener("messageerror", () =>
      this.fail(new Error("Protocol worker message failed")),
    );
    this.worker.addEventListener("error", (event) => {
      this.fail(new Error(event.message || "Protocol worker crashed"));
    });
  }

  /**
   * startWorker — Trả về worker hiện có; nếu chưa có thì tạo mới từ
   * engine-worker.ts dạng ES module, đặt tên "croc-protocol" và attach.
   */
  private startWorker() {
    if (!this.worker)
      this.attach(
        new Worker(new URL("./engine-worker.ts", import.meta.url), {
          type: "module",
          name: "croc-protocol",
        }),
      );
    return this.worker!;
  }

  /** closed — true nếu engine đã gặp lỗi fatal hoặc đã bị đóng. */
  get closed() {
    return this.fatalError !== undefined;
  }

  /** close — Đóng engine: chuyển sang trạng thái fatal và reject mọi thao tác chờ. */
  close() {
    this.fail(new Error("Protocol worker closed"));
  }

  /**
   * fail — Đánh dấu lỗi fatal:
   * 1. Lưu `fatalError` (chỉ lần đầu có hiệu lực vì closed kiểm tra cờ này).
   * 2. terminate worker để dừng mọi xử lý/giải phóng ngữ cảnh trong worker.
   * 3. Reject mọi promise đang chờ và xóa Map `pending`.
   */
  private fail(reason: unknown) {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    this.fatalError = error;
    this.worker?.terminate();
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  /**
   * call — Gửi một yêu cầu method tới worker và trả Promise kết quả.
   *
   * Các bước:
   * 1. Nếu engine fatal ⇒ reject ngay với lỗi đã lưu.
   * 2. Cấp id tăng dần; tạo promise và lưu resolve/reject vào `pending[id]`.
   * 3. Gọi startWorker().postMessage({ id, method, args }, transfer).
   * 4. Nếu postMessage ném lỗi (ví dụ buffer đã detach) ⇒ xóa pending và reject.
   */
  private call<T>(
    method: string,
    args: unknown[] = [],
    transfer: Transferable[] = [],
  ) {
    if (this.fatalError) return Promise.reject(this.fatalError);
    const id = this.nextID++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      try {
        this.startWorker().postMessage({ id, method, args }, transfer);
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  /**
   * ownContext — Bọc một thao tác tạo ngữ cảnh (PAKE/hash) có handle để xử lý
   * AbortSignal đúng cách:
   * - Không có signal ⇒ trả nguyên promise.
   * - Có signal: nếu abort ⇒ promise reject DOMException("Transfer cancelled",
   *   "AbortError") ngay (không chờ worker). Nếu thao tác vẫn hoàn tất sau khi
   *   đã abort ⇒ gọi `release(value)` để giải phóng handle trong worker (nuốt lỗi
   *   release để tránh unhandled rejection). Listener abort được gỡ khi xong.
   */
  private ownContext<T>(
    operation: Promise<T>,
    release: (value: T) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!signal) return operation;
    return new Promise((resolve, reject) => {
      const abort = () =>
        reject(new DOMException("Transfer cancelled", "AbortError"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      void operation
        .then((value) => {
          if (signal.aborted) void release(value).catch(() => undefined);
          else resolve(value);
        }, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }

  /**
   * pakeInit — Khởi tạo PAKE với mật khẩu thô, vai trò (0 = initiator/A,
   * 1 = responder/B) và đường cong (p256/p384/p521/siec/ed25519).
   * Trả { handle, bytes } — bytes là thông điệp PAKE đầu tiên gửi đối phương.
   * Hủy signal sẽ release handle nếu đã tạo.
   */
  pakeInit(
    password: Uint8Array,
    role: 0 | 1,
    curve: string,
    signal?: AbortSignal,
  ) {
    return this.ownContext(
      this.call<PakeStart>("pakeInit", [password, role, curve]),
      (value) => this.pakeRelease(value.handle),
      signal,
    );
  }

  /**
   * pakeInitWithIdentities — PAKE có ràng buộc danh tính (identity-bound):
   * thêm purpose ("peer-transfer" | "local-ip-probe" | "peer-ssh") và room để
   * đưa vào transcript, chống tấn công phát lại/chuyển ngữ cảnh giữa các phiên
   * hoặc giữa các mục đích sử dụng khác nhau.
   */
  pakeInitWithIdentities(
    password: Uint8Array,
    role: 0 | 1,
    curve: string,
    purpose: string,
    room: string,
    signal?: AbortSignal,
  ) {
    return this.ownContext(
      this.call<PakeStart>("pakeInitWithIdentities", [
        password,
        role,
        curve,
        purpose,
        room,
      ]),
      (value) => this.pakeRelease(value.handle),
      signal,
    );
  }

  /** pakeUpdate — Nạp thông điệp PAKE của đối phương, trả { bytes, key } (PakeFinish).
   * Worker sẽ tự xóa handle và release ngữ cảnh PAKE sau bước này. */
  pakeUpdate(handle: number, peerBytes: Uint8Array) {
    return this.call<PakeFinish>("pakeUpdate", [handle, peerBytes]);
  }

  /** deriveKey — PBKDF2-SHA256 (100 vòng, 256 bit) trên passphrase + salt.
   * Dùng cho: mật khẩu relay (salt 8 byte) hoặc dẫn xuất khóa phụ. */
  deriveKey(passphrase: Uint8Array, salt: Uint8Array) {
    return this.call<Uint8Array>("deriveKey", [passphrase, salt]);
  }

  /** derivePeerKeys — HKDF-SHA256 (96 byte = 3 block) từ sharedKey PAKE với
   * transcript gồm purpose/room/curve/identities/initiator/responder/salt.
   * Trả { key (32B), confirmationA (32B), confirmationB (32B) }. */
  derivePeerKeys(
    sharedKey: Uint8Array,
    salt: Uint8Array,
    purpose: string,
    room: string,
    curve: string,
    initiator: Uint8Array,
    responder: Uint8Array,
  ) {
    return this.call<PeerKeys>("derivePeerKeys", [
      sharedKey,
      salt,
      purpose,
      room,
      curve,
      initiator,
      responder,
    ]);
  }

  /** confirmPeerKey — So sánh confirmation nhận được với giá trị mong đợi
   * (hằng thời gian, đúng 32 byte) để xác nhận đối phương biết khóa phiên. */
  confirmPeerKey(expected: Uint8Array, received: Uint8Array) {
    return this.call<boolean>("confirmPeerKey", [expected, received]);
  }

  /** encrypt — Mã hóa AES-256-GCM một lần với key thô (IV ngẫu nhiên 12 byte
   * được ghép trước ciphertext+tag). Dùng cho thông điệp điều khiển. */
  encrypt(plaintext: Uint8Array, key: Uint8Array) {
    return this.call<Uint8Array>("encrypt", [plaintext, key]);
  }

  /** decrypt — Giải mã AES-256-GCM một lần với key thô (tách IV 12 byte đầu). */
  decrypt(ciphertext: Uint8Array, key: Uint8Array) {
    return this.call<Uint8Array>("decrypt", [ciphertext, key]);
  }

  /** compress — Nén deflate-raw trong worker. */
  compress(input: Uint8Array) {
    return this.call<Uint8Array>("compress", [input]);
  }

  /** decompress — Giải nén deflate-raw trong worker, giới hạn đầu ra maxOutputSize. */
  decompress(input: Uint8Array, maxOutputSize: number) {
    return this.call<Uint8Array>("decompress", [input, maxOutputSize]);
  }

  /** cipherInit — Import key thô thành CryptoKey AES-GCM trong worker và trả
   * handle để tái sử dụng cho nhiều chunk (tránh import lại mỗi chunk). */
  cipherInit(key: Uint8Array) {
    return this.call<number>("cipherInit", [key]);
  }

  /** cipherRelease — Xóa handle cipher khỏi bảng trong worker. */
  cipherRelease(handle: number) {
    return this.call<void>("cipherRelease", [handle]);
  }

  /**
   * encodeChunk — Nén (tùy chọn) rồi mã hóa AES-GCM một chunk dữ liệu tệp bằng
   * cipher handle. Sao chép `input.slice()` trước khi transfer để không detach
   * buffer mà caller còn giữ view; copy được chuyển giao zero-copy sang worker.
   */
  encodeChunk(handle: number, input: Uint8Array, compressed: boolean) {
    const owned = input.slice();
    return this.call<Uint8Array>(
      "encodeChunk",
      [handle, owned, compressed],
      [owned.buffer],
    );
  }

  /**
   * decodeChunk — Giải mã AES-GCM rồi giải nén (nếu compressed) một chunk nhận
   * được, kiểm tra kích thước đầu ra <= maxOutputSize.
   * Tương tự encodeChunk, luôn transfer bản sao riêng để caller giữ nguyên buffer.
   */
  decodeChunk(
    handle: number,
    input: Uint8Array,
    compressed: boolean,
    maxOutputSize: number,
  ) {
    // Callers may retain even full-buffer views. Transfer only our own copy.
    const owned = input.slice();
    return this.call<Uint8Array>(
      "decodeChunk",
      [handle, owned, compressed, maxOutputSize],
      [owned.buffer],
    );
  }

  /** hashInit — Tạo ngữ cảnh XXH64 trong worker, trả handle.
   * Nếu signal abort sau khi handle được tạo sẽ tự hashRelease. */
  hashInit(signal?: AbortSignal) {
    return this.ownContext(
      this.call<number>("hashInit"),
      (handle) => this.hashRelease(handle),
      signal,
    );
  }

  /** hashUpdate — Nạp thêm một chunk (bản sao) vào ngữ cảnh XXH64. */
  hashUpdate(handle: number, input: Uint8Array) {
    const owned = input.slice();
    return this.call<void>("hashUpdate", [handle, owned], [owned.buffer]);
  }

  /** hashFinal — Kết thúc băm, trả digest 8 byte big-endian (và xóa handle). */
  hashFinal(handle: number) {
    return this.call<Uint8Array>("hashFinal", [handle]);
  }

  // Các hàm thuần chạy trực tiếp trên main thread (không cần worker):
  // suy ra room/passphrase từ codephrase, bản SSH, và chọn relay theo hash.
  codeComponents = codeComponents;

  sshCodeComponents = sshCodeComponents;

  relayIndex = relayIndex;

  /** pakeRelease — Giải phóng ngữ cảnh PAKE theo handle (xóa khóa khỏi bộ nhớ). */
  pakeRelease(handle: number) {
    return this.call<void>("pakeRelease", [handle]);
  }
  /** hashRelease — Bỏ ngữ cảnh XXH64 theo handle mà không lấy digest. */
  hashRelease(handle: number) {
    return this.call<void>("hashRelease", [handle]);
  }
}

// Instance engine dùng chung cho toàn ứng dụng; tạo lười ở lần gọi đầu tiên.
let shared: CrocProtocolEngine | undefined;

/**
 * protocolEngine — Trả về engine dùng chung; nếu chưa có hoặc engine cũ đã
 * chết (closed do lỗi fatal/close) thì tạo instance mới để tự phục hồi.
 */
export function protocolEngine() {
  if (!shared || shared.closed) shared = new CrocProtocolEngine();
  return shared;
}
