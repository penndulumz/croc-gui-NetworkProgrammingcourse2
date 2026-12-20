/**
 * sha256.ts — Bọc Web Worker băm SHA-256 streaming cho nội dung tệp lớn.
 *
 * Vì sao cần: băm SHA-256 một File lớn phải chạy nền để không block UI và phải
 * streaming (đọc từng chunk Blob) để bộ nhớ không tăng theo kích thước tệp.
 * `SHA256Hasher` quản lý một worker riêng (sha256-worker.ts) với các đặc tính:
 * - Mỗi lời gọi `call` có id tăng dần, timeout 30 giây (worker treo ⇒ dispose
 *   và reject mọi promise đang chờ), lưu trong Map `pending`.
 * - Luôn gửi BẢN SAO `bytes.slice()` và transfer buffer của bản sao ⇒ không
 *   detach/chiếm quyền sở hữu buffer của caller (comment gốc: never transfers
 *   ownership of caller bytes).
 * - Hỗ trợ AbortSignal: abort ⇒ dispose(new DOMException(..., "AbortError")).
 * - Lỗi worker ("error"/"messageerror") hoặc timeout ⇒ dispose toàn bộ: terminate
 *   worker, reject mọi yêu cầu chờ, đánh dấu `failure` (mọi lời gọi sau reject ngay).
 * - `digest()` luôn dispose trong finally (bộ băm một lần dùng).
 *
 * `hashSHA256Blob` nối Blob.stream() → từng chunk → hasher.update → digest,
 * kiểm tra abort trước/sau mỗi lần đọc, dọn reader + hasher trong finally.
 */

// Một yêu cầu đang chờ worker: cặp resolve/reject và timer timeout 30s.
type Pending = {
  resolve(value: Uint8Array): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
};

/** One bounded-memory hash per worker; never transfers ownership of caller bytes. */
export class SHA256Hasher {
  private worker: Worker;
  private pending = new Map<number, Pending>();
  private nextID = 0;
  private failure?: Error;
  // Hàm xử lý abort: dispose hasher với AbortError chuẩn.
  private abort = () =>
    this.dispose(new DOMException("Transfer cancelled", "AbortError"));

  /**
   * constructor — Khởi tạo hasher (và worker nếu chưa truyền vào), gắn các
   * listener:
   * - "message": { id, result, error } — tra pending theo id, xóa + clear timer,
   *   reject nếu có error, ngược lại resolve result.
   * - "error"/"messageerror": worker lỗi/không đọc được phản hồi ⇒ dispose.
   * - signal abort: dispose ngay (và kiểm tra nếu đã abort sẵn từ trước).
   */
  constructor(
    private signal?: AbortSignal,
    worker?: Worker,
  ) {
    this.worker =
      worker ??
      new Worker(new URL("./sha256-worker.ts", import.meta.url), {
        type: "module",
        name: "croc-sha256",
      });
    this.worker.addEventListener("message", (event: MessageEvent) => {
      const { id, result, error } = event.data;
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (error) pending.reject(new Error(error));
      else pending.resolve(result);
    });
    this.worker.addEventListener("error", (event) =>
      this.dispose(new Error(event.message || "SHA-256 worker failed")),
    );
    this.worker.addEventListener("messageerror", () =>
      this.dispose(new Error("SHA-256 worker response could not be read")),
    );
    signal?.addEventListener("abort", this.abort, { once: true });
    if (signal?.aborted) this.abort();
  }

  /**
   * call — Gửi một lệnh (update/digest) tới worker và trả promise kết quả.
   *
   * Các bước:
   * 1. Nếu đã failure ⇒ reject ngay với lỗi đó.
   * 2. Cấp id mới, tạo promise; đặt timer 30s: hết hạn ⇒ dispose với lỗi
   *    "SHA-256 worker timed out".
   * 3. Lưu pending[id]; sao chép `bytes?.slice()` (nếu có) để gửi bản riêng.
   * 4. postMessage kèm transfer [owned.buffer] (zero-copy). Nếu postMessage ném
   *    lỗi ⇒ dispose toàn bộ (worker/buffer lỗi).
   * Lưu ý: promise luôn resolve Uint8Array (với "update" worker trả undefined,
   * JS vẫn resolve undefined — kiểu khai báo rộng).
   */
  private call(method: string, bytes?: Uint8Array) {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextID;
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(
        () => this.dispose(new Error("SHA-256 worker timed out")),
        30_000,
      );
      this.pending.set(id, { resolve, reject, timer });
      const owned = bytes?.slice();
      try {
        this.worker.postMessage(
          { id, method, bytes: owned },
          owned ? [owned.buffer] : [],
        );
      } catch (error) {
        this.dispose(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** update — Nạp thêm một chunk dữ liệu vào bộ băm đang chạy trong worker. */
  async update(bytes: Uint8Array) {
    await this.call("update", bytes);
  }

  /**
   * digest — Kết thúc băm, trả digest 32 byte. `finally` luôn dispose() để
   * terminate worker (bộ băm một lần dùng; không tiếp tục update sau digest).
   */
  async digest() {
    try {
      return await this.call("digest");
    } finally {
      this.dispose();
    }
  }

  /**
   * dispose — Dọn hasher một lần (idempotent nhờ `failure`):
   * 1. Nếu đã disposed ⇒ bỏ qua.
   * 2. Lưu lỗi/nguyên nhân (`failure` mặc định "SHA-256 context closed").
   * 3. Gỡ listener abort khỏi signal; terminate worker.
   * 4. Clear timer + reject mọi yêu cầu đang chờ; xóa Map pending.
   */
  dispose(error = new Error("SHA-256 context closed")) {
    if (this.failure) return;
    this.failure = error;
    this.signal?.removeEventListener("abort", this.abort);
    this.worker.terminate();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/**
 * hashSHA256Blob — Băm toàn bộ nội dung Blob/File bằng SHA-256 streaming qua
 * worker riêng.
 *
 * Các bước:
 * 1. Tạo SHA256Hasher gắn signal và reader từ blob.stream().
 * 2. Khi signal abort ⇒ hủy reader để lần đọc đang chờ kết thúc sớm.
 * 3. Vòng lặp đọc từng chunk:
 *    - Kiểm abort trước khi đọc ⇒ ném AbortError nếu đã hủy.
 *    - Đọc chunk; kiểm abort lần nữa (có thể abort trong lúc chờ đọc).
 *    - Hết dữ liệu ⇒ thoát; ngược lại hasher.update(chunk).
 * 4. Trả hasher.digest() (32 byte).
 * finally: gỡ listener abort, cancel + releaseLock reader, dispose hasher
 * (terminate worker) luôn kể cả khi lỗi/abort.
 */
export async function hashSHA256Blob(blob: Blob, signal?: AbortSignal) {
  const hasher = new SHA256Hasher(signal);
  const reader = blob.stream().getReader();
  // Hàm hủy đọc stream khi signal abort.
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      // Điểm kiểm tra hủy trước khi đọc chunk kế tiếp.
      if (signal?.aborted)
        throw new DOMException("Transfer cancelled", "AbortError");
      const { done, value } = await reader.read();
      // Kiểm tra lại sau khi đọc (abort có thể xảy ra trong lúc chờ).
      if (signal?.aborted)
        throw new DOMException("Transfer cancelled", "AbortError");
      if (done) break;
      await hasher.update(value);
    }
    return await hasher.digest();
  } finally {
    // Dọn mọi tài nguyên: listener, reader và worker.
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    hasher.dispose();
  }
}
