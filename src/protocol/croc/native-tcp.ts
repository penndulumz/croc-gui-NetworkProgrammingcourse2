// =============================================================================
// src/protocol/croc/native-tcp.ts — Adapter TCP native cho APK Android
// =============================================================================
// Trên web, Croc nói chuyện với relay qua WebSocket của Bridge Server. Trong APK
// Capacitor không có Bridge Server, nên module này bọc cầu TCP native Java
// (`window.CrocDirectTcp`) thành một đối tượng có hình dạng như WebSocket để
// CrocSocket/stream framing phía trên không phải thay đổi.
// Luồng dữ liệu:
//   JS gọi socket.send(bytes) -> Base64 -> CrocDirectTcp.send(id, b64)
//   Java đọc TCP -> sự kiện "data"(b64) -> emit -> window.__crocDirectTcpEvent
//   -> NativeTcpWebSocket.handleNativeEvent -> MessageEvent(arraybuffer)
// Bảo mật: phía JS cũng giới hạn host thuộc 4 relay getcroc.com và cổng 9009..9017
// (phòng thủ nhiều lớp, trùng với allowlist cứng trong Java).
// =============================================================================

import type { AndroidNativeBridge } from "../../lib/android-native-bridge";

/** Tập hostname relay công cộng Croc mà chế độ TCP trực tiếp cho phép. */
const PUBLIC_CROC_HOSTS = new Set([
  "1.getcroc.com",
  "2.getcroc.com",
  "3.getcroc.com",
  "4.getcroc.com",
]);
/** Cổng Croc thấp nhất/nhỏ nhất trong dải cho phép. */
const MIN_CROC_PORT = 9009;
/** Cổng Croc cao nhất trong dải cho phép. */
const MAX_CROC_PORT = 9017;

/** Cấu trúc sự kiện JSON do Java phát về JavaScript. */
interface NativeTcpEvent {
  connectionId: string;
  type: "open" | "data" | "error" | "close";
  data?: string;
  error?: string;
}

// Khai báo thuộc tính toàn cục do bridge native/JS cài đặt trên window.
declare global {
  interface Window {
    CrocDirectTcp?: AndroidNativeBridge;
    __crocDirectTcpEvent?: (eventJson: string) => void;
  }
}

// Bảng ánh xạ connectionId -> đối tượng NativeTcpWebSocket đang sống.
const sockets = new Map<string, NativeTcpWebSocket>();
// Bộ đếm tăng dần để tạo connectionId duy nhất kể cả trong cùng mili giây.
let connectionSequence = 0;

/**
 * Cài đặt (hoặc cài lại) callback `window.__crocDirectTcpEvent` để nhận sự kiện
 * từ Java và định tuyến tới đúng NativeTcpWebSocket theo connectionId.
 * Trả về true nếu cầu native (`window.CrocDirectTcp`) tồn tại.
 * Sự kiện JSON hỏng bị bỏ qua im lặng để không làm sập luồng.
 */
function installNativeEventHandler(): boolean {
  if (typeof window === "undefined" || !window.CrocDirectTcp) return false;
  window.__crocDirectTcpEvent = (eventJson) => {
    let event: NativeTcpEvent;
    try {
      event = JSON.parse(eventJson) as NativeTcpEvent;
    } catch {
      return;
    }
    // Chuyển sự kiện cho socket tương ứng (nếu đã bị xóa/không còn thì bỏ qua).
    sockets.get(event.connectionId)?.handleNativeEvent(event);
  };
  return true;
}

/** True khi đang chạy trong APK có cầu TCP native; đồng thời cài event handler. */
export function hasNativeDirectTcp(): boolean {
  return installNativeEventHandler();
}

/**
 * Phân tích & kiểm tra địa chỉ relay công cộng trước khi mở TCP native.
 * Đầu vào: address dạng "host" hoặc "host:port", portOverride tùy chọn.
 * Thứ tự kiểm tra:
 *   1. Regex host (chữ/số/gạch ngang/chấm) + cổng số tùy chọn; sai -> ném lỗi.
 *   2. Host phải thuộc PUBLIC_CROC_HOSTS; sai -> ném lỗi (chặn relay lạ).
 *   3. Cổng (ưu tiên portOverride > cổng trong address > 9009) phải là số nguyên
 *      trong 9009..9017; sai -> ném lỗi.
 * Trả về { host, port } đã chuẩn hóa (host chữ thường).
 */
function parsePublicRelay(address: string, portOverride?: string): { host: string; port: number } {
  const match = /^([a-z0-9.-]+)(?::(\d+))?$/i.exec(address.trim());
  if (!match) throw new Error("Invalid public Croc Relay address");
  const host = match[1].toLowerCase();
  const port = Number(portOverride ?? match[2] ?? MIN_CROC_PORT);
  if (!PUBLIC_CROC_HOSTS.has(host)) throw new Error("Android direct mode supports the official public Croc Relays");
  if (!Number.isInteger(port) || port < MIN_CROC_PORT || port > MAX_CROC_PORT) {
    throw new Error(`Croc Relay port must be between ${MIN_CROC_PORT} and ${MAX_CROC_PORT}`);
  }
  return { host, port };
}

/**
 * Mã hóa nhị phân sang Base64 theo từng khối 32KB để tránh tràn ngăn xếp khi
 * spread vào String.fromCharCode; chấp nhận cả ArrayBuffer lẫn view (Uint8Array...).
 */
function toBase64(data: ArrayBuffer | ArrayBufferView): string {
  // Chuẩn hóa đầu vào thành Uint8Array phủ đúng vùng byte (tôn trọng byteOffset/length của view).
  const bytes = data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let binary = "";
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + stride, bytes.length)));
  }
  return btoa(binary);
}

/** Giải mã Base64 trả về ArrayBuffer (để phát MessageEvent dạng arraybuffer). */
function fromBase64(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

/** WebSocket-shaped adapter so CrocSocket can keep its stream framing unchanged. */
/*
 * NativeTcpWebSocket — lớp giả lập WebSocket bọc TCP native.
 * Kế thừa EventTarget để phát các sự kiện chuẩn "open", "message", "error", "close".
 * Cung cấp cùng hằng số trạng thái (CONNECTING/OPEN/CLOSING/CLOSED) và các thuộc tính
 * mà CrocSocket mong đợi (readyState, binaryType, bufferedAmount, url...).
 * Phía Java chỉ trả chuỗi Base64 qua sự kiện; lớp này chuyển lại thành ArrayBuffer.
 */
class NativeTcpWebSocket extends EventTarget {
  // Các hằng số trạng thái theo chuẩn WebSocket API.
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  /** Mã kết nối duy nhất gửi kèm mọi lời gọi native và sự kiện trả về. */
  readonly id: string;
  readonly host: string;
  readonly port: number;
  binaryType: BinaryType = "arraybuffer";
  bufferedAmount = 0;
  extensions = "";
  protocol = "";
  url: string;
  readyState = NativeTcpWebSocket.CONNECTING;
  // Cờ đảm bảo sự kiện "close" chỉ phát đúng một lần.
  private closeEmitted = false;

  /** Tạo socket (chưa mở), sinh id duy nhất và đăng ký vào bảng định tuyến sự kiện. */
  constructor(host: string, port: number) {
    super();
    this.host = host;
    this.port = port;
    // Id gồm timestamp + số thứ tự để không trùng giữa các phiên/cùng mili giây.
    this.id = `croc-${Date.now()}-${++connectionSequence}`;
    this.url = `tcp://${host}:${port}`;
    sockets.set(this.id, this);
  }

  /**
   * Bắt đầu kết nối thông qua cầu native.
   * Nếu cầu native thiếu/không cài được handler -> phát lỗi và đóng.
   * Lỗi đồng bộ từ lời gọi Java (ví dụ allowlist) cũng được chuyển thành sự kiện lỗi.
   */
  open(): void {
    const bridge = window.CrocDirectTcp;
    if (!bridge || !installNativeEventHandler()) {
      this.fail("Android direct TCP bridge is unavailable");
      return;
    }
    try {
      bridge.connect(this.id, this.host, this.port);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Gửi dữ liệu qua kết nối TCP native.
   * Chỉ chấp nhận dữ liệu nhị phân (ArrayBuffer/ArrayBufferView) khi socket đang OPEN;
   * chuỗi/Blob bị từ chối vì luồng Croc là nhị phân thuần. Dữ liệu được mã hóa Base64.
   */
  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState !== NativeTcpWebSocket.OPEN) {
      throw new Error("Relay connection is not open");
    }
    if (typeof data === "string" || data instanceof Blob) {
      throw new Error("Croc Relay transport accepts binary data only");
    }
    window.CrocDirectTcp?.send(this.id, toBase64(data as ArrayBuffer | ArrayBufferView));
  }

  /**
   * Đóng chủ động: chuyển trạng thái CLOSING, báo Java đóng kết nối,
   * rồi phát sự kiện close (idempotent nhờ finishClose).
   */
  close(): void {
    if (this.readyState === NativeTcpWebSocket.CLOSED || this.closeEmitted) return;
    this.readyState = NativeTcpWebSocket.CLOSING;
    window.CrocDirectTcp?.close(this.id);
    this.finishClose();
  }

  /**
   * Xử lý sự kiện JSON từ phía Java:
   * - "open" : chỉ hợp lệ khi còn CONNECTING -> chuyển OPEN, phát "open".
   * - "data" : khi đang OPEN và có dữ liệu Base64 -> giải mã, phát MessageEvent(arraybuffer).
   * - "error": phát ErrorEvent với thông điệp lỗi (mặc định nếu thiếu).
   * - còn lại (close): gọi finishClose().
   */
  handleNativeEvent(event: NativeTcpEvent): void {
    if (event.type === "open") {
      if (this.readyState !== NativeTcpWebSocket.CONNECTING) return;
      this.readyState = NativeTcpWebSocket.OPEN;
      this.dispatchEvent(new Event("open"));
      return;
    }
    if (event.type === "data") {
      if (this.readyState === NativeTcpWebSocket.OPEN && event.data) {
        this.dispatchEvent(new MessageEvent("message", { data: fromBase64(event.data) }));
      }
      return;
    }
    if (event.type === "error") {
      this.dispatchEvent(new ErrorEvent("error", { message: event.error ?? "Relay connection failed" }));
      return;
    }
    this.finishClose();
  }

  /** Phát lỗi rồi kết thúc socket (dùng khi cầu native thiếu hoặc connect ném lỗi đồng bộ). */
  private fail(message: string): void {
    this.dispatchEvent(new ErrorEvent("error", { message }));
    this.finishClose();
  }

  /** Đánh dấu CLOSED, gỡ khỏi bảng sockets và phát "close" đúng một lần. */
  private finishClose(): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.readyState = NativeTcpWebSocket.CLOSED;
    sockets.delete(this.id);
    this.dispatchEvent(new CloseEvent("close"));
  }
}

/**
 * Tạo một WebSocket giả (bọc TCP native) tới relay công cộng.
 * Đầu vào: address ("host" hoặc "host:port"), port (chuỗi, ưu tiên hơn cổng trong address).
 * Kiểm tra cầu native + validate allowlist, tạo socket, rồi mở bất đồng bộ qua microtask
 * để caller kịp gắn listener "open"/"message" trước khi sự kiện có thể phát.
 * Trả về đối tượng được ép kiểu WebSocket để tương thích API hiện có.
 */
export function connectNativeRelaySocket(address: string, port: string): WebSocket {
  if (!installNativeEventHandler()) throw new Error("Android direct TCP bridge is unavailable");
  const target = parsePublicRelay(address, port);
  const socket = new NativeTcpWebSocket(target.host, target.port);
  // Mở ở microtask kế tiếp để đảm bảo caller đã gắn event listener.
  queueMicrotask(() => socket.open());
  return socket as unknown as WebSocket;
}

/**
 * Đo RTT tới một relay công cộng bằng chính cơ chế TCP native:
 * mở kết nối, tính thời gian tới sự kiện "open" (ms), có timeout (mặc định 3000ms).
 * Luôn dọn dẹp timer/listener và đóng socket trong khối finally.
 * Ném lỗi nếu timeout, kết nối lỗi, hoặc địa chỉ không qua allowlist.
 */
export async function probeNativeRelay(address: string, timeoutMs = 3_000): Promise<number> {
  const target = parsePublicRelay(address);
  const started = performance.now();
  const socket = connectNativeRelaySocket(target.host, String(target.port));
  let timeout = 0;
  let onOpen: EventListener | undefined;
  let onError: EventListener | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      // Bước 1: hẹn giờ timeout; hết hạn -> reject.
      timeout = window.setTimeout(() => reject(new Error("Relay connection timed out")), timeoutMs);
      // Bước 2: lắng nghe open (thành công) và error (thất bại), mỗi sự kiện chỉ một lần.
      onOpen = () => resolve();
      onError = () => reject(new Error("Could not connect to the public Croc Relay"));
      socket.addEventListener("open", onOpen, { once: true });
      socket.addEventListener("error", onError, { once: true });
    });
    // Bước 3: trả về thời gian kết nối tính bằng ms.
    return performance.now() - started;
  } finally {
    // Bước 4: luôn dọn timer, gỡ listener và đóng socket dù thành công hay lỗi.
    window.clearTimeout(timeout);
    if (onOpen) socket.removeEventListener("open", onOpen);
    if (onError) socket.removeEventListener("error", onError);
    socket.close();
  }
}
