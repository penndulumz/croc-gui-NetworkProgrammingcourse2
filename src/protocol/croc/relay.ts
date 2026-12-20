/**
 * relay.ts — Kết nối và giao tiếp với Croc Relay (máy chủ trung chuyển).
 *
 * Tổng quan luồng "admission" với relay (tương thích croc CLI):
 * 1. Mở CrocSocket tới relay/port (control port mặc định 9009 — xem
 *    transport.ts: trình duyệt đi qua WebSocket bridge chỉ định port qua query,
 *    hoặc trực tiếp TCP native nếu khả dụng).
 * 2. Bắt tay PAKE với relay dùng KHÓA YẾU CỐ ĐỊNH WEAK_RELAY_KEY = [1,2,3]
 *    (curve "siec", vai trò 0/initiator) — bước này chỉ để relay nhận diện client
 *    là croc và thiết lập kênh mã hóa tạm; nó KHÔNG phải lớp bảo mật chính.
 *    Gửi pake.bytes, nhận bản tin relay, pakeUpdate ⇒ shared key.
 * 3. Sinh salt ngẫu nhiên 8 byte; key = PBKDF2-SHA256(sharedKey, salt, 100 vòng).
 *    Gửi salt (dạng khung), rồi gửi mật khẩu relay thật (settings.relayPassword)
 *    đã mã hóa AES-GCM bằng key này.
 * 4. Relay trả về chuỗi giải mã dạng "banner|||externalIP":
 *    - banner: thông báo chào/tên relay (để hiển thị/kiểm tra).
 *    - externalIP: IP công cộng mà relay thấy của client (dùng cho direct TCP
 *      và thông báo cho peer qua "externalip").
 *    Nếu không có "|||" ⇒ relay từ chối kết nối.
 * 5. Gửi tên phòng `room` (mã hóa AES-GCM cùng key); relay trả xác nhận, phải
 *    đúng "ok" mới coi như phòng đã mở (nếu không, ví dụ "room full" ⇒ lỗi).
 * 6. Trả { socket, banner, externalIP }.
 *
 * Lưu ý: Sau khi connectRelay thành công, socket vẫn dùng "key" nội bộ của
 * relay cho vài lệnh? — Không: ở đây chỉ dùng key PBKDF2 để trao đổi với relay
 * (mật khẩu + room); các thông điệp điều khiển giữa hai peer dùng khóa phiên
 * PAKE riêng (pake.ts/key.ts) truyền qua relay.
 */

import { checkProtocolCapabilities } from "./compression";
import { decodeMessage, encodeMessage } from "./codec";
import {
  bytesEqual,
  errorMessage,
  randomBytes,
  textDecoder,
  textEncoder,
} from "./bytes";
import { CrocSocket } from "./transport";
import type { CrocMessage, TransferSettings } from "./types";
import { protocolEngine } from "./engine";
import { hasNativeDirectTcp } from "./native-tcp";

// Cổng điều khiển mặc định của croc relay (croc dùng dải 9009..9017 cho
// control + data ports; 9009 là control port mặc định).
const CONTROL_PORT = "9009";
// Gói tin "ping"/"pong" dạng khung để đo độ trễ relay (cùng định dạng croc CLI).
const RELAY_PING = textEncoder.encode("ping");
const RELAY_PONG = textEncoder.encode("pong");
// Khóa PAKE yếu cố định dùng cho bước bắt tay admission với relay. Công khai
// trong giao thức croc: chỉ che dữ liệu trên kênh chưa mã hóa thật; lớp bảo vệ
// thực sự cho mật khẩu relay/room đến từ PBKDF2(key, salt) + AES-GCM với salt
// ngẫu nhiên mỗi phiên. SPAKE2 vẫn cần để chuẩn hóa bắt tay/khóa tạm.
const WEAK_RELAY_KEY = new Uint8Array([1, 2, 3]);

/**
 * RelayConnection — Kết quả kết nối relay thành công.
 * - `socket`: CrocSocket đã bắt tay, sẵn sàng gửi/nhận thông điệp khung.
 * - `banner`: chuỗi banner/phiên bản của relay (phần trước "|||").
 * - `externalIP`: địa chỉ IP công cộng relay quan sát được của client.
 */
export type RelayConnection = {
  socket: CrocSocket;
  banner: string;
  externalIP: string;
};

/**
 * controlPort — Lấy cổng điều khiển từ chuỗi địa chỉ relay.
 *
 * Ví dụ: "relay.example.com:9010" ⇒ "9010"; "tcp://host" ⇒ "9009" (mặc định);
 * địa chỉ không parse được ⇒ CONTROL_PORT. Hỗ trợ cả dạng có scheme "://"
 * lẫn không (tự thêm "tcp://" để URL parse được).
 */
export function controlPort(address: string) {
  try {
    const parsed = new URL(
      address.includes("://") ? address : `tcp://${address}`,
    );
    return parsed.port || CONTROL_PORT;
  } catch {
    return CONTROL_PORT;
  }
}

/**
 * relayAddress — Chọn địa chỉ relay theo chỉ số `relayIndex` từ cấu hình
 * settings.relayAddresses. Ném lỗi nếu chỉ số không tồn tại (chưa cấu hình).
 */
export function relayAddress(settings: TransferSettings, relayIndex: number) {
  const address = settings.relayAddresses[relayIndex];
  if (!address) throw new Error(`Relay index ${relayIndex} is not configured`);
  return address;
}

/**
 * RelayConnectionError — Lỗi chuyên biệt cho giai đoạn kết nối relay, bọc lỗi
 * gốc qua thuộc tính `cause`, giúp UI phân biệt lỗi mạng relay với lỗi khác.
 */
export class RelayConnectionError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "RelayConnectionError";
  }
}

/** isRelayConnectionError — Type guard nhận diện RelayConnectionError. */
export function isRelayConnectionError(error: unknown) {
  return error instanceof RelayConnectionError;
}

/**
 * connectRelay — Kết nối tới relay, thực hiện admission và mở phòng `room`.
 *
 * Đầu vào:
 * - `settings`: cấu hình (bridgeURL, relayAddresses, relayPassword, storeAPI).
 * - `room`: room ID hex đã suy ra từ codephrase (codephrase.ts).
 * - `port`: cổng đích trên relay (control hoặc data port tùy ngữ cảnh gọi).
 * - `relayIndex`: chỉ số relay cần kết nối.
 * - `signal`: AbortSignal tùy chọn để hủy.
 * Đầu ra: RelayConnection { socket, banner, externalIP }.
 *
 * Các bước:
 * 1. Kiểm tra trình duyệt hỗ trợ Web Crypto + deflate-raw.
 * 2. Mở CrocSocket.connect(bridgeURL, relayIndex, port, signal, relayAddress).
 * 3. PAKE vai trò 0 với WEAK_RELAY_KEY trên đường cong "siec":
 *    gửi pake.bytes → nhận peer bytes → pakeUpdate ⇒ shared key.
 * 4. salt = random 8 byte; key = PBKDF2(sharedKey, salt); gửi salt; gửi
 *    relayPassword đã mã hóa AES-GCM.
 * 5. Nhận + giải mã phản hồi; tách tại "|||" thành banner và externalIP.
 *    Không có "|||" ⇒ relay từ chối.
 * 6. Gửi room đã mã hóa; nhận + giải mã xác nhận; phải bằng "ok".
 * 7. Trả RelayConnection.
 * Lỗi:
 * - Đóng socket nếu có.
 * - Nếu signal đã abort ⇒ ném nguyên lỗi (không bọc).
 * - Nếu đã là RelayConnectionError ⇒ ném lại.
 * - Còn lại: bọc trong RelayConnectionError; nếu chạy native direct TCP thì
 *   gợi ý kiểm tra firewall cổng 9009–9017, ngược lại thông báo chung.
 * finally: luôn pakeRelease(pakeHandle) (nuốt lỗi) để giải phóng ngữ cảnh PAKE.
 */
export async function connectRelay(
  settings: TransferSettings,
  room: string,
  port: string,
  relayIndex: number,
  signal?: AbortSignal,
) {
  // Bước 1: Kiểm tra năng lực nền tảng.
  checkProtocolCapabilities();
  const engine = protocolEngine();
  let socket: CrocSocket | undefined;
  let pakeHandle: number | undefined;
  try {
    // Bước 2: Mở kết nối tới relay/port qua CrocSocket.
    socket = await CrocSocket.connect(
      settings.bridgeURL,
      relayIndex,
      port,
      signal,
      relayAddress(settings, relayIndex),
    );
    // Bước 3: PAKE admission với khóa yếu cố định, vai trò initiator (0).
    const pake = await engine.pakeInit(WEAK_RELAY_KEY, 0, "siec", signal);
    pakeHandle = pake.handle;
    await socket.send(pake.bytes);
    const peer = await socket.receive();
    const finished = await engine.pakeUpdate(pake.handle, peer);
    // Bước 4: Dẫn xuất khóa bằng PBKDF2 + salt ngẫu nhiên 8 byte; gửi salt
    // (dạng khung) và mật khẩu relay đã mã hóa.
    const salt = randomBytes(8);
    const key = await engine.deriveKey(finished.key, salt);
    await socket.send(salt);
    await socket.send(
      await engine.encrypt(textEncoder.encode(settings.relayPassword), key),
    );
    // Bước 5: Nhận phản hồi "banner|||externalIP" đã mã hóa và tách trường.
    const response = textDecoder.decode(
      await engine.decrypt(await socket.receive(), key),
    );
    const separator = response.indexOf("|||");
    if (separator < 0) {
      throw new Error(`Relay rejected the connection: ${response}`);
    }
    const banner = response.slice(0, separator);
    const externalIP = response.slice(separator + 3);
    // Bước 6: Gửi room đã mã hóa và xác nhận relay mở phòng thành công ("ok").
    await socket.send(await engine.encrypt(textEncoder.encode(room), key));
    const confirmation = textDecoder.decode(
      await engine.decrypt(await socket.receive(), key),
    );
    if (confirmation !== "ok") {
      throw new Error(`Relay could not open the room: ${confirmation}`);
    }
    // Bước 7: Thành công — trả socket và thông tin relay.
    return { socket, banner, externalIP } satisfies RelayConnection;
  } catch (error) {
    // Dọn socket và chuẩn hóa lỗi thành RelayConnectionError (trừ abort).
    socket?.close();
    if (signal?.aborted) throw error;
    if (error instanceof RelayConnectionError) throw error;
    throw new RelayConnectionError(
      hasNativeDirectTcp()
        ? `Could not connect directly to the Croc Relay: ${errorMessage(error)}. Check that this network allows outbound TCP ports 9009–9017.`
        : `Could not establish the croc relay connection: ${errorMessage(error)}`,
      error,
    );
  } finally {
    // Luôn giải phóng ngữ cảnh PAKE trong worker.
    if (pakeHandle !== undefined)
      await engine.pakeRelease(pakeHandle).catch(() => undefined);
  }
}

/**
 * measureRelayLatency — Đo độ trễ (ms) tới relay bằng một vòng ping/pong.
 *
 * Các bước:
 * 1. Tạo AbortController nội bộ, nối với signal ngoài (nếu có) và hẹn giờ
 *    timeoutMs (mặc định 1000ms) để tự hủy.
 * 2. Ghi mốc thời gian performance.now().
 * 3. Chọn địa chỉ relay theo relayIndex; mở CrocSocket tới cổng control của
 *    relay (controlPort(address)).
 * 4. Gửi khung RELAY_PING ("ping"), nhận phản hồi; phải đúng RELAY_PONG
 *    ("pong") thì mới hợp lệ, nếu không ném lỗi.
 * 5. Trả về thời gian trôi qua (ms).
 * finally: luôn xóa timer, gỡ listener abort và đóng socket.
 */
export async function measureRelayLatency(
  settings: TransferSettings,
  relayIndex: number,
  timeoutMs = 1_000,
  signal?: AbortSignal,
) {
  // Bước 1: Thiết lập controller + timeout + cầu nối abort từ ngoài.
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = window.setTimeout(abort, timeoutMs);
  const started = performance.now();
  let socket: CrocSocket | undefined;
  try {
    // Bước 2-3: Mở kết nối tới control port của relay đích.
    const address = relayAddress(settings, relayIndex);
    socket = await CrocSocket.connect(
      settings.bridgeURL,
      relayIndex,
      controlPort(address),
      controller.signal,
      address,
    );
    // Bước 4: Ping/pong để xác nhận relay sống và đo thời gian phản hồi.
    await socket.send(RELAY_PING);
    const response = await socket.receive();
    if (!bytesEqual(response, RELAY_PONG)) {
      throw new Error("Relay did not return pong");
    }
    // Bước 5: Trả độ trễ đo được.
    return performance.now() - started;
  } finally {
    // Dọn tài nguyên luôn kể cả khi lỗi/timeout.
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    socket?.close();
  }
}

/**
 * sendControl — Gửi một thông điệp điều khiển CrocMessage qua socket khung.
 * Mã hóa bằng encodeMessage (JSON → nén → nếu có key thì AES-GCM) rồi gửi
 * dưới dạng một khung croc (CrocSocket.send tự encodeFrame).
 */
export async function sendControl(
  socket: CrocSocket,
  message: CrocMessage,
  key?: Uint8Array,
) {
  await socket.send(await encodeMessage(protocolEngine(), message, key));
}

/**
 * receiveControl — Nhận một khung từ socket rồi giải mã thành CrocMessage
 * (giải mã AES-GCM nếu có key → giải nén với giới hạn maxSize/mặc định
 * MAX_FRAME_SIZE → parse JSON). Trả CrocMessage.
 */
export async function receiveControl(
  socket: CrocSocket,
  key?: Uint8Array,
  maxSize?: number,
) {
  return decodeMessage(protocolEngine(), await socket.receive(), key, maxSize);
}
