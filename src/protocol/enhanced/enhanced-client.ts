/**
 * @file enhanced-client.ts
 * @description Lõi giao thức Enhanced Mode (CrocFlow): truyền thư mục mã hóa đầu cuối qua
 * hai kênh Relay song song (Dual-Relay) kèm Resume Cache và Failover động.
 *
 * TỔNG QUAN FILE (rất chi tiết):
 * ---------------------------------------------------------------------------------------------
 * 1. MỤC ĐÍCH
 *    Cài đặt cả hai phía của Enhanced Mode:
 *      - `sendEnhancedTransfer(...)`: máy gửi (sender) — dựng Folder Manifest, bắt tay PAKE
 *        SPAKE2 P-256, dẫn xuất khóa AES-256-GCM qua HKDF, gửi Manifest, nhận `resume-plan`
 *        từ máy nhận, lập lịch chia Chunk chẵn/lẻ qua Relay Alpha/Beta, gửi Chunk đã mã hóa,
 *        theo dõi ACK, tự động Failover khi một lane đứt/treo, chờ `complete` và tổng kết.
 *      - `receiveEnhancedTransfer(...)`: máy nhận (receiver) — chủ động khởi tạo PAKE
 *        (`pake-init` lặp thích nghi), xác thực `pake-confirm`, nhận Manifest, đối chiếu
 *        IndexedDB Resume Cache để tính `resume-plan`, nhận Chunk, xác minh SHA-256 từng Chunk,
 *        lưu cache + gửi `chunk-ack`, ghép tệp & xác minh SHA-256 toàn tệp, phát `complete`.
 *
 * 2. PHÒNG (ROOM) XÁC ĐỊNH TỪ CODEPHRASE
 *    `deriveEnhancedRoom(codephrase)` băm `crocflow-enhanced-room::<codephrase>` bằng SHA-256
 *    và lấy 20 ký tự hex đầu, thêm tiền tố `cf-` (dạng `cf-<20 hex>`). Hai máy cùng Codephrase
 *    luôn vào cùng phòng trên Relay mà không cần signaling. Với Public Croc Relay, mỗi lane dùng
 *    phòng `${room}-alpha` / `${room}-beta` trên Relay Node khác nhau (xem openPublicCrocChannel).
 *
 * 3. HAI LOẠI KÊNH RELAY (LANES: "alpha" / "beta")
 *    - `public`: kết nối qua Bridge Server (`/ws` + CrocSocket) tới Public Croc Relay node.
 *      Cặp node Alpha/Beta chọn xác định bằng `resolvePublicDualRelayPlan` (alphaIndex từ băm
 *      Codephrase, betaIndex = kế tiếp vòng tròn). Nếu chỉ có 1 node thì tự thu gọn về 1 kênh Alpha.
 *    - `local-lab` / mặc định: WebSocket trực tiếp tới `/ws-dual` của Local Dual-Relay Lab
 *      (`openLocalWsChannel`), lane nằm trong query `channel=alpha|beta&room=...&role=...`.
 *      Lab phát thêm sự kiện `peer_count` để máy nhận phát lại `pake-init` ngay khi máy gửi vào phòng.
 *    `openEnhancedChannels` mở song song Alpha (và Beta nếu bật dual), tự thu gọn an toàn nếu một
 *    kênh thất bại; `effectiveDualRelay` chỉ true khi cả hai kênh đều sống.
 *
 * 4. BẮT TAY PAKE, KHÓA VÀ MÃ HÓA
 *    - Receiver tạo Pake(role=0), gửi `pake-init` (kèm sessionId + pakeB64) trên mọi kênh sống,
 *      lặp lại theo `scheduleAdaptiveRetry` (350ms trong ~5 lần đầu, sau đó 750ms rồi 1500ms)
 *      và phát lại ngay khi `peer_count >= 2`. Idempotent: cùng một `pakeInitMsg` được phát lại.
 *    - Sender chờ `pake-init`, tạo Pake(role=1), gửi `pake-reply` (pakeB64 + saltB64 + confirmB64)
 *      trên mọi kênh sống; nếu nhận lại `pake-init` trùng sessionId thì phát lại reply (giới hạn
 *      >= 250ms/lần); chờ `pake-confirm` khớp sessionId rồi xác thực confirmA.
 *    - Hai bên gọi `derivePeerKeys` (HKDF-SHA-256) từ bí mật PAKE + salt + room + transcript
 *      (initBytes, finished/reply bytes) để có khóa AES-256-GCM và confirmationA/B.
 *    - Sau khi có khóa, MỌI payload được đóng gói bằng AES-GCM (IV 12 byte ngẫu nhiên) thành
 *      WirePlainMessage `{ type: "encrypted", ivB64, ctB64 }` (`encryptPayload`/`decryptPayload`).
 *    - Các loại payload đã giải mã (`DecryptedPayload.kind`):
 *        `manifest`    — Folder Manifest + dualRelay + senderLanes (sender -> receiver).
 *        `resume-plan` — missingIndices, skippedCount, newFilePaths, dualRelayAccepted,
 *                        activeLanes (receiver -> sender).
 *        `chunk`       — globalIndex, lane, rerouted, dataB64 (sender -> receiver).
 *        `chunk-ack`   — globalIndex, lane (receiver -> sender, sau khi SHA-256 hợp lệ).
 *        `lane-down`   — lane (receiver -> sender khi một kênh đứt giữa phiên).
 *        `complete`    — totalVerified (receiver -> sender sau khi ghép & xác minh toàn tệp).
 *        `error`       — message (từ chối/ lỗi phía nhận).
 *
 * 5. LẬP LỊCH, PIPELINING, FAILOVER VÀ WATCHDOG (phía gửi)
 *    - `DualRelayScheduler` phân Chunk chẵn -> Alpha, lẻ -> Beta; mỗi lane có một worker
 *      (`runLaneWorker`) gửi gối đầu tối đa `MAX_IN_FLIGHT_PER_LANE = 4` Chunk chờ ACK.
 *    - `ackLoop` đọc nền `chunk-ack` -> `scheduler.markDelivered`, cộng byte, đánh thức worker;
 *      nhận `lane-down` -> Failover tương ứng; nhận `complete` -> `markRemainingDelivered`
 *      (chốt các Chunk còn thiếu ACK do bị vượt mặt) rồi resolve finished.
 *    - Failover: `triggerLaneFailover(lane, reason)` đóng kênh hỏng, gọi
 *      `scheduler.triggerAlphaFailover/triggerBetaFailover` để chuyển Chunk chưa xong sang lane
 *      sống, cập nhật Inspector, đánh thức worker để phát bù (`rerouted = true`).
 *    - Watchdog (`stallWatchdogTimer`, tick 500ms): nếu một lane có Chunk in-flight nhưng chưa
 *      xác nhận peer sau `UNCONFIRMED_LANE_STALL_MS = 2500ms` (lane chưa ghép cặp/zombie) hoặc
 *      đã ghép cặp cả hai lane mà im lặng ACK quá `CONFIRMED_LANE_STALL_MS = 12000ms` khi lane
 *      kia còn sống -> tự động Failover.
 *
 * 6. LUỒNG NHẬN, RESUME CACHE VÀ HOÀN TẤT (phía nhận)
 *    - Receiver đối chiếu Manifest với IndexedDB Resume Cache (`cache.loadMap()` +
 *      `computeResumePlan`), ghép các Chunk `skippedChunks` từ cache vào bộ đệm, rồi gửi
 *      `resume-plan` (gồm `missingIndices`, `activeLanes` đã thương lượng, `dualRelayAccepted`).
 *    - Vòng nhận Chunk: giải mã, tra Manifest, nếu trùng thì phát lại `chunk-ack` (chống kẹt
 *      cửa sổ in-flight); nếu mới thì xác minh SHA-256 khớp `desc.sha256` (lệch -> ném lỗi),
 *      lưu cache ngay, gửi `chunk-ack` trên đúng lane nhận, cập nhật Inspector/tiến trình.
 *    - Sau khi đủ mọi Chunk: ghép từng tệp theo offset, băm SHA-256 toàn tệp so với
 *      `fileEntry.fileSha256`, phát `complete` trên mọi kênh còn sống, gọi `flush()` để đẩy hết
 *      khung khỏi hàng đợi CrocSocket trước khi đóng kết nối.
 *
 * 7. HAI DEMO LOOPBACK (chạy thật qua /ws-dual)
 *    - `runLoopbackDualRelayFailoverDemo`: sender + receiver thật, tự kích hoạt
 *      `simulateAlphaDisconnect()` ở ~45% Chunk để minh họa Failover giữa phiên.
 *    - `runLoopbackFolderResumeDemo`: 2 giai đoạn — GĐ1 nhận 6 Chunk rồi đứt (ghi IndexedDB),
 *      GĐ2 thêm tệp mới, kết nối lại, bỏ qua Chunk đã cache, chỉ tải phần thiếu + tệp mới.
 * ---------------------------------------------------------------------------------------------
 */
import {
  buildFolderManifest,
  computeResumePlan,
  makeChunkCacheKey,
  sha256Hex,
  type FolderManifest,
  type ManifestChunkDescriptor,
  type ManifestInputFile,
  type ResumePlan,
} from "./manifest";
import { DualRelayScheduler, type RelayLane } from "./dual-relay-scheduler";
import { clearResumeCache, loadVerifiedChunkMap, saveVerifiedChunk } from "./resume-cache";
import { protocolEventBus } from "../event-bus";
import { calculateManifestFileProgress, type FileProgress } from "../../lib/metrics";
import { bridgeWsURL } from "../../lib/bridge-origin";
import { publicRelayUnavailableMessage } from "../../lib/bridge-client";
import { relayIndex } from "../croc/codephrase";
import { randomBytes } from "../croc/bytes";
import { confirmPeerKey, derivePeerKeys } from "../croc/key";
import { Pake } from "../croc/pake";
import { connectRelay, controlPort } from "../croc/relay";
import { hasNativeDirectTcp } from "../croc/native-tcp";
import type { CrocSocket } from "../croc/transport";
import {
  extractRelayHost,
  isLocalLabProfile,
  resolveStreamPairRtts,
  type RelayProfileMode,
} from "../../lib/relay-manager";

/** Bộ mã hóa/giải mã UTF-8 dùng chung khi chuyển JSON <-> byte và mã hóa nội dung PAKE. */
const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Giao diện tối thiểu tương thích WebSocket trình duyệt, cho phép tiêm (inject) WebSocket giả
 * trong kiểm thử hoặc môi trường Node qua tham số `wsFactory`.
 */
export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

/** Hàm nhà máy tạo WebSocketLike từ URL (mặc định dùng WebSocket toàn cục). */
export type WebSocketFactory = (url: string) => WebSocketLike;

/**
 * Trừu tượng hóa kho lưu Chunk đã xác thực phía máy nhận:
 * - `loadMap()`: nạp toàn bộ khóa -> dữ liệu Chunk đã cache (mặc định IndexedDB).
 * - `save(...)`: lưu một Chunk vừa xác minh SHA-256.
 * Cho phép thay bằng cache bộ nhớ trong demo loopback mà không đụng logic giao thức.
 */
export interface ChunkCacheAdapter {
  loadMap(): Promise<Map<string, Uint8Array>>;
  save(params: {
    sessionKey: string;
    filePath: string;
    chunkIndexInFile: number;
    sha256: string;
    data: Uint8Array;
  }): Promise<void>;
}

/** Adapter mặc định phía trình duyệt: dùng Resume Cache IndexedDB (resume-cache.ts). */
const browserIndexedDbCache: ChunkCacheAdapter = {
  loadMap: () => loadVerifiedChunkMap(),
  save: (params) => saveVerifiedChunk(params),
};

/**
 * Điều khiển phiên gửi Enhanced trả về cho UI qua callback `onHandleReady`:
 * - `simulateAlphaDisconnect()`: mô phỏng/ép ngắt Relay Alpha để demo Failover.
 * - `cancel()`: hủy phiên (abort controller nội bộ, đóng kênh, đánh thức worker lỗi).
 */
export interface EnhancedControlHandle {
  simulateAlphaDisconnect: () => void;
  cancel: () => void;
}

/**
 * Số liệu tiến trình phát ra qua `onProgress` cho cả sender và receiver:
 * - completedChunks/totalChunks/bytesTransferred/totalBytes/speedBps: tiến độ & tốc độ.
 * - resumedChunks: số Chunk bỏ qua nhờ Resume Cache.
 * - alphaChunks/betaChunks: số Chunk đã giao thành công qua từng lane.
 * - failoverChunks: số Chunk đã chuyển hướng do Failover.
 * - alphaAlive / betaAlive?: trạng thái sống của lane; betaAlive = undefined khi chạy đơn kênh Alpha.
 * - fileProgress?: tiến trình chi tiết theo từng tệp (tính bởi calculateManifestFileProgress).
 */
export interface EnhancedProgress {
  completedChunks: number;
  totalChunks: number;
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  resumedChunks: number;
  alphaChunks: number;
  betaChunks: number;
  failoverChunks: number;
  alphaAlive: boolean;
  betaAlive?: boolean;
  fileProgress?: FileProgress[];
}

/**
 * Cấu hình Public Croc Relays do Bridge Server cung cấp:
 * - bridgeURL: địa chỉ WebSocket của Bridge (`/ws`) để mở CrocSocket.
 * - relayAddresses: danh sách địa chỉ các Public Croc Relay node (`host:port`).
 * - relayPassword: mật khẩu relay dùng khi kết nối Croc.
 */
export interface PublicRelaySettings {
  bridgeURL: string;
  relayAddresses: string[];
  relayPassword: string;
}

/**
 * Kế hoạch chọn cặp Relay công cộng xác định cho Alpha/Beta từ Codephrase:
 * - alphaIndex/betaIndex: chỉ số node trong relayAddresses.
 * - alphaHost/betaHost: host tương ứng (đã tách bởi extractRelayHost).
 * - alphaPort/betaPort: cổng điều khiển (controlPort) của từng node.
 * - dualRelaySupported: true khi có >= 2 node (nếu không, Beta trùng Alpha và thu gọn 1 kênh).
 */
export interface PublicDualRelayPlan {
  alphaIndex: number;
  betaIndex: number;
  alphaHost: string;
  betaHost: string;
  alphaPort: string;
  betaPort: string;
  dualRelaySupported: boolean;
}

/**
 * Một tệp hoàn chỉnh đã nhận & xác minh SHA-256 phía receiver:
 * relativePath (đường dẫn tương đối đã làm sạch), name, mimeType, size, sha256 (băm toàn tệp),
 * bytes (nội dung đã ghép từ các Chunk theo offset).
 */
export interface ReceivedEnhancedFile {
  relativePath: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  bytes: Uint8Array;
}

/**
 * Kết quả trả về của sendEnhancedTransfer:
 * manifest đã gửi, số Chunk resume bỏ qua, số Chunk giao qua Alpha/Beta, số Chunk bị reroute
 * do Failover và tổng thời gian phiên (ms).
 */
export interface EnhancedSendResult {
  manifest: FolderManifest;
  resumedChunks: number;
  alphaDelivered: number;
  betaDelivered: number;
  failoverRerouted: number;
  durationMs: number;
}

/**
 * Kết quả trả về của receiveEnhancedTransfer:
 * manifest nhận được, resumePlan đã tính, danh sách tệp đã ghép & xác thực,
 * số Chunk nhận qua từng lane theo payload, tổng thời gian phiên (ms).
 */
export interface EnhancedReceiveResult {
  manifest: FolderManifest;
  resumePlan: ResumePlan;
  files: ReceivedEnhancedFile[];
  alphaReceived: number;
  betaReceived: number;
  durationMs: number;
}

/**
 * Các gói tin "vỏ" (chưa mã hóa hoặc đã mã hóa) truyền trên relay:
 * - `pake-init`: receiver -> sender, khởi tạo SPAKE2 (sessionId + pakeB64).
 * - `pake-reply`: sender -> receiver, phản hồi PAKE kèm salt + xác nhận confirmB.
 * - `pake-confirm`: receiver -> sender, xác nhận confirmA hoàn tất bắt tay.
 * - `encrypted`: vỏ AES-256-GCM chứa JSON của DecryptedPayload (ivB64 + ctB64).
 * - `peer_count`: sự kiện của lab /ws-dual cho biết số peer hiện trong phòng theo kênh.
 */
type WirePlainMessage =
  | { type: "pake-init"; sessionId: string; pakeB64: string }
  | {
      type: "pake-reply";
      sessionId: string;
      pakeB64: string;
      saltB64: string;
      confirmB64: string;
    }
  | { type: "pake-confirm"; sessionId: string; confirmB64: string }
  | { type: "encrypted"; ivB64: string; ctB64: string }
  | { type: "peer_count"; channel: RelayLane; roomId: string; count: number };

/**
 * Tập payload JSON nằm BÊN TRONG vỏ `encrypted` (sau khi giải mã AES-GCM):
 * - `manifest`: Folder Manifest + cờ dualRelay + danh sách senderLanes khả dụng.
 * - `resume-plan`: kế hoạch resume từ receiver (missingIndices, skippedCount, newFilePaths)
 *                  kèm kết quả thương lượng lane (dualRelayAccepted, activeLanes).
 * - `chunk`: dữ liệu một Chunk (globalIndex, lane gửi, rerouted, dataB64).
 * - `chunk-ack`: xác nhận Chunk đã qua kiểm tra SHA-256 (globalIndex, lane).
 * - `lane-down`: receiver báo một kênh vừa đứt để sender chủ động Failover (lane).
 * - `complete`: receiver xác nhận đã ghép & kiểm tra xong toàn bộ (totalVerified).
 * - `error`: thông báo lỗi/từ chối (message).
 */
type DecryptedPayload =
  | { kind: "manifest"; manifest: FolderManifest; dualRelay: boolean; senderLanes?: RelayLane[] }
  | {
      kind: "resume-plan";
      missingIndices: number[];
      skippedCount: number;
      newFilePaths: string[];
      dualRelayAccepted?: boolean;
      activeLanes?: RelayLane[];
    }
  | {
      kind: "chunk";
      globalIndex: number;
      lane: RelayLane;
      rerouted: boolean;
      dataB64: string;
    }
  | { kind: "chunk-ack"; globalIndex: number; lane: RelayLane }
  | { kind: "lane-down"; lane: RelayLane }
  | { kind: "complete"; totalVerified: number }
  | { kind: "error"; message: string };

/**
 * Mã hóa mảng byte sang Base64:
 * - Ưu tiên Buffer khi chạy trong Node/Electron (nhanh, native).
 * - Fallback trình duyệt: chuyển từng khối 0x8000 byte sang chuỗi nhị phân rồi btoa
 *   (chia khối để tránh tràn call stack khi spread mảng lớn).
 */
function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * Giải mã chuỗi Base64 về Uint8Array:
 * - Ưu tiên Buffer trong Node, trả view trên bộ đệm của Buffer.
 * - Fallback trình duyệt: atob rồi chép từng ký tự sang mảng byte.
 */
function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Sao chép Uint8Array sang ArrayBuffer độc lập (đúng phạm vi byte) để truyền cho Web Crypto.
 * Cần thiết vì crypto.subtle yêu cầu BufferSource và tránh lỗi khi view là subarray.
 */
function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

/**
 * Dẫn xuất tên phòng (room) xác định từ Codephrase:
 *   SHA-256("crocflow-enhanced-room::" + codephrase.trim()) -> 20 ký tự hex đầu -> "cf-<20hex>".
 * Hai máy cùng Codephrase luôn tính ra cùng room mà không cần trao đổi kênh phụ.
 */
export async function deriveEnhancedRoom(codephrase: string): Promise<string> {
  const digest = await sha256Hex(enc.encode(`crocflow-enhanced-room::${codephrase.trim()}`));
  return `cf-${digest.slice(0, 20)}`;
}

/**
 * Import khóa AES thô (32 byte) vào Web Crypto dưới dạng CryptoKey AES-GCM
 * (extractable = false, chỉ cho phép encrypt/decrypt).
 */
async function importAesGcmKey(rawKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    toArrayBuffer(rawKey),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Mã hóa một payload JSON thành vỏ WirePlainMessage `{ type: "encrypted", ivB64, ctB64 }`:
 *   Bước 1: Sinh IV 12 byte ngẫu nhiên (crypto.getRandomValues) — bắt buộc mới mỗi lần mã hóa.
 *   Bước 2: Chuyển payload sang JSON bytes UTF-8.
 *   Bước 3: Mã hóa AES-256-GCM (iv + khóa AES) bằng Web Crypto.
 *   Bước 4: Trả vỏ encrypted với IV và ciphertext (kèm tag GCM) mã Base64.
 */
async function encryptPayload(aesKey: CryptoKey, payload: DecryptedPayload): Promise<WirePlainMessage> {
  // Bước 1: IV ngẫu nhiên 12 byte.
  const iv = crypto.getRandomValues(new Uint8Array(12));
  // Bước 2: JSON -> bytes.
  const plainBytes = enc.encode(JSON.stringify(payload));
  // Bước 3: Mã hóa AES-GCM.
  const ctBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(plainBytes),
  );
  // Bước 4: Đóng gói Base64.
  return {
    type: "encrypted",
    ivB64: bytesToBase64(iv),
    ctB64: bytesToBase64(new Uint8Array(ctBuf)),
  };
}

/**
 * Giải mã vỏ `encrypted` trở lại payload DecryptedPayload:
 *   Bước 1: Kiểm tra msg phải có type "encrypted"; nếu không -> ném lỗi (gói bất ngờ).
 *   Bước 2: Giải Base64 IV và ciphertext.
 *   Bước 3: Giải mã AES-GCM (xác thực tag; sai khóa/sai dữ liệu sẽ ném lỗi).
 *   Bước 4: Decode UTF-8 và JSON.parse thành DecryptedPayload.
 */
async function decryptPayload(aesKey: CryptoKey, msg: WirePlainMessage): Promise<DecryptedPayload> {
  // Bước 1: Chặn gói không phải vỏ mã hóa khi phiên đã có khóa.
  if (msg.type !== "encrypted") {
    throw new Error(`Gói tin bất ngờ khi kênh đã mã hóa: ${msg.type}`);
  }
  // Bước 2: Giải mã Base64.
  const iv = base64ToBytes(msg.ivB64);
  const ct = base64ToBytes(msg.ctB64);
  // Bước 3: Giải mã AES-GCM.
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(ct),
  );
  // Bước 4: JSON -> đối tượng payload.
  return JSON.parse(dec.decode(new Uint8Array(plainBuf))) as DecryptedPayload;
}

/**
 * Hàng đợi bất đồng bộ FIFO cho các gói tin đến từ nhiều kênh Relay:
 * - `push(item)`: nếu đang có consumer chờ thì đánh thức ngay (resolve), nếu không thì xếp hàng;
 *   sau khi hàng đợi đã đóng (lỗi) thì bỏ qua mọi item mới.
 * - `close(err)`: ghi nhớ lỗi và reject toàn bộ consumer đang chờ; các lần `next()` sau
 *   sẽ reject ngay với lỗi này. Chỉ ghi nhận lỗi đầu tiên (idempotent).
 * - `next()`: lấy item đầu hàng đợi (Promise đã resolve), hoặc trả Promise chờ item kế tiếp;
 *   nếu đã đóng thì reject lỗi đóng.
 * Nhờ lớp này, các vòng handshake/ackLoop có thể viết tuần tự `await incoming.next()` mà
 * không phụ thuộc callback onmessage của WebSocket.
 */
class AsyncMessageQueue<T> {
  private items: T[] = [];
  private waiters: Array<{ resolve: (val: T) => void; reject: (err: Error) => void }> = [];
  private closedError: Error | null = null;

  /** Đẩy một item vào hàng đợi hoặc giao trực tiếp cho waiter đầu tiên đang chờ. */
  push(item: T) {
    if (this.closedError) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(item);
    } else {
      this.items.push(item);
    }
  }

  /** Đóng hàng đợi kèm lỗi: reject mọi waiter đang chờ; giữ lỗi đầu tiên. */
  close(err: Error) {
    if (this.closedError) return;
    this.closedError = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(err);
    }
  }

  /** Lấy item kế tiếp (ngay nếu có sẵn, hoặc chờ tới khi được push/close). */
  next(): Promise<T> {
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift()!);
    }
    if (this.closedError) {
      return Promise.reject(this.closedError);
    }
    return new Promise<T>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }
}

/**
 * Giao diện thống nhất cho một kênh Relay (Relay Alpha hoặc Relay Beta),
 * trừu tượng hóa sự khác biệt giữa WebSocket lab cục bộ (`/ws-dual`) và CrocSocket qua Bridge Server (`/ws`).
 */
interface RelayChannelConnection {
  lane: RelayLane;
  alive: boolean;
  sendJson: (msg: WirePlainMessage) => void;
  /** Đợi toàn bộ dữ liệu đang xếp hàng trong socket được đẩy hết ra mạng trước khi đóng kênh. */
  flush?: () => Promise<void>;
  close: () => void;
}

/**
 * Kích thước cửa sổ pipelining tối đa trên mỗi kênh Relay (`MAX_IN_FLIGHT_PER_LANE = 4`):
 * cho phép gửi gối đầu tối đa 4 Chunk chưa có `chunk-ack` thay vì chờ từng Chunk một (1 Chunk/RTT).
 * Giá trị 4 cân bằng giữa thông lượng (4 Chunk mỗi vòng RTT) và lượng dữ liệu phải phát lại
 * khi Failover (tối đa 4 Chunk in-flight/lane). Trong runLaneWorker, khi bộ đếm in-flight của
 * lane đạt ngưỡng này, worker ngủ chờ `wakeWorkers()` (được gọi khi có chunk-ack/Failover).
 */
const MAX_IN_FLIGHT_PER_LANE = 4;
/** Chu kỳ lặp gửi lại `pake-init` ban đầu (350ms) trước khi giãn dần khi chờ lâu. */
const PAKE_INIT_RETRY_MS = 350;
/** Thời gian chờ tối đa khi mở kết nối tới một Public Croc Relay node (12 giây, dùng trong openPublicCrocChannel). */
const PUBLIC_CONNECT_TIMEOUT_MS = 12_000;
/** Thời gian tối đa chờ phản hồi trên một lane chưa từng có gói peer trước khi failover sang lane sống (2.5 giây). */
const UNCONFIRMED_LANE_STALL_MS = 2_500;
/** Thời gian tối đa chờ ACK trên lane đã hoạt động khi lane còn lại đang khỏe mạnh (12 giây). */
const CONFIRMED_LANE_STALL_MS = 12_000;

/**
 * Lên lịch lặp thích nghi (adaptive backoff) để bắt tay nhanh trong vài giây đầu (350ms)
 * và tránh bơm hàng trăm gói trùng lặp vào bộ đệm TCP nếu một bên vào phòng trễ 30-60s.
 *
 * Chi tiết lịch:
 *   - Lần 1..5   (attempts < 5):  lặp mỗi PAKE_INIT_RETRY_MS = 350ms.
 *   - Lần 6..12  (attempts < 12): lặp mỗi 750ms.
 *   - Từ lần 13 trở đi:           lặp mỗi 1500ms.
 *
 * Từng bước:
 *   Bước 1: Trả về hàm hủy (cancel) cho nơi gọi; gọi hàm này sẽ dừng vòng lặp và xóa timer.
 *   Bước 2: `scheduleNext()` tính độ trễ theo số lần đã thử, hẹn timer; khi timer cháy:
 *           nếu chưa dừng thì tăng attempts, gọi `fn()` rồi hẹn lần kế tiếp.
 *   Bước 3: Gọi `unref()` nếu có (Node) để timer không giữ tiến trình sống sót.
 *   Bước 4: Khởi động ngay `scheduleNext()` để lần gọi đầu tiên xảy ra sau 350ms.
 */
function scheduleAdaptiveRetry(fn: () => void): () => void {
  let stopped = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = () => {
    if (stopped) return;
    // Bước 2: Chọn độ trễ thích nghi theo số lần đã thử.
    const delay = attempts < 5 ? PAKE_INIT_RETRY_MS : attempts < 12 ? 750 : 1500;
    timer = setTimeout(() => {
      if (stopped) return;
      attempts += 1;
      fn();
      scheduleNext();
    }, delay);
    // Bước 3: Không giữ event loop (Node).
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  // Bước 4: Bắt đầu chuỗi hẹn giờ.
  scheduleNext();
  // Bước 1: Hàm hủy.
  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

/**
 * URL cơ sở mặc định cho kênh WebSocket `/ws-dual`:
 * - Ngoài trình duyệt (Node/test): `ws://127.0.0.1:3000/ws-dual`.
 * - Trong trình duyệt: ghép từ gốc Bridge WebSocket qua bridgeWsURL("/ws-dual").
 */
function defaultWsBaseUrl(): string {
  if (typeof window === "undefined") {
    return "ws://127.0.0.1:3000/ws-dual";
  }
  return bridgeWsURL("/ws-dual");
}

/** Hàm nhà máy WebSocket mặc định: tạo WebSocket toàn cục của trình duyệt (ép kiểu về WebSocketLike). */
function defaultWebSocketFactory(url: string): WebSocketLike {
  return new WebSocket(url) as unknown as WebSocketLike;
}

/**
 * Resolves deterministic Public Croc Relay endpoints for Dual-Relay Alpha and Beta lanes
 * from the shared Codephrase so both peers always rendezvous without external signaling.
 *
 * Cơ chế ghép cặp xác định (deterministic pairing):
 * - `alphaIndex`: dẫn xuất từ hàm băm `Codephrase` qua `relayIndex()`, đảm bảo máy gửi và máy nhận
 *   tự động gặp nhau trên cùng một Public Relay Node mà không cần máy chủ điều phối trung tâm.
 * - `betaIndex = (alphaIndex + 1) % N`: chọn node kế tiếp khác hẳn Alpha khi có từ 2 node trở lên.
 * - Thu gọn về 1 kênh (`dualRelaySupported = N >= 2`): nếu chỉ có 1 Relay Node công cộng, tuyệt đối
 *   không mở 2 luồng vào cùng một node mà thu gọn an toàn về `Relay Alpha` (`betaIndex = alphaIndex`).
 */
export async function resolvePublicDualRelayPlan(
  codephrase: string,
  relayAddresses: string[],
): Promise<PublicDualRelayPlan> {
  // Bước 1: Phải có ít nhất một Relay công cộng được cấu hình.
  if (relayAddresses.length === 0) {
    throw new Error("Chưa có cấu hình Relay Croc công cộng.");
  }
  // Bước 2: Chuẩn hóa Codephrase và băm ra chỉ số node Alpha (cả hai máy cùng ra một kết quả).
  const normalizedCode = codephrase.trim();
  const alphaIndex = await relayIndex(normalizedCode, relayAddresses.length);
  // Bước 3: Dual-Relay chỉ khả thi khi có >= 2 node; chọn Beta là node kế tiếp vòng tròn.
  const dualRelaySupported = relayAddresses.length >= 2;
  const betaIndex = dualRelaySupported ? (alphaIndex + 1) % relayAddresses.length : alphaIndex;
  // Bước 4: Tách host/cổng điều khiển của từng node và trả kế hoạch.
  const alphaAddr = relayAddresses[alphaIndex];
  const betaAddr = relayAddresses[betaIndex];

  return {
    alphaIndex,
    betaIndex,
    alphaHost: extractRelayHost(alphaAddr),
    betaHost: extractRelayHost(betaAddr),
    alphaPort: controlPort(alphaAddr),
    betaPort: controlPort(betaAddr),
    dualRelaySupported,
  };
}

/**
 * Chuẩn bị ngữ cảnh kết nối và cặp giá trị RTT thực tế cho Enhanced Mode theo Relay Profile:
 * - `Local Dual-Relay Lab`: không cần danh sách relay công cộng, chỉ lấy RTT đo được của nút lab Alpha/Beta.
 * - `Public Croc Relays`: kiểm tra Bridge Server đã sẵn sàng danh sách relay chưa, tính cặp Alpha/Beta
 *   từ `resolvePublicDualRelayPlan`, rồi lấy RTT đo thực tế (hoặc `null`) cho Protocol Inspector.
 */
export async function prepareEnhancedRelayContext(params: {
  codephrase: string;
  relayProfile: RelayProfileMode;
  bridgeConfig: { relayAddresses: string[]; relayPassword: string } | null;
  latencies: Record<string, number | null>;
  locale?: "vi" | "en";
}): Promise<{
  publicRelaySettings?: PublicRelaySettings;
  streamPairRtts: { alphaRttMs: number | null; betaRttMs: number | null };
}> {
  // Bước 1: Chuẩn hóa Codephrase.
  const { codephrase, relayProfile, bridgeConfig, latencies, locale = "vi" } = params;
  const normalizedCode = codephrase.trim();
  // Bước 2: Nếu là Local Dual-Relay Lab: không cần relay công cộng, chỉ trả RTT đo được từ lab.
  if (isLocalLabProfile(relayProfile)) {
    return {
      streamPairRtts: resolveStreamPairRtts({ relayProfile, latencies }),
    };
  }
  // Bước 3: Profile Public: bắt buộc Bridge đã có danh sách relay, ngược lại báo lỗi theo ngôn ngữ.
  if (!bridgeConfig || bridgeConfig.relayAddresses.length === 0) {
    throw new Error(publicRelayUnavailableMessage(locale));
  }
  // Bước 4: Tính cặp node Alpha/Beta xác định từ Codephrase.
  const plan = await resolvePublicDualRelayPlan(normalizedCode, bridgeConfig.relayAddresses);
  // Bước 5: Trả cấu hình Public relay (nếu cần) và cặp RTT Alpha/Beta tương ứng hai node.
  return {
    publicRelaySettings: {
      bridgeURL: bridgeWsURL("/ws"),
      relayAddresses: bridgeConfig.relayAddresses,
      relayPassword: bridgeConfig.relayPassword,
    },
    streamPairRtts: resolveStreamPairRtts({
      relayProfile,
      latencies,
      relayAddresses: bridgeConfig.relayAddresses,
      alphaIndex: plan.alphaIndex,
      betaIndex: plan.betaIndex,
    }),
  };
}

/**
 * Mở kênh WebSocket trực tiếp tới endpoint `/ws-dual` của Local Dual-Relay Lab.
 * Khác với Public Croc Relay, lab cục bộ phát sự kiện `peer_count` để báo ngay khi máy thứ hai vào phòng,
 * giúp máy nhận kích hoạt lại `pake-init` tức thì mà không cần đợi hết chu kỳ 350ms.
 */
async function openLocalWsChannel(params: {
  baseWsUrl: string;
  lane: RelayLane;
  room: string;
  role: "sender" | "receiver";
  wsFactory: WebSocketFactory;
  onMessage: (lane: RelayLane, msg: WirePlainMessage) => void;
  onPeerCount?: (lane: RelayLane, count: number) => void;
  onClose: (lane: RelayLane) => void;
  signal?: AbortSignal;
}): Promise<RelayChannelConnection> {
  // Bước 1: Dựng URL WebSocket tới /ws-dual kèm tham số channel (lane), room (mã hóa URI) và role.
  const separator = params.baseWsUrl.includes("?") ? "&" : "?";
  const url = `${params.baseWsUrl}${separator}channel=${params.lane}&room=${encodeURIComponent(params.room)}&role=${params.role}`;
  // Bước 2: Tạo WebSocket (qua factory để test có thể tiêm bản giả) và đặt binaryType arraybuffer.
  const ws = params.wsFactory(url);
  ws.binaryType = "arraybuffer";

  // Bước 3: Tạo đối tượng kết nối RelayChannelConnection bọc WebSocket.
  // - alive: chỉ true khi đã mở xong (isOpen) và WebSocket đang OPEN (readyState === 1).
  // - sendJson: chặn gửi nếu đã ngắt; serialize JSON rồi gửi.
  // - close: đánh dấu đóng và gọi ws.close(1000, "done"), nuốt lỗi đóng.
  let isOpen = false;
  const conn: RelayChannelConnection = {
    lane: params.lane,
    get alive() {
      return isOpen && ws.readyState === 1;
    },
    sendJson: (msg) => {
      if (!conn.alive) {
        throw new Error(`Kênh Relay ${params.lane} đã ngắt kết nối`);
      }
      ws.send(JSON.stringify(msg));
    },
    close: () => {
      isOpen = false;
      try {
        ws.close(1000, "done");
      } catch {
        // Ignore close errors
      }
    },
  };

  // Bước 4: Chờ sự kiện mở kết nối (onopen) hoặc lỗi/đóng trước khi mở; đồng thời lắng nghe AbortSignal.
  await new Promise<void>((resolve, reject) => {
    // Bước 4.1: Nếu phiên bị hủy khi đang kết nối -> đóng socket và reject AbortError.
    const onAbort = () => {
      conn.close();
      reject(new DOMException("Phiên truyền đã bị hủy", "AbortError"));
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    let settled = false;
    // Bước 4.2: onopen -> đánh dấu mở, gỡ listener abort và resolve (chỉ một lần).
    ws.onopen = () => {
      isOpen = true;
      if (!settled) {
        settled = true;
        params.signal?.removeEventListener("abort", onAbort);
        resolve();
      }
    };
    // Bước 4.3: onerror -> nếu chưa resolve thì reject; nếu đang mở thì coi như đóng và báo onClose.
    ws.onerror = () => {
      if (!settled) {
        isOpen = false;
        settled = true;
        params.signal?.removeEventListener("abort", onAbort);
        reject(new Error(`Không thể kết nối tới Relay ${params.lane}`));
      } else if (isOpen) {
        isOpen = false;
        params.onClose(params.lane);
      }
    };
    // Bước 4.4: onmessage -> decode frame (string / ArrayBuffer / Uint8Array), bỏ qua ping/pong nội bộ,
    // tách sự kiện peer_count để báo onPeerCount, còn lại chuyển cho onMessage(lane, msg).
    // Frame không phải JSON hợp lệ bị bỏ qua để không làm sập kết nối.
    ws.onmessage = (ev) => {
      try {
        const raw =
          typeof ev.data === "string"
            ? ev.data
            : ev.data instanceof ArrayBuffer
              ? dec.decode(new Uint8Array(ev.data))
              : dec.decode(new Uint8Array(ev.data as Uint8Array));
        if (raw === "__pong__" || raw === "__ping__") return;
        const parsed = JSON.parse(raw) as WirePlainMessage;
        if (parsed.type === "peer_count") {
          params.onPeerCount?.(params.lane, parsed.count);
          return;
        }
        params.onMessage(params.lane, parsed);
      } catch {
        // Ignore malformed non-JSON frames
      }
    };
    // Bước 4.5: onclose -> nếu đóng sau khi đã mở thì báo onClose; nếu đóng trước khi mở thì reject.
    ws.onclose = () => {
      const wasOpen = settled && isOpen;
      isOpen = false;
      if (wasOpen) {
        params.onClose(params.lane);
      }
      if (!settled) {
        settled = true;
        params.signal?.removeEventListener("abort", onAbort);
        reject(new Error(`Relay ${params.lane} đóng kết nối trước khi mở phiên`));
      }
    };
  });

  // Bước 5: Trả về kết nối đã mở.
  return conn;
}

/**
 * Mở kênh qua Public Croc Relay thông qua Bridge Server (`/ws` + `CrocSocket` đóng khung độ dài).
 * - Mỗi lane dùng phòng riêng (`${room}-${lane}`) trên Relay Node tương ứng (`alphaIndex` / `betaIndex`).
 * - Chuỗi Promise `sendChain` tuần tự hóa các thao tác ghi bất đồng bộ vào `CrocSocket` để khung dữ liệu
 *   không bị xen kẽ sai thứ tự khi pipelining nhiều Chunk đồng thời.
 * - `flush()` đợi `sendChain` hoàn tất để bảo đảm khung cuối (như `complete`) đã ghi xong trước khi đóng socket.
 */
async function openPublicCrocChannel(params: {
  publicRelaySettings: PublicRelaySettings;
  relayIdx: number;
  port: string;
  lane: RelayLane;
  room: string;
  onMessage: (lane: RelayLane, msg: WirePlainMessage) => void;
  onClose: (lane: RelayLane) => void;
  connectFn: typeof connectRelay;
  signal?: AbortSignal;
}): Promise<RelayChannelConnection> {
  // Bước 1: Chuẩn bị AbortController riêng cho việc kết nối + timeout PUBLIC_CONNECT_TIMEOUT_MS.
  // Nếu tín hiệu hủy của phiên đã bật -> ném AbortError ngay; nếu không thì chuyển tiếp abort.
  const connectController = new AbortController();
  let timedOut = false;
  const forwardAbort = () => connectController.abort();
  if (params.signal?.aborted) {
    throw new DOMException("Phiên truyền đã bị hủy", "AbortError");
  }
  params.signal?.addEventListener("abort", forwardAbort, { once: true });
  const connectTimeout = setTimeout(() => {
    timedOut = true;
    connectController.abort();
  }, PUBLIC_CONNECT_TIMEOUT_MS);

  // Bước 2: Gọi connectRelay qua Bridge tới Relay node (relayIdx, port) với phòng `${room}-${lane}`.
  // - Nếu timeout do chính bộ hẹn giờ và phiên không bị hủy -> đổi thành thông báo hết hạn rõ ràng.
  // - finally: luôn dọn timer và gỡ listener abort.
  let socket: CrocSocket;
  try {
    ({ socket } = await params.connectFn(
      {
        bridgeURL: params.publicRelaySettings.bridgeURL,
        relayAddresses: params.publicRelaySettings.relayAddresses,
        relayPassword: params.publicRelaySettings.relayPassword,
        storeAPI: "",
      },
      `${params.room}-${params.lane}`,
      params.port,
      params.relayIdx,
      connectController.signal,
    ));
  } catch (err) {
    if (timedOut && !params.signal?.aborted) {
      throw new Error(
        `Hết thời gian kết nối Relay ${params.lane === "alpha" ? "Alpha" : "Beta"} (${PUBLIC_CONNECT_TIMEOUT_MS / 1000}s)`,
      );
    }
    throw err;
  } finally {
    clearTimeout(connectTimeout);
    params.signal?.removeEventListener("abort", forwardAbort);
  }

  // Tuần tự hóa hàng đợi ghi socket và cung cấp flush() tường minh trước khi đóng kết nối.
  // Đồng thời gửi ping giữ kết nối Croc `[1]` mỗi 15 giây để tránh NAT/proxy ngắt kết nối nhàn rỗi.
  //
  // Bước 3: Khởi tạo trạng thái ghi tuần tự + keepalive + handler lỗi gửi.
  // - sendChain là chuỗi Promise nối tiếp các lần socket.send(...) để không xen kẽ frame.
  // - handleSendFailure đánh dấu kênh chết, dừng keepalive và báo onClose một lần (nếu trước đó còn sống).
  // - sendJson: chặn nếu chết; encode JSON -> bytes rồi nối vào sendChain (lỗi -> handleSendFailure).
  // - flush: trả về sendChain để nơi gọi chờ ghi hết (quan trọng trước khi đóng sau `complete`).
  // - close: đánh dấu chết, dừng keepalive, đóng CrocSocket.
  let sendChain: Promise<void> = Promise.resolve();
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  const clearKeepalive = () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
    }
  };
  const handleSendFailure = () => {
    const wasAlive = conn.alive;
    conn.alive = false;
    clearKeepalive();
    if (wasAlive) params.onClose(params.lane);
  };
  const conn: RelayChannelConnection = {
    lane: params.lane,
    alive: true,
    sendJson: (msg) => {
      if (!conn.alive) {
        throw new Error(`Kênh Relay ${params.lane} đã ngắt kết nối`);
      }
      const bytes = enc.encode(JSON.stringify(msg));
      sendChain = sendChain.then(() => socket.send(bytes)).catch(handleSendFailure);
    },
    flush: () => sendChain,
    close: () => {
      conn.alive = false;
      clearKeepalive();
      socket.close();
    },
  };

  // Bước 4: Bật keepalive gửi byte ping Croc `[1]` mỗi 15 giây (nối tiếp vào sendChain, unref khi Node).
  keepaliveTimer = setInterval(() => {
    if (!conn.alive) {
      clearKeepalive();
      return;
    }
    sendChain = sendChain
      .then(() => socket.send(new Uint8Array([1])))
      .catch(handleSendFailure);
  }, 15_000);
  (keepaliveTimer as unknown as { unref?: () => void }).unref?.();

  // Bước 5: Vòng đọc nền: liên tục `socket.receive(true)` lấy frame, decode JSON thành
  // WirePlainMessage và đẩy cho params.onMessage(lane, parsed).
  // - Chỉ bỏ qua frame không phải JSON; lỗi socket thoát vòng và dọn kênh (onClose một lần).
  void (async () => {
    try {
      while (conn.alive) {
        const frame = await socket.receive(true);
        if (!conn.alive) break;
        try {
          const parsed = JSON.parse(dec.decode(frame)) as WirePlainMessage;
          params.onMessage(params.lane, parsed);
        } catch {
          // Ignore malformed non-JSON frame without dropping a healthy relay socket
        }
      }
    } catch {
      // Socket closed or frame error
    } finally {
      const wasAlive = conn.alive;
      conn.alive = false;
      clearKeepalive();
      if (wasAlive) {
        params.onClose(params.lane);
      }
    }
  })();

  // Bước 6: Trả kết nối (đã sẵn sàng gửi/nhận nền).
  return conn;
}

/**
 * Mở song song kênh Relay Alpha (và Relay Beta nếu `dualRelay = true`) theo Relay Profile:
 * - Profile `public`: dùng `openPublicCrocChannel` qua Bridge Server với cặp node từ `resolvePublicDualRelayPlan`.
 *   Nếu danh sách chỉ có < 2 node (`!plan.dualRelaySupported`), tự thu gọn về 1 kênh Relay Alpha.
 * - Profile `local-lab` / mặc định: dùng `openLocalWsChannel` tới `/ws-dual`.
 * Nếu một trong hai kênh thất bại khi bật Dual-Relay thì tự thu gọn an toàn sang kênh còn sống.
 */
async function openEnhancedChannels(params: {
  room: string;
  role: "sender" | "receiver";
  codephrase: string;
  dualRelay: boolean;
  relayProfile?: RelayProfileMode;
  publicRelaySettings?: PublicRelaySettings;
  baseWsUrl: string;
  wsFactory: WebSocketFactory;
  publicConnectRelay?: typeof connectRelay;
  onMessage: (lane: RelayLane, msg: WirePlainMessage) => void;
  onPeerCount?: (lane: RelayLane, count: number) => void;
  onClose: (lane: RelayLane) => void;
  signal: AbortSignal;
}): Promise<{
  alphaConn: RelayChannelConnection | null;
  betaConn: RelayChannelConnection | null;
  effectiveDualRelay: boolean;
  routeDetail: string;
  betaFallbackReason?: string;
}> {
  // Bước 1: Xác định nhánh kết nối: Public Croc Relay nếu profile = "public" và có danh sách relay,
  // ngược lại dùng Local Dual-Relay Lab (/ws-dual).
  const usePublic =
    params.relayProfile === "public" && Boolean(params.publicRelaySettings?.relayAddresses?.length);

  let alphaPromise: Promise<RelayChannelConnection>;
  let betaPromise: Promise<RelayChannelConnection | null> = Promise.resolve(null);
  let fallbackReasonIfNoBeta: string | undefined;
  let routeDetailFor: (alphaUp: boolean, betaUp: boolean) => string;

  // Bước 2A: Nhánh PUBLIC — tính cặp node xác định, mở Alpha (bắt buộc) và Beta (nếu dual & đủ 2 node).
  if (usePublic && params.publicRelaySettings) {
    const publicSettings = params.publicRelaySettings;
    const plan = await resolvePublicDualRelayPlan(params.codephrase, publicSettings.relayAddresses);
    const connectFn = params.publicConnectRelay ?? connectRelay;

    // Bước 2A.1: Mở Alpha; bọc lỗi kết nối kèm gợi ý mạng/cổng 9009–9017 (khác nhau APK Android và web/desktop).
    alphaPromise = openPublicCrocChannel({
      publicRelaySettings: publicSettings,
      relayIdx: plan.alphaIndex,
      port: plan.alphaPort,
      lane: "alpha",
      room: params.room,
      onMessage: params.onMessage,
      onClose: params.onClose,
      connectFn,
      signal: params.signal,
    }).catch((err) => {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      const reason = err instanceof Error ? err.message : String(err);
      if (hasNativeDirectTcp()) {
        throw new Error(
          `Không thể kết nối trực tiếp tới Public Croc Relay (${plan.alphaHost}:${plan.alphaPort}): ${reason}. APK cần mạng cho phép kết nối TCP đi ra cổng 9009–9017.`,
        );
      }
      throw new Error(
        `Không thể kết nối Public Croc Relay (${plan.alphaHost}:${plan.alphaPort}): ${reason}. Nếu mạng chặn cổng TCP 9009–9017, hãy đổi Hồ sơ Relay sang 'Local Dual-Relay Lab'.`,
      );
    });

    // Bước 2A.2: Chỉ mở Beta khi người dùng bật dual và có >= 2 node khác nhau; nếu không ghi lý do fallback.
    if (params.dualRelay && plan.dualRelaySupported) {
      betaPromise = openPublicCrocChannel({
        publicRelaySettings: publicSettings,
        relayIdx: plan.betaIndex,
        port: plan.betaPort,
        lane: "beta",
        room: params.room,
        onMessage: params.onMessage,
        onClose: params.onClose,
        connectFn,
        signal: params.signal,
      });
    } else if (params.dualRelay && !plan.dualRelaySupported) {
      fallbackReasonIfNoBeta = "Cần tối thiểu 2 Relay Node công cộng khác nhau — tự động thu gọn về Relay Alpha";
    }

    // Bước 2A.3: Hàm tạo chuỗi mô tả tuyến (routeDetail) theo trạng thái thực tế Alpha/Beta.
    routeDetailFor = (alphaUp, betaUp) => {
      if (alphaUp && betaUp) {
        return `Room ${params.room} · Public (${plan.alphaHost}:${plan.alphaPort} + ${plan.betaHost}:${plan.betaPort})`;
      }
      if (!alphaUp && betaUp) {
        return `Room ${params.room} · Public Beta (${plan.betaHost}:${plan.betaPort})`;
      }
      return `Room ${params.room} · Public (${plan.alphaHost}:${plan.alphaPort})`;
    };
  } else {
    // Bước 2B: Nhánh LOCAL-LAB — mở WebSocket tới /ws-dual; Alpha luôn mở, Beta mở nếu dual.
    const openWsLane = (lane: RelayLane) =>
      openLocalWsChannel({
        baseWsUrl: params.baseWsUrl,
        lane,
        room: params.room,
        role: params.role,
        wsFactory: params.wsFactory,
        onMessage: params.onMessage,
        onPeerCount: params.onPeerCount,
        onClose: params.onClose,
        signal: params.signal,
      });

    alphaPromise = openWsLane("alpha");
    if (params.dualRelay) {
      betaPromise = openWsLane("beta");
    }
    routeDetailFor = () =>
      isLocalLabProfile(params.relayProfile)
        ? `Room ${params.room} · Local Dual-Relay Lab (/ws-dual)`
        : `Room ${params.room}`;
  }

  // Bước 3: Chờ cả hai kết nối song song (Promise.allSettled — không ném nếu một bên lỗi),
  // sau đó nếu tín hiệu phiên đã hủy thì đóng các kết nối đã mở và ném AbortError.
  const [alphaRes, betaRes] = await Promise.allSettled([alphaPromise, betaPromise]);
  if (params.signal.aborted) {
    if (alphaRes.status === "fulfilled") alphaRes.value.close();
    if (betaRes.status === "fulfilled" && betaRes.value) betaRes.value.close();
    throw new DOMException("Phiên truyền đã bị hủy", "AbortError");
  }

  // Bước 4: Chuẩn hóa kết quả: chỉ giữ kết nối fulfilled và còn alive.
  let alphaConn: RelayChannelConnection | null =
    alphaRes.status === "fulfilled" && alphaRes.value.alive ? alphaRes.value : null;
  let betaConn: RelayChannelConnection | null =
    betaRes.status === "fulfilled" && betaRes.value?.alive ? betaRes.value : null;
  let betaFallbackReason = fallbackReasonIfNoBeta;

  // Bước 5: Nếu cả hai đều không sống -> ném lỗi gốc (ưu tiên lỗi Alpha) hoặc lỗi chung.
  if (!alphaConn && !betaConn) {
    if (alphaRes.status === "rejected") throw alphaRes.reason;
    if (betaRes.status === "rejected") throw betaRes.reason;
    throw new Error("Không thể mở kênh Relay");
  }

  // Bước 6: Ghi nhận lý do fallback (vì sao chỉ còn 1 kênh) để UI hiển thị.
  if (!alphaConn && betaConn) {
    betaFallbackReason =
      alphaRes.status === "rejected"
        ? alphaRes.reason instanceof Error
          ? alphaRes.reason.message
          : String(alphaRes.reason)
        : "Relay Alpha đóng kết nối sớm — tự động dùng Relay Beta";
  } else if (alphaConn && !betaConn) {
    if (betaRes.status === "rejected") {
      betaFallbackReason =
        betaRes.reason instanceof Error ? betaRes.reason.message : String(betaRes.reason);
    } else if (betaRes.status === "fulfilled" && betaRes.value && !betaRes.value.alive) {
      betaFallbackReason = "Relay Beta đóng kết nối sớm — tự động dùng Relay Alpha";
    }
  }

  // Bước 7: effectiveDualRelay chỉ true khi dual được yêu cầu VÀ cả Alpha lẫn Beta đều còn sống.
  const effectiveDualRelay = Boolean(params.dualRelay && alphaConn?.alive && betaConn?.alive);
  return {
    alphaConn,
    betaConn,
    effectiveDualRelay,
    routeDetail: routeDetailFor(Boolean(alphaConn?.alive), Boolean(betaConn?.alive)),
    betaFallbackReason,
  };
}

/**
 * Ghi log/sự kiện mở kênh lên Protocol Event Bus (Inspector) nếu `emitInspector` bật:
 *   Bước 1: Nếu dual được yêu cầu nhưng không đạt được (chỉ còn 1 kênh) và có lý do fallback ->
 *           log cảnh báo "Không mở được Relay Beta/Alpha — chuyển về 1 kênh".
 *   Bước 2: Đánh dấu bước PAKE "room" hoàn tất.
 *   Bước 3: Log sự kiện relay với tiêu đề dual/single tương ứng và routeDetail.
 *   Bước 4: Chuyển bước PAKE sang "pake" (active) để Inspector hiển thị đang bắt tay.
 */
function logEnhancedChannelOpened(params: {
  emitInspector: boolean;
  dualRequested: boolean;
  effectiveDualRelay: boolean;
  alphaUp: boolean;
  betaUp: boolean;
  routeDetail: string;
  betaFallbackReason?: string;
  dualTitle: string;
  singleTitle: string;
}) {
  if (!params.emitInspector) return;
  // Bước 1: Cảnh báo fallback khi yêu cầu dual nhưng không mở được đủ 2 kênh.
  if (params.dualRequested && !params.effectiveDualRelay && params.betaFallbackReason) {
    protocolEventBus.logEvent({
      kind: "relay",
      mode: "enhanced",
      relay: params.alphaUp ? "alpha" : "beta",
      title: params.alphaUp
        ? "Không mở được Relay Beta — chuyển về 1 kênh Relay Alpha"
        : "Không mở được Relay Alpha — chuyển sang kênh Relay Beta",
      detail: params.betaFallbackReason,
    });
  }
  // Bước 2: Đánh dấu bước room hoàn tất.
  protocolEventBus.setPakeStep("room", "done");
  // Bước 3: Log kênh đã mở (dual hay đơn, Alpha hay Beta).
  protocolEventBus.logEvent({
    kind: "relay",
    mode: "enhanced",
    relay: params.alphaUp ? "alpha" : "beta",
    title: params.effectiveDualRelay
      ? params.dualTitle
      : params.alphaUp
        ? params.singleTitle
        : "Đã kết nối Relay Beta",
    detail: params.routeDetail,
  });
  // Bước 4: Chuyển bước PAKE sang active.
  protocolEventBus.setPakeStep("pake", "active");
}

/**
 * Chuyển danh sách File của trình duyệt thành ManifestInputFile[] cho buildFolderManifest:
 *   Bước 1: Với mỗi File, lấy đường dẫn tương đối — ưu tiên `webkitRelativePath` (khi chọn cả thư mục)
 *           nếu có, ngược lại dùng tên tệp `name`.
 *   Bước 2: Đọc toàn bộ nội dung tệp vào bộ nhớ (await file.arrayBuffer()) và đóng gói Uint8Array
 *           kèm name, size, mimeType (mặc định application/octet-stream).
 *   Bước 3: Trả mảng kết quả (giữ nguyên thứ tự File đầu vào).
 */
export async function filesToManifestInputs(files: File[]): Promise<ManifestInputFile[]> {
  const inputs: ManifestInputFile[] = [];
  for (const file of files) {
    // Bước 1: Xác định đường dẫn tương đối an toàn cho Manifest.
    const rel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath?.trim() || file.name;
    // Bước 2: Đọc bytes và tạo phần tử đầu vào.
    const buf = await file.arrayBuffer();
    inputs.push({
      relativePath: rel,
      name: file.name,
      size: file.size,
      mimeType: file.type || "application/octet-stream",
      bytes: new Uint8Array(buf),
    });
  }
  // Bước 3: Trả danh sách.
  return inputs;
}

/**
 * Gửi một thư mục/tệp ở Enhanced Mode qua 1 hoặc 2 kênh Relay.
 *
 * TỔNG QUAN CÁC PHA TRONG HÀM (hàm dài, được chia đoạn bằng dải phân cách):
 *   PHA 1 — Chuẩn bị: đọc options, dựng Folder Manifest (băm toàn tệp + từng Chunk), tính room `cf-...`,
 *            khởi tạo Inspector.
 *   PHA 2 — Trạng thái & bộ đánh thức worker: hàng đợi `incoming`, cờ sống của lane, `reportProgress`,
 *            `triggerLaneFailover`, abort controller/AbortSignal, `handleAbort`.
 *   PHA 3 — Mở kênh: `openEnhancedChannels` mở Alpha/Beta song song, cập nhật cờ, log Inspector,
 *            trả `EnhancedControlHandle` cho UI (simulateAlphaDisconnect / cancel).
 *   PHA 4 — Bắt tay PAKE: chờ `pake-init`, tạo Pake(role=1), gửi `pake-reply` trên mọi kênh sống
 *            (phát lại idempotent khi nhận lại pake-init cùng sessionId, rate-limit 250ms),
 *            chờ `pake-confirm` cùng sessionId, xác thực confirmA, dẫn xuất khóa AES-256-GCM.
 *   PHA 5 — Trao đổi Manifest/ResumePlan: gửi payload `manifest` đã mã hóa kèm dualRelay/senderLanes;
 *            chờ payload `resume-plan` (hoặc `lane-down`/`error`) để có `missingIndices`,
 *            `skippedCount`, và thương lượng `activeLanes` thực tế giữa hai đầu.
 *   PHA 6 — Khởi tạo bộ lập lịch & kênh phản hồi: tạo DualRelayScheduler, chunkLookup, khởi động
 *            ackLoop (nhận chunk-ack/lane-down/complete), bật watchdog chống treo lane.
 *   PHA 7 — Truyền Chunk: chạy worker các lane (`runLaneWorker`) với pipelining tối đa
 *            MAX_IN_FLIGHT_PER_LANE = 4 Chunk in-flight mỗi lane; gửi chunk đã mã hóa, chờ ACK.
 *   PHA 8 — Chờ xác nhận hoàn tất: chờ `complete` từ máy nhận (tối đa 30s), dọn watchdog, tổng kết
 *            Inspector, trả EnhancedSendResult; catch/finally báo lỗi & đóng kênh.
 */
export async function sendEnhancedTransfer(options: {
  files: ManifestInputFile[];
  codephrase: string;
  dualRelay?: boolean;
  relayProfile?: RelayProfileMode;
  publicRelaySettings?: PublicRelaySettings;
  publicConnectRelay?: typeof connectRelay;
  chunkSize?: number;
  baseWsUrl?: string;
  wsFactory?: WebSocketFactory;
  chunkDelayMs?: number;
  emitInspector?: boolean;
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
  onProgress?: (progress: EnhancedProgress) => void;
  onHandleReady?: (handle: EnhancedControlHandle) => void;
}): Promise<EnhancedSendResult> {
  // ============================================================================================
  // [PHA 1] CHUẨN BỊ: đọc options và dựng Folder Manifest + room
  // ============================================================================================
  const {
    files,
    codephrase,
    dualRelay = true,
    relayProfile,
    publicRelaySettings,
    publicConnectRelay,
    chunkSize = 64 * 1024,
    baseWsUrl = defaultWsBaseUrl(),
    wsFactory = defaultWebSocketFactory,
    // Mặc định chunkDelayMs = 0: tránh đặt setTimeout giữa các Chunk vì trình duyệt chạy nền
    // (Chromium background tab) sẽ kẹp timer xuống >= 1000ms, làm nghẽn thông lượng xuống ~1 chunk/giây.
    chunkDelayMs = 0,
    emitInspector = true,
    signal,
    onStatus,
    onProgress,
    onHandleReady,
  } = options;

  const startedAt = Date.now();
  const normalizedCodephrase = codephrase.trim();
  // Bước 1.1: Thông báo trạng thái và dựng Manifest (băm toàn bộ tệp + từng Chunk theo chunkSize).
  onStatus?.("Đang lập Folder Manifest và tính mã băm SHA-256 cho từng Chunk…");
  const manifest = await buildFolderManifest(files, chunkSize);
  // Bước 1.2: Dẫn xuất room xác định `cf-<sha256(codephrase) 20 hex>` cho cả hai kênh.
  const room = await deriveEnhancedRoom(normalizedCodephrase);

  // Bước 1.3: Khởi tạo phiên Inspector (mode enhanced, direction send, kèm tổng byte/Chunk).
  if (emitInspector) {
    protocolEventBus.startSession({
      sessionId: `enh-send-${startedAt}`,
      mode: "enhanced",
      direction: "send",
      totalBytes: manifest.totalBytes,
      totalChunks: manifest.totalChunks,
    });
    protocolEventBus.setPakeStep("room", "active");
    protocolEventBus.logEvent({
      kind: "manifest",
      mode: "enhanced",
      title: `Đã tạo Folder Manifest (${manifest.totalFiles} tệp · ${manifest.totalChunks} chunks)`,
      detail: `Chunk size ${Math.round(chunkSize / 1024)} KB · Tổng ${manifest.totalBytes.toLocaleString()} bytes · SHA-256 mỗi chunk`,
    });
  }

  // ============================================================================================
  // [PHA 2] TRẠNG THÁI PHIÊN, HÀNG ĐỢI VÀ CÁC HÀM ĐIỀU KHIỂN
  // ============================================================================================
  // Hàng đợi gói tin đến từ mọi kênh (lưu kèm lane gửi để biết gói đến từ Alpha hay Beta).
  const incoming = new AsyncMessageQueue<{ lane: RelayLane; msg: WirePlainMessage }>();
  let alphaConn: RelayChannelConnection | null = null;
  let betaConn: RelayChannelConnection | null = null;
  /** Đã gán kết nối xong chưa — tránh handleClose chạy trước khi mở kênh xong. */
  let channelsAssigned = false;
  /** Bộ lập lịch Chunk; được tạo ở PHA 6 sau khi có ResumePlan. */
  let scheduler: DualRelayScheduler | null = null;
  /** Có đang truyền song song 2 lane thực tế hay không. */
  let effectiveDualRelay = dualRelay;
  let alphaAlive = true;
  let betaAlive = dualRelay;
  /** Các chỉ số Chunk máy nhận báo còn thiếu (từ resume-plan). */
  let missingIndices: number[] = [];
  /** Số Chunk máy nhận bỏ qua nhờ Resume Cache. */
  let skippedCount = 0;
  /** Tổng byte đã truyền thành công (gồm cả phần Resume đã có sẵn từ trước). */
  let bytesTransferred = 0;

  // Hàng đợi đánh thức worker theo sự kiện (event-driven): worker ngủ khi cửa sổ in-flight đầy
  // hoặc đang chờ lane kia, và thức dậy ngay khi có chunk-ack, Failover, complete hoặc AbortError.
  let workerWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  /** Đánh thức TẤT CẢ worker đang ngủ; nếu có lỗi nghiêm trọng thì reject chúng. */
  const wakeWorkers = (fatalErr?: Error) => {
    const waiters = workerWaiters.splice(0);
    for (const w of waiters) {
      if (fatalErr) w.reject(fatalErr);
      else w.resolve();
    }
  };
  /** Worker gọi hàm này để ngủ chờ tín hiệu (ABORT -> reject AbortError ngay). */
  const waitForWorkerSignal = (): Promise<void> => {
    if (controller.signal.aborted) {
      return Promise.reject(new DOMException("Phiên truyền đã bị hủy", "AbortError"));
    }
    return new Promise<void>((resolve, reject) => {
      workerWaiters.push({ resolve, reject });
    });
  };

  /**
   * Phát tiến trình cho UI/Inspector dựa trên snapshot của scheduler:
   *   Bước 1: Lấy snapshot; tính tốc độ = bytesTransferred / thời gian trôi (tối thiểu 0.05s).
   *   Bước 2: Ghi throughput lên Inspector nếu bật.
   *   Bước 3: Tập globalIndex đã hoàn tất = các Chunk missing mà scheduler đã delivered
   *           + tất cả Chunk KHÔNG nằm trong missingIndices (tức đã có từ Resume Cache).
   *   Bước 4: Tính tiến trình theo tệp (calculateManifestFileProgress) và gọi onProgress với
   *           completedChunks = skippedCount + snap.deliveredCount, kèm cờ Alpha/Beta/Failover.
   *           betaAlive trả undefined khi chạy 1 kênh Alpha (để UI phân biệt "không bật dual"
   *           với "Beta đứt").
   */
  const reportProgress = () => {
    if (!scheduler) return;
    const snap = scheduler.getSnapshot();
    const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
    const speedBps = bytesTransferred / elapsedSec;
    if (emitInspector) {
      protocolEventBus.recordThroughput(bytesTransferred, manifest.totalBytes, speedBps);
    }
    const completedSet = new Set<number>();
    // Các Chunk còn thiếu nhưng đã được scheduler xác nhận delivered.
    for (const idx of missingIndices) {
      if (scheduler.isDelivered(idx)) {
        completedSet.add(idx);
      }
    }
    // Các Chunk không cần gửi (đã có trong Resume Cache) coi như hoàn tất.
    for (const c of manifest.chunks) {
      if (!missingIndices.includes(c.globalIndex)) {
        completedSet.add(c.globalIndex);
      }
    }
    const fileProgress = calculateManifestFileProgress(
      manifest.files,
      manifest.chunks,
      completedSet,
    );
    onProgress?.({
      completedChunks: skippedCount + snap.deliveredCount,
      totalChunks: manifest.totalChunks,
      bytesTransferred,
      totalBytes: manifest.totalBytes,
      speedBps,
      resumedChunks: skippedCount,
      alphaChunks: snap.alphaDelivered,
      betaChunks: snap.betaDelivered,
      failoverChunks: snap.failoverReroutedCount,
      alphaAlive: snap.alphaAlive,
      // Trả về undefined khi chạy 1 kênh Alpha để UI phân biệt "không bật Dual-Relay" với "Relay Beta bị đứt"
      betaAlive: snap.dualEnabled || snap.betaAlive ? snap.betaAlive : undefined,
      fileProgress,
    });
  };

  /**
   * Kích hoạt Failover đối xứng khi Relay Alpha hoặc Relay Beta đứt kết nối giữa chừng:
   * đóng socket hỏng, chuyển toàn bộ Chunk chưa hoàn tất sang lane còn sống trong scheduler,
   * cập nhật Protocol Inspector rồi đánh thức worker còn sống (`wakeWorkers()`) để phát bù ngay.
   *
   * Điều kiện an toàn: chỉ Failover khi đang bật dual thực tế VÀ lane còn lại còn sống;
   * nếu không (ví dụ đang chạy đơn kênh và chính lane đó đứt) thì bỏ qua (handleClose sẽ xử lý).
   */
  const triggerLaneFailover = (failedLane: RelayLane, reason: string) => {
    // Bước 1: Nhánh Alpha đứt -> kiểm tra điều kiện, đóng kênh, chuyển Chunk chẵn còn lại sang Beta.
    if (failedLane === "alpha") {
      if (!alphaAlive || !effectiveDualRelay || !betaConn?.alive) return;
      alphaAlive = false;
      alphaConn?.close();
      const rerouted = scheduler?.triggerAlphaFailover() ?? [];
      if (emitInspector) {
        for (const idx of rerouted) {
          protocolEventBus.updateChunkState(idx, "failover", "failover");
        }
        protocolEventBus.logEvent({
          kind: "failover",
          mode: "enhanced",
          relay: "beta",
          title: "Failover kích hoạt: Relay Alpha mất kết nối!",
          detail: `${reason} · Chuyển hướng tự động ${rerouted.length} chunk chẵn còn lại sang Relay Beta`,
        });
      }
      onStatus?.(`Relay Alpha ngắt kết nối — đang tự động Failover ${rerouted.length} chunk sang Relay Beta…`);
      reportProgress();
      wakeWorkers();
      return;
    }

    // Bước 2: Nhánh Beta đứt -> tương tự, chuyển Chunk lẻ còn lại sang Alpha.
    if (!betaAlive || !effectiveDualRelay || !alphaConn?.alive) return;
    betaAlive = false;
    betaConn?.close();
    const rerouted = scheduler?.triggerBetaFailover() ?? [];
    if (emitInspector) {
      for (const idx of rerouted) {
        protocolEventBus.updateChunkState(idx, "failover", "failover");
      }
      protocolEventBus.logEvent({
        kind: "failover",
        mode: "enhanced",
        relay: "alpha",
        title: "Failover kích hoạt: Relay Beta mất kết nối!",
        detail: `${reason} · Chuyển hướng tự động ${rerouted.length} chunk lẻ còn lại sang Relay Alpha`,
      });
    }
    onStatus?.(`Relay Beta ngắt kết nối — đang tự động Failover ${rerouted.length} chunk sang Relay Alpha…`);
    reportProgress();
    wakeWorkers();
  };

  // Bộ điều khiển hủy nội bộ + bộ hẹn giờ watchdog + handler AbortSignal.
  const controller = new AbortController();
  let stallWatchdogTimer: ReturnType<typeof setInterval> | undefined;
  const clearStallWatchdog = () => {
    if (stallWatchdogTimer) {
      clearInterval(stallWatchdogTimer);
      stallWatchdogTimer = undefined;
    }
  };
  /** Xử lý khi phiên bị hủy: abort, dừng watchdog, đóng kênh, đánh thức/đánh lỗi mọi waiter. */
  const handleAbort = () => {
    controller.abort();
    clearStallWatchdog();
    const err = new DOMException("Phiên truyền đã bị hủy", "AbortError");
    alphaConn?.close();
    betaConn?.close();
    incoming.close(err);
    wakeWorkers(err);
  };
  signal?.addEventListener("abort", handleAbort, { once: true });

  try {
    onStatus?.(
      relayProfile === "public" && publicRelaySettings?.relayAddresses?.length
        ? dualRelay
          ? "Đang mở kết nối Dual-Relay qua cụm Croc công cộng…"
          : "Đang kết nối tới Public Croc Relay…"
        : dualRelay
          ? "Đang mở kết nối đồng thời tới Relay Alpha (Chẵn) & Relay Beta (Lẻ)…"
          : "Đang kết nối tới Relay Alpha…",
    );

    // Bước 2.x: Callback nhận gói từ mọi kênh (đẩy vào hàng đợi kèm lane nguồn).
    const handleMessage = (lane: RelayLane, msg: WirePlainMessage) => {
      incoming.push({ lane, msg });
    };
    /**
     * Callback khi một kênh đóng:
     *   - Nếu scheduler đã có, đang dual và lane kia còn sống -> kích hoạt Failover tương ứng.
     *   - Ngược lại chỉ đánh dấu lane đó chết.
     *   - Nếu chưa gán kênh xong thì bỏ qua; nếu cả hai kênh đều chết -> đóng hàng đợi và
     *     đánh thức worker với lỗi "Cả hai kênh Relay đều đã đóng".
     */
    const handleClose = (lane: RelayLane) => {
      if (lane === "alpha") {
        if (scheduler && effectiveDualRelay && betaConn?.alive) {
          triggerLaneFailover("alpha", "Phát hiện đóng socket trên Relay Alpha");
        } else {
          alphaAlive = false;
        }
      } else if (lane === "beta") {
        if (scheduler && effectiveDualRelay && alphaConn?.alive) {
          triggerLaneFailover("beta", "Phát hiện đóng socket trên Relay Beta");
        } else {
          betaAlive = false;
        }
      }

      if (!channelsAssigned) {
        return;
      }

      if (!alphaConn?.alive && !betaConn?.alive) {
        const err = new Error("Cả hai kênh Relay đều đã đóng");
        incoming.close(err);
        wakeWorkers(err);
      }
    };

    // ==========================================================================================
    // [PHA 3] MỞ KÊNH RELAY (ALPHA + BETA NẾU DUAL) VÀ GIAO HANDLE ĐIỀU KHIỂN CHO UI
    // ==========================================================================================
    const opened = await openEnhancedChannels({
      room,
      role: "sender",
      codephrase: normalizedCodephrase,
      dualRelay,
      relayProfile,
      publicRelaySettings,
      publicConnectRelay,
      baseWsUrl,
      wsFactory,
      onMessage: handleMessage,
      onClose: handleClose,
      signal: controller.signal,
    });
    alphaConn = opened.alphaConn;
    betaConn = opened.betaConn;
    channelsAssigned = true;
    effectiveDualRelay = opened.effectiveDualRelay;
    alphaAlive = Boolean(alphaConn?.alive);
    betaAlive = Boolean(betaConn?.alive);
    // Nếu không còn kênh nào sống -> đóng hàng đợi, đánh thức worker lỗi và ném lỗi.
    if (!alphaConn?.alive && !betaConn?.alive) {
      const err = new Error("Cả hai kênh Relay đều đã đóng");
      incoming.close(err);
      wakeWorkers(err);
      throw err;
    }

    // Trả handle cho UI: nút mô phỏng ngắt Alpha (Failover demo) và nút hủy phiên.
    onHandleReady?.({
      simulateAlphaDisconnect: () =>
        triggerLaneFailover("alpha", "Người dùng kích hoạt mô phỏng ngắt Relay Alpha"),
      cancel: () => handleAbort(),
    });

    logEnhancedChannelOpened({
      emitInspector,
      dualRequested: dualRelay,
      effectiveDualRelay,
      alphaUp: alphaAlive,
      betaUp: betaAlive,
      routeDetail: opened.routeDetail,
      betaFallbackReason: opened.betaFallbackReason,
      dualTitle: "Đã mở song song Relay Alpha (chẵn) & Relay Beta (lẻ)",
      singleTitle: "Đã kết nối Relay Alpha",
    });

    onStatus?.("Đang chờ máy nhận tham gia phòng và bắt tay mã hóa PAKE/ECDH…");

    // Gửi gói bắt tay/điều khiển trên mọi kênh còn sống để tránh tắc nghẽn nếu 1 lane bị kẹt hoặc mất đối tác
    // Ném lỗi nếu không còn kênh nào gửi được.
    const broadcastControlMsg = (msg: WirePlainMessage) => {
      let sent = 0;
      for (const conn of [alphaConn, betaConn]) {
        if (!conn?.alive) continue;
        try {
          conn.sendJson(msg);
          sent += 1;
        } catch {
          // Ignore single-lane send failure if another lane is alive
        }
      }
      if (sent === 0) {
        throw new Error("Không còn kênh Relay hoạt động để gửi gói điều khiển");
      }
    };

    // Bản đồ đánh dấu lane đã từng nhận gói từ peer (dùng cho watchdog phân biệt lane "chưa ghép cặp").
    const laneConfirmedPeer: Record<RelayLane, boolean> = {
      alpha: false,
      beta: false,
    };

    // ==========================================================================================
    // [PHA 4] BẮT TAY PAKE SPAKE2 P-256, HKDF-SHA-256 VÀ XÁC THỰC HAI CHIỀU
    // ==========================================================================================
    // Bước 4.1: Chờ pake-init (SPAKE2 P-256) từ máy nhận trên bất kỳ kênh nào (Alpha hoặc Beta);
    // đánh dấu lane nhận được là đã xác nhận peer.
    let initMsg: Extract<WirePlainMessage, { type: "pake-init" }> | null = null;
    while (!initMsg) {
      const next = await incoming.next();
      if (next.msg.type === "pake-init") {
        laneConfirmedPeer[next.lane] = true;
        initMsg = next.msg;
      }
    }

    // Bước 4.2: Tạo Pake(role=1, curve p256, context "peer-transfer", room) và xử lý pake-init
    // để sinh phần trả lời; luôn giải phóng tài nguyên PAKE trong finally.
    const initBytes = base64ToBytes(initMsg.pakeB64);
    const pake = new Pake(enc.encode(normalizedCodephrase), 1, "p256", "peer-transfer", room);
    let finished: Awaited<ReturnType<Pake["update"]>>;
    try {
      finished = await pake.update(initBytes);
    } finally {
      pake.release();
    }

    if (emitInspector) {
      protocolEventBus.setPakeStep("pake", "done");
      protocolEventBus.setPakeStep("hkdf", "active");
    }

    // Bước 4.3: Sinh salt 32 byte ngẫu nhiên, dẫn xuất khóa qua HKDF (derivePeerKeys) gắn với
    // transcript gồm initBytes + finished.bytes; import khóa AES-GCM và giữ confirmationA/B.
    const salt = randomBytes(32);
    const peerKeys = await derivePeerKeys(
      finished.key,
      salt,
      "peer-transfer",
      room,
      "p256",
      initBytes,
      finished.bytes,
    );
    const keys = {
      aesKey: await importAesGcmKey(peerKeys.key),
      confirmationA: peerKeys.confirmationA,
      confirmationB: peerKeys.confirmationB,
    };

    if (emitInspector) {
      protocolEventBus.setPakeStep("hkdf", "done");
      protocolEventBus.setPakeStep("confirm", "active");
    }

    // Tạo sẵn thông điệp pake-reply dùng một bộ khóa PAKE duy nhất để phát lại idempotent trên mọi kênh sống
    const pakeReplyMsg: WirePlainMessage = {
      type: "pake-reply",
      sessionId: initMsg.sessionId,
      pakeB64: bytesToBase64(finished.bytes),
      saltB64: bytesToBase64(salt),
      confirmB64: bytesToBase64(keys.confirmationB),
    };
    broadcastControlMsg(pakeReplyMsg);
    let lastReplyBroadcastAt = Date.now();

    // Bước 4.4: Chờ pake-confirm từ máy nhận; nếu nhận nhiều pake-init xếp hàng khi máy nhận đợi lâu,
    // giới hạn tần suất phát lại pakeReplyMsg (>= 250ms/lần) để tránh khuếch đại gói tin.
    let confirmMsg: Extract<WirePlainMessage, { type: "pake-confirm" }> | null = null;
    while (!confirmMsg) {
      const next = await incoming.next();
      if (next.msg.type === "pake-confirm" && next.msg.sessionId === initMsg.sessionId) {
        laneConfirmedPeer[next.lane] = true;
        confirmMsg = next.msg;
      } else if (
        next.msg.type === "pake-init" &&
        next.msg.sessionId === initMsg.sessionId
      ) {
        // Nhận lại pake-init trùng session (receiver retry) -> phát lại pake-reply có rate-limit.
        laneConfirmedPeer[next.lane] = true;
        const now = Date.now();
        if (now - lastReplyBroadcastAt >= 250) {
          broadcastControlMsg(pakeReplyMsg);
          lastReplyBroadcastAt = now;
        }
      }
    }
    // Bước 4.5: Xác thực confirmA của máy nhận -> nếu sai nghĩa là Codephrase lệch, hủy phiên.
    if (!confirmPeerKey(keys.confirmationA, base64ToBytes(confirmMsg.confirmB64))) {
      throw new Error("Xác thực mã bí mật thất bại — máy nhận nhập sai Codephrase");
    }

    if (emitInspector) {
      protocolEventBus.setPakeStep("confirm", "done");
      protocolEventBus.setPakeStep("stream", "active");
      protocolEventBus.logEvent({
        kind: "pake",
        mode: "enhanced",
        title: "Bắt tay PAKE v2 (SPAKE2 P-256) + HKDF-SHA-256 + AES-256-GCM thành công",
        detail: "Cả hai bên đã xác thực mật khẩu 2 chiều; khóa AES-256-GCM đã sẵn sàng",
      });
    }

    // ==========================================================================================
    // [PHA 5] GỬI FOLDER MANIFEST ĐÃ MÃ HÓA VÀ THƯƠNG LƯỢNG RESUME-PLAN / ACTIVE LANES
    // ==========================================================================================
    // Bước 5.1: Xác định danh sách lane phía gửi đang sống để báo cho máy nhận.
    const senderLanes: RelayLane[] = [];
    if (alphaConn?.alive) senderLanes.push("alpha");
    if (betaConn?.alive) senderLanes.push("beta");

    // Gửi Folder Manifest đã mã hóa trên mọi kênh còn sống kèm danh sách lane khả dụng
    onStatus?.("Đang gửi Folder Manifest đã mã hóa cho máy nhận…");
    broadcastControlMsg(
      await encryptPayload(keys.aesKey, {
        kind: "manifest",
        manifest,
        dualRelay: effectiveDualRelay,
        senderLanes,
      }),
    );

    // Bước 5.2: Chờ ResumePlan và kết quả thương lượng `activeLanes` / `dualRelayAccepted` từ máy nhận.
    //     Trong lúc chờ có thể nhận:
    //     - `lane-down`: máy nhận báo một kênh phía nhận đã đứt -> đóng kênh tương ứng phía gửi,
    //       cập nhật lại effectiveDualRelay/singleLane, log chuyển 1 kênh, rồi tiếp tục chờ.
    //     - `resume-plan`: chốt missingIndices/skippedCount; tính receiverLanes và giao thức
    //       chung wantAlpha/wantBeta = kênh còn sống ở gửi VÀ không bị peer báo down VÀ có trong
    //       receiverLanes; đóng kênh không cần thiết; cập nhật effectiveDualRelay/singleLane;
    //       log Resume Cache nếu skippedCount > 0; thoát vòng lặp.
    //     - `error`: ném lỗi từ máy nhận.
    let singleLane: RelayLane = alphaAlive ? "alpha" : "beta";
    const peerDroppedLanes = new Set<RelayLane>();
    while (true) {
      const next = await incoming.next();
      if (next.msg.type === "encrypted") {
        const decMsg = await decryptPayload(keys.aesKey, next.msg);
        if (decMsg.kind === "lane-down") {
          // Máy nhận báo một lane đã đứt trước khi gửi resume-plan -> thu gọn kênh phía gửi.
          peerDroppedLanes.add(decMsg.lane);
          const prevDual = effectiveDualRelay;
          if (decMsg.lane === "alpha") {
            alphaAlive = false;
            alphaConn?.close();
            alphaConn = null;
          } else if (decMsg.lane === "beta") {
            betaAlive = false;
            betaConn?.close();
            betaConn = null;
          }
          effectiveDualRelay = Boolean(alphaConn?.alive && betaConn?.alive);
          singleLane = betaConn?.alive && !alphaConn?.alive ? "beta" : "alpha";
          if (!alphaConn?.alive && !betaConn?.alive) {
            throw new Error("Cả hai kênh Relay đều đã đóng");
          }
          if (prevDual && !effectiveDualRelay && emitInspector) {
            protocolEventBus.logEvent({
              kind: "relay",
              mode: "enhanced",
              relay: singleLane,
              title:
                singleLane === "beta"
                  ? "Chuyển về 1 kênh Relay Beta (máy nhận mất Relay Alpha)"
                  : "Chuyển về 1 kênh Relay Alpha (máy nhận mất Relay Beta)",
              detail:
                singleLane === "beta"
                  ? "Máy nhận báo Relay Alpha ngắt kết nối trước ResumePlan — toàn bộ chunk sẽ đi qua Beta"
                  : "Máy nhận báo Relay Beta ngắt kết nối trước ResumePlan — toàn bộ chunk sẽ đi qua Alpha",
            });
          }
          continue;
        }
        if (decMsg.kind === "resume-plan") {
          laneConfirmedPeer[next.lane] = true;
          missingIndices = decMsg.missingIndices;
          skippedCount = decMsg.skippedCount;

          // Xác định tập lane máy nhận sẵn sàng: ưu tiên activeLanes tường minh; nếu không có thì
          // suy luận từ dualRelayAccepted (false -> chỉ alpha) hoặc mặc định cả hai lane.
          const receiverLanes: RelayLane[] =
            Array.isArray(decMsg.activeLanes) && decMsg.activeLanes.length > 0
              ? decMsg.activeLanes
              : decMsg.dualRelayAccepted === false
                ? ["alpha"]
                : ["alpha", "beta"];

          // Lane được dùng = sống phía gửi && không bị peer báo down && receiver chấp nhận.
          const wantAlpha =
            Boolean(alphaConn?.alive) &&
            !peerDroppedLanes.has("alpha") &&
            receiverLanes.includes("alpha");
          const wantBeta =
            Boolean(betaConn?.alive) &&
            !peerDroppedLanes.has("beta") &&
            receiverLanes.includes("beta");

          if (wantAlpha || wantBeta) {
            // Đóng các kênh không được cả hai bên thống nhất sử dụng.
            if (!wantAlpha && alphaConn) {
              alphaAlive = false;
              alphaConn.close();
              alphaConn = null;
            }
            if (!wantBeta && betaConn) {
              betaAlive = false;
              betaConn.close();
              betaConn = null;
            }
            const prevDual = effectiveDualRelay;
            effectiveDualRelay = wantAlpha && wantBeta;
            singleLane = wantBeta && !wantAlpha ? "beta" : "alpha";

            if (prevDual && !effectiveDualRelay && emitInspector) {
              protocolEventBus.logEvent({
                kind: "relay",
                mode: "enhanced",
                relay: singleLane,
                title:
                  singleLane === "beta"
                    ? "Chuyển về 1 kênh Relay Beta theo thỏa thuận với máy nhận"
                    : "Chuyển về 1 kênh Relay Alpha theo thỏa thuận với máy nhận",
                detail:
                  singleLane === "beta"
                    ? "Chỉ kênh Beta sẵn sàng ở cả hai đầu — toàn bộ chunk sẽ đi qua Beta"
                    : "Máy nhận chỉ bật Relay Alpha — toàn bộ chunk sẽ đi qua Alpha",
              });
            }
          } else {
            throw new Error("Không còn kênh Relay chung khả dụng giữa máy gửi và máy nhận");
          }

          // Nếu có Chunk được Resume Cache bỏ qua -> cập nhật Inspector và log sự kiện resume.
          if (emitInspector && skippedCount > 0) {
            const missingSet = new Set(missingIndices);
            for (const c of manifest.chunks) {
              if (!missingSet.has(c.globalIndex)) {
                protocolEventBus.updateChunkState(c.globalIndex, "resumed", "resumed");
              }
            }
            protocolEventBus.logEvent({
              kind: "resume",
              mode: "enhanced",
              title: `Resume Cache khớp ${skippedCount}/${manifest.totalChunks} chunks`,
              detail:
                decMsg.newFilePaths.length > 0
                  ? `Bỏ qua phần đã tải, chỉ gửi ${missingIndices.length} chunk còn thiếu (phát hiện tệp mới: ${decMsg.newFilePaths.join(", ")})`
                  : `Bỏ qua phần đã tải, chỉ gửi ${missingIndices.length} chunk còn thiếu`,
            });
          }
          break;
        }
        if (decMsg.kind === "error") {
          throw new Error(decMsg.message);
        }
      }
    }

    // ==========================================================================================
    // [PHA 6] KHỞI TẠO SCHEDULER, BẢNG TRA CHUNK, ACK LOOP VÀ WATCHDOG
    // ==========================================================================================
    // Bước 6.1: Tạo DualRelayScheduler cho các Chunk còn thiếu; nếu một lane đã đứt ngay từ trước
    // (trong lúc bắt tay) thì áp dụng Failover tương ứng để dồn Chunk sang lane sống.
    scheduler = new DualRelayScheduler(missingIndices, effectiveDualRelay, singleLane);
    if (!alphaAlive && effectiveDualRelay && betaAlive) {
      scheduler.triggerAlphaFailover();
    } else if (!betaAlive && effectiveDualRelay && alphaAlive) {
      scheduler.triggerBetaFailover();
    }

    // Bước 6.2: Bảng tra nhanh globalIndex -> descriptor Chunk trong Manifest.
    const chunkLookup = new Map<number, ManifestChunkDescriptor>();
    for (const c of manifest.chunks) {
      chunkLookup.set(c.globalIndex, c);
    }

    // Bước 6.3: Khởi tạo bytesTransferred bằng tổng byte các Chunk đã có sẵn từ Resume Cache;
    // đặt mốc thời gian truyền và lần ACK gần nhất của mỗi lane cho watchdog.
    bytesTransferred = manifest.chunks
      .filter((c) => !missingIndices.includes(c.globalIndex))
      .reduce((acc, c) => acc + c.size, 0);

    let receiverFinished = false;
    const transferStartedAt = Date.now();
    const lastLaneAckAt: Record<RelayLane, number> = {
      alpha: transferStartedAt,
      beta: transferStartedAt,
    };
    // Promise "hoàn tất phía nhận": resolve khi ackLoop nhận `complete`; reject khi lỗi/hủy.
    const finishedHandlers: {
      resolve?: () => void;
      reject?: (err: Error) => void;
    } = {};
    const finishedPromise = new Promise<void>((res, rej) => {
      finishedHandlers.resolve = res;
      finishedHandlers.reject = rej;
    });
    // Tránh unhandled rejection nếu lỗi xảy ra trước khi nơi khác await finishedPromise.
    void finishedPromise.catch(() => undefined);

    // Vòng đọc nền tiếp nhận xác nhận `chunk-ack`, thông báo `lane-down`, và xác nhận `complete`
    // Từng bước trong vòng:
    //   - Bỏ qua mọi gói không phải vỏ encrypted (dữ liệu đã mã hóa).
    //   - Giải mã payload:
    //       * chunk-ack: đánh dấu cả lane nhận gói và payload.lane là đã xác nhận peer, cập nhật
    //         lastLaneAckAt cho cả hai; gọi scheduler.markDelivered; nếu mới delivered lần đầu
    //         thì cộng bytes, cập nhật Inspector (failover/verified), reportProgress và wakeWorkers.
    //       * lane-down: nếu lane được báo còn sống + đang dual + lane kia còn sống -> triggerLaneFailover.
    //       * complete: chốt mọi Chunk còn thiếu ACK bằng markRemainingDelivered (do `complete` có thể
    //         vượt mặt chunk-ack cuối trên lane chậm), cộng bytes/Inspector tương tự, reportProgress
    //         nếu có chốt bù, đánh dấu receiverFinished, dừng watchdog, đánh thức worker và resolve
    //         finishedPromise để PHA 8 thoát.
    //       * error: ném lỗi.
    //   - Lỗi trong ackLoop (nếu chưa receiverFinished) -> dừng watchdog, wakeWorkers(err) và reject
    //     finishedPromise để toàn phiên báo lỗi.
    const ackLoop = (async () => {
      try {
        while (!receiverFinished) {
          const next = await incoming.next();
          if (next.msg.type !== "encrypted") continue;
          const payload = await decryptPayload(keys.aesKey, next.msg);
          if (payload.kind === "chunk-ack") {
            laneConfirmedPeer[next.lane] = true;
            laneConfirmedPeer[payload.lane] = true;
            const now = Date.now();
            lastLaneAckAt[next.lane] = now;
            lastLaneAckAt[payload.lane] = now;
            const newlyDelivered = scheduler.markDelivered(payload.globalIndex, payload.lane);
            if (newlyDelivered) {
              const desc = chunkLookup.get(payload.globalIndex);
              if (desc) bytesTransferred += desc.size;
              if (emitInspector) {
                const wasRerouted = scheduler.getChunk(payload.globalIndex)?.rerouted ?? false;
                protocolEventBus.updateChunkState(
                  payload.globalIndex,
                  wasRerouted ? "failover" : "verified",
                );
              }
              reportProgress();
              // Giải phóng chỗ trống trong cửa sổ in-flight và đánh thức worker tiếp tục gửi
              wakeWorkers();
            }
          } else if (payload.kind === "lane-down") {
            // Máy nhận báo một kênh vừa đóng đột ngột -> kích hoạt Failover đối xứng ngay lập tức
            if (payload.lane === "alpha" && alphaAlive && effectiveDualRelay && betaConn?.alive) {
              triggerLaneFailover("alpha", "Máy nhận mất kết nối kênh Relay Alpha");
            } else if (payload.lane === "beta" && betaAlive && effectiveDualRelay && alphaConn?.alive) {
              triggerLaneFailover("beta", "Máy nhận mất kết nối kênh Relay Beta");
            }
          } else if (payload.kind === "complete") {
            // Đối soát các Chunk chưa kịp nhận `chunk-ack` trên lane chậm hơn khi `complete` tới trước
            const finalized = scheduler.markRemainingDelivered();
            for (const item of finalized) {
              const desc = chunkLookup.get(item.globalIndex);
              if (desc) bytesTransferred += desc.size;
              if (emitInspector) {
                protocolEventBus.updateChunkState(
                  item.globalIndex,
                  item.rerouted ? "failover" : "verified",
                );
              }
            }
            if (finalized.length > 0) {
              reportProgress();
            }
            receiverFinished = true;
            clearStallWatchdog();
            wakeWorkers();
            finishedHandlers.resolve?.();
            break;
          } else if (payload.kind === "error") {
            throw new Error(payload.message);
          }
        }
      } catch (err) {
        if (!receiverFinished) {
          clearStallWatchdog();
          const errorObj = err instanceof Error ? err : new Error(String(err));
          wakeWorkers(errorObj);
          finishedHandlers.reject?.(errorObj);
        }
      }
    })();
    void ackLoop.catch(() => undefined);

    // Bộ giám sát treo kênh (zombie/unpaired lane watchdog):
    // Nếu một lane có Chunk đang chờ ACK nhưng chưa từng nhận phản hồi nào từ máy nhận sau 2.5s
    // (hoặc im lặng > 12s giữa chừng khi lane kia khỏe mạnh), tự động Failover sang lane còn sống.
    // Chi tiết từng tick (500ms):
    //   - Điều kiện chạy: chưa xong, chưa abort, còn dual, scheduler tồn tại; ngược lại dừng watchdog.
    //   - Duyệt 2 lane: chỉ xét lane đang sống, lane kia cũng sống, và lane này có >= 1 Chunk in-flight.
    //   - Nếu lane chưa từng xác nhận peer và đã quá UNCONFIRMED_LANE_STALL_MS (2500ms) kể từ lúc
    //     bắt đầu truyền -> Failover lane đó (coi như chưa ghép cặp / socket zombie).
    //   - Nếu cả hai lane đã xác nhận peer nhưng lane này không có ACK quá CONFIRMED_LANE_STALL_MS (12000ms)
    //     -> Failover lane đó (coi như treo).
    if (effectiveDualRelay && alphaAlive && betaAlive && missingIndices.length > 0) {
      stallWatchdogTimer = setInterval(() => {
        if (receiverFinished || controller.signal.aborted || !effectiveDualRelay || !scheduler) {
          clearStallWatchdog();
          return;
        }
        const now = Date.now();
        for (const lane of ["alpha", "beta"] as const) {
          const laneUp = lane === "alpha" ? alphaAlive : betaAlive;
          const otherLane: RelayLane = lane === "alpha" ? "beta" : "alpha";
          const otherConn = otherLane === "alpha" ? alphaConn : betaConn;
          const otherUp = (otherLane === "alpha" ? alphaAlive : betaAlive) && Boolean(otherConn?.alive);
          if (!laneUp || !otherUp || scheduler.inFlightCountForLane(lane) === 0) continue;

          if (!laneConfirmedPeer[lane] && now - transferStartedAt >= UNCONFIRMED_LANE_STALL_MS) {
            triggerLaneFailover(
              lane,
              `Relay ${lane === "alpha" ? "Alpha" : "Beta"} không phản hồi (chưa ghép cặp hoặc zombie socket)`,
            );
            break;
          }
          if (
            laneConfirmedPeer[lane] &&
            laneConfirmedPeer[otherLane] &&
            now - lastLaneAckAt[lane] >= CONFIRMED_LANE_STALL_MS
          ) {
            triggerLaneFailover(
              lane,
              `Relay ${lane === "alpha" ? "Alpha" : "Beta"} bị treo quá ${CONFIRMED_LANE_STALL_MS / 1000}s không có ACK`,
            );
            break;
          }
        }
      }, 500);
      (stallWatchdogTimer as unknown as { unref?: () => void }).unref?.();
    }

    // ==========================================================================================
    // [PHA 7] TRUYỀN CHUNK: WORKER PIPELINING CHO TỪNG LANE
    // ==========================================================================================
    /**
     * Worker phát Chunk cho một lane (`alpha` hoặc `beta`) theo cơ chế windowed pipelining:
     * - Gửi gối đầu tối đa `MAX_IN_FLIGHT_PER_LANE` (4) Chunk chưa có `chunk-ack` thay vì chờ tuần tự từng Chunk.
     * - Khi cửa sổ đầy hoặc lane tạm hết Chunk trong lúc lane kia còn sống (có khả năng Failover sau này),
     *   worker ngủ bằng `waitForWorkerSignal()` và được đánh thức theo sự kiện qua `wakeWorkers()`.
     *
     * Từng bước trong vòng lặp:
     *   Bước 7.1: Điều kiện dừng: đã receiverFinished hoặc scheduler.isComplete() -> thoát; nếu phiên
     *              đã abort -> ném AbortError; nếu lane của mình đã chết -> thoát.
     *   Bước 7.2: Nếu cửa sổ in-flight của lane >= MAX_IN_FLIGHT_PER_LANE -> ngủ chờ tín hiệu.
     *   Bước 7.3: Xin Chunk kế tiếp từ scheduler (`nextForLane` -> pending/rerouted được đánh dấu
     *              in-flight). Nếu không có:
     *                - nếu lane còn Chunk in-flight chờ ACK, hoặc đang dual và lane kia còn sống
     *                  (có thể sẽ nhận Chunk reroute sau Failover) -> ngủ chờ;
     *                - ngược lại -> hết việc, thoát.
     *   Bước 7.4: Lấy descriptor & lát byte gốc từ `files[desc.fileIndex].bytes[offset..offset+size]`.
     *   Bước 7.5: Kiểm tra kết nối lane còn sống; nếu không: khi đang dual và kênh kia sống ->
     *              triggerLaneFailover rồi thoát worker; ngược lại ném lỗi.
     *   Bước 7.6: Cập nhật Inspector trạng thái Chunk (failover nếu rerouted, ngược lại theo lane).
     *   Bước 7.7: Mã hóa AES-GCM payload `chunk` (globalIndex, lane, rerouted, dataB64) rồi gửi qua kênh;
     *              lỗi gửi -> Failover nếu có kênh sống khác, ngược lại ném lỗi.
     *   Bước 7.8: Nếu chunkDelayMs > 0 (demo) thì chờ thêm để quan sát; mặc định 0 không delay.
     */
    const runLaneWorker = async (lane: RelayLane) => {
      while (!receiverFinished && !scheduler!.isComplete()) {
        // Bước 7.1: Kiểm tra hủy / lane chết.
        if (controller.signal.aborted) {
          throw new DOMException("Phiên truyền đã bị hủy", "AbortError");
        }
        if ((lane === "alpha" && !alphaAlive) || (lane === "beta" && !betaAlive)) {
          break;
        }
        // Bước 7.2: Cửa sổ in-flight đầy -> ngủ chờ chunk-ack/Failover đánh thức.
        if (scheduler!.inFlightCountForLane(lane) >= MAX_IN_FLIGHT_PER_LANE) {
          await waitForWorkerSignal();
          continue;
        }

        // Bước 7.3: Xin Chunk kế tiếp từ scheduler; nếu chưa có thì quyết định ngủ hay thoát.
        const scheduledChunk = scheduler!.nextForLane(lane);
        if (!scheduledChunk) {
          const otherLaneAlive = lane === "alpha" ? betaAlive : alphaAlive;
          if (
            !receiverFinished &&
            !scheduler!.isComplete() &&
            (scheduler!.inFlightCountForLane(lane) > 0 || (effectiveDualRelay && otherLaneAlive))
          ) {
            await waitForWorkerSignal();
            continue;
          }
          break;
        }

        // Bước 7.4: Tra descriptor và cắt lát dữ liệu gốc của Chunk từ bộ nhớ tệp đầu vào.
        const desc = chunkLookup.get(scheduledChunk.globalIndex)!;
        const fileInput = files[desc.fileIndex];
        const rawSlice = fileInput.bytes.subarray(desc.offset, desc.offset + desc.size);
        const conn = lane === "alpha" ? alphaConn : betaConn;
        const survivingConn = lane === "alpha" ? betaConn : alphaConn;

        // Bước 7.5: Kênh lane không sẵn sàng -> Failover hoặc ném lỗi.
        if (!conn || !conn.alive) {
          if (effectiveDualRelay && survivingConn?.alive) {
            triggerLaneFailover(lane, `Kênh Relay ${lane} không sẵn sàng khi đang phát`);
            break;
          }
          throw new Error(`Kênh Relay ${lane} bị ngắt kết nối`);
        }

        // Bước 7.6: Cập nhật trạng thái Chunk trên Inspector (đang phát / phát bù do failover).
        if (emitInspector) {
          protocolEventBus.updateChunkState(
            desc.globalIndex,
            scheduledChunk.rerouted ? "failover" : lane,
            lane,
          );
        }

        // Bước 7.7: Mã hóa payload `chunk` bằng AES-GCM rồi gửi qua kênh; lỗi gửi -> Failover/lỗi.
        const encryptedFrame = await encryptPayload(keys.aesKey, {
          kind: "chunk",
          globalIndex: desc.globalIndex,
          lane,
          rerouted: scheduledChunk.rerouted,
          dataB64: bytesToBase64(rawSlice),
        });

        try {
          conn.sendJson(encryptedFrame);
        } catch {
          if (effectiveDualRelay && survivingConn?.alive) {
            triggerLaneFailover(lane, `Lỗi gửi frame trên Relay ${lane}`);
            break;
          }
          throw new Error(`Không thể gửi chunk #${desc.globalIndex} qua Relay ${lane}`);
        }

        // Bước 7.8: Delay tùy chọn giữa các Chunk (chỉ dùng cho demo; mặc định 0).
        if (chunkDelayMs > 0) {
          await new Promise((r) => setTimeout(r, chunkDelayMs));
        }
      }
    };

    onStatus?.(
      effectiveDualRelay
        ? "Đang truyền song song Chunk chẵn (Relay Alpha) & Chunk lẻ (Relay Beta)…"
        : singleLane === "beta"
          ? "Đang truyền dữ liệu mã hóa qua Relay Beta…"
          : "Đang truyền dữ liệu mã hóa qua Relay Alpha…",
    );

    // Bước 7.9: Chạy worker: song song 2 lane nếu dual, hoặc 1 worker trên singleLane.
    // Nếu không có Chunk thiếu (toàn bộ đã có trong Resume Cache) thì bỏ qua pha truyền.
    if (missingIndices.length > 0) {
      if (effectiveDualRelay) {
        await Promise.all([runLaneWorker("alpha"), runLaneWorker("beta")]);
      } else {
        await runLaneWorker(singleLane);
      }
    }

    // ==========================================================================================
    // [PHA 8] CHỜ MÁY NHẬN XÁC NHẬN HOÀN TẤT (`complete`), TỔNG KẾT VÀ DỌN DẸP
    // ==========================================================================================
    reportProgress();
    onStatus?.("Đang chờ máy nhận xác nhận hoàn tất ghép tệp SHA-256…");
    // Bước 8.1: Chờ finishedPromise (resolve bởi ackLoop khi nhận `complete`) hoặc timeout 30 giây,
    // đồng thời lắng nghe AbortSignal để reject ngay nếu người dùng hủy.
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const onAbortWait = () => {
      finishedHandlers.reject?.(new DOMException("Phiên truyền đã bị hủy", "AbortError"));
    };
    if (controller.signal.aborted) {
      onAbortWait();
    } else {
      controller.signal.addEventListener("abort", onAbortWait, { once: true });
    }
    try {
      await Promise.race([
        finishedPromise,
        new Promise<void>((_, rej) => {
          timeoutId = setTimeout(
            () => rej(new Error("Quá thời gian chờ xác nhận hoàn tất từ máy nhận")),
            30_000,
          );
        }),
      ]);
    } finally {
      // Dọn listener abort và timer timeout dù thành công hay lỗi.
      controller.signal.removeEventListener("abort", onAbortWait);
      if (timeoutId) clearTimeout(timeoutId);
    }
    // Bước 8.2: Đợi vòng ackLoop kết thúc gọn (không ném lỗi thêm; lỗi đã được xử lý qua finishedPromise).
    await ackLoop.catch(() => undefined);

    // Bước 8.3: Lấy snapshot cuối, đánh dấu stream done trên Inspector, log tổng kết và trả kết quả.
    const finalSnap = scheduler.getSnapshot();
    if (emitInspector) {
      protocolEventBus.setPakeStep("stream", "done");
      protocolEventBus.finishSession(
        true,
        `Hoàn tất ${manifest.totalFiles} tệp · Alpha: ${finalSnap.alphaDelivered} chunk · Beta: ${finalSnap.betaDelivered} chunk · Resume: ${skippedCount} · Failover: ${finalSnap.failoverReroutedCount}`,
      );
    }
    onStatus?.("Đã gửi hoàn tất và xác thực SHA-256!");

    return {
      manifest,
      resumedChunks: skippedCount,
      alphaDelivered: finalSnap.alphaDelivered,
      betaDelivered: finalSnap.betaDelivered,
      failoverRerouted: finalSnap.failoverReroutedCount,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    // Bước 8.4: Báo lỗi lên Inspector rồi ném lại cho nơi gọi.
    if (emitInspector) {
      protocolEventBus.finishSession(false, err instanceof Error ? err.message : String(err));
    }
    throw err;
  } finally {
    // Bước 8.5: Luôn dọn watchdog, gỡ listener abort và đóng các kết nối Relay còn lại.
    clearStallWatchdog();
    signal?.removeEventListener("abort", handleAbort);
    alphaConn?.close();
    betaConn?.close();
  }
}

/**
 * Tham số đầu vào cho receiveEnhancedTransfer:
 * - codephrase, dualRelay, relayProfile, publicRelaySettings/publicConnectRelay: giống phía gửi.
 * - baseWsUrl/wsFactory: endpoint lab /ws-dual (hoặc WS giả trong test).
 * - cache: adapter Resume Cache (mặc định IndexedDB trình duyệt; demo có thể truyền cache bộ nhớ).
 * - emitInspector: bật/tắt ghi Protocol Event Bus.
 * - signal: AbortSignal hủy phiên nhận.
 * - stopAfterChunks: (demo/kiểm thử) sau khi nhận đủ N Chunk qua mạng sẽ ném lỗi mô phỏng mất mạng
 *   (dữ liệu đã lưu cache vẫn còn nguyên).
 * - onManifestOffer: callback cho UI chấp nhận/từ chối thư mục khi nhận Manifest; trả Promise<boolean>.
 * - onStatus/onProgress: cập nhật trạng thái & tiến trình.
 */
export interface EnhancedReceiveParams {
  codephrase: string;
  dualRelay?: boolean;
  relayProfile?: RelayProfileMode;
  publicRelaySettings?: PublicRelaySettings;
  publicConnectRelay?: typeof connectRelay;
  baseWsUrl?: string;
  wsFactory?: WebSocketFactory;
  cache?: ChunkCacheAdapter;
  emitInspector?: boolean;
  signal?: AbortSignal;
  stopAfterChunks?: number;
  onStatus?: (status: string) => void;
  onManifestOffer?: (manifest: FolderManifest, resumePlan: ResumePlan) => Promise<boolean>;
  onProgress?: (progress: EnhancedProgress) => void;
}

/**
 * Nhận một thư mục/tệp ở Enhanced Mode (phía Receiver).
 *
 * TỔNG QUAN CÁC PHA TRONG HÀM (hàm dài, được chia đoạn bằng dải phân cách):
 *   PHA 1 — Chuẩn bị: đọc options, tính room `cf-...`, khởi tạo Inspector, AbortController &
 *            handler hủy (dọn retry, release Pake, đóng kênh, đóng hàng đợi).
 *   PHA 2 — Mở kênh: `openEnhancedChannels` mở Alpha/Beta (lab /ws-dual hoặc public),
 *            callbacks handleMsg/handlePeerCount/handleClose (gửi `lane-down` kín khi một kênh đứt).
 *   PHA 3 — Bắt tay PAKE phía Receiver: tạo Pake(role=0), sinh sessionId, gửi `pake-init` lặp thích
 *            nghi (350ms adaptive backoff) tới khi nhận `pake-reply` cùng sessionId; xử lý update,
 *            dẫn xuất khóa AES-256-GCM, xác thực confirmB, gửi `pake-confirm` (phát lại thích nghi
 *            tới khi nhận Manifest).
 *   PHA 4 — Manifest, thương lượng lane, Resume Cache và chấp nhận của người dùng:
 *            nhận payload `manifest`, tính `activeLanes` chung (`reconcileLanes`), nạp cache
 *            IndexedDB, `computeResumePlan`, hỏi `onManifestOffer`, ghép Chunk đã cache vào bộ đệm,
 *            chờ gửi xong `lane-down` treo, gửi `resume-plan` (missingIndices + activeLanes).
 *   PHA 5 — Vòng nhận Chunk: giải mã `chunk`, tra Manifest, phát lại `chunk-ack` nếu trùng, xác minh
 *            SHA-256 (lệch -> lỗi), lưu cache + lưu bộ đệm, gửi `chunk-ack` trên đúng lane, cập nhật
 *            Inspector/tiến trình; hỗ trợ `stopAfterChunks` mô phỏng đứt mạng sau N Chunk.
 *   PHA 6 — Ghép tệp, xác minh toàn tệp & gửi `complete`: ghép từng Chunk theo offset, băm SHA-256
 *            toàn tệp so với `fileSha256`; mã hóa payload `complete`, gửi trên mọi kênh còn sống,
 *            `flush()` hàng đợi ghi trước khi đóng; tổng kết Inspector và trả kết quả.
 *   PHA 7 — Xử lý lỗi & dọn dẹp: catch báo lỗi Inspector; finally hủy retry, release Pake, gỡ
 *            AbortSignal và đóng các kênh.
 */
export async function receiveEnhancedTransfer(options: EnhancedReceiveParams): Promise<EnhancedReceiveResult> {
  // ============================================================================================
  // [PHA 1] CHUẨN BỊ: đọc options, tính room, khởi tạo Inspector và bộ điều khiển hủy
  // ============================================================================================
  const {
    codephrase,
    dualRelay = true,
    relayProfile,
    publicRelaySettings,
    publicConnectRelay,
    baseWsUrl = defaultWsBaseUrl(),
    wsFactory = defaultWebSocketFactory,
    cache = browserIndexedDbCache,
    emitInspector = true,
    signal,
    stopAfterChunks,
    onStatus,
    onManifestOffer,
    onProgress,
  } = options;

  const startedAt = Date.now();
  const normalizedCodephrase = codephrase.trim();
  // Bước 1.1: Dẫn xuất room `cf-<20 hex>` — cùng Codephrase với máy gửi sẽ trùng room.
  const room = await deriveEnhancedRoom(normalizedCodephrase);

  // Bước 1.2: Khởi tạo phiên Inspector (mode enhanced, direction receive).
  if (emitInspector) {
    protocolEventBus.startSession({
      sessionId: `enh-recv-${startedAt}`,
      mode: "enhanced",
      direction: "receive",
    });
    protocolEventBus.setPakeStep("room", "active");
  }

  // Bước 1.3: Biến trạng thái phiên nhận.
  const incoming = new AsyncMessageQueue<{ lane: RelayLane; msg: WirePlainMessage }>();
  let alphaConn: RelayChannelConnection | null = null;
  let betaConn: RelayChannelConnection | null = null;
  let channelsAssigned = false;
  let alphaAlive = false;
  let betaAlive = false;
  /** Khóa phiên sau khi dẫn xuất thành công (dùng cho lane-down, decrypt payload, gửi reply/ack). */
  let sessionKeys: {
    aesKey: CryptoKey;
    confirmationA: Uint8Array;
    confirmationB: Uint8Array;
  } | null = null;
  /** Đã ghép + xác minh xong toàn bộ tệp chưa (tránh gửi lane-down muộn sau complete). */
  let transferComplete = false;
  /** Đã nhận pake-reply khớp sessionId chưa (dừng phát lại pake-init). */
  let gotPakeReply = false;
  /** Tập Promise gửi `lane-down` bất đồng bộ còn đang bay — được chờ trước khi gửi resume-plan. */
  const pendingLaneDownNotifications = new Set<Promise<void>>();
  let sendPakeInitFn: (() => void) | null = null;
  let cancelPakeRetry: (() => void) | undefined;
  let cancelConfirmRetry: (() => void) | undefined;
  /** Tham chiếu tới instance Pake đang dùng để release khi hủy giữa chừng. */
  let pakeInstance: Pake | null = null;

  // Bước 1.4: Controller nội bộ + handler hủy: abort, dừng các vòng retry, release Pake, đóng kênh
  // và đóng hàng đợi với AbortError. Nếu tín hiệu đã hủy từ trước -> ném AbortError ngay.
  const controller = new AbortController();
  const handleAbort = () => {
    controller.abort();
    cancelPakeRetry?.();
    cancelPakeRetry = undefined;
    cancelConfirmRetry?.();
    cancelConfirmRetry = undefined;
    pakeInstance?.release();
    pakeInstance = null;
    alphaConn?.close();
    betaConn?.close();
    incoming.close(new DOMException("Đã hủy nhận dữ liệu", "AbortError"));
  };
  if (signal?.aborted) {
    throw new DOMException("Đã hủy nhận dữ liệu", "AbortError");
  }
  signal?.addEventListener("abort", handleAbort, { once: true });

  try {
    onStatus?.(
      relayProfile === "public" && publicRelaySettings?.relayAddresses?.length
        ? dualRelay
          ? "Đang kết nối máy nhận qua cụm Public Croc Relay…"
          : "Đang kết nối máy nhận tới Public Croc Relay…"
        : dualRelay
          ? "Đang kết nối máy nhận tới Relay Alpha & Relay Beta…"
          : "Đang kết nối máy nhận tới Relay Alpha…",
    );

    // Bước 2.x: Callback nhận gói từ mọi kênh (đẩy hàng đợi kèm lane nguồn).
    const handleMsg = (lane: RelayLane, msg: WirePlainMessage) => {
      incoming.push({ lane, msg });
    };
    // Khi phòng có từ 2 peer trở lên (máy gửi vừa vào sau máy nhận), phát lại ngay `pake-init`
    // để bắt tay không phải chờ hết chu kỳ lặp 350ms.
    const handlePeerCount = (_lane: RelayLane, count: number) => {
      if (count >= 2 && !gotPakeReply && sendPakeInitFn) {
        sendPakeInitFn();
      }
    };
    /**
     * Callback khi một kênh phía nhận đóng:
     *   Bước 1: Cập nhật cờ alphaAlive/betaAlive.
     *   Bước 2: Nếu chưa mở kênh xong thì bỏ qua; nếu cả hai kênh đã đóng -> đóng hàng đợi với lỗi.
     *   Bước 3: Nếu đã có khóa phiên, chưa hoàn tất, chưa abort và kênh còn lại còn sống:
     *           mã hóa payload `lane-down` (lane vừa đóng) và gửi qua kênh sống để máy gửi Failover
     *           ngay (không chờ socket bên gửi tự phát hiện); theo dõi Promise trong
     *           pendingLaneDownNotifications tới khi xong (hoặc bỏ qua lỗi gửi).
     */
    const handleClose = (closedLane: RelayLane) => {
      if (closedLane === "alpha") alphaAlive = false;
      else betaAlive = false;

      if (!channelsAssigned) {
        return;
      }

      if (!alphaConn?.alive && !betaConn?.alive) {
        incoming.close(new Error("Cả hai kênh Relay đã đóng kết nối"));
        return;
      }

      // Nếu một kênh đứt giữa phiên khi đã có khóa phiên, chủ động gửi `lane-down` qua kênh còn sống
      // để máy gửi kích hoạt Failover ngay mà không phải đợi socket bên gửi tự phát hiện đứt kết nối.
      if (sessionKeys && !transferComplete && !controller.signal.aborted) {
        const surviving = closedLane === "alpha" ? betaConn : alphaConn;
        if (surviving?.alive) {
          const laneDownPromise = encryptPayload(sessionKeys.aesKey, {
            kind: "lane-down",
            lane: closedLane,
          })
            .then((frame) => {
              if (surviving.alive) surviving.sendJson(frame);
            })
            .catch(() => undefined)
            .finally(() => {
              pendingLaneDownNotifications.delete(laneDownPromise);
            });
          pendingLaneDownNotifications.add(laneDownPromise);
        }
      }
    };

    // ==========================================================================================
    // [PHA 2] MỞ KÊNH RELAY PHÍA NHẬN (ALPHA + BETA NẾU DUAL)
    // ==========================================================================================
    const opened = await openEnhancedChannels({
      room,
      role: "receiver",
      codephrase: normalizedCodephrase,
      dualRelay,
      relayProfile,
      publicRelaySettings,
      publicConnectRelay,
      baseWsUrl,
      wsFactory,
      onMessage: handleMsg,
      onPeerCount: handlePeerCount,
      onClose: handleClose,
      signal: controller.signal,
    });
    alphaConn = opened.alphaConn;
    betaConn = opened.betaConn;
    channelsAssigned = true;
    let effectiveDualRelay = opened.effectiveDualRelay;
    alphaAlive = Boolean(alphaConn?.alive);
    betaAlive = Boolean(betaConn?.alive);
    // Nếu không còn kênh nào sống -> đóng hàng đợi và ném lỗi.
    if (!alphaConn?.alive && !betaConn?.alive) {
      const err = new Error("Cả hai kênh Relay đã đóng kết nối");
      incoming.close(err);
      throw err;
    }

    logEnhancedChannelOpened({
      emitInspector,
      dualRequested: dualRelay,
      effectiveDualRelay,
      alphaUp: alphaAlive,
      betaUp: betaAlive,
      routeDetail: opened.routeDetail,
      betaFallbackReason: opened.betaFallbackReason,
      dualTitle: "Đã kết nối song song Relay Alpha & Beta",
      singleTitle: "Đã kết nối Relay Alpha",
    });

    // ==========================================================================================
    // [PHA 3] BẮT TAY PAKE PHÍA RECEIVER (pake-init lặp thích nghi -> pake-reply -> khóa -> confirm)
    // ==========================================================================================
    onStatus?.("Đang khởi tạo trao đổi khóa PAKE v2 (SPAKE2 P-256) + HKDF-SHA-256…");
    // Bước 3.1: Sinh sessionId ngẫu nhiên 12 byte (Base64) để phân biệt phiên bắt tay; tạo Pake(role=0).
    const sessionId = bytesToBase64(randomBytes(12));
    const pake = new Pake(enc.encode(normalizedCodephrase), 0, "p256", "peer-transfer", room);
    pakeInstance = pake;
    const pakeInitBytes = pake.bytes();

    /**
     * Gửi một gói điều khiển trên một lane ưu tiên nếu lane đó còn sống, nếu không thì thử lane kia,
     * cuối cùng ném lỗi nếu cả hai đều chết. Dùng cho chunk-ack (gửi lại trên đúng lane nhận Chunk).
     */
    const sendControlMsg = (msg: WirePlainMessage, preferredLane?: RelayLane) => {
      if (preferredLane === "beta" && betaConn?.alive) {
        betaConn.sendJson(msg);
      } else if (preferredLane === "alpha" && alphaConn?.alive) {
        alphaConn.sendJson(msg);
      } else if (alphaConn?.alive) {
        alphaConn.sendJson(msg);
      } else if (betaConn?.alive) {
        betaConn.sendJson(msg);
      } else {
        throw new Error("Không còn kênh Relay hoạt động");
      }
    };

    /** Gửi cùng một gói trên mọi kênh còn sống (Alpha và/hoặc Beta); lỗi từng kênh bị bỏ qua. */
    const broadcastControlMsg = (msg: WirePlainMessage) => {
      let sent = 0;
      for (const conn of [alphaConn, betaConn]) {
        if (!conn?.alive) continue;
        try {
          conn.sendJson(msg);
          sent += 1;
        } catch {
          // Ignore single-lane send failure if another lane is alive
        }
      }
      if (sent === 0) {
        throw new Error("Không còn kênh Relay hoạt động");
      }
    };

    // Bắt tay PAKE idempotent từ phía máy nhận (hỗ trợ Receiver-first join và Dual-Lane fallback):
    // Gửi cùng một `pakeInitMsg` trên mọi kênh đang sống ngay khi mở kênh, khi nhận `peer_count >= 2`,
    // và lặp thích nghi (adaptive backoff) cho tới khi nhận được `pake-reply` khớp `sessionId`.
    // - sendPakeInitFn: phát lại pakeInitMsg nếu chưa có reply và chưa abort; nuốt lỗi khi kênh đã đóng.
    // - Gọi ngay lần đầu + đăng ký scheduleAdaptiveRetry (350ms -> 750ms -> 1500ms).
    // - Vòng chờ pake-reply: bỏ qua mọi gói khác, chỉ nhận pake-reply đúng sessionId rồi đặt gotPakeReply.
    // - finally: dừng retry và xóa tham chiếu sendPakeInitFn.
    const pakeInitMsg: WirePlainMessage = {
      type: "pake-init",
      sessionId,
      pakeB64: bytesToBase64(pakeInitBytes),
    };
    sendPakeInitFn = () => {
      if (gotPakeReply || controller.signal.aborted) return;
      try {
        broadcastControlMsg(pakeInitMsg);
      } catch {
        // Ignore if channels closed while retrying
      }
    };

    sendPakeInitFn();
    cancelPakeRetry = scheduleAdaptiveRetry(() => {
      sendPakeInitFn?.();
    });

    let replyMsg: Extract<WirePlainMessage, { type: "pake-reply" }> | null = null;
    try {
      while (!replyMsg) {
        const next = await incoming.next();
        if (next.msg.type === "pake-reply" && next.msg.sessionId === sessionId) {
          gotPakeReply = true;
          replyMsg = next.msg;
        }
      }
    } finally {
      cancelPakeRetry?.();
      cancelPakeRetry = undefined;
      sendPakeInitFn = null;
    }

    // Bước 3.2: Xử lý pake-reply (role=0 update) -> sinh bí mật chung; release Pake trong finally.
    const replyBytes = base64ToBytes(replyMsg.pakeB64);
    const salt = base64ToBytes(replyMsg.saltB64);
    let finished: Awaited<ReturnType<Pake["update"]>>;
    try {
      finished = await pake.update(replyBytes);
    } finally {
      pake.release();
      pakeInstance = null;
    }

    if (emitInspector) {
      protocolEventBus.setPakeStep("pake", "done");
      protocolEventBus.setPakeStep("hkdf", "active");
    }

    // Bước 3.3: Dẫn xuất khóa qua HKDF với transcript (pakeInitBytes, replyBytes); lưu sessionKeys
    // để handleClose có thể gửi lane-down ngay sau bước này.
    const peerKeys = await derivePeerKeys(
      finished.key,
      salt,
      "peer-transfer",
      room,
      "p256",
      pakeInitBytes,
      replyBytes,
    );
    const keys = {
      aesKey: await importAesGcmKey(peerKeys.key),
      confirmationA: peerKeys.confirmationA,
      confirmationB: peerKeys.confirmationB,
    };
    sessionKeys = keys;

    if (emitInspector) {
      protocolEventBus.setPakeStep("hkdf", "done");
      protocolEventBus.setPakeStep("confirm", "active");
    }

    // Bước 3.4: Xác thực confirmB của máy gửi (chống MITM/sai Codephrase) trước khi gửi confirmA.
    if (!confirmPeerKey(keys.confirmationB, base64ToBytes(replyMsg.confirmB64))) {
      throw new Error("Mã bí mật không khớp với người gửi — phiên bị hủy để bảo vệ dữ liệu");
    }

    // Bước 3.5: Gửi pake-confirm (chứa confirmA) trên mọi kênh sống; đánh dấu bước confirm xong.
    const pakeConfirmMsg: WirePlainMessage = {
      type: "pake-confirm",
      sessionId,
      confirmB64: bytesToBase64(keys.confirmationA),
    };
    broadcastControlMsg(pakeConfirmMsg);

    if (emitInspector) {
      protocolEventBus.setPakeStep("confirm", "done");
      protocolEventBus.setPakeStep("stream", "active");
    }

    // ==========================================================================================
    // [PHA 4] NHẬN MANIFEST, THƯƠNG LƯỢNG LANE, RESUME CACHE VÀ GỬI RESUME-PLAN
    // ==========================================================================================
    onStatus?.("Đang nhận Folder Manifest từ máy gửi…");
    let manifest: FolderManifest | null = null;
    let senderDualRelay = effectiveDualRelay;
    let senderLanes: RelayLane[] | undefined;
    // Bước 4.1: Lặp phát lại pake-confirm thích nghi (phòng trường hợp confirm đầu bị rơi khi failover)
    // cho tới khi nhận được payload `manifest` hoặc bị abort.
    cancelConfirmRetry = scheduleAdaptiveRetry(() => {
      if (manifest || controller.signal.aborted) return;
      try {
        broadcastControlMsg(pakeConfirmMsg);
      } catch {
        // Ignore if channels closed while retrying
      }
    });
    try {
      // Bước 4.2: Chờ payload `manifest` đã giải mã; lưu manifest, cờ dualRelay và senderLanes của máy gửi;
      // payload `error` từ máy gửi -> ném lỗi ngay.
      while (!manifest) {
        const next = await incoming.next();
        if (next.msg.type === "encrypted") {
          const decMsg = await decryptPayload(keys.aesKey, next.msg);
          if (decMsg.kind === "manifest") {
            manifest = decMsg.manifest;
            senderDualRelay = Boolean(decMsg.dualRelay);
            senderLanes = decMsg.senderLanes;
          } else if (decMsg.kind === "error") {
            throw new Error(decMsg.message);
          }
        }
      }
    } finally {
      cancelConfirmRetry?.();
      cancelConfirmRetry = undefined;
    }

    // Thương lượng chính xác tập lane khả dụng hai đầu (`activeLanes`) tại ranh giới `manifest` -> `resume-plan`:
    // bảo đảm chỉ bật Dual-Relay khi CẢ Alpha và Beta đều sống ở cả hai đầu, và giữ nguyên lane sống
    // (dù là Alpha hay Beta) khi một trong hai kênh gặp sự cố trong lúc bắt tay hoặc khi người dùng xác nhận.
    const advertisedSenderLanes: RelayLane[] =
      Array.isArray(senderLanes) && senderLanes.length > 0
        ? senderLanes
        : senderDualRelay
          ? ["alpha", "beta"]
          : ["alpha"];
    /**
     * Đồng bộ lại tập lane phía nhận với những gì máy gửi thông báo:
     *   Bước 1: Liệt kê lane phía nhận đang sống và giao với advertisedSenderLanes
     *           (nếu giao rỗng thì giữ các lane phía nhận đang sống).
     *   Bước 2: Đóng các kết nối lane không nằm trong tập chung (và đặt cờ alive tương ứng = false).
     *   Bước 3: effectiveDualRelay = có đồng thời cả alpha và beta trong tập chung.
     *   Bước 4: Trả { activeLanes, negotiatedDual } để gửi trong resume-plan.
     */
    const reconcileLanes = () => {
      const receiverAliveLanes: RelayLane[] = [];
      if (alphaConn?.alive) receiverAliveLanes.push("alpha");
      if (betaConn?.alive) receiverAliveLanes.push("beta");
      const commonLanes = receiverAliveLanes.filter((l) => advertisedSenderLanes.includes(l));
      const lanes: RelayLane[] =
        commonLanes.length > 0 ? commonLanes : receiverAliveLanes;

      if (!lanes.includes("alpha") && alphaConn) {
        alphaAlive = false;
        alphaConn.close();
        alphaConn = null;
      }
      if (!lanes.includes("beta") && betaConn) {
        betaAlive = false;
        betaConn.close();
        betaConn = null;
      }
      const dual = lanes.includes("alpha") && lanes.includes("beta");
      effectiveDualRelay = dual;
      return { activeLanes: lanes, negotiatedDual: dual };
    };
    reconcileLanes();

    if (emitInspector) {
      protocolEventBus.initChunks(manifest.totalChunks, manifest.totalBytes);
    }

    // Check IndexedDB Resume Cache
    // Bước 4.3: Nạp toàn bộ Chunk đã xác thực từ Resume Cache, tạo tập khóa và tính ResumePlan:
    // các Chunk đã có trong cache -> skippedChunks; còn lại -> missingChunks.
    const cachedMap = await cache.loadMap();
    const knownKeys = new Set(cachedMap.keys());
    const resumePlan = computeResumePlan(manifest, knownKeys);

    // Bước 4.4: Hỏi người dùng chấp nhận hay từ chối thư mục. Nếu từ chối: gửi payload `error`
    // cho máy gửi và ném lỗi để kết thúc phiên.
    if (onManifestOffer) {
      const accepted = await onManifestOffer(manifest, resumePlan);
      if (!accepted) {
        broadcastControlMsg(
          await encryptPayload(keys.aesKey, {
            kind: "error",
            message: "Người nhận đã từ chối tệp",
          }),
        );
        throw new Error("Bạn đã từ chối nhận thư mục");
      }
    }

    // Bước 4.5: Đưa các Chunk skipped (có trong cache) vào bộ đệm chunkBuffers theo globalIndex;
    // đánh dấu "resumed" trên Inspector.
    const chunkBuffers = new Map<number, Uint8Array>();
    for (const skipped of resumePlan.skippedChunks) {
      const key = makeChunkCacheKey(skipped.filePath, skipped.chunkIndexInFile, skipped.sha256);
      const cachedData = cachedMap.get(key);
      if (cachedData) {
        chunkBuffers.set(skipped.globalIndex, cachedData);
        if (emitInspector) {
          protocolEventBus.updateChunkState(skipped.globalIndex, "resumed", "resumed");
        }
      }
    }

    // Bước 4.6: Danh sách Chunk thực sự còn thiếu = các Chunk chưa có trong chunkBuffers.
    const missingIndices = manifest.chunks
      .filter((c) => !chunkBuffers.has(c.globalIndex))
      .map((c) => c.globalIndex);

    // Bước 4.7: Chờ mọi thông báo `lane-down` bất đồng bộ gửi xong, rồi đồng bộ lại lane lần cuối
    // (trường hợp một kênh vừa đứt trong lúc hỏi ý kiến người dùng). Không còn lane nào -> lỗi.
    if (pendingLaneDownNotifications.size > 0) {
      await Promise.allSettled([...pendingLaneDownNotifications]);
    }
    const { activeLanes, negotiatedDual } = reconcileLanes();
    if (activeLanes.length === 0) {
      throw new Error("Cả hai kênh Relay đã đóng kết nối");
    }

    // Bước 4.8: Gửi payload `resume-plan` đã mã hóa trên mọi kênh sống: máy gửi biết Chunk nào còn
    // thiếu, số Chunk bỏ qua, tệp mới, có chấp nhận dual không và activeLanes chính xác.
    broadcastControlMsg(
      await encryptPayload(keys.aesKey, {
        kind: "resume-plan",
        missingIndices,
        skippedCount: resumePlan.skippedChunks.length,
        newFilePaths: resumePlan.newFilePaths,
        dualRelayAccepted: negotiatedDual,
        activeLanes,
      }),
    );

    // Bước 4.9: Chuẩn bị bảng tra Chunk theo globalIndex và các bộ đếm nhận dữ liệu.
    const chunkLookup = new Map<number, ManifestChunkDescriptor>();
    for (const c of manifest.chunks) {
      chunkLookup.set(c.globalIndex, c);
    }

    let bytesReceived = resumePlan.bytesSkipped;
    let alphaReceived = 0;
    let betaReceived = 0;
    let failoverReceived = 0;
    let networkChunksReceived = 0;

    onStatus?.(
      missingIndices.length === 0
        ? "Toàn bộ Chunk đã có sẵn trong Resume Cache — đang ghép tệp…"
        : `Đang nhận ${missingIndices.length} chunk còn thiếu (đã bỏ qua ${resumePlan.skippedChunks.length} chunk từ Resume Cache)…`,
    );

    // ==========================================================================================
    // [PHA 5] VÒNG NHẬN CHUNK: giải mã -> kiểm SHA-256 -> lưu cache -> chunk-ack
    // ==========================================================================================
    // Lặp tới khi đủ mọi Chunk trong Manifest (chunkBuffers.size === totalChunks).
    // Từng bước trong vòng:
    //   Bước 5.1: Kiểm tra hủy phiên; đọc gói kế tiếp từ hàng đợi; chỉ xử lý vỏ `encrypted`.
    //   Bước 5.2: Giải mã payload; payload `error` -> ném lỗi; bỏ qua nếu không phải `chunk`.
    //   Bước 5.3: Tra descriptor theo globalIndex; bỏ qua nếu không thuộc Manifest.
    //   Bước 5.4: Nếu Chunk đã có trong bộ đệm (trùng do ACK cũ mất lúc Failover) -> gửi lại
    //             `chunk-ack` trên đúng lane nhận để mở cửa sổ in-flight phía gửi, rồi bỏ qua.
    //   Bước 5.5: Giải Base64 dữ liệu Chunk, băm SHA-256 và so khớp desc.sha256; lệch -> ném lỗi
    //             (dữ liệu hỏng trên đường truyền).
    //   Bước 5.6: Lưu vào chunkBuffers, cộng bytesReceived/networkChunksReceived và bộ đếm theo
    //             lane thực nhận (payload.lane) + failover (payload.rerouted).
    //   Bước 5.7: Ghi ngay vào Resume Cache (cache.save với sessionKey = room) để mất mạng không mất tiến độ.
    //   Bước 5.8: Gửi `chunk-ack` (globalIndex + lane nhận) về máy gửi trên đúng lane nhận.
    //   Bước 5.9: Cập nhật Inspector (verified/failover) + throughput, tính fileProgress và gọi onProgress.
    //   Bước 5.10: Nếu stopAfterChunks được đặt và đã nhận đủ N Chunk qua mạng -> ném lỗi mô phỏng
    //              mất kết nối (các Chunk vừa nhận đã nằm trong Resume Cache).
    while (chunkBuffers.size < manifest.totalChunks) {
      if (controller.signal.aborted) {
        throw new DOMException("Đã hủy nhận dữ liệu", "AbortError");
      }
      const next = await incoming.next();
      if (next.msg.type !== "encrypted") continue;
      const payload = await decryptPayload(keys.aesKey, next.msg);
      if (payload.kind === "error") {
        throw new Error(payload.message);
      }
      if (payload.kind !== "chunk") continue;

      const desc = chunkLookup.get(payload.globalIndex);
      if (!desc) continue;

      if (chunkBuffers.has(desc.globalIndex)) {
        // Phát lại `chunk-ack` nếu nhận trùng Chunk (thường xảy ra khi ACK cũ rơi mất lúc Failover)
        // để giải phóng cửa sổ in-flight và tránh làm kẹt worker phía máy gửi.
        sendControlMsg(
          await encryptPayload(keys.aesKey, {
            kind: "chunk-ack",
            globalIndex: desc.globalIndex,
            lane: next.lane,
          }),
          next.lane,
        );
        continue;
      }

      // Bước 5.5: Xác minh toàn vẹn SHA-256 của Chunk trước khi chấp nhận.
      const bytes = base64ToBytes(payload.dataB64);
      const actualHash = await sha256Hex(bytes);
      if (actualHash !== desc.sha256) {
        throw new Error(
          `Chunk #${desc.globalIndex} (${desc.filePath}) sai chữ ký SHA-256 — dữ liệu bị hỏng trên đường truyền`,
        );
      }

      // Bước 5.6: Đưa vào bộ đệm và cập nhật bộ đếm.
      chunkBuffers.set(desc.globalIndex, bytes);
      bytesReceived += bytes.byteLength;
      networkChunksReceived += 1;

      if (payload.lane === "alpha") alphaReceived += 1;
      else betaReceived += 1;
      if (payload.rerouted) failoverReceived += 1;

      // Persist immediately to Resume Cache so any disconnect preserves progress
      // Bước 5.7: Ghi ngay vào Resume Cache IndexedDB.
      await cache.save({
        sessionKey: room,
        filePath: desc.filePath,
        chunkIndexInFile: desc.chunkIndexInFile,
        sha256: desc.sha256,
        data: bytes,
      });

      // Send verified receipt back to sender over surviving lane
      // Bước 5.8: Gửi xác nhận chunk-ack về máy gửi.
      sendControlMsg(
        await encryptPayload(keys.aesKey, {
          kind: "chunk-ack",
          globalIndex: desc.globalIndex,
          lane: next.lane,
        }),
        next.lane,
      );

      // Bước 5.9: Cập nhật Inspector & phát tiến trình (Inspector + onProgress).
      if (emitInspector) {
        protocolEventBus.updateChunkState(
          desc.globalIndex,
          payload.rerouted ? "failover" : "verified",
          payload.rerouted ? "failover" : payload.lane,
        );
        const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
        protocolEventBus.recordThroughput(
          bytesReceived,
          manifest.totalBytes,
          bytesReceived / elapsedSec,
        );
      }

      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      // Tập Chunk đã hoàn tất = các Chunk trong bộ đệm + các Chunk đã resume từ cache.
      const completedSet = new Set<number>(chunkBuffers.keys());
      for (const c of resumePlan.skippedChunks) {
        completedSet.add(c.globalIndex);
      }
      const fileProgress = calculateManifestFileProgress(
        manifest.files,
        manifest.chunks,
        completedSet,
      );
      onProgress?.({
        completedChunks: chunkBuffers.size,
        totalChunks: manifest.totalChunks,
        bytesTransferred: bytesReceived,
        totalBytes: manifest.totalBytes,
        speedBps: bytesReceived / elapsedSec,
        resumedChunks: resumePlan.skippedChunks.length,
        alphaChunks: alphaReceived,
        betaChunks: betaReceived,
        failoverChunks: failoverReceived,
        alphaAlive: Boolean(alphaConn?.alive),
        // Chỉ báo trạng thái sống/chết của Relay Beta khi chạy Dual-Relay hoặc single-lane Beta; ở chế độ 1 kênh Alpha giữ undefined
        betaAlive: effectiveDualRelay || betaConn?.alive ? Boolean(betaConn?.alive) : undefined,
        fileProgress,
      });

      // Bước 5.10: Mô phỏng đứt mạng sau N Chunk (chỉ khi stopAfterChunks được cung cấp).
      if (typeof stopAfterChunks === "number" && networkChunksReceived >= stopAfterChunks) {
        throw new Error(
          `Mô phỏng mất kết nối mạng sau khi nhận ${networkChunksReceived} chunk (đã lưu vào Resume Cache)`,
        );
      }
    }

    // ==========================================================================================
    // [PHA 6] GHÉP TỆP, XÁC MINH SHA-256 TOÀN TỆP, GỬI `complete` & FLUSH
    // ==========================================================================================
    // Reassemble files and verify full file SHA-256
    // Bước 6.1: Với mỗi tệp trong Manifest:
    //   - Lọc các Chunk của tệp (theo fileIndex) và sắp xếp theo chunkIndexInFile.
    //   - Cấp mảng Uint8Array kích thước fileEntry.size, chép từng Chunk vào đúng offset
    //     (thiếu Chunk -> ném lỗi).
    //   - Băm SHA-256 toàn tệp và so khớp fileEntry.fileSha256 (lệch -> ném lỗi).
    //   - Gom kết quả ReceivedEnhancedFile vào outputFiles.
    const outputFiles: ReceivedEnhancedFile[] = [];
    for (const fileEntry of manifest.files) {
      const fileChunks = manifest.chunks
        .filter((c) => c.fileIndex === fileEntry.fileIndex)
        .sort((a, b) => a.chunkIndexInFile - b.chunkIndexInFile);
      const assembled = new Uint8Array(fileEntry.size);
      for (const c of fileChunks) {
        const buf = chunkBuffers.get(c.globalIndex);
        if (!buf) {
          throw new Error(`Thiếu chunk #${c.globalIndex} khi ghép tệp ${fileEntry.relativePath}`);
        }
        assembled.set(buf, c.offset);
      }
      const fileHash = await sha256Hex(assembled);
      if (fileHash !== fileEntry.fileSha256) {
        throw new Error(`Sai mã băm SHA-256 toàn tệp cho ${fileEntry.relativePath}`);
      }
      outputFiles.push({
        relativePath: fileEntry.relativePath,
        name: fileEntry.name,
        mimeType: fileEntry.mimeType,
        size: fileEntry.size,
        sha256: fileHash,
        bytes: assembled,
      });
    }

    // Bước 6.2: Đặt cờ transferComplete (chặn gửi lane-down muộn), mã hóa payload `complete`
    // với totalVerified = tổng số Chunk.
    transferComplete = true;
    const completeFrame = await encryptPayload(keys.aesKey, {
      kind: "complete",
      totalVerified: manifest.totalChunks,
    });
    // Phát `complete` trên tất cả các kênh còn sống để tránh mất xác nhận cuối khi xảy ra Failover,
    // sau đó flush() tường minh hàng đợi ghi CrocSocket trước khi finally đóng các kết nối.
    // Bước 6.3: Gửi completeFrame trên từng kênh còn sống (bỏ qua lỗi từng kênh); nếu không gửi được
    // kênh nào -> ném lỗi. Sau đó chờ flush() của cả hai kênh (nếu có) hoàn tất.
    let sentComplete = false;
    if (alphaConn?.alive) {
      try {
        alphaConn.sendJson(completeFrame);
        sentComplete = true;
      } catch {
        // Alpha may be closed on sender side
      }
    }
    if (betaConn?.alive) {
      try {
        betaConn.sendJson(completeFrame);
        sentComplete = true;
      } catch {
        // Ignore if beta closed
      }
    }
    if (!sentComplete) {
      throw new Error("Không còn kênh Relay hoạt động để gửi xác nhận hoàn tất");
    }
    await Promise.all([
      alphaConn?.flush?.() ?? Promise.resolve(),
      betaConn?.flush?.() ?? Promise.resolve(),
    ]);

    // Bước 6.4: Tổng kết Inspector, thông báo trạng thái và trả EnhancedReceiveResult.
    if (emitInspector) {
      protocolEventBus.setPakeStep("stream", "done");
      protocolEventBus.finishSession(
        true,
        `Đã nhận & xác thực SHA-256 toàn bộ ${outputFiles.length} tệp (${manifest.totalBytes.toLocaleString()} bytes)`,
      );
    }
    onStatus?.("Đã nhận và xác thực SHA-256 thành công!");

    return {
      manifest,
      resumePlan,
      files: outputFiles,
      alphaReceived,
      betaReceived,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    // ============================================================================================
    // [PHA 7] XỬ LÝ LỖI & DỌN DẸP
    // ============================================================================================
    // Bước 7.1: Báo lỗi lên Inspector (finishSession false) rồi ném lại lỗi gốc.
    if (emitInspector) {
      protocolEventBus.finishSession(false, err instanceof Error ? err.message : String(err));
    }
    throw err;
  } finally {
    // Bước 7.2: Dọn dẹp mọi tài nguyên: dừng retry, release Pake, gỡ listener abort, đóng kênh.
    cancelPakeRetry?.();
    cancelPakeRetry = undefined;
    cancelConfirmRetry?.();
    cancelConfirmRetry = undefined;
    pakeInstance?.release();
    pakeInstance = null;
    signal?.removeEventListener("abort", handleAbort);
    alphaConn?.close();
    betaConn?.close();
  }
}

/**
 * Generates deterministic synthetic academic demo files for 1-click live Dual-Relay
 * Failover and Folder Resume demonstrations over the real /ws-dual server.
 *
 * Chi tiết:
 *   - mkPayload(seed, byteLen): sinh nội dung giả xác định theo công thức
 *     `(i * 31 + seed * 17) & 0xff` — cùng seed luôn ra cùng bytes (không dùng random),
 *     giúp SHA-256 ổn định giữa các lần chạy demo.
 *   - Hai tệp nền (chunkSize demo 16/32 KB trong các hàm gọi):
 *       BaoCao_MangMayTinh/Chuong1_TongQuan_PAKE.bin     (160 KB, seed 1)
 *       BaoCao_MangMayTinh/Chuong2_DualRelay_Chunking.bin (192 KB, seed 2)
 *   - Nếu includeExtraFile = true (Giai đoạn 2 của demo Resume): thêm tệp thứ ba
 *       BaoCao_MangMayTinh/PhuLuc_MoiThemSauMatMang.bin   (96 KB, seed 3)
 *     mô phỏng tệp mới được thêm vào thư mục sau khi mất mạng.
 */
function buildDemoFolderFiles(includeExtraFile: boolean): ManifestInputFile[] {
  // Bước 1: Hàm sinh payload giả xác định theo seed.
  const mkPayload = (seed: number, byteLen: number): Uint8Array => {
    const out = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i += 1) {
      out[i] = (i * 31 + seed * 17) & 0xff;
    }
    return out;
  };

  // Bước 2: Dựng 2 tệp nền trong thư mục ảo BaoCao_MangMayTinh.
  const files: ManifestInputFile[] = [
    {
      relativePath: "BaoCao_MangMayTinh/Chuong1_TongQuan_PAKE.bin",
      name: "Chuong1_TongQuan_PAKE.bin",
      size: 160 * 1024,
      mimeType: "application/octet-stream",
      bytes: mkPayload(1, 160 * 1024),
    },
    {
      relativePath: "BaoCao_MangMayTinh/Chuong2_DualRelay_Chunking.bin",
      name: "Chuong2_DualRelay_Chunking.bin",
      size: 192 * 1024,
      mimeType: "application/octet-stream",
      bytes: mkPayload(2, 192 * 1024),
    },
  ];

  // Bước 3: Thêm tệp mới nếu được yêu cầu (dùng cho demo Resume giai đoạn 2).
  if (includeExtraFile) {
    files.push({
      relativePath: "BaoCao_MangMayTinh/PhuLuc_MoiThemSauMatMang.bin",
      name: "PhuLuc_MoiThemSauMatMang.bin",
      size: 96 * 1024,
      mimeType: "application/octet-stream",
      bytes: mkPayload(3, 96 * 1024),
    });
  }

  // Bước 4: Trả danh sách tệp đầu vào.
  return files;
}

/**
 * Runs a REAL end-to-end Sender + Receiver Dual-Relay transfer over /ws-dual
 * and automatically triggers a real Relay Alpha disconnect mid-flight so the user
 * and lecturer can inspect real PAKE, Even/Odd routing, and Failover in 1 click.
 *
 * Các bước thực hiện:
 *   Bước 1: Dựng 2 tệp demo xác định (buildDemoFolderFiles(false)).
 *   Bước 2: Tạo cache bộ nhớ tạm (ephemeralCache) thay IndexedDB để demo không để lại cache.
 *   Bước 3: Khởi động sender (sendEnhancedTransfer, dualRelay = true, chunkSize 16 KB,
 *           chunkDelayMs 45ms để quan sát được); lưu handle điều khiển; trong onProgress,
 *           khi completedChunks >= 45% tổng Chunk thì gọi simulateAlphaDisconnect() đúng một lần
 *           để kích hoạt Failover thật giữa phiên.
 *   Bước 4: Chờ 80ms cho sender vào phòng trước, rồi khởi động receiver
 *           (receiveEnhancedTransfer, dualRelay = true, dùng ephemeralCache) — receiver chủ động
 *           gửi pake-init.
 *   Bước 5: Chờ cả hai Promise hoàn tất song song và trả kết quả phía gửi (EnhancedSendResult).
 */
export async function runLoopbackDualRelayFailoverDemo(options: {
  codephrase: string;
  onStatus?: (status: string) => void;
  onProgress?: (progress: EnhancedProgress) => void;
  onHandleReady?: (handle: EnhancedControlHandle) => void;
}): Promise<EnhancedSendResult> {
  // Bước 1 + 2: Tệp demo và cache bộ nhớ tạm.
  const demoFiles = buildDemoFolderFiles(false);
  const ephemeralCacheMap = new Map<string, Uint8Array>();
  const ephemeralCache: ChunkCacheAdapter = {
    loadMap: async () => new Map(ephemeralCacheMap),
    save: async (params) => {
      const k = makeChunkCacheKey(params.filePath, params.chunkIndexInFile, params.sha256);
      ephemeralCacheMap.set(k, params.data);
    },
  };

  let failoverTriggered = false;
  let senderHandle: EnhancedControlHandle | null = null;

  // Bước 3: Khởi động sender và gắn trigger Failover ở mốc ~45% Chunk.
  const sendPromise = sendEnhancedTransfer({
    files: demoFiles,
    codephrase: options.codephrase,
    dualRelay: true,
    chunkSize: 16 * 1024,
    chunkDelayMs: 45,
    emitInspector: true,
    onStatus: options.onStatus,
    onHandleReady: (h) => {
      senderHandle = h;
      options.onHandleReady?.(h);
    },
    onProgress: (p) => {
      options.onProgress?.(p);
      if (!failoverTriggered && p.completedChunks >= Math.floor(p.totalChunks * 0.45)) {
        failoverTriggered = true;
        senderHandle?.simulateAlphaDisconnect();
      }
    },
  });

  // Give sender a brief moment to join rooms before receiver opens and initiates PAKE
  // Bước 4: Chờ ngắn để sender mở phòng, sau đó chạy receiver.
  await new Promise((r) => setTimeout(r, 80));

  const recvPromise = receiveEnhancedTransfer({
    codephrase: options.codephrase,
    dualRelay: true,
    cache: ephemeralCache,
    emitInspector: false,
  });

  // Bước 5: Chờ cả hai phía và trả kết quả gửi.
  const [sendResult] = await Promise.all([sendPromise, recvPromise]);
  return sendResult;
}

/**
 * Runs a REAL 2-stage Folder Manifest Resume demo over /ws-dual:
 * Stage 1: Transfers 50% of chunks into IndexedDB Resume Cache, then disconnects.
 * Stage 2: Adds a brand-new file to the folder, reconnects, skips all cached chunks,
 *          transfers only remaining + new file chunks, and verifies full SHA-256.
 *
 * Chi tiết hai giai đoạn:
 *   - Xóa sạch Resume Cache trước khi bắt đầu để kết quả tất định.
 *   - GIAI ĐOẠN 1: sender gửi 2 tệp gốc (chunkSize 32 KB) trên phòng `${codephrase}-s1`;
 *     receiver dùng IndexedDB thật với `stopAfterChunks: 6` -> sau khi nhận & lưu cache đủ 6 Chunk
 *     thì ném lỗi mô phỏng đứt mạng; hai bên abort và dọn phiên. Cache còn lại 6 Chunk.
 *   - GIAI ĐOẠN 2: sau 250ms, sender gửi 3 tệp (2 tệp cũ + tệp mới PhuLuc_MoiThemSauMatMang.bin)
 *     trên phòng `${codephrase}-s2`; receiver kết nối lại với IndexedDB -> computeResumePlan bỏ qua
 *     6 Chunk đã cache, phát hiện tệp mới, chỉ nhận các Chunk còn thiếu + Chunk tệp mới, rồi ghép
 *     và xác thực SHA-256 toàn tệp.
 *   - Trả về stage1CachedChunks (6), stage2Result (kết quả gửi GĐ2) và newFileDetected (đường dẫn tệp mới).
 */
export async function runLoopbackFolderResumeDemo(options: {
  codephrase: string;
  onStatus?: (status: string) => void;
  onProgress?: (progress: EnhancedProgress) => void;
}): Promise<{
  stage1CachedChunks: number;
  stage2Result: EnhancedSendResult;
  newFileDetected: string;
}> {
  // Bước 1: Xóa Resume Cache IndexedDB để GĐ1 -> đứt -> GĐ2 tất định mỗi lần bấm demo.
  // Start from a clean Resume Cache so Stage 1 -> disconnect -> Stage 2 Resume is deterministic every click
  await clearResumeCache();
  const stage1Files = buildDemoFolderFiles(false);
  const stage1RoomCode = `${options.codephrase}-s1`;

  options.onStatus?.("Giai đoạn 1/2: Đang truyền 6 chunk đầu rồi mô phỏng đứt mạng đột ngột…");

  // Bước 2: GIAI ĐOẠN 1 — sender chạy nền với AbortSignal; receiver nhận rồi dừng sau 6 Chunk.
  const stage1Abort = new AbortController();
  const s1Send = sendEnhancedTransfer({
    files: stage1Files,
    codephrase: stage1RoomCode,
    dualRelay: true,
    chunkSize: 32 * 1024,
    chunkDelayMs: 25,
    emitInspector: true,
    signal: stage1Abort.signal,
  }).catch(() => null);

  await new Promise((r) => setTimeout(r, 70));

  await receiveEnhancedTransfer({
    codephrase: stage1RoomCode,
    dualRelay: true,
    cache: browserIndexedDbCache,
    emitInspector: false,
    stopAfterChunks: 6,
  }).catch(() => {
    // Nhận đủ 6 Chunk -> receiver cố tình ném lỗi mô phỏng đứt mạng -> hủy luôn phía gửi.
    stage1Abort.abort();
  });
  // Đảm bảo sender GĐ1 dừng hẳn và được await (nuốt lỗi) trước khi chuyển sang GĐ2.
  stage1Abort.abort();
  await s1Send;

  // Bước 3: GIAI ĐOẠN 2 — thêm tệp mới, đổi mã phòng (-s2), kết nối lại và Resume từ IndexedDB.
  options.onStatus?.(
    "Giai đoạn 2/2: Đã thêm tệp mới 'PhuLuc_MoiThemSauMatMang.bin' — đang kết nối lại & Resume từ IndexedDB…",
  );
  await new Promise((r) => setTimeout(r, 250));

  const stage2Files = buildDemoFolderFiles(true);
  const stage2RoomCode = `${options.codephrase}-s2`;

  const s2Send = sendEnhancedTransfer({
    files: stage2Files,
    codephrase: stage2RoomCode,
    dualRelay: true,
    chunkSize: 32 * 1024,
    chunkDelayMs: 30,
    emitInspector: true,
    onStatus: options.onStatus,
    onProgress: options.onProgress,
  });

  await new Promise((r) => setTimeout(r, 70));

  const s2Recv = receiveEnhancedTransfer({
    codephrase: stage2RoomCode,
    dualRelay: true,
    cache: browserIndexedDbCache,
    emitInspector: false,
  });

  // Bước 4: Chờ cả hai phía GĐ2 hoàn tất và trả kết quả tổng hợp.
  const [stage2Result] = await Promise.all([s2Send, s2Recv]);
  return {
    stage1CachedChunks: 6,
    stage2Result,
    newFileDetected: "BaoCao_MangMayTinh/PhuLuc_MoiThemSauMatMang.bin",
  };
}
