// =============================================================================
// src/lib/relay-manager.ts — Quản lý Relay Profile, đo RTT và xếp hạng relay
// =============================================================================
// Module này phía client):
//   - Định nghĩa 3 chế độ hồ sơ relay: "public" (Public Croc Relays),
//     "local-lab"/"local-dual" (Local Dual-Relay Lab chạy trong Bridge Server).
//   - Lưu/đọc cấu hình (profile, custom relays, latency) trong localStorage.
//   - Đo RTT thật tới từng relay qua /api/relays/ping (web) hoặc TCP native (APK).
//   - Chọn relay nhanh nhất, xếp hạng node, và sinh URL WebSocket theo profile.
// Nguyên tắc: KHÔNG bịa số đo RTT — chưa đo được thì giữ null.
// =============================================================================

import { bridgeHttpURL, bridgeWsURL, deriveBridgeURL } from "./bridge-origin";
import { hasNativeDirectTcp, probeNativeRelay } from "../protocol/croc/native-tcp";

/** Chế độ hồ sơ relay: công cộng hoặc lab cục bộ (lab/dual là bí danh cùng nhóm). */
export type RelayProfileMode = "public" | "local-lab" | "local-dual";

/** True nếu profile thuộc nhóm Local Lab (local-lab hoặc local-dual). */
export function isLocalLabProfile(profile?: RelayProfileMode | null): boolean {
  return profile === "local-lab" || profile === "local-dual";
}

/** Một nút relay hiển thị trên UI kèm trạng thái đo RTT hiện tại. */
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

/** Cấu hình relay tùy chỉnh do người dùng lưu trên thiết bị. */
export interface CustomRelayConfig {
  id: string;
  name: string;
  host: string;
  port: string;
  password: string;
}

/** Giao diện Storage tối thiểu để test inject bộ nhớ giả. */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Endpoint WebSocket tương ứng với một Relay Profile. */
export interface RelayProfileEndpoints {
  profile: RelayProfileMode;
  standardBridgeURL: string;
  enhancedDualURL: string;
  isLocalLab: boolean;
  label: string;
  badgeText: string;
}

/** Các khóa localStorage cho custom relays, profile và bảng latency. */
export const CUSTOM_RELAYS_KEY = "crocflow-custom-relays-v1";
export const RELAY_PROFILE_KEY = "crocflow-relay-profile-v1";
export const RELAY_LATENCIES_KEY = "crocflow-relay-latencies-v1";

/** Đọc bảng RTT đã lưu (Record khóa -> ms hoặc null); lỗi/không có -> {} */
export function loadRelayLatencies(
  storage?: StorageLike | null,
): Record<string, number | null> {
  try {
    // Xác định storage: dùng tham số truyền vào, nếu không có thì localStorage (nếu tồn tại).
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const raw = targetStorage?.getItem(RELAY_LATENCIES_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    // Chỉ nhận object không null; dữ liệu méo coi như rỗng.
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

/** Lưu bảng RTT vào storage (JSON); bỏ qua lỗi ghi. */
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
 *
 * Đầu vào : relayAddresses — danh sách "host:port".
 * Đầu ra  : Record lưu RTT theo nhiều khóa (địa chỉ đầy đủ, host, chỉ số dạng chuỗi)
 *           để UI tra cứu ở bất kỳ định dạng nào. Lưu vào localStorage trước khi trả.
 * Hai nhánh:
 *   - Native direct TCP (APK): đo song song bằng probeNativeRelay, lỗi -> null.
 *   - Web/desktop: gọi song song /api/relays/ping?target=public&index=<idx>.
 */
export async function probePublicRelays(
  relayAddresses: string[],
): Promise<Record<string, number | null>> {
  const latencies: Record<string, number | null> = {};
  // Nhánh 1: APK Android có cầu TCP native — đo trực tiếp, không qua Bridge Server.
  if (hasNativeDirectTcp()) {
    await Promise.all(relayAddresses.map(async (address, index) => {
      try {
        const rttMs = await probeNativeRelay(address);
        // Lưu cùng giá trị dưới 3 khóa để tương thích cách tra cứu khác nhau.
        latencies[address] = rttMs;
        latencies[extractRelayHost(address)] = rttMs;
        latencies[String(index)] = rttMs;
      } catch {
        // Đo thất bại -> ghi null (không giả số).
        latencies[address] = null;
      }
    }));
    saveRelayLatencies(latencies);
    return latencies;
  }
  // Nhánh 2: gọi song song endpoint ping của Bridge Server cho từng relay.
  await Promise.all(
    relayAddresses.map(async (addr, idx) => {
      try {
        const res = await fetch(bridgeHttpURL(`/api/relays/ping?target=public&index=${idx}`), {
          cache: "no-store",
        });
        if (res.ok) {
          const data = (await res.json()) as { ok: boolean; rttMs: number | null; host?: string };
          // Chỉ ghi nhận khi server báo ok và trả RTT là số.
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
  // Bước 1: lấy địa chỉ đầy đủ và host tương ứng với vị trí idx.
  const addr = relayAddresses[idx];
  const host = addr ? extractRelayHost(addr) : undefined;
  // Bước 2: thử lần lượt các khóa từ cụ thể tới tổng quát (?? dừng ở giá trị khác null/undefined).
  const rtt =
    (addr ? latencies[addr] : undefined) ??
    (host ? latencies[host] : undefined) ??
    latencies[String(idx)] ??
    latencies[`public-${idx}`];
  // Bước 3: chỉ chấp nhận số hữu hạn không âm; còn lại trả null.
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
  // Không có dữ liệu đầu vào -> không có relay nhanh nhất.
  if (!relayAddresses || relayAddresses.length === 0 || !latencies) {
    return null;
  }

  let fastest: { index: number; host: string; rttMs: number } | null = null;

  // Duyệt từng relay, tra RTT; nếu có số đo và nhỏ hơn kỷ lục hiện tại thì cập nhật.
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
  // Nhánh Local Lab: tra khóa đặc thù của nút lab alpha/beta (hỗ trợ 2 dạng tên khóa).
  if (isLocalLabProfile(relayProfile)) {
    const a = latencies["local-alpha"] ?? latencies["local://relay-alpha"] ?? null;
    const b = latencies["local-beta"] ?? latencies["local://relay-beta"] ?? null;
    return {
      alphaRttMs: typeof a === "number" ? a : null,
      betaRttMs: typeof b === "number" ? b : null,
    };
  }
  // Nhánh Public: dùng chỉ số alpha/beta trong danh sách relayAddresses.
  return {
    alphaRttMs: lookupRelayRtt(latencies, relayAddresses, alphaIndex),
    betaRttMs: lookupRelayRtt(latencies, relayAddresses, betaIndex),
  };
}

/** Đọc Relay Profile đã lưu; giá trị lạ/không có/lỗi -> mặc định "public". */
export function loadRelayProfile(storage?: StorageLike | null): RelayProfileMode {
  try {
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof localStorage !== "undefined"
          ? localStorage
          : null;
    const saved = targetStorage?.getItem(RELAY_PROFILE_KEY);
    // Chỉ chấp nhận đúng 3 giá trị hợp lệ của union type.
    if (saved === "public" || saved === "local-lab" || saved === "local-dual") return saved;
  } catch {
    // Ignore storage read errors
  }
  return "public";
}

/** Lưu Relay Profile vào storage; bỏ qua lỗi ghi. */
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
  const isLocalLab = profile === "local-lab" || profile === "local-dual";
  // Explicit protocol/host (tests, callers) win; otherwise resolve via the Bridge Server origin.
  // Nếu caller truyền tường minh protocol+host (test) thì dùng deriveBridgeURL;
  // ngược lại resolve theo origin Bridge Server hiện hành qua bridgeWsURL.
  const explicit = protocol !== undefined && host !== undefined;
  return {
    profile,
    standardBridgeURL: explicit ? deriveBridgeURL(protocol, host, "/ws") : bridgeWsURL("/ws"),
    enhancedDualURL: explicit ? deriveBridgeURL(protocol, host, "/ws-dual") : bridgeWsURL("/ws-dual"),
    isLocalLab,
    label: isLocalLab ? "Local Lab" : "Public Relays",
    badgeText: isLocalLab
      ? "Local Dual-Relay Lab (Offline/LAN)"
      : "Public Croc Relays",
  };
}

/** Đọc danh sách relay tùy chỉnh từ localStorage; lỗi/không có -> mảng rỗng. */
export function loadCustomRelays(): CustomRelayConfig[] {
  try {
    const raw = localStorage.getItem(CUSTOM_RELAYS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as CustomRelayConfig[];
    // Chỉ nhận nếu JSON là mảng; dữ liệu khác coi như rỗng.
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Lưu danh sách relay tùy chỉnh vào localStorage; bỏ qua lỗi ghi. */
export function saveCustomRelays(relays: CustomRelayConfig[]): void {
  try {
    localStorage.setItem(CUSTOM_RELAYS_KEY, JSON.stringify(relays));
  } catch {
    // Ignore storage write errors
  }
}

/**
 * Đo RTT đơn lẻ tới một Relay Node (cục bộ hoặc công cộng đã allowlist).
 * Custom relay không thể probe trực tiếp qua Bridge Server công cộng để bảo vệ chống SSRF.
 *
 * Ba nhánh:
 *   - local-alpha/local-beta: gọi /api/relays/ping?target=alpha|beta, kẹp RTT đo tại client
 *     với RTT server báo để tránh giá trị ảo lớn hơn thực tế.
 *   - public: APK dùng probeNativeRelay (TCP native), web gọi /api/relays/ping?target=public&index.
 *   - custom/khác: luôn trả lỗi kèm hướng dẫn thêm vào CROC_RELAY_HOSTS (chống SSRF).
 */
export async function pingRelayNode(node: RelayNodeEntry): Promise<{
  ok: boolean;
  rttMs: number | null;
  error?: string;
}> {
  // Nhánh 1: relay lab cục bộ (alpha/beta) qua HTTP API của Bridge Server.
  if (node.kind === "local-alpha" || node.kind === "local-beta") {
    const target = node.kind === "local-alpha" ? "alpha" : "beta";
    const started = performance.now();
    const res = await fetch(bridgeHttpURL(`/api/relays/ping?target=${target}`), { cache: "no-store" });
    if (!res.ok) return { ok: false, rttMs: null, error: `HTTP ${res.status}` };
    const data = (await res.json()) as { ok: boolean; rttMs: number | null };
    // Tổng RTT khứ hồi HTTP đo tại client, làm tròn 0.1ms; lấy min với số server báo.
    const totalRtt = Math.round((performance.now() - started) * 10) / 10;
    return { ok: data.ok, rttMs: data.ok ? Math.min(totalRtt, data.rttMs ?? totalRtt) : null };
  }

  // Nhánh 2: relay công cộng theo chỉ số allowlist (publicIndex).
  if (node.kind === "public" && typeof node.publicIndex === "number") {
    // 2a: APK Android — đo TCP trực tiếp bằng native bridge.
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
    // 2b: web/desktop — nhờ Bridge Server đo TCP tới relay đã allowlist.
    const res = await fetch(bridgeHttpURL(`/api/relays/ping?target=public&index=${node.publicIndex}`), {
      cache: "no-store",
    });
    const data = (await res.json()) as { ok: boolean; rttMs: number | null; error?: string };
    return { ok: Boolean(data.ok), rttMs: data.rttMs, error: data.error };
  }

  // Custom relays cannot be probed directly through the allowlisted public bridge (SSRF protection)
  // Nhánh 3: relay tùy chỉnh không được probe vì lý do an toàn SSRF.
  return {
    ok: false,
    rttMs: null,
    error: "Relay tùy chỉnh cần thêm vào CROC_RELAY_HOSTS của Bridge Server để đo TCP trực tiếp",
  };
}

/**
 * Sắp xếp danh sách relay để hiển thị:
 * 1. Node online có RTT thật xếp trước, theo RTT tăng dần.
 * 2. Node còn lại xếp sau, theo tên (localeCompare).
 * Không sửa mảng gốc (tạo bản sao trước khi sort).
 */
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
