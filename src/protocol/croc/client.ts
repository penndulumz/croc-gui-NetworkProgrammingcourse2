/**
 * ============================================================================
 * client.ts — Luồng truyền nhận Croc v11 chuẩn (Standard Mode)
 * ============================================================================
 * File trung tâm của giao thức phía client. Mô tả đầy đủ luồng Standard Mode:
 *
 * 1. CHUẨN BỊ (prepareFiles / prepareText):
 *    - Kiểm tra năng lực WASM engine (checkProtocolCapabilities).
 *    - Chuẩn hóa tên file gửi đi (path-safety), chặn trùng tên.
 *    - Tính hash xxhash từng file.
 *    - Lấy mẫu 256 KiB đầu để thử nén; đánh dấu `compressed` nếu nén tiết
 *      kiệm được > 2% (byteLength nén *100 < gốc *98).
 *
 * 2. VÀO PHÒNG RELAY: connectRelay tới control port của relay đã chọn
 *    (relayIndex suy ra từ secret). Control channel là nơi trao đổi mọi bản
 *    tin JSON/khung điều khiển giữa sender và recipient.
 *
 * 3. BẮT TAY PAKE (SPAKE2 P-256):
 *    - Sender chờ recipient gửi `handshake` (hoặc trả lời probe IP nội bộ
 *      `ips?` của recipient bằng mảng rỗng đã mã hóa).
 *    - Recipient khởi tạo PAKE (vai trò 0 = initiator) và gửi `pake`
 *      {v, b: share, b2: curve, f: features}.
 *    - Sender (vai trò 1 = responder) hoàn tất PAKE, sinh salt 32 byte ngẫu
 *      nhiên, dẫn xuất khóa phiên + 2 khóa xác nhận bằng HKDF-SHA-256 với
 *      identities gồm room, curve, share hai phía, purpose "peer-transfer".
 *    - Xác nhận 2 chiều: mỗi bên gửi `pake-confirm` chứa HMAC của mình và
 *      xác minh HMAC của đối phương → chống MITM / sai mã.
 *
 * 4. MỞ DATA CHANNELS: sau khi có khóa, cả hai mở N kết nối relay tới các
 *    phòng `${room}-0`, `${room}-1`... (theo danh sách cổng trong banner của
 *    relay). Dữ liệu file đi qua các socket này, mã hóa AES-256-GCM bằng
 *    engine (mỗi chunk có nonce/position riêng), nén nếu cần.
 *
 * 5. TRAO ĐỔI METADATA (trên control channel đã mã hóa bằng khóa phiên):
 *    - Recipient gửi `externalip` để "chốt" kênh; sender đáp `externalip`.
 *    - Sender gửi `fileinfo` (JSON SenderInfoWire: danh sách file, hash,
 *      kích thước, thời gian sửa, mode, cờ nén, features bundle...).
 *    - Recipient validate (metadata.ts) → người dùng xác nhận đích →
 *      có thể gửi `bundle-request`, hoặc `recipientready` cho từng file.
 *
 * 6. TRUYỀN DỮ LIỆU:
 *    - File lẻ: recipient gửi `recipientready` {FilesToTransferCurrentNum,
 *      CurrentFileChunkRanges, Features}. Sender gửi các chunk 32 KiB qua
 *      data channels, mỗi chunk = [8 byte position little-endian u64][data],
 *      được encodeChunk (mã hóa + nén tùy chọn) rồi chia đều cho các socket
 *      (round-robin chunkIndex theo socketIndex).
 *    - Recipient nhận bằng DataReceiver (mỗi socket một vòng read), giải mã,
 *      kiểm tra biên/vị trùng, ghi sink, ghép đủ file → gửi `close-sender`,
 *      sender đáp `close-recipient`; recipient verify hash rồi commit file.
 *    - Bundle nhiều file nhỏ (small-file-bundles-v1): nếu peer hỗ trợ và
 *      không phải text, recipient gom nhóm >= 4 file nhỏ (planBundles) gửi
 *      `bundle-request`; sender trả `bundle-offer` (hash tổng xxhash), rồi
 *      truyền một payload liên tiếp như file ảo; recipient trả `bundle-ready`,
 *      nhận vào BundleSink, verify hash tổng, tách từng thành viên
 *      (commitMembers) rồi gửi `bundle-done`; sender trả `bundle-closed`.
 *
 * 7. KẾT THÚC: recipient gửi `finished`, sender đáp `finished`; khóa PAKE/
 *    cipher và mọi socket được giải phóng/đóng trong finally. Trên đường lỗi,
 *    bên phát lỗi gửi control `error` (nếu còn kênh) và phát sự kiện lỗi lên
 *    protocolEventBus.
 *
 * Ghi chú bảo mật / thiết kế:
 *   - Mọi bản tin control sau PAKE đều được mã hóa AES-256-GCM bằng khóa
 *     phiên (sendControl/receiveControl với `key`); relay chỉ thấy ciphertext.
 *   - Mọi thông tin từ peer phải validate (secret, port, version, path,
 *     kích thước, bundle state machine) trước khi tin dùng.
 *   - Tiến độ/trạng thái được báo lên protocolEventBus để UI Inspector hiển
 *     thị; các bước PAKE được cập nhật qua setPakeStep.
 */

import {
  BUNDLE_FEATURE,
  BUNDLE_LIMITS,
  BundleLifecycle,
  BundleControlGuard,
  effectiveBundleLimits,
  planBundles,
  decodeBundleJSON,
  validateBundleRequest,
  validateBundleOffer,
  validateBundleAck,
} from "./bundle";
import { createBundleProgress } from "./bundle-progress";
import { BundleSink } from "./bundle-storage";
import { checkProtocolCapabilities } from "./compression";
import {
  base64ToBytes,
  bytesEqual,
  bytesToBase64,
  errorMessage,
  randomBytes,
  textDecoder,
  textEncoder,
} from "./bytes";
import { CrocSocket } from "./transport";
import {
  connectRelay,
  controlPort,
  isRelayConnectionError,
  measureRelayLatency,
  receiveControl,
  relayAddress,
  sendControl,
} from "./relay";
import { normalizeOutgoingFileName, validateSenderInfo } from "./metadata";
import { verifySink } from "./storage";
import { hashFileContents, waitForHash, type FileHashProvider } from "./hash";
import type {
  CrocMessage,
  FileProgress,
  OfferedFile,
  PreparedFile,
  ReceiveCallbacks,
  WritablePayload,
  RemoteFileRequestWire,
  SenderInfoWire,
  TransferCallbacks,
  TransferSettings,
  WireFileInfo,
} from "./types";
import { maxTextTransferBytes } from "./types";
import { protocolEngine } from "./engine";
import { protocolEventBus } from "../event-bus";

// ============================================================================
// HẰNG SỐ GIAO THỨC CROC v11
// ============================================================================
/** Kích thước một chunk dữ liệu file: 32 KiB (khớp Croc CLI). */
const CHUNK_SIZE = 32 * 1024;
/**
 * Trần kích thước chunk sau khi giải nén: CHUNK_SIZE + 8 byte header vị trí.
 * Dùng để chặn "zip bomb" khi engine.decompress/ decodeChunk giải nén dữ liệu
 * từ peer.
 */
const MAX_DECOMPRESSED_CHUNK_SIZE = CHUNK_SIZE + 8;
/** Tên feature trong `recipientready.Features`: báo recipient hiểu cờ nén từng file. */
const PER_FILE_COMPRESSION_FEATURE = "per-file-compression-v1";
/** Bản tin chào tay của recipient gửi ngay khi vào phòng control (bytes thô). */
const HANDSHAKE = textEncoder.encode("handshake");
/** Yêu cầu probe IP nội bộ mà recipient có thể gửi trước PAKE (mã hóa bằng khóa probe). */
const IP_REQUEST = textEncoder.encode("ips?");
/** Phiên bản giao thức PAKE hiện hành; cả hai bên phải khớp đúng giá trị này. */
const PAKE_PROTOCOL_VERSION = 2;
/** Độ dài salt ngẫu nhiên cho HKDF: 32 byte (256 bit). */
const PAKE_SALT_SIZE = 32;
/** Purpose (domain separation) cho trao đổi file thật. */
const PAKE_PURPOSE_TRANSFER = "peer-transfer";
/** Purpose riêng cho bước probe địa chỉ IP nội bộ trước bắt tay thật. */
const PAKE_PURPOSE_LOCAL_PROBE = "local-ip-probe";

/** Tạo lỗi DOMException chuẩn AbortError khi phiên bị người dùng hủy. */
function abortError() {
  return new DOMException("Transfer cancelled", "AbortError");
}

/** Ném AbortError nếu signal đã bị hủy; checkpoint hủy giữa các bước. */
function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError();
}

/**
 * Bắt buộc phiên bản PAKE của peer phải đúng PAKE_PROTOCOL_VERSION (2).
 * Lệch phiên bản → ném lỗi yêu cầu nâng cấp cả hai phía (tránh hiểu nhầm
 * định dạng bản tin pake/pake-confirm).
 */
export function requirePakeVersion(version: number | undefined) {
  if (version !== PAKE_PROTOCOL_VERSION) {
    throw new Error(
      `Peer uses unsupported PAKE protocol version ${version ?? 0}; upgrade both croc clients`,
    );
  }
}

/**
 * Kiểm tra mã bí mật (secret) do người dùng nhập:
 *  - Tối thiểu 6 ký tự (tránh không gian đoán mã quá nhỏ cho PAKE).
 *  - Chỉ ký tự ASCII in được 0x20..0x7E (khớp định dạng code của Croc CLI).
 */
function validateSecret(secret: string) {
  if (secret.length < 6) throw new Error("Code must be at least 6 characters");
  if (!/^[\x20-\x7e]+$/.test(secret)) {
    throw new Error("Custom codes must use printable ASCII characters");
  }
}

/**
 * Parse danh sách cổng data từ banner relay (dạng "pass,port1,port2,..."
 * hoặc chuỗi cổng phân tách bằng dấu phẩy). Chỉ giữ token là số 1..5 chữ số,
 * bỏ qua token không phải cổng; rỗng → báo lỗi banner không hợp lệ.
 */
function dataPorts(banner: string) {
  const ports = banner
    .split(",")
    .map((port) => port.trim())
    .filter((port) => /^\d{1,5}$/.test(port));
  if (ports.length === 0)
    throw new Error(`Relay returned an invalid port list: ${banner}`);
  return ports;
}

/**
 * Lấy MachineID ổn định cho trình duyệt: lưu trong localStorage
 * ("croc-web-machine-id"), nếu chưa có tạo "web-<uuid>". Nếu localStorage
 * không dùng được (chế độ riêng tư/chặn) thì sinh uuid tạm mỗi lần gọi.
 */
function machineID() {
  const key = "croc-web-machine-id";
  try {
    const existing = localStorage.getItem(key);
    if (existing) return existing;
    const created = `web-${crypto.randomUUID()}`;
    localStorage.setItem(key, created);
    return created;
  } catch {
    return `web-${crypto.randomUUID()}`;
  }
}

// Re-export tiện ích relay cho tầng UI/service.
export {
  isRelayConnectionError,
  measureRelayLatency,
  RelayConnectionError,
} from "./relay";

/**
 * Chờ bắt tay ở phía sender trên control channel.
 *
 * Luồng chuẩn (Standard Croc v11):
 *   Vòng lặp đọc khung từ socket cho tới khi nhận đúng bytes "handshake" do
 *   recipient gửi. Trước đó recipient có thể:
 *     - Gửi probe nội bộ (pake1 dạng JSON {Kind:"pake1", Bytes, Curve,
 *       Version}) để thử kết nối LAN: sender chạy PAKE purpose
 *       "local-ip-probe" (vai trò 1), trả pake2 {Bytes, Bytes2: salt,
 *       Kind:"pake2", Version, Curve}, lưu khóa probe `localKey`.
 *     - Sau khi có localKey, gửi yêu cầu `ips?` đã mã hóa: sender trả mảng
 *       rỗng JSON "[]" đã mã hóa (trình duyệt không tiết lộ IP nội bộ).
 *       (Bản thân khung "handshake" cuối cố tình KHÔNG thuộc probe nên
 *       không giải mã được bằng localKey — comment ở catch.)
 *
 * Tham số:
 *   socket     — control socket đã kết nối tới phòng relay
 *   room       — tên phòng (identity gắn vào khóa PAKE)
 *   passphrase — phần mật khẩu suy ra từ secret (identity thứ hai)
 *   signal     — AbortSignal hủy
 * Lỗi:
 *   - AbortError nếu bị hủy.
 *   - "Peer sent an unexpected control handshake" nếu JSON không phải pake1
 *     hoặc thiếu Bytes/Curve.
 *   - Lỗi phiên bản PAKE từ requirePakeVersion.
 */
async function waitForHandshake(
  socket: CrocSocket,
  room: string,
  passphrase: string,
  signal?: AbortSignal,
) {
  const engine = protocolEngine();
  let localKey: Uint8Array | undefined;
  // Vòng lặp xử lý các khung control cho tới khi gặp "handshake".
  for (;;) {
    // Bước 1: kiểm tra hủy và đọc khung kế tiếp từ control channel.
    checkAbort(signal);
    const payload = await socket.receive();
    // Bước 2: nếu là tín hiệu bắt đầu thật (handshake) → kết thúc chờ.
    if (bytesEqual(payload, HANDSHAKE)) return;

    // Bước 3: nếu đã có khóa probe, thử giải mã khung bằng khóa đó.
    let plain = payload;
    if (localKey) {
      try {
        plain = await engine.decrypt(payload, localKey);
      } catch {
        // The final handshake is deliberately not part of the local probe.
      }
    }
    // Bước 4: nếu là yêu cầu "ips?" (đã giải mã được) → trả mảng rỗng [] đã
    // mã hóa bằng localKey và tiếp tục vòng lặp.
    if (bytesEqual(plain, IP_REQUEST) && localKey) {
      await socket.send(
        await engine.encrypt(textEncoder.encode(JSON.stringify([])), localKey),
      );
      continue;
    }

    // Bước 5: parse khung như JSON probe pake1.
    let probe: {
      Bytes?: string;
      Bytes2?: string;
      Kind?: string;
      Version?: number;
      Curve?: string;
    };
    try {
      probe = JSON.parse(textDecoder.decode(plain)) as typeof probe;
    } catch {
      throw new Error("Peer sent an unexpected control handshake");
    }
    if (probe.Kind !== "pake1" || !probe.Bytes || !probe.Curve) {
      throw new Error("Peer sent an unexpected control handshake");
    }
    // Bước 6: kiểm tra version PAKE và giải mã share initiator từ base64.
    requirePakeVersion(probe.Version);
    const initiator = base64ToBytes(probe.Bytes);
    // Bước 7: chạy PAKE phía responder (vai trò 1) với purpose probe LAN,
    // identities = (passphrase, room).
    const pake = await engine.pakeInitWithIdentities(
      textEncoder.encode(passphrase),
      1,
      probe.Curve,
      PAKE_PURPOSE_LOCAL_PROBE,
      room,
      signal,
    );
    const finished = await engine.pakeUpdate(pake.handle, initiator);
    // Bước 8: sinh salt ngẫu nhiên và dẫn xuất khóa probe từ shared secret,
    // ràng buộc với purpose probe + room + curve + share hai bên.
    const salt = randomBytes(PAKE_SALT_SIZE);
    const keys = await engine.derivePeerKeys(
      finished.key,
      salt,
      PAKE_PURPOSE_LOCAL_PROBE,
      room,
      probe.Curve,
      initiator,
      finished.bytes,
    );
    localKey = keys.key;
    // Bước 9: gửi trả pake2 (share của responder + salt) cho recipient.
    await socket.send(
      textEncoder.encode(
        JSON.stringify({
          Bytes: bytesToBase64(finished.bytes),
          Bytes2: bytesToBase64(salt),
          Kind: "pake2",
          Version: PAKE_PROTOCOL_VERSION,
          Curve: probe.Curve,
        }),
      ),
    );
  }
}

/**
 * Mở đồng thời các data channel tới relay:
 * với mỗi cổng trong `ports`, kết nối tới phòng `${room}-${index}` để tách
 * luồng dữ liệu khỏi control channel. Trả về danh sách socket theo đúng thứ
 * tự ports; lỗi bất kỳ kết nối nào → Promise.all reject.
 */
async function openDataConnections(
  settings: TransferSettings,
  room: string,
  ports: string[],
  relayIndex: number,
  signal?: AbortSignal,
) {
  const connected = await Promise.all(
    ports.map((port, index) =>
      connectRelay(settings, `${room}-${index}`, port, relayIndex, signal),
    ),
  );
  return connected.map(({ socket }) => socket);
}

/** Đóng control socket và toàn bộ data socket (dọn dẹp trong finally). */
function closeAll(control?: CrocSocket, data: CrocSocket[] = []) {
  control?.close();
  for (const socket of data) socket.close();
}

/**
 * Báo lỗi cho peer qua control channel (bản tin {t:"error", m:...}) nếu còn
 * khóa phiên + socket. Cắt thông điệp còn 500 ký tự để không phình khung.
 * Bỏ qua mọi lỗi khi gửi (kết nối có thể đã mất).
 */
async function reportPeerError(
  control: CrocSocket | undefined,
  key: Uint8Array | undefined,
  error: unknown,
) {
  if (!control || !key) return;
  try {
    await sendControl(
      control,
      {
        t: "error",
        m: errorMessage(error).slice(0, 500),
      },
      key,
    );
  } catch {
    // The connection may already be gone.
  }
}

/**
 * Chuẩn bị danh sách file để gửi:
 *  - Kiểm tra engine đã sẵn sàng.
 *  - Bắt buộc có >= 1 file.
 *  - Chuẩn hóa tên từng file (normalizeOutgoingFileName), chặn trùng tên
 *    và kích thước không phải số nguyên an toàn.
 *  - Với từng file: báo trạng thái "Hashing ..." qua callbacks.onStatus,
 *    tính hash xxhash (hoặc dùng hashProvider bơm từ ngoài — tiện cho test/
 *    worker), kiểm tra hủy.
 *  - Thử nén mẫu tối đa 256 KiB đầu file: nếu bản nén nhỏ hơn 98% bản gốc
 *    thì đánh dấu compressed=true.
 * Trả về mảng PreparedFile (file gốc, tên đã chuẩn hóa, size, hash,
 * modified ISO, compressed).
 */
export async function prepareFiles(
  selected: File[],
  callbacks: TransferCallbacks = {},
  signal?: AbortSignal,
  hashProvider?: FileHashProvider,
) {
  // Bước 1: kiểm tra năng lực & tiền điều kiện đầu vào.
  checkProtocolCapabilities();
  if (selected.length === 0) throw new Error("Choose at least one file");
  const names = new Set<string>();
  const outgoingNames = selected.map((file) =>
    normalizeOutgoingFileName(file.name),
  );
  // Bước 2: chống trùng tên sau chuẩn hóa & validate kích thước.
  for (let index = 0; index < selected.length; index += 1) {
    const file = selected[index];
    const outgoingName = outgoingNames[index];
    if (names.has(outgoingName))
      throw new Error(`Duplicate filename: ${outgoingName}`);
    if (!Number.isSafeInteger(file.size))
      throw new Error(`File is too large: ${file.name}`);
    names.add(outgoingName);
  }

  // Bước 3: băm & thử nén từng file.
  const prepared: PreparedFile[] = [];
  for (let index = 0; index < selected.length; index += 1) {
    checkAbort(signal);
    const file = selected[index];
    callbacks.onStatus?.(
      `Hashing ${index + 1}/${selected.length}: ${file.name}`,
    );
    // Tính hash xxhash: ưu tiên hashProvider nếu được cấp.
    const hash = hashProvider
      ? await waitForHash(hashProvider(file), signal)
      : await hashFileContents(file, "xxhash", signal);
    // Thử nén mẫu đầu 256 KiB để quyết định có nén file này hay không.
    let compressed = false;
    if (file.size > 0) {
      const sample = new Uint8Array(
        await file.slice(0, Math.min(file.size, 256 << 10)).arrayBuffer(),
      );
      const compressedSample = await protocolEngine().compress(sample);
      compressed = compressedSample.byteLength * 100 < sample.byteLength * 98;
    }
    prepared.push({
      file,
      name: outgoingNames[index],
      size: file.size,
      hash,
      modified: new Date(file.lastModified).toISOString(),
      compressed,
    });
  }
  return prepared;
}

/**
 * Chuẩn bị truyền văn bản dưới dạng một file ảo tên "croc-stdin-web":
 *  - Không cho chuỗi rỗng.
 *  - Kích thước <= 1 MiB (maxTextTransferBytes).
 * Sau đó dùng chung prepareFiles để băm/nén.
 */
export async function prepareText(
  text: string,
  callbacks: TransferCallbacks = {},
  signal?: AbortSignal,
  hashProvider?: FileHashProvider,
) {
  const payload = new File([text], "croc-stdin-web", {
    type: "text/plain;charset=utf-8",
    lastModified: Date.now(),
  });
  if (payload.size === 0) throw new Error("Enter some text to send");
  if (payload.size > maxTextTransferBytes) {
    throw new Error("Text must be 1 MiB or smaller");
  }
  return prepareFiles([payload], callbacks, signal, hashProvider);
}

/**
 * Tạo payload `fileinfo` (SenderInfoWire) gửi cho recipient:
 *  - Mỗi file mang: n (tên), fr (thư mục "./"), h (hash xxhash base64),
 *    s (size), m (modified ISO), md (mode 0644), c (compressed), p (true:
 *    file thường), không đánh dấu symlink/archive.
 *  - Features quảng bá: per-file-compression-v1 + small-file-bundles-v1.
 *  - Gửi kèm BUNDLE_LIMITS để recipient biết giới hạn gom bundle.
 *  - HashAlgorithm = "xxhash"; các trường reconnect để mặc định 0/rỗng.
 *  - SendingText phản ánh có phải phiên truyền văn bản hay không.
 */
function senderInfo(
  files: PreparedFile[],
  sendingText: boolean,
): SenderInfoWire {
  const wireFiles: WireFileInfo[] = files.map((file) => ({
    n: file.name,
    fr: "./",
    h: bytesToBase64(file.hash),
    s: file.size,
    m: file.modified,
    md: 0o644,
    c: file.compressed ?? true,
    p: true,
  }));
  return {
    FilesToTransfer: wireFiles,
    EmptyFoldersToTransfer: null,
    TotalNumberFolders: 0,
    MachineID: machineID(),
    Ask: false,
    SendingText: sendingText,
    NoCompress: false,
    HashAlgorithm: "xxhash",
    ReconnectVersion: 0,
    NextReconnectRoom: "",
    Features: [PER_FILE_COMPRESSION_FEATURE, BUNDLE_FEATURE],
    BundleLimits: BUNDLE_LIMITS,
  };
}

/**
 * Kiểm tra offset byte `offset` có nằm trong các khoảng chunk mà recipient
 * yêu cầu tải lại (resume) hay không.
 * Định dạng `ranges` (CurrentFileChunkRanges của Croc): [rangeChunkSize,
 * start1, count1, start2, count2, ...] — start tính bằng CHUNK index, count
 * là số chunk. `ranges` rỗng/null → coi như yêu cầu toàn bộ file.
 */
function requestedOffset(offset: number, ranges: number[] | null | undefined) {
  if (!ranges || ranges.length === 0) return true;
  const rangeChunkSize = ranges[0];
  for (let index = 1; index + 1 < ranges.length; index += 2) {
    const start = ranges[index];
    const count = ranges[index + 1];
    if (offset >= start && offset < start + count * rangeChunkSize) return true;
  }
  return false;
}

/**
 * Gửi dữ liệu một file (hoặc payload bundle ảo) qua các data socket.
 *
 * Cơ chế:
 *  - Chia file thành các chunk CHUNK_SIZE (32 KiB); socket thứ i phụ trách các
 *    chunk index i, i+N, i+2N... (round-robin) → các worker gửi song song,
 *    tăng thông lượng và không trùng chunk.
 *  - Bỏ qua chunk nằm ngoài các khoảng `ranges` recipient yêu cầu (khi resume
 *    chỉ gửi lại phần thiếu).
 *  - Mỗi chunk đóng gói: 8 byte vị trí byte (u64 little-endian) + dữ liệu
 *    chunk, sau đó engine.encodeChunk(cipherHandle, plain, compressed) thực
 *    hiện nén (nếu bật) + mã hóa AES-256-GCM và trả về khung gửi trên socket.
 *  - Cập nhật biến đếm `sent` dùng chung giữa các worker (không atomic nhưng
 *    JS đơn luồng nên cộng dồn an toàn giữa các await) và gọi progress.
 * Tham số:
 *  - prepared: Blob nguồn + tổng size
 *  - ranges: khoảng chunk cần gửi (null = toàn bộ)
 *  - sockets: danh sách data socket đã mở
 *  - cipherHandle: handle cipher AES-256-GCM của phiên
 *  - compressed: có nén chunk trước khi mã hóa không
 *  - progress(sent, position, length): callback tiến độ
 *  - signal: AbortSignal hủy
 * Promise chỉ resolve khi TẤT CẢ worker gửi xong mọi chunk của chúng.
 */
async function sendFileData(
  prepared: { file: Blob; size: number },
  ranges: number[] | null,
  sockets: CrocSocket[],
  cipherHandle: number,
  compressed: boolean,
  progress: (bytes: number, position: number, length: number) => void,
  signal?: AbortSignal,
) {
  const engine = protocolEngine();
  const chunkCount = Math.ceil(prepared.size / CHUNK_SIZE);
  let sent = 0;

  // Bước 1: khởi chạy song song một worker cho mỗi data socket.
  await Promise.all(
    sockets.map(async (socket, socketIndex) => {
      // Bước 2: worker socketIndex lặp qua các chunk cách đều sockets.length.
      for (
        let chunkIndex = socketIndex;
        chunkIndex < chunkCount;
        chunkIndex += sockets.length
      ) {
        checkAbort(signal);
        const position = chunkIndex * CHUNK_SIZE;
        // Bước 3: bỏ qua chunk ngoài khoảng recipient yêu cầu (resume).
        if (!requestedOffset(position, ranges)) continue;
        // Bước 4: đọc dữ liệu chunk từ Blob.
        const data = new Uint8Array(
          await prepared.file
            .slice(position, position + CHUNK_SIZE)
            .arrayBuffer(),
        );
        // Bước 5: dựng bản rõ = [position u64 LE][data chunk].
        const plain = new Uint8Array(8 + data.byteLength);
        new DataView(plain.buffer).setBigUint64(0, BigInt(position), true);
        plain.set(data, 8);
        // Bước 6: nén (tùy chọn) + mã hóa AES-256-GCM rồi gửi qua data socket.
        await socket.send(
          await engine.encodeChunk(cipherHandle, plain, compressed),
        );
        // Bước 7: cập nhật tiến độ (sent là ước lượng byte đã gửi của file).
        sent += data.byteLength;
        progress(sent, position, data.byteLength);
      }
    }),
  );
}

/**
 * GỬI FILE (SENDER) — phiên Croc v11 Standard Mode.
 *
 * Thứ tự giao thức (các khối được đánh dấu bằng dải phân cách bên dưới):
 *   [1] Kiểm tra đầu vào & khởi tạo phiên Inspector
 *   [2] Vào phòng relay (control channel)
 *   [3] Chờ handshake + PAKE + HKDF + xác nhận 2 chiều → khóa phiên
 *   [4] Mở các data channel mã hóa
 *   [5] Trao đổi externalip + gửi fileinfo
 *   [6] Vòng lặp phục vụ yêu cầu: finished / bundle-request / recipientready
 *   [7] Dọn dẹp: giải phóng PAKE/cipher, đóng socket, báo lỗi nếu có
 *
 * Tham số:
 *   files        — PreparedFile[] đã băm/nén (từ prepareFiles)
 *   sendingText  — true nếu là truyền văn bản (bắt buộc đúng 1 payload)
 *   secret       — mã croc (room + passphrase suy ra từ đây)
 *   settings     — cấu hình relay/timeout...
 *   callbacks    — onStatus/onProgress/onFileComplete
 *   signal       — AbortSignal hủy phiên
 * Lỗi: ném lại lỗi gốc sau khi báo event lỗi + gửi control `error` cho peer.
 */
export async function sendFiles(options: {
  files: PreparedFile[];
  sendingText?: boolean;
  secret: string;
  settings: TransferSettings;
  callbacks?: TransferCallbacks;
  signal?: AbortSignal;
}) {
  const {
    files,
    sendingText = false,
    secret,
    settings,
    callbacks = {},
    signal,
  } = options;
  // --------------------------------------------------------------------------
  // [1] KIỂM TRA ĐẦU VÀO & KHỞI TẠO PHIÊN
  // --------------------------------------------------------------------------
  checkProtocolCapabilities();
  const engine = protocolEngine();
  validateSecret(secret);
  if (files.length === 0) throw new Error("Choose at least one file");
  if (sendingText && files.length !== 1) {
    throw new Error("A text transfer must contain exactly one text payload");
  }
  const totalSize = files.reduce((total, file) => total + file.size, 0);
  const estChunks = Math.max(1, Math.ceil(totalSize / CHUNK_SIZE));
  const sessionStartedAt = Date.now();
  // Báo bus: bắt đầu phiên gửi (mode standard) với tổng byte/chunk ước lượng.
  protocolEventBus.startSession({
    sessionId: `croc-send-${sessionStartedAt}`,
    mode: "standard",
    direction: "send",
    totalBytes: totalSize,
    totalChunks: estChunks,
  });
  protocolEventBus.setPakeStep("room", "active");
  // Suy ra room (tên phòng) + passphrase (identity PAKE) và chọn relay theo secret.
  const { room, passphrase } = await engine.codeComponents(secret);
  const relayIndex = await engine.relayIndex(
    secret,
    settings.relayAddresses.length,
  );
  let control: CrocSocket | undefined;
  let data: CrocSocket[] = [];
  let key: Uint8Array | undefined;
  let cipherHandle: number | undefined;
  let pakeHandle: number | undefined;
  try {
    // ------------------------------------------------------------------------
    // [2] VÀO PHÒNG RELAY — mở control channel tới cổng control của relay
    // ------------------------------------------------------------------------
    callbacks.onStatus?.("Connecting to relay…");
    const relay = await connectRelay(
      settings,
      room,
      controlPort(relayAddress(settings, relayIndex)),
      relayIndex,
      signal,
    );
    control = relay.socket;
    protocolEventBus.setPakeStep("room", "done");
    protocolEventBus.logEvent({
      kind: "relay",
      mode: "standard",
      relay: "public",
      title: "Đã vào phòng Relay Croc v11",
      detail: `${relayAddress(settings, relayIndex)} · Room ${room.slice(0, 8)}…`,
    });
    callbacks.onStatus?.("Waiting for recipient…");
    // ------------------------------------------------------------------------
    // [3a] CHỜ HANDSHAKE — người nhận sẽ gửi "handshake" (có thể kèm probe LAN).
    // ------------------------------------------------------------------------
    await waitForHandshake(control, room, passphrase, signal);

    // ------------------------------------------------------------------------
    // [3b] PAKE — nhận pake1 từ recipient, chạy SPAKE2 phía responder.
    // ------------------------------------------------------------------------
    protocolEventBus.setPakeStep("pake", "active");
    const peerPake = await receiveControl(control);
    if (peerPake.t !== "pake" || !peerPake.b || !peerPake.b2) {
      throw new Error("Recipient did not start a croc PAKE handshake");
    }
    requirePakeVersion(peerPake.v);
    // b2 mang tên đường cong (vd "p256") dưới dạng bytes UTF-8.
    const curve = textDecoder.decode(peerPake.b2);
    const pake = await engine.pakeInitWithIdentities(
      textEncoder.encode(passphrase),
      1,
      curve,
      PAKE_PURPOSE_TRANSFER,
      room,
      signal,
    );
    pakeHandle = pake.handle;
    const finished = await engine.pakeUpdate(pake.handle, peerPake.b);
    protocolEventBus.setPakeStep("pake", "done");
    // ------------------------------------------------------------------------
    // [3c] HKDF — sinh salt ngẫu nhiên, dẫn xuất key + confirmationA/B.
    //      Identities ràng buộc cả room, curve, share hai phía và purpose.
    // ------------------------------------------------------------------------
    protocolEventBus.setPakeStep("hkdf", "active");
    const salt = randomBytes(PAKE_SALT_SIZE);
    const peerKeys = await engine.derivePeerKeys(
      finished.key,
      salt,
      PAKE_PURPOSE_TRANSFER,
      room,
      curve,
      peerPake.b,
      finished.bytes,
    );
    protocolEventBus.setPakeStep("hkdf", "done");
    // ------------------------------------------------------------------------
    // [3d] XÁC NHẬN KHÓA — gửi pake2 (share + salt + features), nhận
    //      pake-confirm của recipient, xác minh HMAC rồi gửi HMAC của mình.
    // ------------------------------------------------------------------------
    protocolEventBus.setPakeStep("confirm", "active");
    await sendControl(control, {
      t: "pake",
      v: PAKE_PROTOCOL_VERSION,
      b: finished.bytes,
      b2: salt,
      f: [BUNDLE_FEATURE],
    });
    const confirmationA = await receiveControl(control);
    if (confirmationA.t !== "pake-confirm" || !confirmationA.b) {
      throw new Error("Recipient did not confirm the croc PAKE handshake");
    }
    requirePakeVersion(confirmationA.v);
    if (
      !(await engine.confirmPeerKey(peerKeys.confirmationA, confirmationA.b))
    ) {
      throw new Error("Recipient PAKE confirmation failed");
    }
    await sendControl(control, {
      t: "pake-confirm",
      v: PAKE_PROTOCOL_VERSION,
      b: peerKeys.confirmationB,
    });
    protocolEventBus.setPakeStep("confirm", "done");
    protocolEventBus.setPakeStep("stream", "active");
    protocolEventBus.logEvent({
      kind: "pake",
      mode: "standard",
      title: `PAKE v2 (${curve}) + AES-256-GCM sẵn sàng`,
      detail: "Khóa phiên được xác thực 2 chiều, Relay không thể giải mã dữ liệu",
    });
    key = peerKeys.key;
    // Khởi tạo cipher AES-256-GCM với khóa phiên vừa dẫn xuất.
    cipherHandle = await engine.cipherInit(key);

    // ------------------------------------------------------------------------
    // [4] MỞ DATA CHANNELS — các phòng con `${room}-i` theo cổng trong banner.
    // ------------------------------------------------------------------------
    callbacks.onStatus?.("Opening encrypted data channels…");
    data = await openDataConnections(
      settings,
      room,
      dataPorts(relay.banner),
      relayIndex,
      signal,
    );

    // ------------------------------------------------------------------------
    // [5a] EXTERNALIP — chốt kênh đã mã hóa: chờ recipient gửi externalip
    //      (mã hóa), rồi đáp lại external IP của relay.
    // ------------------------------------------------------------------------
    const peerIP = await receiveControl(control, key);
    if (peerIP.t !== "externalip")
      throw new Error("Recipient did not secure the channel");
    await sendControl(control, { t: "externalip", m: relay.externalIP }, key);
    // ------------------------------------------------------------------------
    // [5b] FILEINFO — gửi manifest JSON (danh sách file, hash, size, features).
    // ------------------------------------------------------------------------
    await sendControl(
      control,
      {
        t: "fileinfo",
        b: textEncoder.encode(JSON.stringify(senderInfo(files, sendingText))),
      },
      key,
    );

    // ------------------------------------------------------------------------
    // [6] VÒNG LẶP PHỤC VỤ YÊU CẦU — đọc control message đã mã hóa:
    //     finished | bundle-request | recipientready.
    // ------------------------------------------------------------------------
    let totalTransferred = 0;
    let progressStarted = false;
    const bundleState = new BundleLifecycle();
    // Bundle chỉ bật khi recipient quảng bá feature và không phải truyền text.
    const bundleCapable =
      (peerPake.f ?? []).includes(BUNDLE_FEATURE) && !sendingText;
    for (;;) {
      checkAbort(signal);
      const message = await receiveControl(control, key);
      // Trường hợp lỗi/recipient từ chối.
      if (message.t === "error")
        throw new Error(message.m || "Recipient refused transfer");
      // ----------------------------------------------------------------------
      // [6a] FINISHED — recipient báo xong toàn bộ; đáp finished, kết thúc.
      // ----------------------------------------------------------------------
      if (message.t === "finished") {
        await sendControl(control, { t: "finished" }, key);
        protocolEventBus.setPakeStep("stream", "done");
        protocolEventBus.finishSession(
          true,
          `Đã gửi xong ${files.length} tệp (${totalSize} bytes) qua Croc v11`,
        );
        callbacks.onStatus?.("Transfer complete");
        return;
      }
      // ----------------------------------------------------------------------
      // [6b] BUNDLE-REQUEST — recipient xin gom nhiều file nhỏ thành payload.
      //      Luồng: bundle-request → bundle-offer → bundle-ready → truyền data
      //      → bundle-done → bundle-closed.
      // ----------------------------------------------------------------------
      if (message.t === "bundle-request") {
        if (!bundleCapable)
          throw new Error("Bundle request without negotiated support");
        // Mô tả từng file để validateBundleRequest đối chiếu (eligible = thường
        // file, size 1..1 MiB, hash 8 byte xxhash).
        const members = files.map((file) => ({
          size: file.size,
          eligible:
            file.size > 0 && file.size <= 1 << 20 && file.hash.byteLength === 8,
          requested: true,
        }));
        const { request, id, offsets, size } = validateBundleRequest(
          decodeBundleJSON(message.b),
          members,
          BUNDLE_LIMITS,
        );
        bundleState.request(id);
        // Ghép payload bundle = nối các Blob thành viên theo thứ tự.
        const payload = new Blob(
          request.indices.map((index) => files[index].file),
        );
        if (payload.size !== size)
          throw new Error("Bundle source size changed");
        // Đảm bảo từng file nguồn chưa bị thay đổi kể từ lúc băm ban đầu.
        for (const index of request.indices) {
          if (
            !bytesEqual(
              await hashFileContents(files[index].file, "xxhash", signal),
              files[index].hash,
            )
          )
            throw new Error(`Bundle source changed: ${files[index].name}`);
        }
        // Băm toàn payload + thử nén 256 KiB đầu để quyết định compressed.
        const hash = await hashFileContents(payload, "xxhash", signal);
        const sample = new Uint8Array(
          await payload.slice(0, 256 << 10).arrayBuffer(),
        );
        const compressed =
          (await engine.compress(sample)).byteLength * 100 <
          sample.byteLength * 98;
        bundleState.advance(id, "offer");
        await sendControl(
          control,
          {
            t: "bundle-offer",
            b: textEncoder.encode(
              JSON.stringify({
                id,
                size,
                hash: bytesToBase64(hash),
                compressed,
              }),
            ),
          },
          key,
        );
        // Chờ recipient xác nhận sẵn sàng nhận payload bundle.
        const ready = await receiveControl(control, key);
        if (ready.t !== "bundle-ready")
          throw new Error(`Expected bundle ready, got ${ready.t}`);
        validateBundleAck(decodeBundleJSON(ready.b), id);
        bundleState.advance(id, "ready");
        progressStarted = true;
        // Tạo bộ quy đổi tiến độ payload-bundle → tiến độ từng file thành viên.
        const update = createBundleProgress(
          request.indices,
          offsets,
          files.length,
          (index) => ({ size: files[index].size, name: files[index].name }),
          totalTransferred,
          totalSize,
          callbacks,
          (bytes) => {
            totalTransferred = bytes;
          },
        );
        update(0, 0);
        callbacks.onStatus?.(`Sending ${files[request.indices[0]].name}`);
        // Truyền toàn payload bundle như một file ảo (mọi chunk).
        await sendFileData(
          { file: payload, size },
          null,
          data,
          cipherHandle,
          compressed,
          (_sent, position, length) => update(position, length),
          signal,
        );
        // Chờ recipient nhận + verify xong bundle.
        const done = await receiveControl(control, key);
        if (done.t !== "bundle-done")
          throw new Error(`Expected bundle done, got ${done.t}`);
        validateBundleAck(decodeBundleJSON(done.b), id);
        bundleState.advance(id, "done");
        // sendFileData awaited every worker before the close acknowledgement.
        await sendControl(
          control,
          { t: "bundle-closed", b: textEncoder.encode(JSON.stringify({ id })) },
          key,
        );
        bundleState.advance(id, "closed");
        // Báo hoàn tất từng file thành viên cho UI.
        for (const index of request.indices)
          callbacks.onFileComplete?.(files[index].name);
        continue;
      }
      // ----------------------------------------------------------------------
      // [6c] RECIPIENTREADY — yêu cầu gửi một file cụ thể (có thể kèm ranges
      //      để resume). Mọi message khác đều là không hợp lệ.
      // ----------------------------------------------------------------------
      if (message.t !== "recipientready" || !message.b) {
        throw new Error(`Unexpected peer message: ${message.t}`);
      }

      const request = JSON.parse(
        textDecoder.decode(message.b),
      ) as RemoteFileRequestWire;
      const fileIndex = request.FilesToTransferCurrentNum;
      const prepared = files[fileIndex];
      if (!prepared) throw new Error("Recipient requested an unknown file");
      const displayName = sendingText ? "Text message" : prepared.name;
      callbacks.onStatus?.(
        sendingText ? "Sending text message" : `Sending ${prepared.name}`,
      );
      const beforeFile = totalTransferred;
      // Phát sự kiện tiến độ 0% một lần cho file đầu tiên có dữ liệu.
      if (!progressStarted && prepared.size > 0) {
        progressStarted = true;
        callbacks.onProgress?.({
          fileIndex,
          fileCount: files.length,
          fileName: displayName,
          fileBytes: 0,
          fileSize: prepared.size,
          totalBytes: 0,
          totalSize,
        });
      }
      // Truyền dữ liệu file: nén theo thỏa thuận per-file-compression nếu
      // recipient hỗ trợ, ngược lại luôn nén (true).
      await sendFileData(
        prepared,
        request.CurrentFileChunkRanges,
        data,
        cipherHandle,
        (request.Features ?? []).includes(PER_FILE_COMPRESSION_FEATURE)
          ? (prepared.compressed ?? true)
          : true,
        (fileBytes) => {
          // Cập nhật tổng byte, tốc độ trung bình và ô chunk "verified" trên
          // Inspector theo từng bước gửi.
          totalTransferred = beforeFile + fileBytes;
          const elapsedSec = Math.max(0.05, (Date.now() - sessionStartedAt) / 1000);
          protocolEventBus.recordThroughput(
            totalTransferred,
            totalSize,
            totalTransferred / elapsedSec,
          );
          const completedChunk = Math.floor(totalTransferred / CHUNK_SIZE);
          if (completedChunk > 0) {
            protocolEventBus.updateChunkState(completedChunk - 1, "verified");
          }
          callbacks.onProgress?.({
            fileIndex,
            fileCount: files.length,
            fileName: displayName,
            fileBytes,
            fileSize: prepared.size,
            totalBytes: totalTransferred,
            totalSize,
          });
        },
        signal,
      );
      // Chờ recipient báo `close-sender` (đã nhận đủ + sẵn sàng verify) rồi
      // đáp `close-recipient`.
      const closed = await receiveControl(control, key);
      if (closed.t === "error")
        throw new Error(closed.m || "Recipient cancelled");
      if (closed.t !== "close-sender") {
        throw new Error(
          `Expected recipient to close the file, got ${closed.t}`,
        );
      }
      await sendControl(control, { t: "close-recipient" }, key);
      callbacks.onFileComplete?.(displayName);
    }
  } catch (error) {
    // ------------------------------------------------------------------------
    // [7a] LỖI — báo bus, cố gắng báo peer qua control `error`, ném lại lỗi.
    // ------------------------------------------------------------------------
    protocolEventBus.finishSession(false, errorMessage(error));
    await reportPeerError(control, key, error);
    throw error;
  } finally {
    // ------------------------------------------------------------------------
    // [7b] DỌN DẸP — nhả handle PAKE, cipher và đóng mọi socket.
    // ------------------------------------------------------------------------
    if (pakeHandle !== undefined)
      await engine.pakeRelease(pakeHandle).catch(() => undefined);
    if (cipherHandle !== undefined) {
      await engine.cipherRelease(cipherHandle).catch(() => {});
    }
    closeAll(control, data);
  }
}

/** Mô tả payload đang nhận: tổng kích thước + có nén từng file không. */
type DataPayload = { size: number; compressed?: boolean };

/**
 * Trạng thái của một lượt nhận file (một "active receive") trong DataReceiver:
 * các data socket cùng ghi vào một sink duy nhất, nên cần:
 *  - received: tập vị trí chunk đã nhận (chống trùng lặp).
 *  - bytes: tổng byte đã ghi (để biết khi nào đủ payload.size).
 *  - queue: chuỗi promise tuần tự hóa việc ghi sink (tránh race giữa các
 *    socket khi writeAt/finalize).
 *  - resolve/reject: hoàn tất promise receive().
 */
type ActiveReceive = {
  payload: DataPayload;
  sink: WritablePayload;
  received: Set<number>;
  bytes: number;
  queue: Promise<void>;
  progress(fileBytes: number): void;
  strictLength: boolean;
  chunkProgress?: (position: number, length: number) => void;
  resolve(): void;
  reject(error: Error): void;
};

/**
 * Bộ nhận dữ liệu đa socket cho một file (hoặc bundle) trong Standard Mode.
 *
 * Cách hoạt động:
 *   - Constructor khởi động vòng đọc bất đồng bộ trên TỪNG data socket.
 *   - Mỗi khung nhận được: giải mã (AES-256-GCM qua cipherHandle, hoặc
 *     decrypt legacy nếu không có cipherHandle) + giải nén (nếu compressed),
 *     tách 8 byte vị trí u64 LE + dữ liệu, rồi đưa vào accept().
 *   - accept() xếp hàng ghi tuần tự: kiểm tra trùng vị trí, kiểm tra biên
 *     (position căn lề CHUNK_SIZE, > 0 byte, <= CHUNK_SIZE, không vượt
 *     payload.size, strictLength buộc độ dài đúng bằng chunk cuối/đầy đủ),
 *     ghi vào sink qua writeAt(position, bytes), cộng dồn bytes và gọi
 *     progress/chunkProgress. Khi bytes === payload.size → resolve receive().
 *   - Bất kỳ lỗi nào (mất kết nối, giải mã sai, chunk trùng/ngoài biên, vượt
 *     kích thước) → stopped=true, ghi nhận failure và reject active receive;
 *     các lần receive() sau sẽ reject ngay bằng failure đó.
 *   - stop() dùng trong finally để dừng các vòng đọc.
 */
export class DataReceiver {
  private active?: ActiveReceive;
  private stopped = false;
  private failure?: Error;

  constructor(
    private sockets: CrocSocket[],
    private key: Uint8Array,
    private noCompress: boolean,
    private cipherHandle?: number,
  ) {
    // Bước 0: khởi chạy một vòng đọc nền cho mỗi data socket.
    for (const socket of sockets) void this.read(socket);
  }

  /**
   * Bắt đầu nhận một payload (file hoặc bundle) vào `sink`.
   * - Nếu đã có failure trước đó → reject ngay (socket có thể chết trước khi
   *   file kế tiếp được yêu cầu).
   * - Không cho nhận chồng hai payload cùng lúc ("A receive file is already
   *   active").
   * - Promise resolve khi đủ payload.size byte; reject khi lỗi.
   *
   * Tham số:
   *   payload        — {size, compressed}: kích thước + cờ nén của payload
   *   sink           — nơi ghi dữ liệu (ReceiveSink/BundleSink)
   *   progress       — callback báo số byte đã nhận của payload này
   *   chunkProgress   — (tùy chọn) callback theo từng chunk (position, length)
   *   strictLength   — bật cho bundle: mọi chunk phải có đúng độ dài tối đa
   *                    (chunk đầy CHUNK_SIZE, chunk cuối = phần còn lại)
   */
  receive(
    payload: DataPayload,
    sink: WritablePayload,
    progress: (fileBytes: number) => void,
    chunkProgress?: (position: number, length: number) => void,
    strictLength = false,
  ) {
    // A data socket can fail before the next file is requested, so surface the
    // recorded failure instead of waiting for data that will never arrive.
    if (this.failure) return Promise.reject(this.failure);
    if (this.active) throw new Error("A receive file is already active");
    return new Promise<void>((resolve, reject) => {
      this.active = {
        payload,
        sink,
        received: new Set(),
        bytes: 0,
        queue: Promise.resolve(),
        progress,
        strictLength,
        chunkProgress,
        resolve,
        reject,
      };
    });
  }

  /** Ném failure đã ghi nhận (nếu có) — checkpoint trước khi commit/next. */
  assertHealthy() {
    if (this.failure) throw this.failure;
  }

  /** Dừng vòng đọc trên mọi socket và fail lượt nhận đang chờ (nếu có). */
  stop() {
    this.stopped = true;
    this.fail(new Error("Data receiver stopped"));
  }

  /**
   * Vòng đọc cho một data socket (chạy nền):
   *  Bước 1: nhận khung đã mã hóa từ socket.
   *  Bước 2: chọn cờ nén: nếu noCompress của phiên bật → không nén; ngược
   *          lại lấy payload.compressed của file đang active (mặc định true).
   *  Bước 3: giải mã + giải nén: có cipherHandle → engine.decodeChunk (kiểm
   *          tra trần MAX_DECOMPRESSED_CHUNK_SIZE); không có → decodeLegacy
   *          (decrypt + decompress thủ công).
   *  Bước 4: tách phần đầu: phải >= 9 byte (8 byte vị trí + >=1 byte dữ
   *          liệu); đọc position u64 LE, chặn > MAX_SAFE_INTEGER; phần còn
   *          lại là dữ liệu chunk.
   *  Bước 5: accept(position, bytes) — xếp hàng kiểm tra/ghi sink.
   *  Lỗi: nếu đã stop thì thoát im lặng; ngược lại đánh dấu stopped và fail()
   *  toàn bộ lượt nhận.
   */
  private async read(socket: CrocSocket) {
    const engine = protocolEngine();
    while (!this.stopped) {
      try {
        const encrypted = await socket.receive();
        const compressed =
          !this.noCompress && (this.active?.payload.compressed ?? true);
        const payload =
          this.cipherHandle === undefined
            ? await this.decodeLegacy(engine, encrypted, compressed)
            : await engine.decodeChunk(
                this.cipherHandle,
                encrypted,
                compressed,
                MAX_DECOMPRESSED_CHUNK_SIZE,
              );
        if (payload.byteLength < 9)
          throw new Error("Received an invalid file chunk");
        const positionBig = new DataView(
          payload.buffer,
          payload.byteOffset,
          payload.byteLength,
        ).getBigUint64(0, true);
        if (positionBig > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error("Received a file position that is too large");
        }
        const position = Number(positionBig);
        const bytes = payload.subarray(8);
        await this.accept(position, bytes);
      } catch (error) {
        if (this.stopped) return;
        this.stopped = true;
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    }
  }

  /**
   * Đường giải mã tương thích khi engine không cung cấp cipherHandle:
   * decrypt bằng khóa phiên (AES-GCM) rồi decompress nếu cờ nén bật (có
   * kiểm tra trần MAX_DECOMPRESSED_CHUNK_SIZE).
   */
  private async decodeLegacy(
    engine: ReturnType<typeof protocolEngine>,
    encrypted: Uint8Array,
    compressed: boolean,
  ) {
    let payload = await engine.decrypt(encrypted, this.key);
    if (compressed) {
      payload = await engine.decompress(payload, MAX_DECOMPRESSED_CHUNK_SIZE);
    }
    return payload;
  }

  /**
   * Ghi nhận lỗi đầu tiên: reject lượt active hiện tại và xóa active để
   * các lần receive() sau thấy failure ngay.
   */
  private fail(error: Error) {
    this.failure ??= error;
    this.active?.reject(error);
    this.active = undefined;
  }

  /**
   * Xếp hàng xử lý một chunk (position, bytes) cho lượt nhận đang active.
   *
   * Các kiểm tra trong hàng đợi:
   *  1. Không có active → "Received file data before it was requested".
   *  2. Vị trí đã nhận trước đó → "Received a duplicate file chunk".
   *  3. Biên: position < 0, không căn lề CHUNK_SIZE, chunk rỗng, chunk >
   *     CHUNK_SIZE, hoặc position + length vượt payload.size → lỗi.
   *  4. strictLength (bundle): độ dài phải đúng bằng min(CHUNK_SIZE,
   *     payload.size - position) — chặn chia chunk nhỏ bất thường.
   *  5. Ghi sink tại position, cộng bytes, báo progress + chunkProgress.
   *  6. Nếu bytes === payload.size: hoàn tất (xóa active, resolve).
   *     Nếu bytes > payload.size: lỗi "more data than advertised".
   * Lỗi trong chuỗi queue được bắt để fail() + reject active, đồng thời trả
   * về promise queue để read() await và lan truyền lỗi.
   */
  private accept(position: number, bytes: Uint8Array) {
    const active = this.active;
    if (!active) throw new Error("Received file data before it was requested");
    active.queue = active.queue.then(async () => {
      if (active.received.has(position))
        throw new Error("Received a duplicate file chunk");
      if (
        position < 0 ||
        position % CHUNK_SIZE !== 0 ||
        bytes.byteLength === 0 ||
        bytes.byteLength > CHUNK_SIZE ||
        position + bytes.byteLength > active.payload.size ||
        (active.strictLength &&
          bytes.byteLength !==
            Math.min(CHUNK_SIZE, active.payload.size - position))
      ) {
        throw new Error(
          "Received a file chunk outside the advertised file size",
        );
      }
      active.received.add(position);
      await active.sink.writeAt(position, bytes);
      active.bytes += bytes.byteLength;
      active.progress(active.bytes);
      active.chunkProgress?.(position, bytes.byteLength);
      if (active.bytes === active.payload.size) {
        this.active = undefined;
        active.resolve();
      } else if (active.bytes > active.payload.size) {
        throw new Error("Received more data than the advertised file size");
      }
    });
    active.queue.catch((error) => {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.fail(failure);
      active.reject(failure);
    });
    return active.queue;
  }
}

/**
 * NHẬN FILE (RECIPIENT) — phiên Croc v11 Standard Mode.
 *
 * Thứ tự giao thức (các khối được đánh dấu bằng dải phân cách bên dưới):
 *   [1] Kiểm tra đầu vào & khởi tạo phiên Inspector
 *   [2] Vào phòng relay (control channel)
 *   [3] Gửi "handshake" + chạy PAKE phía initiator + HKDF + xác nhận 2 chiều
 *   [4] Mở data channels + trao đổi externalip (chốt kênh)
 *   [5] Nhận & validate fileinfo → người dùng chọn đích nhận
 *   [6] Tạo thư mục rỗng, lập kế hoạch bundle hay file lẻ
 *   [7] Vòng lặp nhận từng unit: bundle (>=4 file nhỏ) hoặc file lẻ
 *   [8] Kết thúc: finished 2 chiều, verify, dọn dẹp
 *
 * Tham số:
 *   secret    — mã croc (room + passphrase)
 *   settings  — cấu hình relay/timeout
 *   callbacks — onStatus/onOffer (bắt buộc: chọn đích)/onProgress/onFileComplete
 *   signal    — AbortSignal hủy
 * Trả về TransferOffer đã validate sau khi hoàn tất. Lỗi → báo bus + peer,
 * ném lại.
 */
export async function receiveFiles(options: {
  secret: string;
  settings: TransferSettings;
  callbacks: ReceiveCallbacks;
  signal?: AbortSignal;
}) {
  const { secret, settings, callbacks, signal } = options;
  // --------------------------------------------------------------------------
  // [1] KIỂM TRA ĐẦU VÀO & KHỞI TẠO PHIÊN
  // --------------------------------------------------------------------------
  checkProtocolCapabilities();
  const engine = protocolEngine();
  validateSecret(secret);
  const sessionStartedAt = Date.now();
  protocolEventBus.startSession({
    sessionId: `croc-recv-${sessionStartedAt}`,
    mode: "standard",
    direction: "receive",
  });
  protocolEventBus.setPakeStep("room", "active");
  // Suy ra room + passphrase và relay được chọn từ secret.
  const { room, passphrase } = await engine.codeComponents(secret);
  const relayIndex = await engine.relayIndex(
    secret,
    settings.relayAddresses.length,
  );
  let control: CrocSocket | undefined;
  let data: CrocSocket[] = [];
  let key: Uint8Array | undefined;
  let cipherHandle: number | undefined;
  let pakeHandle: number | undefined;
  let receiver: DataReceiver | undefined;
  try {
    // ------------------------------------------------------------------------
    // [2] VÀO PHÒNG RELAY — mở control channel tới phòng `room`.
    // ------------------------------------------------------------------------
    callbacks.onStatus?.("Connecting to relay…");
    const relay = await connectRelay(
      settings,
      room,
      controlPort(relayAddress(settings, relayIndex)),
      relayIndex,
      signal,
    );
    control = relay.socket;
    protocolEventBus.setPakeStep("room", "done");
    callbacks.onStatus?.("Waiting for sender…");
    // ------------------------------------------------------------------------
    // [3a] HANDSHAKE — gửi "handshake" báo sender bắt đầu bắt tay thật.
    // ------------------------------------------------------------------------
    await control.send(HANDSHAKE);

    // ------------------------------------------------------------------------
    // [3b] PAKE — recipient là initiator (vai trò 0), gửi pake1 {v, b, b2:
    //      curve, f: features}. Curve cố định "p256".
    // ------------------------------------------------------------------------
    protocolEventBus.setPakeStep("pake", "active");
    callbacks.onStatus?.("Authenticating code…");
    const curve = "p256";
    const pake = await engine.pakeInitWithIdentities(
      textEncoder.encode(passphrase),
      0,
      curve,
      PAKE_PURPOSE_TRANSFER,
      room,
      signal,
    );
    pakeHandle = pake.handle;
    await sendControl(control, {
      t: "pake",
      v: PAKE_PROTOCOL_VERSION,
      b: pake.bytes,
      b2: textEncoder.encode(curve),
      f: [BUNDLE_FEATURE],
    });
    // Nhận pake2 của sender: share (b) + salt 32 byte (b2).
    const peerPake = await receiveControl(control);
    if (peerPake.t !== "pake" || !peerPake.b || !peerPake.b2) {
      throw new Error("Sender did not complete the croc PAKE handshake");
    }
    requirePakeVersion(peerPake.v);
    if (peerPake.b2.byteLength !== PAKE_SALT_SIZE) {
      throw new Error(
        `Sender provided an invalid ${peerPake.b2.byteLength}-byte PAKE salt`,
      );
    }
    const finished = await engine.pakeUpdate(pake.handle, peerPake.b);
    protocolEventBus.setPakeStep("pake", "done");
    // ------------------------------------------------------------------------
    // [3c] HKDF — dẫn xuất khóa phiên + confirmationA/B từ shared secret,
    //      salt của sender và identities (room, curve, share hai phía).
    // ------------------------------------------------------------------------
    protocolEventBus.setPakeStep("hkdf", "active");
    const peerKeys = await engine.derivePeerKeys(
      finished.key,
      peerPake.b2,
      PAKE_PURPOSE_TRANSFER,
      room,
      curve,
      pake.bytes,
      peerPake.b,
    );
    protocolEventBus.setPakeStep("hkdf", "done");
    // ------------------------------------------------------------------------
    // [3d] XÁC NHẬN KHÓA — gửi confirmationA, nhận pake-confirm của sender,
    //      xác minh HMAC confirmationB. Lệch → nghi ngờ sai mã/MITM.
    // ------------------------------------------------------------------------
    protocolEventBus.setPakeStep("confirm", "active");
    await sendControl(control, {
      t: "pake-confirm",
      v: PAKE_PROTOCOL_VERSION,
      b: peerKeys.confirmationA,
    });
    const confirmationB = await receiveControl(control);
    if (confirmationB.t !== "pake-confirm" || !confirmationB.b) {
      throw new Error("Sender did not confirm the croc PAKE handshake");
    }
    requirePakeVersion(confirmationB.v);
    if (
      !(await engine.confirmPeerKey(peerKeys.confirmationB, confirmationB.b))
    ) {
      throw new Error("Sender PAKE confirmation failed");
    }
    protocolEventBus.setPakeStep("confirm", "done");
    protocolEventBus.setPakeStep("stream", "active");
    protocolEventBus.logEvent({
      kind: "pake",
      mode: "standard",
      title: `Xác thực PAKE v2 (${curve}) thành công`,
      detail: "Đang mở các kênh dữ liệu mã hóa AES-256-GCM",
    });
    key = peerKeys.key;
    cipherHandle = await engine.cipherInit(key);
    // ------------------------------------------------------------------------
    // [4a] MỞ DATA CHANNELS — các phòng `${room}-i` theo cổng trong banner.
    // ------------------------------------------------------------------------
    callbacks.onStatus?.("Opening transfer channels…");
    data = await openDataConnections(
      settings,
      room,
      dataPorts(relay.banner),
      relayIndex,
      signal,
    );
    // ------------------------------------------------------------------------
    // [4b] EXTERNALIP — gửi externalip (đã mã hóa, kèm share pake gốc trong b
    //      để tương thích CLI), chờ sender đáp externalip → kênh đã chốt.
    // ------------------------------------------------------------------------
    await sendControl(
      control,
      {
        t: "externalip",
        m: relay.externalIP,
        b: peerPake.b,
      },
      key,
    );
    const peerIP = await receiveControl(control, key);
    if (peerIP.t !== "externalip")
      throw new Error("Sender did not secure the channel");

    // ------------------------------------------------------------------------
    // [5] FILEINFO — nhận manifest từ sender (đã mã hóa), kiểm tra lỗi/từ
    //     chối, parse JSON, validate bằng validateSenderInfo, rồi xin người
    //     dùng chọn đích (onOffer). Không có đích → gửi control `error`
    //     "refusing files" và dừng.
    // ------------------------------------------------------------------------
    callbacks.onStatus?.("Waiting for file list…");
    const fileInfo = await receiveControl(control, key);
    if (fileInfo.t === "error")
      throw new Error(fileInfo.m || "Sender cancelled");
    if (fileInfo.t !== "fileinfo" || !fileInfo.b) {
      throw new Error("Sender did not provide file metadata");
    }
    const sender = JSON.parse(textDecoder.decode(fileInfo.b)) as SenderInfoWire;
    const offer = validateSenderInfo(sender);
    callbacks.onStatus?.("Review the incoming files");
    const destination = await callbacks.onOffer(offer);
    if (!destination) {
      await sendControl(control, { t: "error", m: "refusing files" }, key);
      throw new Error("Transfer refused");
    }

    // ------------------------------------------------------------------------
    // [6] CHUẨN BỊ NHẬN — tạo thư mục rỗng trước, khởi động DataReceiver
    //     (bắt đầu đọc nền trên các data socket), rồi lập kế hoạch chia unit:
    //     nếu hai bên hỗ trợ bundle và không phải text → planBundles (gom các
    //     nhóm file nhỏ đủ điều kiện >= 4 file); ngược lại mỗi file một unit.
    // ------------------------------------------------------------------------
    for (const folder of offer.emptyFolders) {
      await destination.createEmptyFolder(folder);
    }
    let totalTransferred = 0;
    let progressStarted = false;
    receiver = new DataReceiver(data, key, offer.noCompress, cipherHandle);
    const bundleState = new BundleLifecycle();
    const canBundle =
      (peerPake.f ?? []).includes(BUNDLE_FEATURE) && offer.bundleLimits;
    const units = canBundle
      ? planBundles(
          offer.files.map((file) => ({
            size: file.size,
            eligible:
              Boolean(file.bundleEligible) && file.hash.byteLength === 8,
            requested: true,
          })),
          effectiveBundleLimits(BUNDLE_LIMITS, canBundle),
        )
      : offer.files.map((_file, index) => [index]);

    // ------------------------------------------------------------------------
    // [7] VÒNG LẶP NHẬN TỪNG UNIT — mỗi phần tử của `units` là mảng index
    //     file: độ dài >= 4 → nhận dạng BUNDLE; ngược lại nhận FILE LẺ.
    // ------------------------------------------------------------------------
    for (const indices of units) {
      const fileIndex = indices[0];
      // ======================================================================
      // [7A] BUNDLE — nhiều file nhỏ gộp thành một payload liên tiếp.
      //      Luồng: bundle-request → bundle-offer → nhận data vào BundleSink →
      //      bundle-ready → verify hash tổng → commitMembers → bundle-done →
      //      bundle-closed.
      // ======================================================================
      if (indices.length >= 4) {
        checkAbort(signal);
        // Bước 1: cấp ID bundle kế tiếp (đơn điệu tăng) và tính offsets/size.
        const id = bundleState.lastID + 1;
        bundleState.request(id);
        const offsets: number[] = [];
        let size = 0;
        for (const index of indices) {
          offsets.push(size);
          size += offer.files[index].size;
        }
        // Bước 2: gửi `bundle-request` (id, indices, limits, MachineID...).
        const request = {
          id,
          indices,
          limits: BUNDLE_LIMITS,
          MachineID: machineID(),
          ReconnectVersion: 0,
        };
        await sendControl(
          control,
          {
            t: "bundle-request",
            b: textEncoder.encode(JSON.stringify(request)),
          },
          key,
        );
        // Bước 3: nhận `bundle-offer` từ sender và validate (id/size/hash/
        // compressed khớp yêu cầu và chính sách noCompress).
        const response = await receiveControl(control, key);
        if (response.t !== "bundle-offer")
          throw new Error(`Expected bundle offer, got ${response.t}`);
        const bundleOffer = validateBundleOffer(
          decodeBundleJSON(response.b),
          id,
          size,
          offer.noCompress,
        );
        bundleState.advance(id, "offer");
        // Bước 4: tạo BundleSink (RAM có biên <= 8 MiB) + bộ tính tiến độ
        // theo từng thành viên + BundleControlGuard giám sát control channel
        // trong lúc payload đang chạy.
        const sink = new BundleSink(size);
        const update = createBundleProgress(
          indices,
          offsets,
          offer.files.length,
          (index) => ({
            size: offer.files[index].size,
            name: offer.files[index].path,
          }),
          totalTransferred,
          offer.totalSize,
          callbacks,
          (bytes) => {
            totalTransferred = bytes;
          },
        );
        const guard = new BundleControlGuard(
          receiveControl(control, key),
          signal,
        );
        try {
          // Bước 5: bắt đầu nhận payload bundle vào RAM và gửi `bundle-ready`.
          progressStarted = true;
          update(0, 0);
          const received = receiver.receive(
            {
              size,
              compressed: bundleOffer.compressed,
            },
            sink,
            () => {},
            update,
            true,
          );
          // Attach rejection handling before ready can fail or cancellation fires.
          void received.catch(() => undefined);
          bundleState.advance(id, "ready");
          await sendControl(
            control,
            {
              t: "bundle-ready",
              b: textEncoder.encode(JSON.stringify({ id })),
            },
            key,
          );
          // Bước 6: chờ payload nhận xong (hoặc guard báo lỗi control sớm).
          await Promise.race([received, guard.failure]);
          await sink.finalize();
          // Bước 7: xác minh xxhash toàn payload so với bundle-offer.hash.
          await verifySink(sink, base64ToBytes(bundleOffer.hash), guard.signal);
          guard.check();
          receiver.assertHealthy();
          // Bước 8: tách payload thành từng file ra destination — commitMembers
          // kiểm tra hash từng thành viên trước khi mở đích, rồi ghi/verify/
          // commit từng file và gọi onFileComplete.
          await sink.commitMembers(
            offer.files,
            indices,
            offsets,
            destination,
            (index) => {
              receiver!.assertHealthy();
              callbacks.onFileComplete?.(offer.files[index].path);
            },
            guard.signal,
          );
          guard.check();
          receiver.assertHealthy();
          // Bước 9: báo `bundle-done`, cho phép guard chấp nhận bản tin đóng,
          // rồi chờ `bundle-closed` từ sender và validate.
          bundleState.advance(id, "done");
          guard.allowClosed();
          await sendControl(
            control,
            { t: "bundle-done", b: textEncoder.encode(JSON.stringify({ id })) },
            key,
          );
          const closed = await guard.next;
          if (closed.t !== "bundle-closed")
            throw new Error(`Expected bundle closed, got ${closed.t}`);
          validateBundleAck(decodeBundleJSON(closed.b), id);
          bundleState.advance(id, "closed");
          receiver.assertHealthy();
        } catch (error) {
          // Nếu guard đã hủy (control lỗi/bị hủy), ưu tiên báo lỗi của guard.
          guard.check();
          throw error;
        } finally {
          // Luôn gỡ guard, xả bộ nhớ sink.
          guard.dispose();
          await sink.abort();
        }
        continue;
      }
      // ======================================================================
      // [7B] FILE LẺ — giao thức recipientready → data → close-sender →
      //      close-recipient → verify → commit.
      // ======================================================================
      checkAbort(signal);
      const file = offer.files[fileIndex];
      const displayName = offer.kind === "text" ? "Text message" : file.path;
      // -- File rỗng (0 byte): không cần data; mở sink, finalize, verify hash
      //    rỗng, commit ngay.
      if (file.size === 0) {
        const sink = await destination.openFile(file);
        try {
          await sink.finalize();
          callbacks.onStatus?.(`Verifying ${displayName}`);
          await verifySink(sink, file.hash, signal);
          await sink.commit();
          callbacks.onFileComplete?.(displayName);
        } catch (error) {
          await sink.abort();
          throw error;
        }
        continue;
      }

      // -- File có dữ liệu: chuẩn bị sink đích + progress 0% lần đầu.
      callbacks.onStatus?.(`Receiving ${displayName}`);
      const sink = await destination.openFile(file);
      const beforeFile = totalTransferred;
      try {
        if (!progressStarted) {
          progressStarted = true;
          callbacks.onProgress?.({
            fileIndex,
            fileCount: offer.files.length,
            fileName: displayName,
            fileBytes: 0,
            fileSize: file.size,
            totalBytes: 0,
            totalSize: offer.totalSize,
          });
        }
        // Bước 1: đăng ký nhận file với DataReceiver (promise hoàn tất khi đủ
        // byte); progress cập nhật tổng, tốc độ và UI.
        const receivePromise = receiver.receive(file, sink, (fileBytes) => {
          totalTransferred = beforeFile + fileBytes;
          const elapsedSec = Math.max(0.05, (Date.now() - sessionStartedAt) / 1000);
          protocolEventBus.recordThroughput(
            totalTransferred,
            offer.totalSize,
            totalTransferred / elapsedSec,
          );
          callbacks.onProgress?.({
            fileIndex,
            fileCount: offer.files.length,
            fileName: displayName,
            fileBytes,
            fileSize: file.size,
            totalBytes: totalTransferred,
            totalSize: offer.totalSize,
          });
        });
        // Bước 2: gửi `recipientready` yêu cầu sender truyền file này. Ranges
        // rỗng = nhận toàn bộ từ đầu; kèm feature nén từng file nếu offer hỗ trợ.
        const request: RemoteFileRequestWire = {
          CurrentFileChunkRanges: [],
          FilesToTransferCurrentNum: fileIndex,
          MachineID: machineID(),
          ReconnectVersion: 0,
          Features: offer.perFileCompression
            ? [PER_FILE_COMPRESSION_FEATURE]
            : undefined,
        };
        await sendControl(
          control,
          {
            t: "recipientready",
            b: textEncoder.encode(JSON.stringify(request)),
          },
          key,
        );
        // Bước 3: chờ nhận đủ dữ liệu → finalize sink (flush/ghép).
        await receivePromise;
        await sink.finalize();
        // Bước 4: đóng file 2 chiều trên control channel: gửi `close-sender`,
        // chờ `close-recipient` (nhận `error` thay thế → ném lỗi).
        await sendControl(control, { t: "close-sender" }, key);
        const close = await receiveControl(control, key);
        if (close.t === "error") throw new Error(close.m || "Sender cancelled");
        if (close.t !== "close-recipient") {
          throw new Error(`Expected sender to close the file, got ${close.t}`);
        }
        // Bước 5: xác minh xxhash khớp hash sender khai báo rồi commit.
        callbacks.onStatus?.(`Verifying ${displayName}`);
        await verifySink(sink, file.hash, signal);
        await sink.commit();
        totalTransferred = beforeFile + file.size;
        callbacks.onFileComplete?.(displayName);
      } catch (error) {
        await sink.abort();
        throw error;
      }
    }

    // ------------------------------------------------------------------------
    // [8] KẾT THÚC PHIÊN — xác nhận data channels còn khỏe, trao đổi
    //     `finished` hai chiều với sender, đánh dấu hoàn tất trên Inspector.
    // ------------------------------------------------------------------------
    receiver.assertHealthy();
    await sendControl(control, { t: "finished" }, key);
    const finishedMessage = await receiveControl(control, key);
    if (finishedMessage.t !== "finished") {
      throw new Error(`Expected transfer completion, got ${finishedMessage.t}`);
    }
    protocolEventBus.setPakeStep("stream", "done");
    protocolEventBus.finishSession(
      true,
      `Đã nhận xong ${offer.files.length} tệp (${offer.totalSize} bytes) qua Croc v11`,
    );
    callbacks.onStatus?.("Transfer complete");
    return offer;
  } catch (error) {
    // Lỗi: báo bus, cố gắng báo peer qua control `error`, ném lại.
    protocolEventBus.finishSession(false, errorMessage(error));
    await reportPeerError(control, key, error);
    throw error;
  } finally {
    // Dọn dẹp: dừng DataReceiver, nhả handle PAKE/cipher, đóng mọi socket.
    receiver?.stop();
    if (pakeHandle !== undefined)
      await engine.pakeRelease(pakeHandle).catch(() => undefined);
    if (cipherHandle !== undefined) {
      await engine.cipherRelease(cipherHandle).catch(() => {});
    }
    closeAll(control, data);
  }
}
