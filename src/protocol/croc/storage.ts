/**
 * ============================================================================
 * storage.ts — Các đích nhận dữ liệu (ReceiveDestination/Sink) & xác minh hash
 * ============================================================================
 * Mục đích:
 *   Tầng lưu trữ phía recipient. Mỗi file nhận về được ghi qua một "sink"
 *   (ReceiveSink) do destination tương ứng tạo ra:
 *
 *   - DirectoryDestination + DirectorySink:
 *       Ghi trực tiếp vào thư mục người dùng chọn qua File System Access API
 *       (FileSystemDirectoryHandle / FileSystemWritableFileStream), hỗ trợ
 *       ghi tại vị trí bất kỳ (writeAt position) phục vụ nhiều data socket
 *       song song và truyền lại (resume) chunk bị thiếu.
 *
 *   - DownloadDestination + DownloadSink:
 *       Gom chunk vào RAM (Map position→bytes), ghép thành Blob khi finalize,
 *       rồi kích hoạt tải xuống (anchor download hoặc Android bridge). Có
 *       trần maxBlobDownloadBytes = 256 MiB để tránh treo tab.
 *
 *   - StreamingDownloadDestination + StreamingDownloadSink:
 *       Tải xuống kiểu STREAMING qua Service Worker + MessageChannel + iframe
 *       ẩn: từng chunk được chuyển ngay cho service worker và bơm ra response
 *       HTTP, không giữ cả file trong RAM. Chỉ hỗ trợ xác minh SHA-256.
 *
 *   - TextDestination + TextSink:
 *       Nhận đúng một payload văn bản <= 1 MiB, kiểm tra đủ/khớp kích thước,
 *       giải mã UTF-8 nghiêm ngặt (fatal) rồi gọi onText.
 *
 *   - verifySink / verifySinkSHA256: tính hash nội dung đã ghi và so với hash
 *     sender khai báo (xxhash cho Croc v11; SHA-256 cho lưu trữ bundle).
 *
 * Quy ước chung mỗi sink:
 *   writeAt(position, bytes) → finalize() → hash() (verifySink) → commit()
 *   hoặc abort() khi lỗi/hủy. commit() chỉ được gọi SAU khi hash khớp, nhằm
 *   tránh công bố file hỏng cho người dùng.
 */

import { bytesEqual, hex } from "./bytes";
import type {
  OfferedFile,
  ReceiveDestination,
  ReceiveSink,
  ReceivePayload,
  TransferOffer,
} from "./types";
import { maxTextTransferBytes } from "./types";
import { protocolEngine } from "./engine";
import { hashSHA256Blob, SHA256Hasher } from "./sha256";
import { saveBlobToAndroidDownloads } from "../../lib/android-native-bridge";

// Khai báo kiểu mở rộng cho các API trình duyệt không có trong lib.dom chuẩn:
declare global {
  interface Navigator {
    // navigator.brave chỉ có trên trình duyệt Brave (dùng để né lỗi streaming).
    brave?: {
      isBrave?: () => Promise<boolean>;
    };
  }

  interface Window {
    // File System Access API: chọn thư mục đích để ghi trực tiếp.
    showDirectoryPicker?: (options?: {
      mode?: "read" | "readwrite";
    }) => Promise<FileSystemDirectoryHandle>;
  }
}

/**
 * Tính hash của một Blob:
 *  - "sha256": dùng hashSHA256Blob (WebCrypto/SHA256Hasher tối ưu).
 *  - "xxhash" (mặc định): stream Blob theo từng khối qua engine WASM
 *    (hashInit → hashUpdate từng khối → hashFinal).
 * Tôn trọng AbortSignal (kiểm tra trước/sau mỗi lần đọc khối).
 * finally luôn hủy reader, nhả lock và giải phóng handle hash để không rò
 * bộ nhớ WASM kể cả khi lỗi/hủy.
 */
async function hashBlob(
  blob: Blob,
  algorithm: "xxhash" | "sha256" = "xxhash",
  signal?: AbortSignal,
) {
  if (algorithm === "sha256") return hashSHA256Blob(blob, signal);
  const engine = protocolEngine();
  const handle = await engine.hashInit(signal);
  const reader = blob.stream().getReader();
  try {
    for (;;) {
      if (signal?.aborted)
        throw new DOMException("Transfer cancelled", "AbortError");
      const { done, value } = await reader.read();
      if (signal?.aborted)
        throw new DOMException("Transfer cancelled", "AbortError");
      if (done) break;
      await engine.hashUpdate(handle, value);
    }
    return await engine.hashFinal(handle);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    await engine.hashRelease(handle).catch(() => undefined);
  }
}

/**
 * Đi theo các phân đoạn thư mục từ `root` để lấy handle thư mục con.
 * `create=true` cho phép tạo thư mục mới; `create=false` trả NotFoundError
 * nếu vắng mặt. Đường dẫn đã được metadata.ts kiểm tra an toàn (không "..",
 * không tuyệt đối) trước khi tới đây.
 */
async function directoryAt(
  root: FileSystemDirectoryHandle,
  segments: string[],
  create: boolean,
) {
  let directory = root;
  for (const segment of segments) {
    directory = await directory.getDirectoryHandle(segment, { create });
  }
  return directory;
}

/** Tách đường dẫn "a/b/c" thành ["a","b","c"], bỏ phân đoạn rỗng. */
function splitPath(path: string) {
  return path.split("/").filter(Boolean);
}

/**
 * Kiểm tra file đích đã tồn tại trong thư mục người dùng chọn hay chưa.
 * Tách tên file cuối, đi qua các thư mục cha với create=false rồi thử
 * getFileHandle. NotFoundError → false; lỗi khác (vd quyền truy cập) → ném.
 */
async function fileExists(root: FileSystemDirectoryHandle, file: OfferedFile) {
  const segments = splitPath(file.path);
  const name = segments.pop()!;
  try {
    const directory = await directoryAt(root, segments, false);
    await directory.getFileHandle(name);
    return true;
  } catch (error) {
    if (error instanceof DOMException && error.name === "NotFoundError")
      return false;
    throw error;
  }
}

/**
 * Sink ghi trực tiếp vào file trong thư mục đã chọn (File System Access API).
 * Mỗi lần writeAt ghi đúng offset(position) — cho phép các data socket song
 * song ghi các chunk khác vị trí mà không cần tuần tự.
 */
class DirectorySink implements ReceiveSink {
  private writable: FileSystemWritableFileStream;
  private closed = false;

  constructor(
    private handle: FileSystemFileHandle,
    writable: FileSystemWritableFileStream,
  ) {
    this.writable = writable;
  }

  /** Ghi chunk tại vị trí position. Không cho ghi sau khi đã đóng. */
  async writeAt(position: number, bytes: Uint8Array) {
    if (this.closed) throw new Error("Destination file is already closed");
    await this.writable.write({
      type: "write",
      position,
      data: bytes.slice(),
    });
  }

  /** Đóng writable stream (flush dữ liệu xuống đĩa). Idempotent. */
  async finalize() {
    if (this.closed) return;
    this.closed = true;
    await this.writable.close();
  }

  /**
   * Tính hash nội dung file đã ghi (đọc lại từ handle) để xác minh.
   * Yêu cầu đã finalize (đóng stream) trước khi băm.
   */
  async hash(algorithm: "xxhash" | "sha256" = "xxhash", signal?: AbortSignal) {
    if (!this.closed)
      throw new Error("Destination must be closed before hashing");
    return hashBlob(await this.handle.getFile(), algorithm, signal);
  }

  /** File đã nằm ngay trong thư mục đích nên commit không cần làm gì. */
  async commit() {}

  /** Hủy ghi: đóng stream ở chế độ abort để không giữ partial file. */
  async abort() {
    if (this.closed) return;
    this.closed = true;
    await this.writable.abort().catch(() => undefined);
  }
}

/**
 * Đích nhận = thư mục người dùng chọn qua showDirectoryPicker.
 * Tạo thư mục con theo nhu cầu (create=true) và mở file mới (ghi đè).
 */
export class DirectoryDestination implements ReceiveDestination {
  constructor(private root: FileSystemDirectoryHandle) {}

  /** Tạo thư mục rỗng (bỏ qua nếu path là "." — thư mục gốc đã có). */
  async createEmptyFolder(path: string) {
    if (path === ".") return;
    await directoryAt(this.root, splitPath(path), true);
  }

  /** Mở/tạo file đích trong thư mục cha tương ứng, trả về DirectorySink. */
  async openFile(file: OfferedFile) {
    const segments = splitPath(file.path);
    const name = segments.pop()!;
    const directory = await directoryAt(this.root, segments, true);
    const handle = await directory.getFileHandle(name, { create: true });
    const writable = await handle.createWritable({ keepExistingData: false });
    return new DirectorySink(handle, writable);
  }
}

/**
 * Sink gom toàn bộ file vào bộ nhớ rồi tải xuống dưới dạng Blob.
 * Dùng cho trình duyệt không hỗ trợ streaming hoặc file nhỏ.
 */
class DownloadSink implements ReceiveSink {
  // Stored chunks own their backing ArrayBuffer (writeAt copies via slice()),
  // which lets finalize() hand them straight to Blob without a second copy.
  /** Bản đồ vị trí byte → chunk (mỗi chunk là bản sao độc lập). */
  private chunks = new Map<number, Uint8Array<ArrayBuffer>>();
  /** Blob hoàn chỉnh sau finalize(). */
  private blob?: Blob;
  /** Đã kích hoạt tải xuống chưa (commit idempotent). */
  private committed = false;

  constructor(
    private name: string,
    private onDownload: (name: string, blob: Blob) => void | Promise<void>,
  ) {}

  /** Lưu bản sao chunk tại vị trí position (cho phép tới không theo thứ tự). */
  async writeAt(position: number, bytes: Uint8Array) {
    this.chunks.set(position, bytes.slice());
  }

  /** Ghép các chunk theo thứ tự vị trí thành Blob và giải phóng Map. */
  async finalize() {
    // Chunks are already private copies (see writeAt); hand them straight to
    // Blob, which copies its parts internally. Wrapping each one in
    // Uint8Array.from() first allocated a redundant second copy of the whole
    // file before the Blob was even built.
    const ordered = [...this.chunks.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, bytes]) => bytes);
    this.blob = new Blob(ordered, { type: "application/octet-stream" });
    this.chunks.clear();
  }

  /** Hash Blob đã ghép (yêu cầu finalize trước). */
  async hash(algorithm: "xxhash" | "sha256" = "xxhash", signal?: AbortSignal) {
    if (!this.blob)
      throw new Error("Destination must be finalized before hashing");
    return hashBlob(this.blob, algorithm, signal);
  }

  /** Kích hoạt tải xuống thực tế (chỉ một lần). */
  async commit() {
    if (!this.blob)
      throw new Error("Destination must be finalized before download");
    if (this.committed) return;
    this.committed = true;
    await this.onDownload(this.name, this.blob);
  }

  /** Xả dữ liệu trong RAM khi hủy. */
  async abort() {
    this.chunks.clear();
    this.blob = undefined;
  }
}

/**
 * Sink nhận một payload văn bản (truyền text).
 * Tương tự DownloadSink nhưng kiểm tra chặt vị trí/kích thước và có tính
 * liên tục khi ghép (không chấp nhận thiếu chunk).
 */
class TextSink implements ReceiveSink {
  private chunks = new Map<number, Uint8Array<ArrayBuffer>>();
  private bytes?: Uint8Array;
  private committed = false;

  constructor(
    private expectedSize: number,
    private onText: (text: string) => void,
  ) {}

  /** Lưu chunk, chặn ghi sau khi finalize và chặn vượt kích thước khai báo. */
  async writeAt(position: number, bytes: Uint8Array) {
    if (this.bytes) throw new Error("Text destination is already finalized");
    if (position < 0 || position + bytes.byteLength > this.expectedSize) {
      throw new Error("Text chunk is outside the advertised payload size");
    }
    this.chunks.set(position, bytes.slice());
  }

  /**
   * Ghép văn bản: sắp xếp theo vị trí, kiểm tra liên tục (không hở) và tổng
   * độ dài khớp expectedSize, rồi sao vào một mảng duy nhất.
   */
  async finalize() {
    if (this.bytes) return;
    const ordered = [...this.chunks.entries()].sort(
      ([left], [right]) => left - right,
    );
    let offset = 0;
    for (const [position, bytes] of ordered) {
      if (position !== offset)
        throw new Error("Text payload has a missing chunk");
      offset += bytes.byteLength;
    }
    if (offset !== this.expectedSize) {
      throw new Error("Text payload does not match its advertised size");
    }
    this.bytes = new Uint8Array(this.expectedSize);
    for (const [position, bytes] of ordered) this.bytes.set(bytes, position);
    this.chunks.clear();
  }

  /** Hash văn bản (hỗ trợ SHA-256 và xxhash), yêu cầu đã finalize. */
  async hash(algorithm: "xxhash" | "sha256" = "xxhash", signal?: AbortSignal) {
    if (!this.bytes)
      throw new Error("Text destination must be finalized before hashing");
    if (algorithm === "sha256") {
      const hasher = new SHA256Hasher(signal);
      try {
        await hasher.update(this.bytes);
        return await hasher.digest();
      } finally {
        hasher.dispose();
      }
    }
    const engine = protocolEngine();
    const handle = await engine.hashInit(signal);
    try {
      if (signal?.aborted)
        throw new DOMException("Transfer cancelled", "AbortError");
      await engine.hashUpdate(handle, this.bytes);
      return await engine.hashFinal(handle);
    } finally {
      await engine.hashRelease(handle).catch(() => undefined);
    }
  }

  /**
   * Giải mã UTF-8 nghiêm ngặt (fatal:true — từ chối byte không hợp lệ thay
   * vì thay thế bằng U+FFFD) và gọi onText một lần.
   */
  async commit() {
    if (!this.bytes)
      throw new Error("Text destination must be finalized before display");
    if (this.committed) return;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(this.bytes);
    } catch {
      throw new Error("The received text is not valid UTF-8");
    }
    this.committed = true;
    this.onText(text);
  }

  /** Xả dữ liệu văn bản. */
  async abort() {
    this.chunks.clear();
    this.bytes = undefined;
  }
}

/**
 * Đích nhận cho truyền văn bản: chỉ cho phép đúng một payload kích thước
 * 1..1 MiB, không có thư mục.
 */
export class TextDestination implements ReceiveDestination {
  private opened = false;

  constructor(private onText: (text: string) => void) {}

  /** Truyền text không hỗ trợ thư mục rỗng. */
  async createEmptyFolder() {
    throw new Error("Text transfers cannot contain folders");
  }

  /** Mở payload duy nhất; chặn mở lần thứ hai hoặc kích thước ngoài biên. */
  async openFile(file: OfferedFile) {
    if (this.opened)
      throw new Error("Text transfers can contain only one payload");
    if (file.size <= 0 || file.size > maxTextTransferBytes) {
      throw new Error("Text payload must be between 1 byte and 1 MiB");
    }
    this.opened = true;
    return new TextSink(file.size, this.onText);
  }
}

// Biến module-level cho Service Worker tải xuống kiểu streaming:
/** Cache promise Service Worker đã đăng ký & đang điều khiển trang. */
let downloadWorker: Promise<ServiceWorker> | undefined;
/** Thời gian chờ tối đa để SW nắm quyền điều khiển trang: 10 giây. */
const downloadWorkerControlTimeoutMs = 10_000;
/** Trần kích thước cho đường tải Blob trong RAM: 256 MiB. */
const maxBlobDownloadBytes = 256 * 1024 * 1024;

/**
 * Chờ trang hiện tại có `navigator.serviceWorker.controller`.
 * Nếu đã có controller → resolve ngay. Nếu chưa → lắng nghe sự kiện
 * `controllerchange`, có kiểm tra lại ngay sau khi đăng ký listener để không
 * lỡ sự kiện xảy ra giữa hai bước; hết 10s thì reject kèm hướng dẫn reload.
 */
function waitForDownloadController() {
  const container = navigator.serviceWorker;
  if (container.controller) return Promise.resolve(container.controller);

  return new Promise<ServiceWorker>((resolve, reject) => {
    let timer: number | undefined;
    const cleanup = () => {
      container.removeEventListener("controllerchange", onControllerChange);
      if (timer !== undefined) window.clearTimeout(timer);
    };
    const onControllerChange = () => {
      const controller = container.controller;
      if (!controller) return;
      cleanup();
      resolve(controller);
    };

    container.addEventListener("controllerchange", onControllerChange);
    // Recheck after subscribing so a controller change between the initial
    // check and listener registration cannot be missed.
    onControllerChange();
    if (container.controller) return;

    timer = window.setTimeout(() => {
      cleanup();
      reject(
        new Error(
          "The streaming download service did not take control of this page. Reload normally and try again.",
        ),
      );
    }, downloadWorkerControlTimeoutMs);
  });
}

/**
 * Đảm bảo Service Worker `croc-download-sw.js` đã đăng ký, active và điều
 * khiển trang. Kết quả được cache trong `downloadWorker`; nếu lỗi (vd SW
 * chưa kịp active) thì xóa cache để lần truyền sau thử lại.
 */
async function streamingWorker() {
  downloadWorker ??= (async () => {
    if (
      !("serviceWorker" in navigator) ||
      typeof MessageChannel === "undefined"
    ) {
      throw new Error("Streaming browser downloads are unavailable");
    }
    await navigator.serviceWorker.register(
      `${import.meta.env.BASE_URL}croc-download-sw.js`,
      { scope: import.meta.env.BASE_URL },
    );
    await navigator.serviceWorker.ready;
    return waitForDownloadController();
  })();
  try {
    return await downloadWorker;
  } catch (error) {
    // A later transfer may succeed after the browser finishes activation.
    downloadWorker = undefined;
    throw error;
  }
}

/**
 * Sink tải xuống streaming qua Service Worker:
 *   - Chunk dữ liệu được chuyển qua MessageChannel (port1 ở trang, port2
 *     chuyển cho SW) ngay khi nhận, SW bơm ra HTTP response cho iframe ẩn
 *     tải xuống → không giữ toàn bộ file trong RAM.
 *   - Hash SHA-256 được tính song song bằng SHA256Hasher (hỗ trợ AbortSignal).
 *   - Mỗi lần gửi message chờ SW phản hồi có timeout 15s để phát hiện SW treo.
 *   - Yêu cầu chunk ghi TUẦN TỰ (position === offset) vì stream chỉ đi một
 *     chiều; đây là lý do DataReceiver với streaming cần đảm bảo thứ tự (hoặc
 *     dùng đường Blob cho chunk không tuần tự).
 */
class StreamingDownloadSink implements ReceiveSink {
  /** Offset byte kế tiếp mong đợi (bắt buộc ghi tuần tự). */
  private offset = 0;
  private closed = false;
  /** Digest SHA-256 của toàn bộ dữ liệu đã ghi. */
  private digest?: Uint8Array;
  /** iframe ẩn kích hoạt tải xuống qua URL /__croc_download__/<id>. */
  private frame?: HTMLIFrameElement;
  /** Lỗi đầu tiên (từ SW hoặc timeout). */
  private failure?: Error;
  /** Yêu cầu gửi đang chờ SW phản hồi (kèm timer timeout). */
  private pending?: {
    resolve(): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  };

  private constructor(
    private port: MessagePort,
    private hasher: SHA256Hasher,
  ) {
    // Lắng nghe phản hồi từ SW: { error } → reject, còn lại → resolve.
    this.port.addEventListener("message", (event) => {
      const pending = this.pending;
      if (!pending) return;
      this.pending = undefined;
      clearTimeout(pending.timer);
      if (event.data?.error) {
        this.failure = new Error(event.data.error);
        pending.reject(this.failure);
      } else pending.resolve();
    });
    this.port.start();
  }

  /**
   * Tạo sink streaming:
   *  1. Lấy Service Worker đang điều khiển trang.
   *  2. Sinh id ngẫu nhiên, tạo MessageChannel + SHA256Hasher + sink.
   *  3. Gửi message `prepare` (id, name, size) kèm transfer port2 sang SW.
   *  4. Tạo iframe ẩn trỏ tới `${BASE_URL}__croc_download__/${id}` để trình
   *     duyệt tải xuống (Content-Disposition do SW đặt tên file).
   *     Ghi chú: dùng iframe thay vì thẻ <a download> vì thẻ download có thể
   *     bỏ qua Service Worker đang điều khiển trang.
   * Nếu bước prepare lỗi: dispose hasher, đóng port và ném lại lỗi.
   */
  static async create(name: string, size: number, signal?: AbortSignal) {
    const worker = await streamingWorker();
    const id = crypto.randomUUID();
    const channel = new MessageChannel();
    const hasher = new SHA256Hasher(signal);
    const sink = new StreamingDownloadSink(channel.port1, hasher);
    try {
      await sink.send(
        { type: "prepare", id, name, size },
        [channel.port2],
        worker,
      );
    } catch (error) {
      hasher.dispose();
      channel.port1.close();
      throw error;
    }

    // A download-attributed anchor can bypass the controlling service worker.
    // Navigate a hidden frame instead; Content-Disposition supplies the name.
    sink.frame = document.createElement("iframe");
    sink.frame.hidden = true;
    sink.frame.src = `${import.meta.env.BASE_URL}__croc_download__/${id}`;
    document.body.append(sink.frame);
    return sink;
  }

  /**
   * Gửi một message tới SW (hoặc tới `target` nếu được cung cấp) và chờ ack
   * qua port. Chặn gửi chồng (pending đang tồn tại) và timeout 15 giây.
   * Nếu đã có failure trước đó thì ném ngay.
   */
  private send(
    message: Record<string, unknown>,
    transfer: Transferable[] = [],
    target?: ServiceWorker,
  ) {
    if (this.failure) throw this.failure;
    if (this.pending)
      throw new Error("Streaming download write is already pending");
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending = undefined;
        this.failure = new Error(
          "The streaming browser download stopped responding",
        );
        reject(this.failure);
      }, 15_000);
      this.pending = { resolve, reject, timer };
      if (target) target.postMessage(message, transfer);
      else this.port.postMessage(message, transfer);
    });
  }

  /**
   * Ghi chunk: bắt buộc position === offset (tuần tự), cập nhật SHA-256, sao
   * một bản Uint8Array độc lập rồi transfer ArrayBuffer đó qua port (zero-copy
   * vì buffer bị detach sau khi transfer), tăng offset.
   */
  async writeAt(position: number, bytes: Uint8Array) {
    if (this.closed) throw new Error("Destination file is already closed");
    if (position !== this.offset) {
      throw new Error("Streaming browser downloads require sequential chunks");
    }
    await this.hasher.update(bytes);
    const copy = Uint8Array.from(bytes);
    await this.send({ type: "chunk", bytes: copy.buffer }, [copy.buffer]);
    this.offset += bytes.byteLength;
  }

  /** Chốt digest SHA-256, báo SW kết thúc stream, đóng port và gỡ iframe. */
  async finalize() {
    if (this.closed) return;
    this.digest = await this.hasher.digest();
    await this.send({ type: "end" });
    this.closed = true;
    this.port.close();
    this.frame?.remove();
  }

  /** Chỉ hỗ trợ xác minh SHA-256 (digest đã tính khi ghi). */
  async hash(algorithm: "xxhash" | "sha256" = "sha256") {
    if (algorithm !== "sha256") {
      throw new Error("Streaming downloads support SHA-256 verification only");
    }
    if (!this.digest)
      throw new Error("Destination must be finalized before hashing");
    return this.digest;
  }

  /** File đã được SW giao cho trình duyệt tải xuống ngay khi stream kết thúc. */
  async commit() {}

  /**
   * Hủy: dispose hasher, reject yêu cầu đang chờ bằng AbortError, báo SW
   * `abort` (không chờ phản hồi vì navigation lỗi có thể không ack), đóng port
   * và gỡ iframe. Dọn dẹp không được che mất lỗi chính.
   */
  async abort() {
    this.hasher.dispose();
    if (this.closed) return;
    this.closed = true;
    if (this.pending) {
      clearTimeout(this.pending.timer);
      this.pending.reject(new DOMException("Transfer cancelled", "AbortError"));
      this.pending = undefined;
    }
    // A failed/cancelled browser navigation may never acknowledge another
    // message. Cleanup must not prevent the transfer error from reaching UI.
    this.port.postMessage({ type: "abort" });
    this.port.close();
    this.frame?.remove();
  }
}

/**
 * Đích nhận streaming: file rỗng dùng DownloadSink (tải file 0 byte), còn
 * lại tạo StreamingDownloadSink với tên file gốc.
 */
export class StreamingDownloadDestination implements ReceiveDestination {
  /** Thư mục rỗng không biểu diễn được bằng tải xuống trình duyệt. */
  async createEmptyFolder() {}

  async openFile(file: OfferedFile, signal?: AbortSignal) {
    if (file.size === 0) return new DownloadDestination().openFile(file);
    return StreamingDownloadSink.create(file.name, file.size, signal);
  }
}

/**
 * Đích nhận dạng tải xuống Blob thường:
 *   - Mỗi file được lưu thành một bản tải xuống riêng.
 *   - Tên trùng trong cùng phiên được đổi thành `name-2.ext`, `name-3.ext`...
 *   - Giãn cách các lần click tải xuống tối thiểu 150ms (Chromium giới hạn
 *     ~10 download/giây) — cần thiết khi bundle tách thành nhiều file nhỏ.
 *   - Trên Android (Capacitor) ưu tiên bridge native; nếu không có dùng thẻ
 *     <a download> với object URL (revoke sau 60s).
 */
export class DownloadDestination implements ReceiveDestination {
  /** Thời điểm kích hoạt download gần nhất (performance.now()). */
  private lastDownloadAt = -Infinity;
  /** Các tên đã dùng trong phiên để tránh trùng tên tải xuống. */
  private usedNames = new Set<string>();

  /** Trình duyệt không tạo được thư mục rỗng qua tải xuống. */
  async createEmptyFolder() {
    // Browser downloads cannot represent an empty folder.
  }

  /** Mở DownloadSink với tên duy nhất; commit sẽ gọi this.download. */
  async openFile(file: OfferedFile, signal?: AbortSignal) {
    return new DownloadSink(this.uniqueName(file.name), (name, blob) =>
      this.download(name, blob, signal),
    );
  }

  /**
   * Sinh tên không trùng trong phiên: nếu `name` chưa dùng thì giữ nguyên;
   * ngược lại chèn hậu tố `-2`, `-3`... trước phần mở rộng (vd "a-2.txt").
   */
  private uniqueName(name: string) {
    if (!this.usedNames.has(name)) {
      this.usedNames.add(name);
      return name;
    }
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    let counter = 2;
    let candidate = `${stem}-${counter}${extension}`;
    while (this.usedNames.has(candidate)) {
      counter += 1;
      candidate = `${stem}-${counter}${extension}`;
    }
    this.usedNames.add(candidate);
    return candidate;
  }

  /**
   * Thực hiện tải xuống một Blob:
   *  1. Đợi đủ 150ms kể từ lần tải trước (tránh bị Chromium chặn hàng loạt).
   *  2. Kiểm tra AbortSignal sau khi đợi.
   *  3. Cập nhật lastDownloadAt.
   *  4. Trên Android: thử saveBlobToAndroidDownloads; nếu thành công thì xong.
   *  5. Ngược lại tạo object URL, thẻ <a download> ẩn, click, gỡ thẻ, hẹn
   *     revoke URL sau 60 giây.
   */
  private async download(name: string, blob: Blob, signal?: AbortSignal) {
    // Chromium drops automatic download bursts after ten files per second.
    // Bundles still save individual files, with a bounded gap between clicks.
    const delay = Math.max(0, 150 - (performance.now() - this.lastDownloadAt));
    if (delay > 0)
      await new Promise<void>((resolve) => window.setTimeout(resolve, delay));
    if (signal?.aborted)
      throw new DOMException("Transfer cancelled", "AbortError");
    this.lastDownloadAt = performance.now();
    if (await saveBlobToAndroidDownloads(name, blob)) return;
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = name;
    anchor.hidden = true;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

/** Có hỗ trợ chọn thư mục đích (File System Access API) không. */
export function supportsDirectoryDestination() {
  return typeof window.showDirectoryPicker === "function";
}

/**
 * Có hỗ trợ tải xuống streaming không: cần Service Worker + MessageChannel
 * và secure context (hoặc localhost/127.0.0.1 — SW chỉ chạy trên secure
 * context, localhost được coi là secure).
 */
export function supportsStreamingDownloadDestination() {
  return (
    "serviceWorker" in navigator &&
    typeof MessageChannel !== "undefined" &&
    (window.isSecureContext ||
      window.location.hostname === "localhost" ||
      window.location.hostname === "127.0.0.1")
  );
}

/** Phát hiện trình duyệt Brave (navigator.brave.isBrave hoặc UA fallback). */
async function isBraveBrowser() {
  const isBrave = navigator.brave?.isBrave;
  if (!isBrave) return navigator.userAgent.includes("Brave");
  try {
    return await isBrave.call(navigator.brave);
  } catch {
    return false;
  }
}

/**
 * Đích tải Blob trong RAM kèm kiểm tra trần: nếu file lớn nhất trong offer
 * vượt maxBlobDownloadBytes (256 MiB) → ném lỗi hướng dẫn dùng croc CLI
 * (tránh treo tab vì giữ cả file trong bộ nhớ).
 */
function blobDownloadDestination(offer: TransferOffer) {
  const largest = offer.files.reduce(
    (maximum, file) => Math.max(maximum, file.size),
    0,
  );
  if (largest > maxBlobDownloadBytes) {
    throw new Error(
      "This browser cannot stream a file this large. Receive it with the croc CLI instead.",
    );
  }
  return new DownloadDestination();
}

/**
 * Chọn đích nhận cho phiên lưu trữ thường (có tương tác người dùng):
 *  - Nếu trình duyệt hỗ trợ showDirectoryPicker → cho chọn thư mục và ghi
 *    trực tiếp (DirectoryDestination).
 *  - Nếu không → DownloadDestination (tải Blob).
 * Với DirectoryDestination, kiểm tra trước xem có file nào trùng tên trong
 * thư mục đích không; nếu có thì hỏi xác nhận ghi đè, người dùng từ chối →
 * ném AbortError ("Destination selection cancelled").
 */
export async function chooseReceiveDestination(offer: TransferOffer) {
  if (!window.showDirectoryPicker) return new DownloadDestination();
  const directory = await window.showDirectoryPicker({ mode: "readwrite" });
  const collisions: string[] = [];
  for (const file of offer.files) {
    if (await fileExists(directory, file)) collisions.push(file.path);
  }
  if (
    collisions.length > 0 &&
    !window.confirm(
      `${collisions.length} file${collisions.length === 1 ? "" : "s"} already exist in that folder. Replace them?`,
    )
  ) {
    throw new DOMException("Destination selection cancelled", "AbortError");
  }
  return new DirectoryDestination(directory);
}

/**
 * Chọn đích nhận thông minh cho chế độ "lưu trữ" (ưu tiên streaming):
 *  1. Có showDirectoryPicker → dùng chọn thư mục như trên.
 *  2. Brave → dùng đường Blob (Brave hiện từ chối download từ response do SW
 *     tạo dù SW đã bắt được request → tránh tải xuống lỗi).
 *  3. Có hỗ trợ streaming → thử khởi động Service Worker; thành công thì
 *     trả về StreamingDownloadDestination.
 *  4. Thất bại/không hỗ trợ → blobDownloadDestination (kiểm tra trần 256 MiB).
 * Ghi chú: quyền "stored claim" chưa được tạo cho tới sau khi destination
 * này được chọn xong.
 */
export async function chooseStoredReceiveDestination(offer: TransferOffer) {
  if (window.showDirectoryPicker) {
    return chooseReceiveDestination(offer);
  }
  // Brave currently rejects downloads backed by a service-worker-generated
  // streaming response even after the worker successfully intercepts them.
  // Use the bounded Blob path instead of producing a failed browser download.
  if (await isBraveBrowser()) return blobDownloadDestination(offer);
  if (supportsStreamingDownloadDestination()) {
    try {
      await streamingWorker();
      return new StreamingDownloadDestination();
    } catch {
      // Small transfers can still use the in-memory download path. The stored
      // claim is not created until after this destination has been selected.
    }
  }
  return blobDownloadDestination(offer);
}

/**
 * Xác minh tính toàn vẹn của file đã nhận bằng xxhash (thuật toán của Croc):
 *  - Tính hash nội dung sink (signal-aware), kiểm tra hủy sau khi băm.
 *  - So sánh hằng-thời-gian (bytesEqual) với hash sender khai báo trong
 *    `fileinfo` / `bundle-offer`.
 *  - Lệch → ném lỗi kèm hex hai phía. Đây là bước bắt buộc TRƯỚC commit().
 */
export async function verifySink(
  sink: ReceivePayload,
  expected: Uint8Array,
  signal?: AbortSignal,
) {
  const actual = await sink.hash("xxhash", signal);
  if (signal?.aborted)
    throw new DOMException("Transfer cancelled", "AbortError");
  if (!bytesEqual(actual, expected)) {
    throw new Error(
      `The sender advertised xxhash ${hex(expected)}, but the received file hashes to ${hex(actual)}`,
    );
  }
}

/**
 * Xác minh SHA-256 cho file đã lưu (dùng ở tầng lưu trữ / đối chiếu ổ đĩa).
 * So sánh bytesEqual(actual, expected); lệch → ném lỗi kèm hex hai phía.
 */
export async function verifySinkSHA256(
  sink: ReceiveSink,
  expected: Uint8Array,
  signal?: AbortSignal,
) {
  const actual = await sink.hash("sha256", signal);
  if (!bytesEqual(actual, expected)) {
    throw new Error(
      `The stored file failed SHA-256 verification (${hex(actual)} != ${hex(expected)})`,
    );
  }
}
