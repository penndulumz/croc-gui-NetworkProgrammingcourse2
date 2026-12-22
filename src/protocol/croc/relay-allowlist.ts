/**
 * Shared Relay Node allowlist for the Android direct-TCP transport.
 *
 * The native Android bridge (`native/android/CrocDirectTcpBridge.java`) and its
 * JS mirror (`./native-tcp.ts`) must agree on exactly which Relay Nodes the APK
 * may open raw TCP sockets to. This module is the single source of truth for
 * the official public relay hosts, the Croc relay port range, and the rejection
 * message both layers return. `native-tcp.test.ts` reads the Java bridge and
 * fails when the two drift apart.
 *
 * The public pool is always reachable. A Custom Relay is reachable only when the
 * user saved it locally and the app handed it to the native bridge through
 * `configureAllowedRelays`, so a compromised WebView cannot use the native
 * interface to scan arbitrary hosts or LAN addresses. The underlying policy is
 * recorded in `docs/adr/0009-ssrf-private-relay-policy.md`.
 */

/** Official public Croc relay hosts maintained by the upstream Croc project. */
export const PUBLIC_CROC_RELAY_HOSTS = [
  "1.getcroc.com",
  "2.getcroc.com",
  "3.getcroc.com",
  "4.getcroc.com",
] as const;

/** First TCP port in the range allocated for Croc relay multiplexed traffic. */
export const CROC_RELAY_MIN_PORT = 9009;

/** Last TCP port in the range allocated for Croc relay multiplexed traffic. */
export const CROC_RELAY_MAX_PORT = 9017;

/** Returned by both the native bridge and this JS mirror for a rejected destination. */
export const RELAY_TARGET_NOT_ALLOWED = "Relay host or port is not allowed";

/** Upper bound on Custom Relays the native bridge accepts. Keep in sync with Java. */
export const NATIVE_RELAY_ALLOWLIST_LIMIT = 64;

export interface NativeRelayTarget {
  host: string;
  port: number;
}

/** A Custom Relay as saved by the user (`port` is a string in storage). */
export interface NativeRelayAllowlistEntry {
  host: string;
  port: string | number;
}

export type NativeRelayAllowlistRejectionReason = "host" | "port" | "limit";

export interface NativeRelayAllowlistRejection {
  host: string;
  port: string;
  reason: NativeRelayAllowlistRejectionReason;
}

export interface NativeRelayAllowlistResult {
  /** Valid, de-duplicated targets to hand to the native bridge. */
  allowed: NativeRelayTarget[];
  /** Entries dropped before they reached the native layer. */
  rejected: NativeRelayAllowlistRejection[];
}

/**
 * Canonical form of a relay host for allowlist comparison: lowercase, no
 * surrounding whitespace, no IPv6 brackets, no trailing DNS dot.
 */
export function normalizeRelayHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

/**
 * A relay host is a bare hostname or IP address: no scheme, path, query,
 * credentials, or whitespace, so it can travel in a share link and be compared
 * against the native allowlist without ambiguity.
 */
export function isValidRelayHostSyntax(host: string): boolean {
  const trimmed = host.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 255 &&
    !trimmed.includes("://") &&
    !/[/?#@\s\\]/.test(trimmed) &&
    /^[a-zA-Z0-9.:[\]-]+$/.test(trimmed)
  );
}

export function isPublicCrocRelayHost(host: string): boolean {
  const normalized = normalizeRelayHost(host);
  return (PUBLIC_CROC_RELAY_HOSTS as readonly string[]).includes(normalized);
}

export function isCrocRelayPort(port: number): boolean {
  return Number.isInteger(port) && port >= CROC_RELAY_MIN_PORT && port <= CROC_RELAY_MAX_PORT;
}

export function relayTargetKey(host: string, port: number): string {
  return `${normalizeRelayHost(host)}:${port}`;
}

/**
 * Validates the user's saved Custom Relays before they reach the native bridge.
 * Entries with a malformed host or a port outside the Croc relay range are
 * reported instead of silently dropped, and duplicates collapse to one target.
 */
export function validateNativeRelayAllowlist(
  entries: ReadonlyArray<NativeRelayAllowlistEntry>,
): NativeRelayAllowlistResult {
  const allowed: NativeRelayTarget[] = [];
  const rejected: NativeRelayAllowlistRejection[] = [];
  const seen = new Set<string>();

  for (const entry of entries) {
    const rawHost = typeof entry.host === "string" ? entry.host : "";
    const rawPort = entry.port === undefined || entry.port === null ? "" : String(entry.port).trim();
    const host = normalizeRelayHost(rawHost);
    const port = Number(rawPort);

    if (!isValidRelayHostSyntax(rawHost)) {
      rejected.push({ host: rawHost, port: rawPort, reason: "host" });
      continue;
    }
    if (!isCrocRelayPort(port)) {
      rejected.push({ host, port: rawPort, reason: "port" });
      continue;
    }

    const key = relayTargetKey(host, port);
    if (seen.has(key)) continue;
    if (allowed.length >= NATIVE_RELAY_ALLOWLIST_LIMIT) {
      rejected.push({ host, port: rawPort, reason: "limit" });
      continue;
    }
    seen.add(key);
    allowed.push({ host, port });
  }

  return { allowed, rejected };
}

const ADDRESS_PATTERN = /^(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::(\d+))?$/;

/**
 * Parses the `host[:port]` address a Transfer Session targets and enforces the
 * same rules as the native bridge: public hosts are always allowed, any other
 * host must appear in the configured allowlist on exactly that port.
 */
export function parseNativeRelayTarget(
  address: string,
  portOverride?: string | number,
  allowlist: ReadonlyArray<NativeRelayTarget> = [],
): NativeRelayTarget {
  const match = ADDRESS_PATTERN.exec(address.trim());
  if (!match) throw new Error("Invalid Croc Relay address");
  const host = normalizeRelayHost(match[1]);
  const port = Number(portOverride ?? match[2] ?? CROC_RELAY_MIN_PORT);
  if (!isCrocRelayPort(port)) {
    throw new Error(`Croc Relay port must be between ${CROC_RELAY_MIN_PORT} and ${CROC_RELAY_MAX_PORT}`);
  }
  if (isPublicCrocRelayHost(host)) return { host, port };

  const allowed = allowlist.some(
    (target) => target.port === port && normalizeRelayHost(target.host) === host,
  );
  if (!allowed) throw new Error(RELAY_TARGET_NOT_ALLOWED);
  return { host, port };
}
