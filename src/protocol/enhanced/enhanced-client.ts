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
import {
  clearResumeCache,
  loadVerifiedChunk,
  loadVerifiedChunkKeys,
  loadVerifiedChunkMap,
  saveVerifiedChunk,
} from "./resume-cache";
import { protocolEventBus } from "../event-bus";
import { calculateManifestFileProgress, type FileProgress } from "../../lib/metrics";
import { bridgeWsURL } from "../../lib/bridge-origin";
import { publicRelayUnavailableMessage } from "../../lib/bridge-client";
import { relayIndex } from "../croc/codephrase";
import { randomBytes } from "../croc/bytes";
import {
  abortAndroidDownloadStream,
  beginAndroidDownloadStream,
  finishAndroidDownloadStream,
  hasAndroidStreamingFileSaver,
  writeAndroidDownloadStream,
} from "../../lib/android-native-bridge";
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

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * Định dạng danh sách chỉ số Chunk (ví dụ: `#0, #2, #4, #6`) để in vào log chứng minh chia chẵn/lẻ.
 */
function formatChunkIndexList(indices: number[], maxItems = 12): string {
  if (indices.length === 0) return "không có";
  if (indices.length <= maxItems) {
    return indices.map((i) => `#${i}`).join(", ");
  }
  const headCount = Math.max(4, maxItems - 2);
  const head = indices
    .slice(0, headCount)
    .map((i) => `#${i}`)
    .join(", ");
  const tail = indices
    .slice(-2)
    .map((i) => `#${i}`)
    .join(", ");
  return `${head}, …, ${tail} (${indices.length} chunk)`;
}

/**
 * Quyết định có ghi log chi tiết cho từng Chunk hay không:
 * - Luôn ghi mọi Chunk khi tổng số Chunk cần truyền <= 64 hoặc khi Chunk là Failover.
 * - Với tệp rất lớn (> 64 Chunk), ghi 24 Chunk đầu, 4 Chunk cuối và lấy mẫu đều để không tràn bộ đệm log.
 */
function shouldLogChunkDetail(seqNum: number, totalToTransfer: number, rerouted: boolean): boolean {
  if (rerouted || totalToTransfer <= 64) return true;
  if (seqNum <= 24 || seqNum > totalToTransfer - 4) return true;
  const stride = Math.max(2, Math.ceil(totalToTransfer / 30));
  return seqNum % stride === 0;
}

export interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { reason?: string; code?: number; wasClean?: boolean }) => void) | null;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface ChunkCacheAdapter {
  loadMap(): Promise<Map<string, Uint8Array>>;
  loadKeys?(): Promise<Set<string>>;
  loadChunk?(key: string): Promise<Uint8Array | undefined>;
  save(params: {
    sessionKey: string;
    filePath: string;
    chunkIndexInFile: number;
    sha256: string;
    data: Uint8Array;
  }): Promise<void>;
}

const browserIndexedDbCache: ChunkCacheAdapter = {
  loadMap: () => loadVerifiedChunkMap(),
  loadKeys: () => loadVerifiedChunkKeys(),
  loadChunk: (key) => loadVerifiedChunk(key),
  save: (params) => saveVerifiedChunk(params),
};

export interface EnhancedControlHandle {
  simulateAlphaDisconnect: () => void;
  cancel: () => void;
}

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

export interface PublicRelaySettings {
  bridgeURL: string;
  relayAddresses: string[];
  relayPassword: string;
  /** Bridge Server allowlist index per `relayAddresses` entry (Custom Relay sessions). */
  relayIndexes?: number[];
}

export interface PublicDualRelayPlan {
  alphaIndex: number;
  betaIndex: number;
  alphaHost: string;
  betaHost: string;
  alphaPort: string;
  betaPort: string;
  dualRelaySupported: boolean;
}

export interface ReceivedEnhancedFile {
  relativePath: string;
  name: string;
  mimeType: string;
  size: number;
  sha256: string;
  bytes: Uint8Array;
  savedToDevice?: boolean;
}

export interface EnhancedSendResult {
  manifest: FolderManifest;
  resumedChunks: number;
  alphaDelivered: number;
  betaDelivered: number;
  failoverRerouted: number;
  durationMs: number;
}

export interface EnhancedReceiveResult {
  manifest: FolderManifest;
  resumePlan: ResumePlan;
  files: ReceivedEnhancedFile[];
  alphaReceived: number;
  betaReceived: number;
  durationMs: number;
}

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

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return copy.buffer;
}

export async function deriveEnhancedRoom(codephrase: string): Promise<string> {
  const digest = await sha256Hex(enc.encode(`crocflow-enhanced-room::${codephrase.trim()}`));
  return `cf-${digest.slice(0, 20)}`;
}

async function importAesGcmKey(rawKey: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    toArrayBuffer(rawKey),
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptPayload(aesKey: CryptoKey, payload: DecryptedPayload): Promise<WirePlainMessage> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plainBytes = enc.encode(JSON.stringify(payload));
  const ctBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(plainBytes),
  );
  return {
    type: "encrypted",
    ivB64: bytesToBase64(iv),
    ctB64: bytesToBase64(new Uint8Array(ctBuf)),
  };
}

async function decryptPayload(aesKey: CryptoKey, msg: WirePlainMessage): Promise<DecryptedPayload> {
  if (msg.type !== "encrypted") {
    throw new Error(`Gói tin bất ngờ khi kênh đã mã hóa: ${msg.type}`);
  }
  const iv = base64ToBytes(msg.ivB64);
  const ct = base64ToBytes(msg.ctB64);
  const plainBuf = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: toArrayBuffer(iv) },
    aesKey,
    toArrayBuffer(ct),
  );
  return JSON.parse(dec.decode(new Uint8Array(plainBuf))) as DecryptedPayload;
}

class AsyncMessageQueue<T> {
  private items: T[] = [];
  private waiters: Array<{ resolve: (val: T) => void; reject: (err: Error) => void }> = [];
  private closedError: Error | null = null;

  push(item: T) {
    if (this.closedError) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(item);
    } else {
      this.items.push(item);
    }
  }

  close(err: Error) {
    if (this.closedError) return;
    this.closedError = err;
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(err);
    }
  }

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
 */
const MAX_IN_FLIGHT_PER_LANE = 4;
/** Chu kỳ lặp gửi lại `pake-init` ban đầu (350ms) trước khi giãn dần khi chờ lâu. */
const PAKE_INIT_RETRY_MS = 350;
/** Thời gian chờ tối đa khi mở kết nối tới một Public Croc Relay node. */
const PUBLIC_CONNECT_TIMEOUT_MS = 12_000;
/** Thời gian tối đa chờ phản hồi trên một lane chưa từng có gói peer trước khi failover sang lane sống. */
const UNCONFIRMED_LANE_STALL_MS = 2_500;
/** Thời gian tối đa chờ ACK trên lane đã hoạt động khi lane còn lại đang khỏe mạnh. */
const CONFIRMED_LANE_STALL_MS = 12_000;

/**
 * Lên lịch lặp thích nghi (adaptive backoff) để bắt tay nhanh trong vài giây đầu (350ms)
 * và tránh bơm hàng trăm gói trùng lặp vào bộ đệm TCP nếu một bên vào phòng trễ 30-60s.
 */
function scheduleAdaptiveRetry(fn: () => void): () => void {
  let stopped = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const scheduleNext = () => {
    if (stopped) return;
    const delay = attempts < 5 ? PAKE_INIT_RETRY_MS : attempts < 12 ? 750 : 1500;
    timer = setTimeout(() => {
      if (stopped) return;
      attempts += 1;
      fn();
      scheduleNext();
    }, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
  };

  scheduleNext();
  return () => {
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

function defaultWsBaseUrl(): string {
  if (typeof window === "undefined") {
    return "ws://127.0.0.1:3000/ws-dual";
  }
  return bridgeWsURL("/ws-dual");
}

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
  if (relayAddresses.length === 0) {
    throw new Error("Chưa có cấu hình Relay Croc công cộng.");
  }
  const normalizedCode = codephrase.trim();
  const alphaIndex = await relayIndex(normalizedCode, relayAddresses.length);
  const dualRelaySupported = relayAddresses.length >= 2;
  const betaIndex = dualRelaySupported ? (alphaIndex + 1) % relayAddresses.length : alphaIndex;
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
  bridgeConfig: { relayAddresses: string[]; relayPassword: string; relayIndexes?: number[] } | null;
  latencies: Record<string, number | null>;
  locale?: "vi" | "en";
}): Promise<{
  publicRelaySettings?: PublicRelaySettings;
  streamPairRtts: { alphaRttMs: number | null; betaRttMs: number | null };
}> {
  const { codephrase, relayProfile, bridgeConfig, latencies, locale = "vi" } = params;
  const normalizedCode = codephrase.trim();
  if (isLocalLabProfile(relayProfile)) {
    return {
      streamPairRtts: resolveStreamPairRtts({ relayProfile, latencies }),
    };
  }
  if (!bridgeConfig || bridgeConfig.relayAddresses.length === 0) {
    throw new Error(publicRelayUnavailableMessage(locale));
  }
  const plan = await resolvePublicDualRelayPlan(normalizedCode, bridgeConfig.relayAddresses);
  return {
    publicRelaySettings: {
      bridgeURL: bridgeWsURL("/ws"),
      relayAddresses: bridgeConfig.relayAddresses,
      relayPassword: bridgeConfig.relayPassword,
      relayIndexes: bridgeConfig.relayIndexes,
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
  onClose: (lane: RelayLane, reason?: string) => void;
  signal?: AbortSignal;
}): Promise<RelayChannelConnection> {
  const separator = params.baseWsUrl.includes("?") ? "&" : "?";
  const url = `${params.baseWsUrl}${separator}channel=${params.lane}&room=${encodeURIComponent(params.room)}&role=${params.role}`;
  const ws = params.wsFactory(url);
  ws.binaryType = "arraybuffer";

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

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      conn.close();
      reject(new DOMException("Phiên truyền đã bị hủy", "AbortError"));
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    let settled = false;
    ws.onopen = () => {
      isOpen = true;
      if (!settled) {
        settled = true;
        params.signal?.removeEventListener("abort", onAbort);
        resolve();
      }
    };
    ws.onerror = () => {
      if (!settled) {
        isOpen = false;
        settled = true;
        params.signal?.removeEventListener("abort", onAbort);
        reject(new Error(`Không thể kết nối tới Relay ${params.lane}`));
      } else if (isOpen) {
        isOpen = false;
        params.onClose(params.lane, "Relay WebSocket reported an error");
      }
    };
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
    ws.onclose = (event) => {
      const wasOpen = settled && isOpen;
      isOpen = false;
      if (wasOpen) {
        params.onClose(
          params.lane,
          event.reason || `Relay WebSocket closed (code ${event.code}${event.wasClean ? ", clean" : ", unclean"})`,
        );
      }
      if (!settled) {
        settled = true;
        params.signal?.removeEventListener("abort", onAbort);
        reject(new Error(`Relay ${params.lane} đóng kết nối trước khi mở phiên`));
      }
    };
  });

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
  onClose: (lane: RelayLane, reason?: string) => void;
  connectFn: typeof connectRelay;
  signal?: AbortSignal;
}): Promise<RelayChannelConnection> {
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

  let socket: CrocSocket;
  try {
    ({ socket } = await params.connectFn(
      {
        bridgeURL: params.publicRelaySettings.bridgeURL,
        relayAddresses: params.publicRelaySettings.relayAddresses,
        relayPassword: params.publicRelaySettings.relayPassword,
        storeAPI: "",
        relayIndexes: params.publicRelaySettings.relayIndexes,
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
  let sendChain: Promise<void> = Promise.resolve();
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  const clearKeepalive = () => {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = undefined;
    }
  };
  const handleSendFailure = (error?: unknown) => {
    const wasAlive = conn.alive;
    conn.alive = false;
    clearKeepalive();
    if (wasAlive) params.onClose(params.lane, error instanceof Error ? error.message : "Croc Relay send failed");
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
    } catch (error) {
      // Socket closed or frame error
      const wasAlive = conn.alive;
      conn.alive = false;
      clearKeepalive();
      if (wasAlive) params.onClose(params.lane, error instanceof Error ? error.message : String(error));
    } finally {
      const wasAlive = conn.alive;
      conn.alive = false;
      clearKeepalive();
      if (wasAlive) {
        params.onClose(params.lane, "Croc Relay receive loop ended");
      }
    }
  })();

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
  onClose: (lane: RelayLane, reason?: string) => void;
  signal: AbortSignal;
}): Promise<{
  alphaConn: RelayChannelConnection | null;
  betaConn: RelayChannelConnection | null;
  effectiveDualRelay: boolean;
  routeDetail: string;
  betaFallbackReason?: string;
}> {
  const usePublic =
    params.relayProfile === "public" && Boolean(params.publicRelaySettings?.relayAddresses?.length);

  let alphaPromise: Promise<RelayChannelConnection>;
  let betaPromise: Promise<RelayChannelConnection | null> = Promise.resolve(null);
  let fallbackReasonIfNoBeta: string | undefined;
  let routeDetailFor: (alphaUp: boolean, betaUp: boolean) => string;

  if (usePublic && params.publicRelaySettings) {
    const publicSettings = params.publicRelaySettings;
    const plan = await resolvePublicDualRelayPlan(params.codephrase, publicSettings.relayAddresses);
    const connectFn = params.publicConnectRelay ?? connectRelay;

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

  const [alphaRes, betaRes] = await Promise.allSettled([alphaPromise, betaPromise]);
  if (params.signal.aborted) {
    if (alphaRes.status === "fulfilled") alphaRes.value.close();
    if (betaRes.status === "fulfilled" && betaRes.value) betaRes.value.close();
    throw new DOMException("Phiên truyền đã bị hủy", "AbortError");
  }

  let alphaConn: RelayChannelConnection | null =
    alphaRes.status === "fulfilled" && alphaRes.value.alive ? alphaRes.value : null;
  let betaConn: RelayChannelConnection | null =
    betaRes.status === "fulfilled" && betaRes.value?.alive ? betaRes.value : null;
  let betaFallbackReason = fallbackReasonIfNoBeta;

  if (!alphaConn && !betaConn) {
    if (alphaRes.status === "rejected") throw alphaRes.reason;
    if (betaRes.status === "rejected") throw betaRes.reason;
    throw new Error("Không thể mở kênh Relay");
  }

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

  const effectiveDualRelay = Boolean(params.dualRelay && alphaConn?.alive && betaConn?.alive);
  return {
    alphaConn,
    betaConn,
    effectiveDualRelay,
    routeDetail: routeDetailFor(Boolean(alphaConn?.alive), Boolean(betaConn?.alive)),
    betaFallbackReason,
  };
}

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
  protocolEventBus.setPakeStep("room", "done");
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
  protocolEventBus.setPakeStep("pake", "active");
}

export async function filesToManifestInputs(files: File[]): Promise<ManifestInputFile[]> {
  const inputs: ManifestInputFile[] = [];
  for (const file of files) {
    const rel =
      (file as File & { webkitRelativePath?: string }).webkitRelativePath?.trim() || file.name;
    const buf = await file.arrayBuffer();
    inputs.push({
      relativePath: rel,
      name: file.name,
      size: file.size,
      mimeType: file.type || "application/octet-stream",
      bytes: new Uint8Array(buf),
    });
  }
  return inputs;
}

async function sendEnhancedTransferAttempt(options: {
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
  onStatus?.("Đang lập Folder Manifest và tính mã băm SHA-256 cho từng Chunk…");
  const manifest = await buildFolderManifest(files, chunkSize);
  const room = await deriveEnhancedRoom(normalizedCodephrase);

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

  const incoming = new AsyncMessageQueue<{ lane: RelayLane; msg: WirePlainMessage }>();
  let alphaConn: RelayChannelConnection | null = null;
  let betaConn: RelayChannelConnection | null = null;
  const relayCloseReasons = new Map<RelayLane, string>();
  let channelsAssigned = false;
  let scheduler: DualRelayScheduler | null = null;
  let effectiveDualRelay = dualRelay;
  let alphaAlive = true;
  let betaAlive = dualRelay;
  let missingIndices: number[] = [];
  let skippedCount = 0;
  let bytesTransferred = 0;

  // Hàng đợi đánh thức worker theo sự kiện (event-driven): worker ngủ khi cửa sổ in-flight đầy
  // hoặc đang chờ lane kia, và thức dậy ngay khi có chunk-ack, Failover, complete hoặc AbortError.
  let workerWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  const wakeWorkers = (fatalErr?: Error) => {
    const waiters = workerWaiters.splice(0);
    for (const w of waiters) {
      if (fatalErr) w.reject(fatalErr);
      else w.resolve();
    }
  };
  const waitForWorkerSignal = (): Promise<void> => {
    if (controller.signal.aborted) {
      return Promise.reject(new DOMException("Phiên truyền đã bị hủy", "AbortError"));
    }
    return new Promise<void>((resolve, reject) => {
      workerWaiters.push({ resolve, reject });
    });
  };

  const reportProgress = () => {
    if (!scheduler) return;
    const snap = scheduler.getSnapshot();
    const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
    const speedBps = bytesTransferred / elapsedSec;
    if (emitInspector) {
      protocolEventBus.recordThroughput(bytesTransferred, manifest.totalBytes, speedBps);
    }
    const completedSet = new Set<number>();
    for (const idx of missingIndices) {
      if (scheduler.isDelivered(idx)) {
        completedSet.add(idx);
      }
    }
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
   */
  const triggerLaneFailover = (failedLane: RelayLane, reason: string) => {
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
          detail: `${reason} · Chuyển hướng tự động ${rerouted.length} chunk chẵn còn lại [${formatChunkIndexList(rerouted)}] sang Relay Beta`,
        });
      }
      onStatus?.(`Relay Alpha ngắt kết nối — đang tự động Failover ${rerouted.length} chunk sang Relay Beta…`);
      reportProgress();
      wakeWorkers();
      return;
    }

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
        detail: `${reason} · Chuyển hướng tự động ${rerouted.length} chunk lẻ còn lại [${formatChunkIndexList(rerouted)}] sang Relay Alpha`,
      });
    }
    onStatus?.(`Relay Beta ngắt kết nối — đang tự động Failover ${rerouted.length} chunk sang Relay Alpha…`);
    reportProgress();
    wakeWorkers();
  };

  const controller = new AbortController();
  let stallWatchdogTimer: ReturnType<typeof setInterval> | undefined;
  const clearStallWatchdog = () => {
    if (stallWatchdogTimer) {
      clearInterval(stallWatchdogTimer);
      stallWatchdogTimer = undefined;
    }
  };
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

    const handleMessage = (lane: RelayLane, msg: WirePlainMessage) => {
      incoming.push({ lane, msg });
    };
    const handleClose = (lane: RelayLane, reason?: string) => {
      if (reason) relayCloseReasons.set(lane, reason);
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
        const alphaReason = relayCloseReasons.get("alpha") ?? "không có lý do từ transport";
        const betaReason = relayCloseReasons.get("beta") ?? "không có lý do từ transport";
        const err = new Error(`Cả hai kênh Relay đều đã đóng (Alpha: ${alphaReason}; Beta: ${betaReason})`);
        incoming.close(err);
        wakeWorkers(err);
      }
    };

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
    if (!alphaConn?.alive && !betaConn?.alive) {
      const err = new Error("Cả hai kênh Relay đều đã đóng");
      incoming.close(err);
      wakeWorkers(err);
      throw err;
    }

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

    const laneConfirmedPeer: Record<RelayLane, boolean> = {
      alpha: false,
      beta: false,
    };

    // Chờ pake-init (SPAKE2 P-256) từ máy nhận trên bất kỳ kênh nào (Alpha hoặc Beta)
    let initMsg: Extract<WirePlainMessage, { type: "pake-init" }> | null = null;
    while (!initMsg) {
      const next = await incoming.next();
      if (next.msg.type === "pake-init") {
        laneConfirmedPeer[next.lane] = true;
        initMsg = next.msg;
      }
    }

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

    // Chờ pake-confirm từ máy nhận; nếu nhận nhiều pake-init xếp hàng khi máy nhận đợi lâu,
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
        laneConfirmedPeer[next.lane] = true;
        const now = Date.now();
        if (now - lastReplyBroadcastAt >= 250) {
          broadcastControlMsg(pakeReplyMsg);
          lastReplyBroadcastAt = now;
        }
      }
    }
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

    // Chờ ResumePlan và kết quả thương lượng `activeLanes` / `dualRelayAccepted` từ máy nhận
    let singleLane: RelayLane = alphaAlive ? "alpha" : "beta";
    const peerDroppedLanes = new Set<RelayLane>();
    while (true) {
      const next = await incoming.next();
      if (next.msg.type === "encrypted") {
        const decMsg = await decryptPayload(keys.aesKey, next.msg);
        if (decMsg.kind === "lane-down") {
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

          const receiverLanes: RelayLane[] =
            Array.isArray(decMsg.activeLanes) && decMsg.activeLanes.length > 0
              ? decMsg.activeLanes
              : decMsg.dualRelayAccepted === false
                ? ["alpha"]
                : ["alpha", "beta"];

          const wantAlpha =
            Boolean(alphaConn?.alive) &&
            !peerDroppedLanes.has("alpha") &&
            receiverLanes.includes("alpha");
          const wantBeta =
            Boolean(betaConn?.alive) &&
            !peerDroppedLanes.has("beta") &&
            receiverLanes.includes("beta");

          if (wantAlpha || wantBeta) {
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

    scheduler = new DualRelayScheduler(missingIndices, effectiveDualRelay, singleLane);
    if (!alphaAlive && effectiveDualRelay && betaAlive) {
      scheduler.triggerAlphaFailover();
    } else if (!betaAlive && effectiveDualRelay && alphaAlive) {
      scheduler.triggerBetaFailover();
    }

    if (emitInspector && missingIndices.length > 0) {
      if (effectiveDualRelay) {
        const plannedEven = missingIndices.filter((idx) => idx % 2 === 0);
        const plannedOdd = missingIndices.filter((idx) => idx % 2 !== 0);
        protocolEventBus.logEvent({
          kind: "relay",
          mode: "enhanced",
          title: `Lập lịch Dual-Relay: Alpha (chẵn) ${plannedEven.length} chunk · Beta (lẻ) ${plannedOdd.length} chunk`,
          detail: `Alpha [index % 2 = 0]: ${formatChunkIndexList(plannedEven)} · Beta [index % 2 = 1]: ${formatChunkIndexList(plannedOdd)}`,
        });
      } else {
        protocolEventBus.logEvent({
          kind: "relay",
          mode: "enhanced",
          relay: singleLane,
          title: `Lập lịch 1 kênh Relay ${singleLane === "alpha" ? "Alpha" : "Beta"}: ${missingIndices.length} chunk`,
          detail: `Danh sách chunk: ${formatChunkIndexList(missingIndices)}`,
        });
      }
    }

    const alphaDeliveredIndices: number[] = [];
    const betaDeliveredIndices: number[] = [];
    let sentChunkSeq = 0;

    const chunkLookup = new Map<number, ManifestChunkDescriptor>();
    for (const c of manifest.chunks) {
      chunkLookup.set(c.globalIndex, c);
    }

    bytesTransferred = manifest.chunks
      .filter((c) => !missingIndices.includes(c.globalIndex))
      .reduce((acc, c) => acc + c.size, 0);

    let receiverFinished = false;
    const transferStartedAt = Date.now();
    const lastLaneAckAt: Record<RelayLane, number> = {
      alpha: transferStartedAt,
      beta: transferStartedAt,
    };
    const finishedHandlers: {
      resolve?: () => void;
      reject?: (err: Error) => void;
    } = {};
    const finishedPromise = new Promise<void>((res, rej) => {
      finishedHandlers.resolve = res;
      finishedHandlers.reject = rej;
    });
    void finishedPromise.catch(() => undefined);

    // Vòng đọc nền tiếp nhận xác nhận `chunk-ack`, thông báo `lane-down`, và xác nhận `complete`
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
              if (payload.lane === "alpha") alphaDeliveredIndices.push(payload.globalIndex);
              else betaDeliveredIndices.push(payload.globalIndex);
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
              if (item.activeLane === "alpha") alphaDeliveredIndices.push(item.globalIndex);
              else betaDeliveredIndices.push(item.globalIndex);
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

    /**
     * Worker phát Chunk cho một lane (`alpha` hoặc `beta`) theo cơ chế windowed pipelining:
     * - Gửi gối đầu tối đa `MAX_IN_FLIGHT_PER_LANE` (4) Chunk chưa có `chunk-ack` thay vì chờ tuần tự từng Chunk.
     * - Khi cửa sổ đầy hoặc lane tạm hết Chunk trong lúc lane kia còn sống (có khả năng Failover sau này),
     *   worker ngủ bằng `waitForWorkerSignal()` và được đánh thức theo sự kiện qua `wakeWorkers()`.
     */
    const runLaneWorker = async (lane: RelayLane) => {
      while (!receiverFinished && !scheduler!.isComplete()) {
        if (controller.signal.aborted) {
          throw new DOMException("Phiên truyền đã bị hủy", "AbortError");
        }
        if ((lane === "alpha" && !alphaAlive) || (lane === "beta" && !betaAlive)) {
          break;
        }
        if (scheduler!.inFlightCountForLane(lane) >= MAX_IN_FLIGHT_PER_LANE) {
          await waitForWorkerSignal();
          continue;
        }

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

        const desc = chunkLookup.get(scheduledChunk.globalIndex)!;
        const fileInput = files[desc.fileIndex];
        const rawSlice = fileInput.bytes.subarray(desc.offset, desc.offset + desc.size);
        const conn = lane === "alpha" ? alphaConn : betaConn;
        const survivingConn = lane === "alpha" ? betaConn : alphaConn;

        if (!conn || !conn.alive) {
          if (effectiveDualRelay && survivingConn?.alive) {
            triggerLaneFailover(lane, `Kênh Relay ${lane} không sẵn sàng khi đang phát`);
            break;
          }
          throw new Error(`Kênh Relay ${lane} bị ngắt kết nối`);
        }

        sentChunkSeq += 1;
        if (emitInspector) {
          protocolEventBus.updateChunkState(
            desc.globalIndex,
            scheduledChunk.rerouted ? "failover" : lane,
            lane,
          );
          if (shouldLogChunkDetail(sentChunkSeq, missingIndices.length, scheduledChunk.rerouted)) {
            const parityLabel = desc.globalIndex % 2 === 0 ? "Chẵn" : "Lẻ";
            const laneLabel = lane === "alpha" ? "Relay Alpha" : "Relay Beta";
            protocolEventBus.logEvent({
              kind: "chunk",
              mode: "enhanced",
              relay: lane,
              chunkIndex: desc.globalIndex,
              bytes: desc.size,
              title: scheduledChunk.rerouted
                ? `Gửi Chunk #${desc.globalIndex} (${parityLabel} · Failover) → ${laneLabel}`
                : `Gửi Chunk #${desc.globalIndex} (${parityLabel}) → ${laneLabel}`,
              detail: `index % 2 = ${desc.globalIndex % 2} · ${desc.filePath} · ${desc.size.toLocaleString()} B · SHA-256 ${desc.sha256.slice(0, 12)}…`,
            });
          }
        }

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

    if (missingIndices.length > 0) {
      if (effectiveDualRelay) {
        await Promise.all([runLaneWorker("alpha"), runLaneWorker("beta")]);
      } else {
        await runLaneWorker(singleLane);
      }
    }

    reportProgress();
    onStatus?.("Đang chờ máy nhận xác nhận hoàn tất ghép tệp SHA-256…");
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
      controller.signal.removeEventListener("abort", onAbortWait);
      if (timeoutId) clearTimeout(timeoutId);
    }
    await ackLoop.catch(() => undefined);

    const finalSnap = scheduler.getSnapshot();
    if (emitInspector) {
      alphaDeliveredIndices.sort((a, b) => a - b);
      betaDeliveredIndices.sort((a, b) => a - b);
      protocolEventBus.setPakeStep("stream", "done");
      protocolEventBus.finishSession(
        true,
        `Hoàn tất ${manifest.totalFiles} tệp · Alpha (chẵn): ${finalSnap.alphaDelivered} chunk [${formatChunkIndexList(alphaDeliveredIndices)}] · Beta (lẻ): ${finalSnap.betaDelivered} chunk [${formatChunkIndexList(betaDeliveredIndices)}] · Resume: ${skippedCount} · Failover: ${finalSnap.failoverReroutedCount}`,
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
    if (emitInspector) {
      protocolEventBus.finishSession(false, err instanceof Error ? err.message : String(err));
    }
    throw err;
  } finally {
    clearStallWatchdog();
    signal?.removeEventListener("abort", handleAbort);
    alphaConn?.close();
    betaConn?.close();
  }
}

const ENHANCED_RELAY_RETRY_LIMIT = 3;

function isAllRelayChannelsClosed(error: unknown) {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes("cả hai kênh relay") ||
    message.includes("both relay channels") ||
    message.includes("both relay channel") ||
    message.includes("no active relay channel") ||
    message.includes("không còn kênh relay hoạt động");
}

function waitForRelayRetry(delayMs: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Transfer cancelled", "AbortError"));
      return;
    }
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(new DOMException("Transfer cancelled", "AbortError"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function retryEnhancedRelayTransfer<T>(
  operation: () => Promise<T>,
  options: { signal?: AbortSignal; onStatus?: (status: string) => void },
) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (
        options.signal?.aborted ||
        attempt >= ENHANCED_RELAY_RETRY_LIMIT ||
        !isAllRelayChannelsClosed(error)
      ) {
        throw error;
      }
      const delayMs = attempt * 1500;
      options.onStatus?.(
        `Hai kênh Relay bị ngắt. Đang kết nối lại và tiếp tục từ Resume Cache sau ${Math.ceil(delayMs / 1000)} giây (${attempt}/${ENHANCED_RELAY_RETRY_LIMIT - 1})…`,
      );
      await waitForRelayRetry(delayMs, options.signal);
    }
  }
}

export async function sendEnhancedTransfer(
  options: Parameters<typeof sendEnhancedTransferAttempt>[0],
): Promise<EnhancedSendResult> {
  return retryEnhancedRelayTransfer(() => sendEnhancedTransferAttempt(options), options);
}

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

async function receiveEnhancedTransferAttempt(options: EnhancedReceiveParams): Promise<EnhancedReceiveResult> {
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
  const room = await deriveEnhancedRoom(normalizedCodephrase);

  if (emitInspector) {
    protocolEventBus.startSession({
      sessionId: `enh-recv-${startedAt}`,
      mode: "enhanced",
      direction: "receive",
    });
    protocolEventBus.setPakeStep("room", "active");
  }

  const incoming = new AsyncMessageQueue<{ lane: RelayLane; msg: WirePlainMessage }>();
  let alphaConn: RelayChannelConnection | null = null;
  let betaConn: RelayChannelConnection | null = null;
  const relayCloseReasons = new Map<RelayLane, string>();
  let channelsAssigned = false;
  let alphaAlive = false;
  let betaAlive = false;
  let sessionKeys: {
    aesKey: CryptoKey;
    confirmationA: Uint8Array;
    confirmationB: Uint8Array;
  } | null = null;
  let transferComplete = false;
  let gotPakeReply = false;
  const pendingLaneDownNotifications = new Set<Promise<void>>();
  let sendPakeInitFn: (() => void) | null = null;
  let cancelPakeRetry: (() => void) | undefined;
  let cancelConfirmRetry: (() => void) | undefined;
  let pakeInstance: Pake | null = null;
  const androidSaveStreams = new Map<number, string>();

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
    const handleClose = (closedLane: RelayLane, reason?: string) => {
      if (reason) relayCloseReasons.set(closedLane, reason);
      if (closedLane === "alpha") alphaAlive = false;
      else betaAlive = false;

      if (!channelsAssigned) {
        return;
      }

      if (!alphaConn?.alive && !betaConn?.alive) {
        const alphaReason = relayCloseReasons.get("alpha") ?? "không có lý do từ transport";
        const betaReason = relayCloseReasons.get("beta") ?? "không có lý do từ transport";
        incoming.close(new Error(`Cả hai kênh Relay đã đóng kết nối (Alpha: ${alphaReason}; Beta: ${betaReason})`));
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

    onStatus?.("Đang khởi tạo trao đổi khóa PAKE v2 (SPAKE2 P-256) + HKDF-SHA-256…");
    const sessionId = bytesToBase64(randomBytes(12));
    const pake = new Pake(enc.encode(normalizedCodephrase), 0, "p256", "peer-transfer", room);
    pakeInstance = pake;
    const pakeInitBytes = pake.bytes();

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

    if (!confirmPeerKey(keys.confirmationB, base64ToBytes(replyMsg.confirmB64))) {
      throw new Error("Mã bí mật không khớp với người gửi — phiên bị hủy để bảo vệ dữ liệu");
    }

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

    onStatus?.("Đang nhận Folder Manifest từ máy gửi…");
    let manifest: FolderManifest | null = null;
    let senderDualRelay = effectiveDualRelay;
    let senderLanes: RelayLane[] | undefined;
    cancelConfirmRetry = scheduleAdaptiveRetry(() => {
      if (manifest || controller.signal.aborted) return;
      try {
        broadcastControlMsg(pakeConfirmMsg);
      } catch {
        // Ignore if channels closed while retrying
      }
    });
    try {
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
    const androidStreaming = hasAndroidStreamingFileSaver();
    const cachedMap = androidStreaming && cache.loadKeys && cache.loadChunk
      ? undefined
      : await cache.loadMap();
    const knownKeys = cachedMap ? new Set(cachedMap.keys()) : await cache.loadKeys!();
    const resumePlan = computeResumePlan(manifest, knownKeys);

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

    const chunkBuffers = new Map<number, Uint8Array>();
    if (androidStreaming) {
      for (const fileEntry of manifest.files) {
        const streamId = crypto.randomUUID();
        beginAndroidDownloadStream(streamId, fileEntry.name, fileEntry.mimeType);
        androidSaveStreams.set(fileEntry.fileIndex, streamId);
      }
    }
    const receivedIndices = new Set<number>();
    for (const skipped of resumePlan.skippedChunks) {
      const key = makeChunkCacheKey(skipped.filePath, skipped.chunkIndexInFile, skipped.sha256);
      const cachedData = cachedMap?.get(key) ?? await cache.loadChunk?.(key);
      if (cachedData) {
        if (androidStreaming) {
          const descriptor = manifest.chunks.find((chunk) => chunk.globalIndex === skipped.globalIndex);
          const streamId = androidSaveStreams.get(skipped.fileIndex);
          if (!descriptor || !streamId) throw new Error("Không tìm thấy thông tin chunk đã lưu để tiếp tục tải");
          writeAndroidDownloadStream(streamId, descriptor.offset, cachedData);
        } else {
          chunkBuffers.set(skipped.globalIndex, cachedData);
        }
        receivedIndices.add(skipped.globalIndex);
        if (emitInspector) {
          protocolEventBus.updateChunkState(skipped.globalIndex, "resumed", "resumed");
        }
      }
    }

    const missingIndices = manifest.chunks
      .filter((c) => !receivedIndices.has(c.globalIndex))
      .map((c) => c.globalIndex);
    cachedMap?.clear();

    if (pendingLaneDownNotifications.size > 0) {
      await Promise.allSettled([...pendingLaneDownNotifications]);
    }
    const { activeLanes, negotiatedDual } = reconcileLanes();
    if (activeLanes.length === 0) {
      throw new Error("Cả hai kênh Relay đã đóng kết nối");
    }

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

    const chunkLookup = new Map<number, ManifestChunkDescriptor>();
    for (const c of manifest.chunks) {
      chunkLookup.set(c.globalIndex, c);
    }

    let bytesReceived = resumePlan.bytesSkipped;
    let alphaReceived = 0;
    let betaReceived = 0;
    let failoverReceived = 0;
    let networkChunksReceived = 0;
    const alphaReceivedIndices: number[] = [];
    const betaReceivedIndices: number[] = [];

    if (emitInspector && missingIndices.length > 0) {
      if (negotiatedDual) {
        const expectedEven = missingIndices.filter((idx) => idx % 2 === 0);
        const expectedOdd = missingIndices.filter((idx) => idx % 2 !== 0);
        protocolEventBus.logEvent({
          kind: "relay",
          mode: "enhanced",
          title: `Chờ nhận Dual-Relay: Alpha (chẵn) ${expectedEven.length} chunk · Beta (lẻ) ${expectedOdd.length} chunk`,
          detail: `Alpha [index % 2 = 0]: ${formatChunkIndexList(expectedEven)} · Beta [index % 2 = 1]: ${formatChunkIndexList(expectedOdd)}`,
        });
      } else {
        const onlyLane = activeLanes[0] ?? "alpha";
        protocolEventBus.logEvent({
          kind: "relay",
          mode: "enhanced",
          relay: onlyLane,
          title: `Chờ nhận 1 kênh Relay ${onlyLane === "alpha" ? "Alpha" : "Beta"}: ${missingIndices.length} chunk`,
          detail: `Danh sách chunk: ${formatChunkIndexList(missingIndices)}`,
        });
      }
    }

    onStatus?.(
      missingIndices.length === 0
        ? "Toàn bộ Chunk đã có sẵn trong Resume Cache — đang ghép tệp…"
        : `Đang nhận ${missingIndices.length} chunk còn thiếu (đã bỏ qua ${resumePlan.skippedChunks.length} chunk từ Resume Cache)…`,
    );

    while (receivedIndices.size < manifest.totalChunks) {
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

      if (receivedIndices.has(desc.globalIndex)) {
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

      const bytes = base64ToBytes(payload.dataB64);
      const actualHash = await sha256Hex(bytes);
      if (actualHash !== desc.sha256) {
        throw new Error(
          `Chunk #${desc.globalIndex} (${desc.filePath}) sai chữ ký SHA-256 — dữ liệu bị hỏng trên đường truyền`,
        );
      }

      if (androidStreaming) {
        const streamId = androidSaveStreams.get(desc.fileIndex);
        if (!streamId) throw new Error(`Không có luồng lưu Android cho ${desc.filePath}`);
        writeAndroidDownloadStream(streamId, desc.offset, bytes);
      } else {
        chunkBuffers.set(desc.globalIndex, bytes);
      }
      receivedIndices.add(desc.globalIndex);
      bytesReceived += bytes.byteLength;
      networkChunksReceived += 1;

      if (payload.lane === "alpha") {
        alphaReceived += 1;
        alphaReceivedIndices.push(desc.globalIndex);
      } else {
        betaReceived += 1;
        betaReceivedIndices.push(desc.globalIndex);
      }
      if (payload.rerouted) failoverReceived += 1;

      // Persist immediately to Resume Cache so any disconnect preserves progress
      await cache.save({
        sessionKey: room,
        filePath: desc.filePath,
        chunkIndexInFile: desc.chunkIndexInFile,
        sha256: desc.sha256,
        data: bytes,
      });

      // Send verified receipt back to sender over surviving lane
      sendControlMsg(
        await encryptPayload(keys.aesKey, {
          kind: "chunk-ack",
          globalIndex: desc.globalIndex,
          lane: next.lane,
        }),
        next.lane,
      );

      if (emitInspector) {
        protocolEventBus.updateChunkState(
          desc.globalIndex,
          payload.rerouted ? "failover" : "verified",
          payload.rerouted ? "failover" : payload.lane,
        );
        if (shouldLogChunkDetail(networkChunksReceived, missingIndices.length, payload.rerouted)) {
          const parityLabel = desc.globalIndex % 2 === 0 ? "Chẵn" : "Lẻ";
          const laneLabel = next.lane === "alpha" ? "Relay Alpha" : "Relay Beta";
          protocolEventBus.logEvent({
            kind: "chunk",
            mode: "enhanced",
            relay: next.lane,
            chunkIndex: desc.globalIndex,
            bytes: bytes.byteLength,
            title: payload.rerouted
              ? `Nhận Chunk #${desc.globalIndex} (${parityLabel} · Failover) ← ${laneLabel}`
              : `Nhận Chunk #${desc.globalIndex} (${parityLabel}) ← ${laneLabel}`,
            detail: `index % 2 = ${desc.globalIndex % 2} · ${desc.filePath} · ${bytes.byteLength.toLocaleString()} B · SHA-256 OK (${actualHash.slice(0, 12)}…)`,
          });
        }
        const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
        protocolEventBus.recordThroughput(
          bytesReceived,
          manifest.totalBytes,
          bytesReceived / elapsedSec,
        );
      }

      const elapsedSec = Math.max(0.05, (Date.now() - startedAt) / 1000);
      const completedSet = new Set<number>(receivedIndices);
      for (const c of resumePlan.skippedChunks) {
        completedSet.add(c.globalIndex);
      }
      const fileProgress = calculateManifestFileProgress(
        manifest.files,
        manifest.chunks,
        completedSet,
      );
      onProgress?.({
        completedChunks: receivedIndices.size,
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

      if (typeof stopAfterChunks === "number" && networkChunksReceived >= stopAfterChunks) {
        throw new Error(
          `Mô phỏng mất kết nối mạng sau khi nhận ${networkChunksReceived} chunk (đã lưu vào Resume Cache)`,
        );
      }
    }

    // Reassemble files and verify full file SHA-256
    const outputFiles: ReceivedEnhancedFile[] = [];
    for (const fileEntry of manifest.files) {
      const streamId = androidSaveStreams.get(fileEntry.fileIndex);
      if (streamId) {
        finishAndroidDownloadStream(streamId, fileEntry.fileSha256);
        androidSaveStreams.delete(fileEntry.fileIndex);
        outputFiles.push({
          relativePath: fileEntry.relativePath,
          name: fileEntry.name,
          mimeType: fileEntry.mimeType,
          size: fileEntry.size,
          sha256: fileEntry.fileSha256,
          bytes: new Uint8Array(0),
          savedToDevice: true,
        });
        continue;
      }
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

    transferComplete = true;
    const completeFrame = await encryptPayload(keys.aesKey, {
      kind: "complete",
      totalVerified: manifest.totalChunks,
    });
    // Phát `complete` trên tất cả các kênh còn sống để tránh mất xác nhận cuối khi xảy ra Failover,
    // sau đó flush() tường minh hàng đợi ghi CrocSocket trước khi finally đóng các kết nối.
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

    if (emitInspector) {
      alphaReceivedIndices.sort((a, b) => a - b);
      betaReceivedIndices.sort((a, b) => a - b);
      protocolEventBus.setPakeStep("stream", "done");
      protocolEventBus.finishSession(
        true,
        `Đã nhận & xác thực SHA-256 ${outputFiles.length} tệp (${manifest.totalBytes.toLocaleString()} bytes) · Alpha (chẵn): ${alphaReceived} chunk [${formatChunkIndexList(alphaReceivedIndices)}] · Beta (lẻ): ${betaReceived} chunk [${formatChunkIndexList(betaReceivedIndices)}] · Resume: ${resumePlan.skippedChunks.length} · Failover: ${failoverReceived}`,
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
    if (emitInspector) {
      protocolEventBus.finishSession(false, err instanceof Error ? err.message : String(err));
    }
    throw err;
  } finally {
    for (const streamId of androidSaveStreams.values()) abortAndroidDownloadStream(streamId);
    androidSaveStreams.clear();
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

export async function receiveEnhancedTransfer(options: EnhancedReceiveParams): Promise<EnhancedReceiveResult> {
  return retryEnhancedRelayTransfer(() => receiveEnhancedTransferAttempt(options), options);
}

/**
 * Generates deterministic synthetic academic demo files for 1-click live Dual-Relay
 * Failover and Folder Resume demonstrations over the real /ws-dual server.
 */
function buildDemoFolderFiles(includeExtraFile: boolean): ManifestInputFile[] {
  const mkPayload = (seed: number, byteLen: number): Uint8Array => {
    const out = new Uint8Array(byteLen);
    for (let i = 0; i < byteLen; i += 1) {
      out[i] = (i * 31 + seed * 17) & 0xff;
    }
    return out;
  };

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

  if (includeExtraFile) {
    files.push({
      relativePath: "BaoCao_MangMayTinh/PhuLuc_MoiThemSauMatMang.bin",
      name: "PhuLuc_MoiThemSauMatMang.bin",
      size: 96 * 1024,
      mimeType: "application/octet-stream",
      bytes: mkPayload(3, 96 * 1024),
    });
  }

  return files;
}

/**
 * Runs a REAL end-to-end Sender + Receiver Dual-Relay transfer over /ws-dual
 * and automatically triggers a real Relay Alpha disconnect mid-flight so the user
 * and lecturer can inspect real PAKE, Even/Odd routing, and Failover in 1 click.
 */
export async function runLoopbackDualRelayFailoverDemo(options: {
  codephrase: string;
  onStatus?: (status: string) => void;
  onProgress?: (progress: EnhancedProgress) => void;
  onHandleReady?: (handle: EnhancedControlHandle) => void;
}): Promise<EnhancedSendResult> {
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
  await new Promise((r) => setTimeout(r, 80));

  const recvPromise = receiveEnhancedTransfer({
    codephrase: options.codephrase,
    dualRelay: true,
    cache: ephemeralCache,
    emitInspector: false,
  });

  const [sendResult] = await Promise.all([sendPromise, recvPromise]);
  return sendResult;
}

/**
 * Runs a REAL 2-stage Folder Manifest Resume demo over /ws-dual:
 * Stage 1: Transfers 50% of chunks into IndexedDB Resume Cache, then disconnects.
 * Stage 2: Adds a brand-new file to the folder, reconnects, skips all cached chunks,
 *          transfers only remaining + new file chunks, and verifies full SHA-256.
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
  // Start from a clean Resume Cache so Stage 1 -> disconnect -> Stage 2 Resume is deterministic every click
  await clearResumeCache();
  const stage1Files = buildDemoFolderFiles(false);
  const stage1RoomCode = `${options.codephrase}-s1`;

  options.onStatus?.("Giai đoạn 1/2: Đang truyền 6 chunk đầu rồi mô phỏng đứt mạng đột ngột…");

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
    stage1Abort.abort();
  });
  stage1Abort.abort();
  await s1Send;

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

  const [stage2Result] = await Promise.all([s2Send, s2Recv]);
  return {
    stage1CachedChunks: 6,
    stage2Result,
    newFileDetected: "BaoCao_MangMayTinh/PhuLuc_MoiThemSauMatMang.bin",
  };
}
