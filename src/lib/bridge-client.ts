import {
  bridgeHttpURL,
  configuredBridgeOrigin,
  deriveBridgeURL,
  needsBridgeOrigin,
} from "./bridge-origin";
import { hasNativeDirectTcp } from "../protocol/croc/native-tcp";
import {
  CROC_RELAY_MIN_PORT,
  PUBLIC_CROC_RELAY_HOSTS,
} from "../protocol/croc/relay-allowlist";

/** Default public relay pool: the official Croc hosts on the standard control port. */
export const DEFAULT_PUBLIC_RELAY_ADDRESSES = PUBLIC_CROC_RELAY_HOSTS.map(
  (host) => `${host}:${CROC_RELAY_MIN_PORT}`,
);

export interface PublicRelayInfo {
  index: number;
  id: string;
  name: string;
  host: string;
  port: string;
  address: string;
  kind: "public";
}

export interface LocalRelayChannelMetrics {
  online: boolean;
  activeRooms: number;
  activeConnections: number;
  bytesRelayed: number;
  chunksRelayed: number;
}

export interface BridgeStatusResponse {
  publicRelays: PublicRelayInfo[];
  localDualRelay: {
    alpha: LocalRelayChannelMetrics;
    beta: LocalRelayChannelMetrics;
  };
  allowedPorts: string[];
}

export type RelayClusterStatus = BridgeStatusResponse;

export interface BridgePublicConfig {
  relayAddresses: string[];
  relayPassword: string;
  /**
   * True when the relay list is the LAN Host's embedded Croc relay, reachable
   * only through the host's Bridge Server. Native direct TCP must not dial it.
   */
  hostEmbeddedRelay?: boolean;
}

export { deriveBridgeURL };

/** Explains the common reasons the public relay list is unavailable. */
export function publicRelayUnavailableMessage(locale: "vi" | "en" = "vi"): string {
  if (needsBridgeOrigin()) {
    return locale === "vi"
      ? "APK không tích hợp Bridge Server. Hãy mở tab Relay, nhập địa chỉ máy tính đang chạy CrocFlow trong cùng mạng (ví dụ http://192.168.1.10:3000), kiểm tra rồi lưu."
      : "The APK does not include a Bridge Server. Open the Relays tab, enter the address of a computer running CrocFlow on the same network (for example, http://192.168.1.10:3000), test it, and save it.";
  }

  const origin = configuredBridgeOrigin();
  if (origin) {
    return locale === "vi"
      ? `Không tải được danh sách Relay từ ${origin}. Hãy kiểm tra Bridge Server đang chạy và địa chỉ này truy cập được qua mạng hiện tại, sau đó thử lại trong tab Relay.`
      : `Could not load the relay list from ${origin}. Check that the Bridge Server is running and reachable over the current network, then retry from the Relays tab.`;
  }

  return locale === "vi"
    ? "Bridge Server chưa trả về danh sách Relay công cộng. Hãy kiểm tra kết nối trong tab Relay rồi thử lại."
    : "The Bridge Server did not provide a public relay list. Check the connection in the Relays tab and try again.";
}

export function extractBridgePublicConfig(status: BridgeStatusResponse | null): BridgePublicConfig | null {
  const runtimeCfg =
    typeof window !== "undefined"
      ? (window as unknown as {
          __CROC_RUNTIME_CONFIG__?: {
            relayAddresses?: string[];
            relayPassword?: string;
            embeddedRelay?: boolean;
          };
        }).__CROC_RUNTIME_CONFIG__
      : undefined;

  // The LAN Host's embedded relay is advertised on loopback. Every peer,
  // including the Android APK, reaches it through the host's Bridge Server, so
  // the embedded flag wins over the native direct-TCP public default.
  if (runtimeCfg?.embeddedRelay === true && runtimeCfg.relayAddresses?.length) {
    return {
      relayAddresses: runtimeCfg.relayAddresses,
      relayPassword: runtimeCfg.relayPassword ?? "pass123",
      hostEmbeddedRelay: true,
    };
  }

  // The Android APK can open native TCP sockets to the official Croc relays,
  // so its public profile does not depend on a Bridge Server configuration.
  if (hasNativeDirectTcp()) {
    return {
      relayAddresses: [...DEFAULT_PUBLIC_RELAY_ADDRESSES],
      relayPassword: "pass123",
      hostEmbeddedRelay: false,
    };
  }

  if (runtimeCfg?.relayAddresses && runtimeCfg.relayAddresses.length > 0) {
    return {
      relayAddresses: runtimeCfg.relayAddresses,
      relayPassword: runtimeCfg.relayPassword ?? "pass123",
      hostEmbeddedRelay: false,
    };
  }
  if (!status) return null;
  return {
    relayAddresses: status.publicRelays.map((r) => r.address),
    relayPassword: "pass123",
    hostEmbeddedRelay: false,
  };
}

export async function fetchBridgeHealth(signal?: AbortSignal): Promise<boolean> {
  const response = await fetch(bridgeHttpURL("/healthz"), { cache: "no-store", signal });
  if (!response.ok) return false;
  const text = (await response.text()).trim();
  return text === "ok";
}

export async function fetchBridgeStatus(signal?: AbortSignal): Promise<BridgeStatusResponse> {
  const response = await fetch(bridgeHttpURL("/api/relays/status"), { cache: "no-store", signal });
  if (!response.ok) {
    throw new Error(`Bridge Server trả về mã lỗi HTTP ${response.status}`);
  }
  return (await response.json()) as BridgeStatusResponse;
}

export interface CrocRuntimeConfigPayload {
  bridgeURL?: string;
  localDualRelayURL?: string;
  relayAddresses?: string[];
  relayPassword?: string;
  /** True when `relayAddresses` is the LAN Host's loopback embedded relay. */
  embeddedRelay?: boolean;
}

let runtimeConfigOrigin: string | null = null;

/**
 * Reads `/api/runtime-config` from the active Bridge Server, even when a
 * same-origin page already loaded `/config.js` at startup. Starting or stopping
 * a LAN Host changes the advertised relay list, so the host window must not keep
 * routing Standard Mode to the previous (public) relays.
 *
 * This is the only runtime-config fetch path: with a device/build origin it hits
 * that origin, and without one it hits the page's own origin.
 */
export async function refreshRuntimeConfig(signal?: AbortSignal): Promise<void> {
  if (typeof window === "undefined") return;
  const origin = configuredBridgeOrigin();
  if (!origin && runtimeConfigOrigin) {
    // The configured origin was cleared: a config fetched from it must not leak
    // into this origin.
    delete window.__CROC_RUNTIME_CONFIG__;
    runtimeConfigOrigin = null;
  }
  try {
    const response = await fetch(bridgeHttpURL("/api/runtime-config"), {
      cache: "no-store",
      signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    window.__CROC_RUNTIME_CONFIG__ = (await response.json()) as CrocRuntimeConfigPayload;
    runtimeConfigOrigin = origin;
  } catch {
    if (signal?.aborted) return;
    // Keep the previous snapshot; a transient failure should not drop relays.
  }
}
