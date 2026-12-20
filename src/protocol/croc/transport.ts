/**
 * transport.ts — CrocSocket: lớp vận chuyển khung/nhị phân cho kết nối relay.
 *
 * Đường kết nối (connect path) trong CrocSocket.connect:
 * 1. Nếu signal đã abort ⇒ reject AbortError ngay.
 * 2. Nếu nền tảng hỗ trợ native direct TCP (`hasNativeDirectTcp()`, tức chạy
 *    trong môi trường desktop/Tauri...) VÀ có `relayAddress` ⇒ mở kết nối TCP
 *    trực tiếp tới relay qua `connectNativeRelaySocket(relayAddress, port)`
 *    (trả về đối tượng tương thích WebSocket).
 * 3. Ngược lại (trình duyệt thường) ⇒ mở WebSocket tới bridge:
 *    `bridgeForPort(bridge, relayIndex, port)` tạo URL ws(s)://.../ws?relay=N&port=P.
 *    Bridge phía máy chủ sẽ nối TCP tới relay tương ứng.
 * 4. Gắn listener open/error/abort (một lần), dọn listener khi có kết quả;
 *    open ⇒ resolve CrocSocket; error/abort ⇒ đóng socket và reject.
 *
 * Ba chế độ (SocketMode):
 * - "framed": mặc định — mọi dữ liệu nhận được đẩy qua FrameDecoder.push(),
 *   trả các payload khung croc; mọi gửi đi qua send() (tự encodeFrame).
 * - "handoff": trạng thái chuyển tiếp khi chuẩn bị chuyển sang luồng SSH thô.
 *   Dữ liệu đến được giải từng khung một bằng pushOne(); các khung 1 byte giá
 *   trị 1 (gói ping relay) bị bỏ qua; khi gặp khung không phải ping:
 *   ⇒ chuyển mode = "raw", khung đó giao như thông điệp framed cuối (deliver),
 *   phần byte dư sau khung (nếu có) giao ngay cho hàng đợi raw (deliverRaw).
 *   Nhờ vậy nếu relay gộp khung điều khiển cuối + SSH banner trong cùng một
 *   lần đọc thì không mất byte SSH nào.
 * - "raw": luồng byte thô (SSH) — chunk nhận được đưa thẳng vào deliverRaw(),
 *   caller đọc bằng receiveRaw(), gửi bằng sendRaw() (KHÔNG bọc khung).
 *
 * Hàng đợi & backpressure:
 * - Thông điệp framed: `messages` (đệm) + `readers` (hàng chờ đọc); receive()/
 *   next() trả lời ngay từ đệm nếu có, ngược lại chờ reader. Mặc định
 *   receive() bỏ qua gói ping 1 byte [1].
 * - Luồng raw: `rawMessages` + `rawReaders`; giới hạn bộ đệm raw tối đa
 *   MAX_RAW_BUFFER = 4 MiB — vượt quá ⇒ fail("SSH relay stream exceeded its
 *   browser buffer") và đóng socket (chống kẻ nghe/relay bơm dữ liệu làm tràn RAM).
 * - Gửi: sendBytes kiểm tra socket OPEN, chờ (poll 10ms) khi `bufferedAmount`
 *   > 4 MiB để tránh dồn bộ đệm WebSocket, kiểm tra lỗi/đóng trong lúc chờ;
 *   gửi dưới dạng ArrayBuffer (bản sao `new Uint8Array(payload).buffer`? thực tế
 *   tạo Uint8Array mới từ payload rồi lấy .buffer — luôn là bản sao độc lập với
 *   view của caller? `new Uint8Array(payload)` copy nội dung payload).
 * - Mọi lỗi (message parse framing sai, close, error, close()) đi qua fail():
 *   lưu lỗi đầu tiên, reject toàn bộ reader đang chờ cả framed/raw và xóa đệm raw.
 */

import { FrameDecoder, encodeFrame } from "./framing";
import { bridgeWsURL } from "../../lib/bridge-origin";
import { connectNativeRelaySocket, hasNativeDirectTcp } from "./native-tcp";

// Cặp callback cho một lần receive/receiveRaw đang chờ dữ liệu.
type Reader = {
  resolve(value: Uint8Array): void;
  reject(reason: Error): void;
};

// Giới hạn bộ đệm dữ liệu raw (SSH) khi chưa có consumer đọc: 4 MiB.
const MAX_RAW_BUFFER = 4 * 1024 * 1024;

// Ba chế độ hoạt động của CrocSocket: khung croc thường, chuyển tiếp sang raw,
// và luồng byte thô hoàn toàn.
type SocketMode = "framed" | "handoff" | "raw";

/**
 * bridgeForPort — Dựng URL WebSocket tới bridge cho (relayIndex, port).
 *
 * Các bước:
 * 1. Lấy base URL: từ tham số `bridge` (nếu rỗng dùng bridgeWsURL("/ws") mặc
 *    định của ứng dụng); origin = window.location.href hoặc "http://localhost/"
 *    khi không có window (worker/SSR). `new URL(bridge, origin)` cho phép
 *    bridge là đường dẫn tương đối.
 * 2. Chuẩn hóa scheme http→ws, https→wss; nếu vẫn không phải ws/wss ⇒ ném lỗi.
 * 3. Kiểm tra relayIndex là số nguyên không âm.
 * 4. Gắn query `?relay=<relayIndex>&port=<port>` — bridge dùng hai tham số này
 *    để nối tới đúng relay và đúng cổng (control/data port 9009–9017).
 * 5. Trả URL chuỗi.
 */
export function bridgeForPort(bridge: string, relayIndex: number, port: string) {
  const origin = typeof window !== "undefined" ? window.location.href : "http://localhost/";
  const base = new URL(bridge || bridgeWsURL("/ws"), origin);
  if (base.protocol === "http:") base.protocol = "ws:";
  if (base.protocol === "https:") base.protocol = "wss:";
  if (base.protocol !== "ws:" && base.protocol !== "wss:") {
    throw new Error("Bridge URL must use ws:// or wss://");
  }
  if (!Number.isSafeInteger(relayIndex) || relayIndex < 0) {
    throw new Error("Relay index must be a non-negative integer");
  }
  base.searchParams.set("relay", String(relayIndex));
  base.searchParams.set("port", port);
  return base.toString();
}

// Bí danh tương thích ngược (tên cũ gatewayForPort) — cùng chức năng bridgeForPort.
export const gatewayForPort = bridgeForPort;

/**
 * CrocSocket — Socket khung/nhị phân cho một kết nối relay duy nhất.
 * Constructor private: chỉ tạo qua CrocSocket.connect().
 */
export class CrocSocket {
  private socket: WebSocket;
  private decoder = new FrameDecoder();
  // Hàng đợi thông điệp framed + reader đang chờ (deliver/next).
  private messages: Uint8Array[] = [];
  private readers: Reader[] = [];
  // Hàng đợi byte raw (SSH) + reader đang chờ (deliverRaw/receiveRaw).
  private rawMessages: Uint8Array[] = [];
  private rawReaders: Reader[] = [];
  private rawBufferedBytes = 0;
  private failure?: Error;
  private mode: SocketMode = "framed";

  /**
   * constructor — Gắn xử lý sự kiện cho WebSocket/tương thích:
   * - binaryType = "arraybuffer" để nhận dữ liệu nhị phân dạng ArrayBuffer.
   * - "message": chuẩn hóa event.data thành Uint8Array rồi xử lý theo mode:
   *   * raw ⇒ deliverRaw(chunk).
   *   * handoff ⇒ vòng pushOne: bỏ qua ping [1] (nếu còn remainder thì tiếp tục
   *     giải khung kế tiếp), khung đầu tiên không phải ping ⇒ chuyển raw, giao
   *     khung đó qua deliver (để tầng SSH nhận thông điệp cuối) và phần dư qua
   *     deliverRaw; nếu khung không có phần dư ⇒ kết thúc.
   *   * framed ⇒ decoder.push(chunk) trả nhiều khung, deliver từng cái.
   *   Lỗi bất kỳ (ví dụ magic sai) ⇒ fail(error) + đóng socket.
   * - "close" ⇒ fail("Relay connection closed"); "error" ⇒ fail("Relay connection failed").
   * - signal abort ⇒ close().
   */
  private constructor(socket: WebSocket, signal?: AbortSignal) {
    this.socket = socket;
    socket.binaryType = "arraybuffer";
    socket.addEventListener("message", (event) => {
      try {
        // Chuẩn hóa dữ liệu nhận: ArrayBuffer hoặc TypedArray/DataView; kiểu khác ⇒ rỗng.
        const chunk =
          event.data instanceof ArrayBuffer
            ? new Uint8Array(event.data)
            : ArrayBuffer.isView(event.data)
              ? new Uint8Array(
                  event.data.buffer,
                  event.data.byteOffset,
                  event.data.byteLength,
                )
              : new Uint8Array();
        // Chế độ raw: giao thẳng từng chunk byte.
        if (this.mode === "raw") {
          this.deliverRaw(chunk);
          return;
        }
        // Chế độ handoff: giải từng khung, bỏ ping, đến khung thật thì chuyển raw.
        if (this.mode === "handoff") {
          let pending: Uint8Array<ArrayBufferLike> = chunk;
          for (;;) {
            const { message, remainder } = this.decoder.pushOne(pending);
            if (!message) return;
            // Khung ping của relay (1 byte = 1): bỏ qua; nếu còn byte dư thì
            // tiếp tục giải khung tiếp theo trong cùng chunk.
            if (message.byteLength === 1 && message[0] === 1) {
              if (!remainder?.byteLength) return;
              pending = remainder;
              continue;
            }
            // Khung điều khiển cuối cùng: chuyển sang raw, giao khung này như
            // thông điệp framed, phần dư (SSH banner...) giao vào hàng đợi raw.
            this.mode = "raw";
            this.deliver(message);
            if (remainder?.byteLength) this.deliverRaw(remainder);
            break;
          }
          return;
        }
        // Chế độ framed thường: giải tất cả khung hoàn chỉnh trong chunk.
        for (const message of this.decoder.push(chunk)) this.deliver(message);
      } catch (error) {
        // Lỗi framing hoặc xử lý: đánh dấu fail và đóng socket.
        this.fail(error instanceof Error ? error : new Error(String(error)));
        this.socket.close();
      }
    });
    socket.addEventListener("close", () => {
      this.fail(new Error("Relay connection closed"));
    });
    socket.addEventListener("error", () => {
      this.fail(new Error("Relay connection failed"));
    });
    signal?.addEventListener("abort", () => this.close(), { once: true });
  }

  /**
   * connect — Mở kết nối và trả Promise<CrocSocket> khi socket ở trạng thái OPEN.
   *
   * Các bước:
   * 1. Nếu signal đã abort ⇒ reject AbortError.
   * 2. Chọn đường kết nối: native direct TCP (nếu hasNativeDirectTcp() &&
   *    relayAddress) qua connectNativeRelaySocket(relayAddress, port), hoặc
   *    WebSocket qua bridgeForPort(bridge, relayIndex, port). Lỗi đồng bộ khi
   *    tạo (URL sai, ...) ⇒ reject.
   * 3. Bọc socket trong CrocSocket (gắn listener message/close/error).
   * 4. Đăng ký open/error/abort một lần:
   *    - open ⇒ cleanup + resolve CrocSocket.
   *    - error ⇒ cleanup + close + reject lỗi bridge.
   *    - abort ⇒ cleanup + close + reject AbortError.
   * 5. cleanup gỡ cả 3 listener (open, error, signal abort).
   */
  static connect(
    bridge: string,
    relayIndex: number,
    port: string,
    signal?: AbortSignal,
    relayAddress?: string,
  ) {
    return new Promise<CrocSocket>((resolve, reject) => {
      // Bước 1: Kiểm tra hủy trước khi mở kết nối.
      if (signal?.aborted) {
        reject(new DOMException("Transfer cancelled", "AbortError"));
        return;
      }
      let socket: WebSocket;
      try {
        // Bước 2: Chọn kết nối native TCP trực tiếp hoặc qua WebSocket bridge.
        socket = hasNativeDirectTcp() && relayAddress
          ? connectNativeRelaySocket(relayAddress, port)
          : new WebSocket(bridgeForPort(bridge, relayIndex, port));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      // Bước 3: Bọc thành CrocSocket.
      const crocSocket = new CrocSocket(socket, signal);
      // Bước 4: Các handler một lần cho quá trình mở kết nối.
      const onOpen = () => {
        cleanup();
        resolve(crocSocket);
      };
      const onError = () => {
        cleanup();
        crocSocket.close();
        reject(new Error("Could not connect to the croc WebSocket bridge"));
      };
      const onAbort = () => {
        cleanup();
        crocSocket.close();
        reject(new DOMException("Transfer cancelled", "AbortError"));
      };
      // Bước 5: Hàm gỡ listener sau khi có kết quả.
      const cleanup = () => {
        socket.removeEventListener("open", onOpen);
        socket.removeEventListener("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };
      socket.addEventListener("open", onOpen, { once: true });
      socket.addEventListener("error", onError, { once: true });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * send — Gửi một thông điệp ở chế độ framed: đóng khung croc (MAGIC + length
   * + payload) rồi gửi. Nếu đang ở mode "raw" ⇒ ném lỗi (không thể quay lại framed).
   */
  async send(payload: Uint8Array) {
    if (this.mode === "raw") {
      throw new Error("Relay connection is in raw-stream mode");
    }
    await this.sendBytes(encodeFrame(payload));
  }

  /**
   * sendRaw — Gửi byte thô (SSH) KHÔNG đóng khung; chỉ hợp lệ ở mode "raw".
   */
  async sendRaw(payload: Uint8Array) {
    if (this.mode !== "raw") {
      throw new Error("Relay connection is not in raw-stream mode");
    }
    await this.sendBytes(payload);
  }

  /**
   * sendBytes — Gửi dữ liệu thô qua WebSocket kèm backpressure.
   *
   * Các bước:
   * 1. Nếu socket không OPEN ⇒ ném failure đã lưu hoặc lỗi "not open".
   * 2. Nếu bufferedAmount > 4 MiB ⇒ chờ 10ms rồi lặp: kiểm tra failure và
   *    readyState OPEN (có thể đóng/lỗi trong lúc chờ) — tránh dồn bộ đệm gửi.
   * 3. Gửi: `this.socket.send(new Uint8Array(payload).buffer)` — copy payload
   *    sang Uint8Array mới (bản sao) rồi lấy ArrayBuffer gửi đi, đảm bảo không
   *    phụ thuộc byteOffset của subarray và không gửi ArrayBuffer có thể bị detach.
   */
  private async sendBytes(payload: Uint8Array) {
    if (this.socket.readyState !== WebSocket.OPEN) {
      throw this.failure ?? new Error("Relay connection is not open");
    }
    // Chờ bộ đệm gửi rút xuống dưới ngưỡng 4 MiB.
    while (this.socket.bufferedAmount > 4 * 1024 * 1024) {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 10));
      if (this.failure) throw this.failure;
      if (this.socket.readyState !== WebSocket.OPEN) {
        throw new Error("Relay connection closed while sending");
      }
    }
    this.socket.send(new Uint8Array(payload).buffer);
  }

  /**
   * receive — Nhận thông điệp framed kế tiếp.
   * Mặc định `skipPings = true`: bỏ qua khung ping của relay (1 byte = 1) và
   * đọc tiếp cho đến khi gặp thông điệp thật.
   */
  async receive(skipPings = true): Promise<Uint8Array> {
    for (;;) {
      const message = await this.next();
      if (skipPings && message.byteLength === 1 && message[0] === 1) continue;
      return message;
    }
  }

  /**
   * prepareRawHandoff — Chuẩn bị chuyển kết nối sang luồng SSH thô.
   *
   * Các bước:
   * 1. Chỉ hợp lệ từ mode "framed" (gọi lần hai ⇒ ném lỗi).
   * 2. Loại bỏ các gói ping (1 byte = 1) còn đọng trong hàng đợi `messages`.
   * 3. Nếu vẫn còn thông điệp điều khiển chưa đọc ⇒ ném lỗi (không được bỏ sót
   *    dữ liệu điều khiển trước khi chuyển sang SSH).
   * 4. Chuyển mode = "handoff" — dữ liệu tới tiếp theo sẽ được giải khung đơn
   *    lẻ cho đến khi gặp khung SSH/cuối cùng rồi tự chuyển raw.
   */
  prepareRawHandoff() {
    if (this.mode !== "framed") {
      throw new Error("Relay raw-stream handoff was already started");
    }
    this.messages = this.messages.filter(
      (message) => !(message.byteLength === 1 && message[0] === 1),
    );
    if (this.messages.length > 0) {
      throw new Error("Relay has unread control messages before SSH handoff");
    }
    this.mode = "handoff";
  }

  /**
   * receiveRaw — Nhận chunk byte thô (SSH) kế tiếp.
   * - Nếu hàng đợi raw có dữ liệu: lấy ra (shift), trừ rawBufferedBytes, resolve ngay.
   * - Nếu đã failure: reject với lỗi đó.
   * - Ngược lại: tạo promise lưu resolve/reject vào rawReaders, chờ deliverRaw/fail.
   */
  receiveRaw(): Promise<Uint8Array> {
    const message = this.rawMessages.shift();
    if (message) {
      this.rawBufferedBytes -= message.byteLength;
      return Promise.resolve(message);
    }
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<Uint8Array>((resolve, reject) => {
      this.rawReaders.push({ resolve, reject });
    });
  }

  /**
   * close — Đóng socket (nếu OPEN/CONNECTING) và chuyển sang trạng thái fail
   * ("Relay connection closed") để giải phóng mọi reader đang chờ.
   */
  close() {
    if (
      this.socket.readyState === WebSocket.OPEN ||
      this.socket.readyState === WebSocket.CONNECTING
    ) {
      this.socket.close();
    }
    this.fail(new Error("Relay connection closed"));
  }

  /**
   * next — Lấy thông điệp framed tiếp theo: ưu tiên hàng đợi `messages`, kế
   * đến reject nếu failure, cuối cùng chờ bằng cách thêm reader vào `readers`.
   */
  private next() {
    if (this.messages.length > 0) return Promise.resolve(this.messages.shift()!);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<Uint8Array>((resolve, reject) => {
      this.readers.push({ resolve, reject });
    });
  }

  /**
   * deliver — Giao một thông điệp framed: nếu có reader đang chờ thì resolve
   * reader đầu tiên (FIFO), ngược lại đẩy vào hàng đợi `messages`.
   */
  private deliver(message: Uint8Array) {
    const reader = this.readers.shift();
    if (reader) reader.resolve(message);
    else this.messages.push(message);
  }

  /**
   * deliverRaw — Giao chunk byte thô (SSH) cho consumer raw.
   * - Có reader đang chờ ⇒ resolve ngay (không đệm).
   * - Không có reader ⇒ kiểm tra giới hạn MAX_RAW_BUFFER (4 MiB): nếu cộng
   *   thêm vượt ngưỡng ⇒ fail("SSH relay stream exceeded its browser buffer")
   *   và đóng socket để ngăn tràn bộ nhớ; ngược lại đệm vào rawMessages và
   *   cộng dồn rawBufferedBytes.
   */
  private deliverRaw(message: Uint8Array) {
    const reader = this.rawReaders.shift();
    if (reader) {
      reader.resolve(message);
      return;
    }
    if (this.rawBufferedBytes + message.byteLength > MAX_RAW_BUFFER) {
      this.fail(new Error("SSH relay stream exceeded its browser buffer"));
      this.socket.close();
      return;
    }
    this.rawMessages.push(message);
    this.rawBufferedBytes += message.byteLength;
  }

  /**
   * fail — Đánh dấu lỗi đầu tiên (idempotent: nếu đã có failure thì bỏ qua):
   * lưu `failure`, reject toàn bộ reader đang chờ (cả framed lẫn raw), xóa sạch
   * hàng đợi raw và đặt lại bộ đếm rawBufferedBytes.
   */
  private fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    for (const reader of this.readers.splice(0)) reader.reject(error);
    for (const reader of this.rawReaders.splice(0)) reader.reject(error);
    this.rawMessages = [];
    this.rawBufferedBytes = 0;
  }
}
