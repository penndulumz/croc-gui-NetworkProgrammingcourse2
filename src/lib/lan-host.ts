import { bridgeHttpURL } from "./bridge-origin";

/**
 * Read-only snapshot of the LAN Host a page is talking to.
 *
 * Kept platform-neutral (plain data + pure helpers) so the Android LAN Host in
 * ticket 07 can report exactly the same shape without pulling in Node/Electron
 * types.
 */
export interface LanHostStatus {
  running: boolean;
  /** Full URL a peer opens to load the app from this host, e.g. `https://192.168.1.10:3443/`. */
  joinUrl: string | null;
  /** Every LAN IPv4 address the host can be reached on. */
  addresses: string[];
  /** Bound HTTPS port. */
  port: number | null;
  /** Interface the HTTPS listener is bound to. */
  host: string | null;
  /** SHA-256 of the self-signed certificate currently served. */
  certFingerprint: string | null;
  /** Populated when the host failed to start. */
  error?: string;
}

export const EMPTY_LAN_HOST_STATUS: LanHostStatus = {
  running: false,
  joinUrl: null,
  addresses: [],
  port: null,
  host: null,
  certFingerprint: null,
};

/**
 * Coerces an untrusted payload (runtime config, `/api/lan-host`, Android bridge)
 * into a `LanHostStatus`. Returns null when the payload is not a LAN Host
 * snapshot at all, so callers can keep their previous state.
 */
export function normalizeLanHostStatus(raw: unknown): LanHostStatus | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.running !== "boolean") return null;
  const running = record.running;
  const joinUrl = running && typeof record.joinUrl === "string" ? record.joinUrl : null;
  const addresses = Array.isArray(record.addresses)
    ? record.addresses.filter((value): value is string => typeof value === "string")
    : [];
  const port =
    typeof record.port === "number" && Number.isFinite(record.port) && record.port > 0
      ? record.port
      : null;
  const status: LanHostStatus = {
    running,
    joinUrl,
    addresses,
    port,
    host: typeof record.host === "string" ? record.host : null,
    certFingerprint: typeof record.certFingerprint === "string" ? record.certFingerprint : null,
  };
  if (typeof record.error === "string" && record.error) status.error = record.error;
  return status;
}

/** Payload encoded into the join QR code: opening it loads the app from the LAN Host. */
export function lanHostQrPayload(status: LanHostStatus | null | undefined): string | null {
  if (!status?.running || !status.joinUrl) return null;
  return status.joinUrl;
}

/**
 * Typeable form of the join address, used for the Bridge Server origin field.
 * The `https://` scheme is preserved because the LAN listener is HTTPS-only; a
 * bare `ip:port` would be normalized to `http://` and lose the secure context
 * the transfer needs.
 */
export function lanHostJoinOrigin(status: LanHostStatus | null | undefined): string | null {
  if (!status?.running || !status.joinUrl) return null;
  try {
    return new URL(status.joinUrl).origin;
  } catch {
    return null;
  }
}

/** Reads the LAN Host snapshot from the Bridge Server (same origin or saved origin). */
export async function fetchLanHostStatus(signal?: AbortSignal): Promise<LanHostStatus | null> {
  const response = await fetch(bridgeHttpURL("/api/lan-host"), { cache: "no-store", signal });
  if (!response.ok) return null;
  return normalizeLanHostStatus(await response.json());
}

/** LAN Host snapshot embedded in `/config.js` / `/api/runtime-config`, if any. */
export function readRuntimeLanHostStatus(): LanHostStatus | null {
  if (typeof window === "undefined") return null;
  const runtime = (
    window as unknown as { __CROC_RUNTIME_CONFIG__?: { lanHost?: unknown } }
  ).__CROC_RUNTIME_CONFIG__;
  return normalizeLanHostStatus(runtime?.lanHost);
}
