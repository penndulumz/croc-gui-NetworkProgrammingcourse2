import { bridgeHttpURL } from "./bridge-origin";

/**
 * Read-only snapshot of the LAN Host a page is talking to.
 *
 * Kept platform-neutral (plain data + pure helpers) so the Android LAN Host in
 * ticket 07 can report exactly the same shape without pulling in Node/Electron
 * types.
 */
export interface LanHostRelayInfo {
  /** Loopback control port of the embedded Croc relay. */
  controlPort: number;
  /** Loopback data ports advertised in the relay banner. */
  dataPorts: number[];
}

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
  /** Embedded Croc-wire relay used by Standard Mode while the host runs. */
  relay: LanHostRelayInfo | null;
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
  relay: null,
};

function normalizeLanHostRelay(raw: unknown): LanHostRelayInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const controlPort =
    typeof record.controlPort === "number" &&
    Number.isInteger(record.controlPort) &&
    record.controlPort > 0
      ? record.controlPort
      : null;
  if (controlPort === null) return null;
  const dataPorts = Array.isArray(record.dataPorts)
    ? record.dataPorts.filter(
        (port): port is number =>
          typeof port === "number" && Number.isInteger(port) && port > 0,
      )
    : [];
  return { controlPort, dataPorts };
}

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
    relay: running ? normalizeLanHostRelay(record.relay) : null,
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

/**
 * Start/stop control of the LAN Host.
 *
 * Only the desktop shell can hand this out: the listener is owned by the
 * Electron main process, which talks to the server over loopback HTTP with a
 * per-launch token. A joined browser never sees this interface, so it can read
 * the status but cannot stop or hijack the host.
 */
export interface LanHostControl {
  start(): Promise<LanHostStatus>;
  stop(): Promise<LanHostStatus>;
  status(): Promise<LanHostStatus>;
}

/** The methods the sandboxed preload bridge exposes as `crocflowDesktop.lanHost`. */
export interface DesktopLanHostBridge {
  start: () => Promise<unknown>;
  stop: () => Promise<unknown>;
  status: () => Promise<unknown>;
}

export const INVALID_LAN_HOST_STATUS_MESSAGE =
  "The desktop app returned an invalid LAN Host status.";

/** Wraps the preload bridge, normalizing every snapshot before it reaches the UI. */
export function createLanHostControl(bridge: DesktopLanHostBridge): LanHostControl {
  const read = async (call: () => Promise<unknown>): Promise<LanHostStatus> => {
    const status = normalizeLanHostStatus(await call());
    if (!status) throw new Error(INVALID_LAN_HOST_STATUS_MESSAGE);
    return status;
  };
  return {
    start: () => read(() => bridge.start()),
    stop: () => read(() => bridge.stop()),
    status: () => read(() => bridge.status()),
  };
}

/**
 * Resolves the desktop control surface from a `window`-like object (injectable
 * for tests). Returns null in a browser, a joined LAN peer, or when the preload
 * bridge is missing or partial.
 */
export function resolveDesktopLanHostControl(target?: unknown): LanHostControl | null {
  const source = target ?? (typeof window !== "undefined" ? window : undefined);
  if (typeof source !== "object" || source === null) return null;
  const desktop = (source as { crocflowDesktop?: { lanHost?: unknown } }).crocflowDesktop;
  const bridge = desktop?.lanHost;
  if (typeof bridge !== "object" || bridge === null) return null;
  const candidate = bridge as Partial<DesktopLanHostBridge>;
  if (
    typeof candidate.start !== "function" ||
    typeof candidate.stop !== "function" ||
    typeof candidate.status !== "function"
  ) {
    return null;
  }
  return createLanHostControl(candidate as DesktopLanHostBridge);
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
