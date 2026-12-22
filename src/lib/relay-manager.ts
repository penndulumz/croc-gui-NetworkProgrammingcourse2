import { bridgeHttpURL, bridgeWsURL, deriveBridgeURL } from "./bridge-origin";
import {
  hasNativeDirectTcp,
  isNativeRelayTargetAllowed,
  probeNativeRelay,
} from "../protocol/croc/native-tcp";
import {
  isValidRelayHostSyntax,
  normalizeRelayHost,
} from "../protocol/croc/relay-allowlist";

export type RelayProfileMode = "public" | "local-lab" | "local-dual" | "lan-host";

/**
 * True for every profile that routes Enhanced Mode through the embedded
 * `/ws-dual` relay instead of public Croc relays. `lan-host` is the LAN Host
 * profile: the same local dual relay, reached over the host's HTTPS listener.
 */
export function isLocalLabProfile(profile?: RelayProfileMode | null): boolean {
  return profile === "local-lab" || profile === "local-dual" || profile === "lan-host";
}

/** True for the LAN Host profile, whose Standard Mode runs over the embedded Croc relay. */
export function isLanHostProfile(profile?: RelayProfileMode | null): boolean {
  return profile === "lan-host";
}

export interface RelayNodeEntry {
  id: string;
  name: string;
  host: string;
  port: string;
  address: string;
  kind: "public" | "local-alpha" | "local-beta" | "custom";
  publicIndex?: number;
  rttMs: number | null;
  status: "idle" | "probing" | "online" | "offline";
  error?: string;
}

/** Explicit relay chosen for one Transfer Session and carried in the share link/QR. */
export interface RelayHint {
  host: string;
  port: string;
  password: string;
}

export interface CustomRelayConfig {
  id: string;
  name: string;
  host: string;
  port: string;
  password: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface RelayProfileEndpoints {
  profile: RelayProfileMode;
  standardBridgeURL: string;
  enhancedDualURL: string;
  isLocalLab: boolean;
  label: string;
  badgeText: string;
}

export const CUSTOM_RELAYS_KEY = "crocflow-custom-relays-v1";
export const RELAY_PROFILE_KEY = "crocflow-relay-profile-v1";
export const RELAY_LATENCIES_KEY = "crocflow-relay-latencies-v1";

export function loadRelayLatencies(
  storage?: StorageLike | null,
): Record<string, number | null> {
  try {
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const raw = targetStorage?.getItem(RELAY_LATENCIES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

export function saveRelayLatencies(
  latencies: Record<string, number | null>,
  storage?: StorageLike | null,
): void {
  try {
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    targetStorage?.setItem(RELAY_LATENCIES_KEY, JSON.stringify(latencies));
  } catch {
    // Ignore storage write errors
  }
}

/**
 * Đo RTT thực tế tới từng Public Croc Relay thông qua endpoint `/api/relays/ping`
 * của Bridge Server, rồi lưu kết quả vào Storage (không bịa giá trị mặc định).
 */
export async function probePublicRelays(
  relayAddresses: string[],
): Promise<Record<string, number | null>> {
  const latencies: Record<string, number | null> = {};
  if (hasNativeDirectTcp()) {
    await Promise.all(relayAddresses.map(async (address, index) => {
      try {
        const rttMs = await probeNativeRelay(address);
        latencies[address] = rttMs;
        latencies[extractRelayHost(address)] = rttMs;
        latencies[String(index)] = rttMs;
      } catch {
        latencies[address] = null;
      }
    }));
    saveRelayLatencies(latencies);
    return latencies;
  }
  await Promise.all(
    relayAddresses.map(async (addr, idx) => {
      try {
        const res = await fetch(bridgeHttpURL(`/api/relays/ping?target=public&index=${idx}`), {
          cache: "no-store",
        });
        if (res.ok) {
          const data = (await res.json()) as { ok: boolean; rttMs: number | null; host?: string };
          if (data.ok && typeof data.rttMs === "number") {
            latencies[addr] = data.rttMs;
            if (data.host) latencies[data.host] = data.rttMs;
            latencies[String(idx)] = data.rttMs;
          }
        }
      } catch {
        // Ignore probe error
      }
    }),
  );
  saveRelayLatencies(latencies);
  return latencies;
}

/**
 * Tách phần host khỏi chuỗi địa chỉ `host:port`.
 * Dùng `lastIndexOf(":")` thay vì `split(":")` để giữ nguyên định dạng nếu host là địa chỉ IPv6.
 */
export function extractRelayHost(address: string): string {
  const lastColon = address.lastIndexOf(":");
  return lastColon > 0 ? address.slice(0, lastColon) : address;
}

/**
 * Tra cứu RTT đo thực tế của Relay Node tại vị trí `idx` trong danh sách `relayAddresses`.
 * Thử lần lượt các khóa có thể có (`addr` đầy đủ -> `host` -> `idx` -> `public-${idx}`) vì
 * kết quả đo có thể được lưu dưới các khóa định danh khác nhau.
 * Chỉ chấp nhận số hữu hạn `>= 0`; trả về `null` nếu chưa đo được, tuyệt đối không dùng giá trị giả.
 */
function lookupRelayRtt(
  latencies: Record<string, number | null>,
  relayAddresses: string[],
  idx: number,
): number | null {
  const addr = relayAddresses[idx];
  const host = addr ? extractRelayHost(addr) : undefined;
  const rtt =
    (addr ? latencies[addr] : undefined) ??
    (host ? latencies[host] : undefined) ??
    latencies[String(idx)] ??
    latencies[`public-${idx}`];
  return typeof rtt === "number" && Number.isFinite(rtt) && rtt >= 0 ? rtt : null;
}

/**
 * Tìm Public Relay Node có RTT đo thực tế thấp nhất để ưu tiên làm kênh chính khi tạo Codephrase.
 * Bỏ qua mọi node có RTT là `null` (chưa đo được); trả về `null` nếu chưa có số liệu đo nào.
 */
export function findFastestRelay(
  latencies: Record<string, number | null>,
  relayAddresses: string[],
): { index: number; host: string; rttMs: number } | null {
  if (!relayAddresses || relayAddresses.length === 0 || !latencies) {
    return null;
  }

  let fastest: { index: number; host: string; rttMs: number } | null = null;

  for (let idx = 0; idx < relayAddresses.length; idx++) {
    const host = extractRelayHost(relayAddresses[idx]);
    const rtt = lookupRelayRtt(latencies, relayAddresses, idx);

    if (rtt !== null && (!fastest || rtt < fastest.rttMs)) {
      fastest = { index: idx, host, rttMs: rtt };
    }
  }

  return fastest;
}

/**
 * Giải quyết cặp RTT thực tế (`alphaRttMs`, `betaRttMs`) cho phiên Dual-Relay Transfer
 * để hiển thị lên Protocol Inspector theo đúng Relay Profile đang chọn:
 * - `Local Dual-Relay Lab`: đọc trực tiếp khóa đo của nút lab Alpha và Beta.
 * - `Public Croc Relays`: tra cứu theo `alphaIndex` và `betaIndex` trong `relayAddresses`.
 * Giữ nguyên `null` khi chưa có phép đo thực tế — không tự cộng/trừ độ trễ giả (synthetic offset)
 * và không thay bằng giá trị ước lượng giả tạo.
 */
export function resolveStreamPairRtts(params: {
  relayProfile: RelayProfileMode;
  latencies: Record<string, number | null>;
  relayAddresses?: string[];
  alphaIndex?: number;
  betaIndex?: number;
}): { alphaRttMs: number | null; betaRttMs: number | null } {
  const { relayProfile, latencies, relayAddresses = [], alphaIndex = 0, betaIndex = 1 } = params;
  if (isLocalLabProfile(relayProfile)) {
    const a = latencies["local-alpha"] ?? latencies["local://relay-alpha"] ?? null;
    const b = latencies["local-beta"] ?? latencies["local://relay-beta"] ?? null;
    return {
      alphaRttMs: typeof a === "number" ? a : null,
      betaRttMs: typeof b === "number" ? b : null,
    };
  }
  return {
    alphaRttMs: lookupRelayRtt(latencies, relayAddresses, alphaIndex),
    betaRttMs: lookupRelayRtt(latencies, relayAddresses, betaIndex),
  };
}

export function loadRelayProfile(storage?: StorageLike | null): RelayProfileMode {
  try {
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const saved = targetStorage?.getItem(RELAY_PROFILE_KEY);
    if (
      saved === "public" ||
      saved === "local-lab" ||
      saved === "local-dual" ||
      saved === "lan-host"
    ) {
      return saved;
    }
  } catch {
    // Ignore storage read errors
  }
  return "public";
}

export function saveRelayProfile(
  mode: RelayProfileMode,
  storage?: StorageLike | null,
): void {
  try {
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    targetStorage?.setItem(RELAY_PROFILE_KEY, mode);
  } catch {
    // Ignore storage write errors
  }
}

/**
 * Trả về cấu hình endpoint của Bridge Server tương ứng với Relay Profile:
 * - `Public Croc Relays`: dùng `/ws` để tunnel tới Public Croc Relay TCP.
 * - `Local Dual-Relay Lab`: dùng `/ws-dual` cho phòng lab 2 Relay cục bộ.
 */
export function getRelayProfileEndpoints(
  profile: RelayProfileMode,
  protocol?: string,
  host?: string,
): RelayProfileEndpoints {
  const isLocalLab = isLocalLabProfile(profile);
  // Explicit protocol/host (tests, callers) win; otherwise resolve via the Bridge Server origin.
  const explicit = protocol !== undefined && host !== undefined;
  const isLanHost = profile === "lan-host";
  return {
    profile,
    standardBridgeURL: explicit ? deriveBridgeURL(protocol, host, "/ws") : bridgeWsURL("/ws"),
    enhancedDualURL: explicit ? deriveBridgeURL(protocol, host, "/ws-dual") : bridgeWsURL("/ws-dual"),
    isLocalLab,
    label: isLanHost ? "LAN Host" : isLocalLab ? "Local Lab" : "Public Relays",
    badgeText: isLanHost
      ? "LAN Host (Offline LAN)"
      : isLocalLab
        ? "Local Dual-Relay Lab (Offline/LAN)"
        : "Public Croc Relays",
  };
}

function resolveStorage(storage?: StorageLike | null): StorageLike | null {
  if (storage !== undefined) return storage;
  return typeof localStorage !== "undefined" ? localStorage : null;
}

function normalizeCustomRelay(entry: unknown): CustomRelayConfig | null {
  if (typeof entry !== "object" || entry === null) return null;
  const raw = entry as Partial<Record<keyof CustomRelayConfig, unknown>>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const host = typeof raw.host === "string" ? raw.host.trim() : "";
  const port = typeof raw.port === "string" ? raw.port.trim() : "";
  if (!id || !isValidCustomRelayHost(host) || !isValidCustomRelayPort(port)) return null;
  return {
    id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : host,
    host,
    port,
    password: typeof raw.password === "string" ? raw.password : "",
  };
}

/**
 * A Custom Relay host is a bare hostname or IP address: no scheme, path, query,
 * credentials, or whitespace, so it can travel in a share link and be compared
 * against the Bridge Server allowlist without ambiguity.
 */
export function isValidCustomRelayHost(host: string): boolean {
  return isValidRelayHostSyntax(host);
}

export function isValidCustomRelayPort(port: string): boolean {
  const trimmed = port.trim();
  return /^\d{1,5}$/.test(trimmed) && Number(trimmed) >= 1 && Number(trimmed) <= 65535;
}

/** `host:port` form of a Custom Relay, matching the Bridge Server relay address shape. */
export function customRelayAddress(relay: Pick<CustomRelayConfig, "host" | "port">): string {
  return `${relay.host.trim()}:${relay.port.trim()}`;
}

/**
 * Builds the Relay Hint for the relay a user picked in the transfer view.
 * A saved Custom Relay contributes its own password; a public relay falls back
 * to the Bridge Server's relay password. An empty selection means the public pool.
 */
export function relayHintFromSelection(params: {
  address: string;
  customRelays: CustomRelayConfig[];
  relayPassword: string;
}): RelayHint | null {
  const address = params.address.trim();
  if (!address) return null;
  const saved = params.customRelays.find((relay) => customRelayAddress(relay) === address);
  if (saved) return { host: saved.host, port: saved.port, password: saved.password };
  const lastColon = address.lastIndexOf(":");
  const host = lastColon > 0 ? address.slice(0, lastColon) : address;
  const port = lastColon > 0 ? address.slice(lastColon + 1) : "9009";
  return { host, port, password: params.relayPassword };
}

export function loadCustomRelays(storage?: StorageLike | null): CustomRelayConfig[] {
  try {
    const raw = resolveStorage(storage)?.getItem(CUSTOM_RELAYS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => normalizeCustomRelay(entry))
      .filter((entry): entry is CustomRelayConfig => entry !== null);
  } catch {
    return [];
  }
}

export function saveCustomRelays(
  relays: CustomRelayConfig[],
  storage?: StorageLike | null,
): void {
  try {
    resolveStorage(storage)?.setItem(CUSTOM_RELAYS_KEY, JSON.stringify(relays));
  } catch {
    // Ignore storage write errors
  }
}

function newCustomRelayId(): string {
  const cryptoRef = globalThis.crypto as Crypto | undefined;
  if (cryptoRef?.randomUUID) return cryptoRef.randomUUID();
  return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Adds a Custom Relay, or replaces the entry with the same `id` (edit).
 * Invalid hosts/ports are rejected and the list is returned unchanged so the
 * caller can surface a validation message instead of persisting junk.
 */
export function upsertCustomRelay(
  relays: CustomRelayConfig[],
  input: { id?: string; name: string; host: string; port: string; password: string },
): CustomRelayConfig[] {
  const host = input.host.trim();
  const port = input.port.trim();
  if (!isValidCustomRelayHost(host) || !isValidCustomRelayPort(port)) return relays;
  const relay: CustomRelayConfig = {
    id: input.id?.trim() || newCustomRelayId(),
    name: input.name.trim() || host,
    host,
    port,
    password: input.password.trim(),
  };
  const existing = relays.findIndex((entry) => entry.id === relay.id);
  if (existing < 0) return [...relays, relay];
  return relays.map((entry, index) => (index === existing ? relay : entry));
}

export function deleteCustomRelay(relays: CustomRelayConfig[], id: string): CustomRelayConfig[] {
  return relays.filter((relay) => relay.id !== id);
}

/**
 * Đo RTT đơn lẻ tới một Relay Node (cục bộ, công cộng đã allowlist, hoặc Custom Relay).
 *
 * Custom Relay không bao giờ gửi host thô lên Bridge Server: host được ánh xạ về chỉ số
 * trong danh sách relay đã allowlist phía máy chủ (`relayAddresses`) rồi mới đo qua
 * `/api/relays/ping?target=public&index=<idx>&port=<port>`. Nếu chưa có trong allowlist,
 * trả lỗi hướng dẫn quản trị viên bật `CROC_PRIVATE_RELAY_HOSTS`/`CROC_RELAY_HOSTS`.
 */
export async function pingRelayNode(
  node: RelayNodeEntry,
  options?: { relayAddresses?: string[]; locale?: "vi" | "en" },
): Promise<{
  ok: boolean;
  rttMs: number | null;
  error?: string;
}> {
  if (node.kind === "local-alpha" || node.kind === "local-beta") {
    const target = node.kind === "local-alpha" ? "alpha" : "beta";
    const started = performance.now();
    const res = await fetch(bridgeHttpURL(`/api/relays/ping?target=${target}`), { cache: "no-store" });
    if (!res.ok) return { ok: false, rttMs: null, error: `HTTP ${res.status}` };
    const data = (await res.json()) as { ok: boolean; rttMs: number | null };
    const totalRtt = Math.round((performance.now() - started) * 10) / 10;
    return { ok: data.ok, rttMs: data.ok ? Math.min(totalRtt, data.rttMs ?? totalRtt) : null };
  }

  if (node.kind === "custom") {
    if (hasNativeDirectTcp()) {
      if (!isNativeRelayTargetAllowed(node.address, node.port)) {
        return {
          ok: false,
          rttMs: null,
          error: relayHintRejectionMessage(options?.locale ?? "vi", node.address, {
            reason: "not-saved",
          }),
        };
      }
      try {
        return { ok: true, rttMs: await probeNativeRelay(node.address) };
      } catch (error) {
        return {
          ok: false,
          rttMs: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const resolved = resolveCustomRelayIndex({
      relay: { host: node.host, port: node.port },
      relayAddresses: options?.relayAddresses ?? [],
    });
    if (!resolved.ok) {
      return {
        ok: false,
        rttMs: null,
        error: relayHintRejectionMessage(options?.locale ?? "vi", node.address, {
          reason: resolved.reason,
          ...(resolved.reason === "port-mismatch"
            ? { configuredPorts: resolved.configuredPorts }
            : {}),
        } as RelayHintRejection),
      };
    }
    const res = await fetch(
      bridgeHttpURL(
        `/api/relays/ping?target=public&index=${resolved.index}&port=${encodeURIComponent(node.port)}`,
      ),
      { cache: "no-store" },
    );
    const data = (await res.json()) as { ok: boolean; rttMs: number | null; error?: string };
    return {
      ok: Boolean(data.ok),
      rttMs: data.rttMs,
      error: data.error ?? (res.ok ? undefined : `HTTP ${res.status}`),
    };
  }

  if (node.kind === "public" && typeof node.publicIndex === "number") {
    if (hasNativeDirectTcp()) {
      try {
        return { ok: true, rttMs: await probeNativeRelay(node.address) };
      } catch (error) {
        return {
          ok: false,
          rttMs: null,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }
    const res = await fetch(bridgeHttpURL(`/api/relays/ping?target=public&index=${node.publicIndex}`), {
      cache: "no-store",
    });
    const data = (await res.json()) as { ok: boolean; rttMs: number | null; error?: string };
    return { ok: Boolean(data.ok), rttMs: data.rttMs, error: data.error };
  }

  return {
    ok: false,
    rttMs: null,
    error: customRelayNotAllowedMessage(options?.locale ?? "vi", node.address),
  };
}

export type CustomRelayResolution =
  | { ok: true; index: number; address: string }
  | { ok: false; reason: "not-allowlisted" }
  | { ok: false; reason: "port-mismatch"; configuredPorts: string[] };

/**
 * Ánh xạ một Custom Relay (`host:port`) về chỉ số trong danh sách relay mà Bridge Server
 * thực sự cho phép. Đây là ranh giới SSRF: client chỉ được chọn trong danh sách máy chủ,
 * không bao giờ gửi host tùy ý lên server. Một host khớp nhưng khác cổng vẫn bị từ chối:
 * cổng client gửi lên không được thay thế cổng quản trị viên đã cấu hình.
 */
export function resolveCustomRelayIndex(params: {
  relay: { host: string; port: string };
  relayAddresses: string[];
}): CustomRelayResolution {
  const host = normalizeRelayHost(params.relay.host);
  const port = params.relay.port.trim();
  const configuredPorts: string[] = [];
  for (let index = 0; index < params.relayAddresses.length; index += 1) {
    const address = params.relayAddresses[index];
    const addressHost = normalizeRelayHost(extractRelayHost(address));
    if (addressHost !== host) continue;
    const addressPort = address.slice(address.lastIndexOf(":") + 1);
    if (addressPort === port) return { ok: true, index, address };
    if (!configuredPorts.includes(addressPort)) configuredPorts.push(addressPort);
  }
  if (configuredPorts.length > 0) {
    return { ok: false, reason: "port-mismatch", configuredPorts };
  }
  return { ok: false, reason: "not-allowlisted" };
}

/** Thông điệp rõ ràng khi Custom Relay chưa được Bridge Server cho phép. */
export function customRelayNotAllowedMessage(locale: "vi" | "en", address: string): string {
  if (locale === "en") {
    return `Relay ${address} is not allowed by the Bridge Server. The operator must add its host to CROC_PRIVATE_RELAY_HOSTS (for LAN/private hosts) or CROC_RELAY_HOSTS, then restart the server.`;
  }
  return `Relay ${address} chưa nằm trong danh sách Bridge Server cho phép. Quản trị viên cần thêm host vào CROC_PRIVATE_RELAY_HOSTS (với host LAN/nội bộ) hoặc CROC_RELAY_HOSTS rồi khởi động lại máy chủ.`;
}

/** Why a Relay Hint cannot be used by the session that received it. */
export type RelayHintRejection =
  | { reason: "not-allowlisted" }
  | { reason: "not-saved" }
  | { reason: "port-mismatch"; configuredPorts: string[] };

/** Actionable warning shown when a Relay Hint is rejected. */
export function relayHintRejectionMessage(
  locale: "vi" | "en",
  address: string,
  rejection: RelayHintRejection,
): string {
  if (rejection.reason === "not-saved") {
    if (locale === "en") {
      return `Relay ${address} is not saved on this device. Add it in the Relays tab first, then retry this transfer.`;
    }
    return `Relay ${address} chưa được lưu trên thiết bị này. Hãy thêm relay trong tab Relay rồi thử lại phiên truyền.`;
  }
  if (rejection.reason === "port-mismatch") {
    const ports = rejection.configuredPorts.join(", ");
    if (locale === "en") {
      return `Relay ${address} is not allowed: the Bridge Server allows this host only on port ${ports}. Select that port, or ask the operator to allow this one.`;
    }
    return `Relay ${address} không được phép: Bridge Server chỉ cho phép host này ở cổng ${ports}. Hãy chọn cổng đó hoặc đề nghị quản trị viên mở cổng này.`;
  }
  return customRelayNotAllowedMessage(locale, address);
}

export interface RelaySelectionResult {
  /** Relay Node list the session dials (collapsed to the hinted relay when one is selected). */
  relayAddresses: string[];
  relayPassword: string;
  relayHintApplied: boolean;
  /** Bridge Server allowlist index for each entry in `relayAddresses`. */
  relayIndexes: number[];
  relayHintIndex: number | null;
  /** False when the hinted relay cannot be dialled by this session's transport. */
  relayHintAllowed: boolean;
  /** Why the hint was rejected; present only when `relayHintAllowed` is false. */
  relayHintRejection?: RelayHintRejection;
}

/**
 * Resolves the Relay Node set a Transfer Session actually uses.
 * - No Relay Hint: the Bridge Server's public pool is returned untouched, so
 *   the codephrase hash still spreads sessions across every public relay.
 * - Relay Hint present: the session targets only the hinted relay (and its
 *   password), and `relayIndexes` maps it back to the Bridge Server allowlist
 *   index so `/ws?relay=<idx>&port=<port>` dials the right TCP host.
 * - A hinted relay outside the server allowlist is reported (`relayHintAllowed: false`)
 *   instead of silently dialling whatever sits at index 0.
 * - `directTcp` (Android native TCP) dials the hinted address itself, but only
 *   when the native allowlist already contains it (the public pool, or a Custom
 *   Relay the user saved on this device); otherwise the hint is rejected.
 */
export function resolveRelaySelection(params: {
  relayHint?: RelayHint | null;
  relayAddresses: string[];
  relayPassword: string;
  directTcp?: boolean;
}): RelaySelectionResult {
  const { relayHint, relayAddresses, relayPassword, directTcp = false } = params;
  if (!relayHint || !relayHint.host || !relayHint.port) {
    return {
      relayAddresses,
      relayPassword,
      relayHintApplied: false,
      relayIndexes: relayAddresses.map((_, index) => index),
      relayHintIndex: null,
      relayHintAllowed: true,
    };
  }
  const hintedPassword = relayHint.password.trim() ? relayHint.password : relayPassword;
  const address = customRelayAddress(relayHint);
  if (directTcp) {
    const allowed = isNativeRelayTargetAllowed(address, relayHint.port);
    return {
      relayAddresses: [address],
      relayPassword: hintedPassword,
      relayHintApplied: true,
      relayIndexes: [],
      relayHintIndex: null,
      relayHintAllowed: allowed,
      ...(allowed ? {} : { relayHintRejection: { reason: "not-saved" as const } }),
    };
  }
  const resolved = resolveCustomRelayIndex({ relay: relayHint, relayAddresses });
  return {
    relayAddresses: [address],
    relayPassword: hintedPassword,
    relayHintApplied: true,
    relayIndexes: resolved.ok ? [resolved.index] : [],
    relayHintIndex: resolved.ok ? resolved.index : null,
    relayHintAllowed: resolved.ok,
    ...(resolved.ok
      ? {}
      : {
          relayHintRejection: {
            reason: resolved.reason,
            ...(resolved.reason === "port-mismatch"
              ? { configuredPorts: resolved.configuredPorts }
              : {}),
          } as RelayHintRejection,
        }),
  };
}


export function rankRelaysByLatency(nodes: RelayNodeEntry[]): RelayNodeEntry[] {
  return [...nodes].sort((a, b) => {
    const aOnline = a.status === "online" && a.rttMs !== null;
    const bOnline = b.status === "online" && b.rttMs !== null;
    if (aOnline && !bOnline) return -1;
    if (!aOnline && bOnline) return 1;
    if (aOnline && bOnline) return (a.rttMs ?? Infinity) - (b.rttMs ?? Infinity);
    return a.name.localeCompare(b.name);
  });
}
