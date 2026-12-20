// =============================================================================
// src/lib/bridge-client.ts — Client HTTP tới Bridge Server (health/status/config)
// =============================================================================
// Tập trung mọi lời gọi HTTP tới Bridge Server: kiểm tra sống chết (/healthz),
// lấy trạng thái relay (/api/relays/status), và nạp cấu hình runtime
// (/api/runtime-config) khi client không được phục vụ cùng origin (APK, static).
// Mọi URL đều đi qua bridgeHttpURL để tôn trọng origin đã cấu hình (LAN/override).
// =============================================================================

import {
  bridgeHttpURL,
  configuredBridgeOrigin,
  deriveBridgeURL,
  needsBridgeOrigin,
} from "./bridge-origin";
import { hasNativeDirectTcp } from "../protocol/croc/native-tcp";

/** Danh sách relay công cộng mặc định (host:port) dùng khi APK chạy TCP trực tiếp. */
export const DEFAULT_PUBLIC_RELAY_ADDRESSES = [
  "1.getcroc.com:9009",
  "2.getcroc.com:9009",
  "3.getcroc.com:9009",
  "4.getcroc.com:9009",
];

/** Thông tin một relay công cộng trong phản hồi /api/relays/status. */
export interface PublicRelayInfo {
  index: number;
  id: string;
  name: string;
  host: string;
  port: string;
  address: string;
  kind: "public";
}

/** Số liệu vận hành của một kênh trong Local Dual-Relay Lab (alpha hoặc beta). */
export interface LocalRelayChannelMetrics {
  online: boolean;
  activeRooms: number;
  activeConnections: number;
  bytesRelayed: number;
  chunksRelayed: number;
}

/** Phản hồi đầy đủ của GET /api/relays/status. */
export interface BridgeStatusResponse {
  publicRelays: PublicRelayInfo[];
  localDualRelay: {
    alpha: LocalRelayChannelMetrics;
    beta: LocalRelayChannelMetrics;
  };
  allowedPorts: string[];
}

/** Bí danh kiểu cho trạng thái cụm relay (dùng ở UI). */
export type RelayClusterStatus = BridgeStatusResponse;

/** Cấu hình public relay rút gọn để mở hồ sơ Public Croc Relays. */
export interface BridgePublicConfig {
  relayAddresses: string[];
  relayPassword: string;
}

// Xuất lại helper dựng URL WebSocket cho các module khác dùng chung.
export { deriveBridgeURL };

/** Explains the common reasons the public relay list is unavailable. */
/**
 * Trả thông điệp giải thích vì sao không tải được danh sách relay công cộng,
 * theo 3 tình huống: APK chưa cấu hình Bridge Server, đã cấu hình nhưng không
 * kết nối được tới origin đó, hoặc server không trả danh sách. Hỗ trợ vi/en.
 */
export function publicRelayUnavailableMessage(locale: "vi" | "en" = "vi"): string {
  // Trường hợp 1: native shell chưa có origin Bridge Server -> hướng dẫn nhập địa chỉ LAN.
  if (needsBridgeOrigin()) {
    return locale === "vi"
      ? "APK không tích hợp Bridge Server. Hãy mở tab Relay, nhập địa chỉ máy tính đang chạy CrocFlow trong cùng mạng (ví dụ http://192.168.1.10:3000), kiểm tra rồi lưu."
      : "The APK does not include a Bridge Server. Open the Relays tab, enter the address of a computer running CrocFlow on the same network (for example, http://192.168.1.10:3000), test it, and save it.";
  }

  // Trường hợp 2: có origin cấu hình nhưng gọi thất bại -> nêu rõ origin để người dùng kiểm tra.
  const origin = configuredBridgeOrigin();
  if (origin) {
    return locale === "vi"
      ? `Không tải được danh sách Relay từ ${origin}. Hãy kiểm tra Bridge Server đang chạy và địa chỉ này truy cập được qua mạng hiện tại, sau đó thử lại trong tab Relay.`
      : `Could not load the relay list from ${origin}. Check that the Bridge Server is running and reachable over the current network, then retry from the Relays tab.`;
  }

  // Trường hợp 3: mặc định.
  return locale === "vi"
    ? "Bridge Server chưa trả về danh sách Relay công cộng. Hãy kiểm tra kết nối trong tab Relay rồi thử lại."
    : "The Bridge Server did not provide a public relay list. Check the connection in the Relays tab and try again.";
}

/**
 * Trích cấu hình public relay theo thứ tự ưu tiên:
 *   1. Android APK có native TCP trực tiếp -> dùng 4 relay công cộng cố định.
 *   2. `window.__CROC_RUNTIME_CONFIG__` (do /config.js hoặc /api/runtime-config nạp).
 *   3. Phản hồi status từ Bridge Server (/api/relays/status).
 * Trả về null nếu không có nguồn nào.
 */
export function extractBridgePublicConfig(status: BridgeStatusResponse | null): BridgePublicConfig | null {
  // The Android APK can open native TCP sockets to the official Croc relays,
  // so its public profile does not depend on a Bridge Server configuration.
  // Bước 1: ưu tiên native direct TCP (APK Android).
  if (hasNativeDirectTcp()) {
    return {
      relayAddresses: [...DEFAULT_PUBLIC_RELAY_ADDRESSES],
      relayPassword: "pass123",
    };
  }

  // Bước 2: đọc cấu hình runtime toàn cục nếu có mảng relayAddresses không rỗng.
  const runtimeCfg =
    typeof window !== "undefined"
      ? (window as unknown as {
          __CROC_RUNTIME_CONFIG__?: { relayAddresses?: string[]; relayPassword?: string };
        }).__CROC_RUNTIME_CONFIG__
      : undefined;

  if (runtimeCfg?.relayAddresses && runtimeCfg.relayAddresses.length > 0) {
    return {
      relayAddresses: runtimeCfg.relayAddresses,
      relayPassword: runtimeCfg.relayPassword ?? "pass123",
    };
  }
  // Bước 3: dự phòng từ danh sách publicRelays của /api/relays/status.
  if (!status) return null;
  return {
    relayAddresses: status.publicRelays.map((r) => r.address),
    relayPassword: "pass123",
  };
}

/** Gọi GET /healthz để kiểm tra Bridge Server sống; trả true nếu body là "ok". */
export async function fetchBridgeHealth(signal?: AbortSignal): Promise<boolean> {
  const response = await fetch(bridgeHttpURL("/healthz"), { cache: "no-store", signal });
  if (!response.ok) return false;
  const text = (await response.text()).trim();
  return text === "ok";
}

/** Gọi GET /api/relays/status; ném lỗi có mã HTTP nếu phản hồi không thành công. */
export async function fetchBridgeStatus(signal?: AbortSignal): Promise<BridgeStatusResponse> {
  const response = await fetch(bridgeHttpURL("/api/relays/status"), { cache: "no-store", signal });
  if (!response.ok) {
    throw new Error(`Bridge Server trả về mã lỗi HTTP ${response.status}`);
  }
  return (await response.json()) as BridgeStatusResponse;
}

/** Hình dạng dữ liệu cấu hình runtime trả từ /api/runtime-config hoặc /config.js. */
export interface CrocRuntimeConfigPayload {
  bridgeURL?: string;
  localDualRelayURL?: string;
  relayAddresses?: string[];
  relayPassword?: string;
}

// Ghi nhớ origin đã nạp cấu hình để tránh fetch lặp lại cùng origin.
let runtimeConfigFetchedFrom: string | null = null;

/**
 * With a build default or device override (native APK or static build), fetches
 * `GET /api/runtime-config` from that origin. Without one, the page keeps its
 * same-origin behavior and `/api/relays/status` supplies the relay list.
 *
 * Bảo đảm `window.__CROC_RUNTIME_CONFIG__` phản ánh đúng origin hiện hành:
 * - Không có origin cấu hình -> xóa cache nếu trước đó đã nạp từ origin khác.
 * - Đã nạp đúng origin -> bỏ qua (idempotent).
 * - Lỗi mạng -> xóa cấu hình cũ để tránh rò rỉ danh sách relay từ server khác.
 */
export async function ensureRuntimeConfig(signal?: AbortSignal): Promise<void> {
  if (typeof window === "undefined") return;
  const origin = configuredBridgeOrigin();
  // Bước 1: không cấu hình origin -> dọn cấu hình đã nạp từ origin cũ (nếu có).
  if (!origin) {
    if (runtimeConfigFetchedFrom) {
      // The configured origin was cleared: drop the config fetched from it.
      delete window.__CROC_RUNTIME_CONFIG__;
      runtimeConfigFetchedFrom = null;
    }
    return;
  }
  // Bước 2: đã nạp đúng origin này rồi thì không gọi lại.
  if (runtimeConfigFetchedFrom === origin && window.__CROC_RUNTIME_CONFIG__) return;
  try {
    // Bước 3: gọi /api/runtime-config của origin đã cấu hình (no-store, không cache).
    const response = await fetch(`${origin}/api/runtime-config`, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    // Bước 4: lưu payload và đánh dấu origin nguồn.
    window.__CROC_RUNTIME_CONFIG__ = (await response.json()) as CrocRuntimeConfigPayload;
    runtimeConfigFetchedFrom = origin;
  } catch {
    // Bị hủy chủ động (AbortSignal) thì giữ nguyên trạng thái hiện tại.
    if (signal?.aborted) return;
    // A config.js from another server must not leak relay lists into this origin.
    // Bước 5: lỗi -> xóa cấu hình cũ để không dùng nhầm dữ liệu của server khác.
    delete window.__CROC_RUNTIME_CONFIG__;
    runtimeConfigFetchedFrom = null;
  }
}
