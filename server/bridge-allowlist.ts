/**
 * Security & Allowlist Gateway for the CrocFlow WebSocket Bridge Server.
 *
 * ## Threat Model & Rationale:
 * Browsers cannot open raw TCP sockets to port 9009 (Croc Relay protocol).
 * Therefore, CrocFlow runs a local Bridge Server that pipes WebSocket frames
 * to remote TCP sockets.
 *
 * If a bridge blindly connects to arbitrary hostnames supplied by clients,
 * it becomes a proxy for Server-Side Request Forgery (SSRF) attacks, enabling
 * attackers to scan internal corporate intranets, access loopback daemons,
 * or steal credentials from AWS/GCP/Azure instance metadata endpoints (169.254.169.254).
 *
 * This module enforces strict zero-trust allowlisting:
 * 1. Resolves targets via server-configured integer indices (`relay=0..3`), never raw client hostnames.
 * 2. Restricts ports strictly to known Croc relay ports (9009-9017).
 * 3. Enforces RFC 1918 and cloud metadata blocklists.
 */

// =============================================================================
// server/bridge-allowlist.ts — Cổng bảo mật allowlist cho Bridge WebSocket
// =============================================================================
// Vai trò: biến cấu hình môi trường thành danh sách relay/cổng được phép, và
// xác thực mọi yêu cầu tunnel từ client. Client không bao giờ được tự chỉ định
// hostname thô; chỉ được chọn chỉ số relay (0..N) trong allowlist của server.
// Luồng dữ liệu:
//   process.env (CROC_RELAY_HOSTS, CROC_ALLOWED_PORTS, CROC_RELAY_PASSWORD)
//     -> parseBridgeConfig() -> BridgeConfig
//     -> resolveAllowedTarget(config, relayParam, portParam) -> host/port hợp lệ
// =============================================================================

/** Cấu hình allowlist của Bridge Server sau khi đã được kiểm duyệt. */
export interface BridgeConfig {
  /** List of approved public or trusted relay hostnames */
  /** Danh sách hostname relay công cộng/đáng tin cậy đã được lọc và chống trùng. */
  relayHosts: string[];
  /** Approved TCP ports for relay traffic (default: 9009-9017) */
  /** Các cổng TCP hợp lệ cho lưu lượng relay (mặc định 9009-9017). */
  allowedPorts: string[];
  /** Public relay room authorization password */
  /** Mật khẩu ủy quyền phòng của relay công cộng (mật khẩu giao thức công khai). */
  relayPassword: string;
}

/** Official public Croc relays maintained by the upstream Croc project */
/** Bốn relay công cộng chính thức của dự án Croc, dùng làm allowlist mặc định. */
export const DEFAULT_PUBLIC_RELAY_HOSTS = [
  "1.getcroc.com",
  "2.getcroc.com",
  "3.getcroc.com",
  "4.getcroc.com",
];

/** Standard port range allocated for Croc multiplexed communication */
/** Dải cổng chuẩn (9009-9017) dành cho giao tiếp đa kênh (multiplex) của Croc. */
export const DEFAULT_ALLOWED_PORTS = [
  "9009",
  "9010",
  "9011",
  "9012",
  "9013",
  "9014",
  "9015",
  "9016",
  "9017",
];

/** Official public Croc relay pool default passphrase (public protocol constant) */
/** Mật khẩu mặc định của pool relay công cộng Croc (hằng số giao thức công khai). */
export const PUBLIC_CROC_DEFAULT_PASS = "pass123";

/**
 * Checks whether an IP address or hostname represents a private, local,
 * or cloud metadata endpoint that must never be proxied to prevent SSRF.
 *
 * Blocked subnets include:
 * - Loopback: 127.0.0.0/8, ::1, localhost
 * - RFC 1918 Private Subnets: 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16
 * - Link-Local / Cloud Metadata: 169.254.0.0/16 (AWS/GCP/Azure instance credentials)
 * - Carrier-Grade NAT (CGNAT): 100.64.0.0/10
 * - IPv6 Unique Local & Link-Local: fc00::/7, fe80::/10
 *
 * Hàm phòng thủ SSRF xuyên suốt: trả `true` nếu host là nội bộ/loopback/metadata.
 * Được gọi cả khi nạp cấu hình lẫn khi resolve từng yêu cầu (phòng thủ nhiều lớp).
 */
export function isPrivateOrLoopbackHost(rawHost: string): boolean {
  // Bước 1: chuẩn hóa — cắt khoảng trắng, hạ chữ thường, bỏ dấu ngoặc [] của IPv6.
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  // Host rỗng coi như không an toàn.
  if (!host) return true;
  // Bước 2: chặn nhanh các tên đặc biệt (loopback, wildcard, tên nội bộ .local/.internal).
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  // Bước 3: nếu là IPv4 dạng số chấm, kiểm tra từng dải mạng bị cấm.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    // Loopback (127.x.x.x), Current Network (0.x.x.x), Private Class A (10.x.x.x)
    if (a === 127 || a === 10 || a === 0) return true;
    // Link-local / Cloud Metadata endpoint (169.254.x.x)
    if (a === 169 && b === 254) return true;
    // Private Class B (172.16.x.x - 172.31.x.x)
    if (a === 172 && b >= 16 && b <= 31) return true;
    // Private Class C (192.168.x.x)
    if (a === 192 && b === 168) return true;
    // Carrier-Grade NAT (100.64.x.x - 100.127.x.x)
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  // Bước 4: chặn IPv6 Unique Local (fc00::/7: fc.., fd..) và Link-Local (fe80::/10).
  if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) {
    return true;
  }
  // Còn lại: coi là host công cộng công khai.
  return false;
}

/**
 * Validates and normalizes a candidate relay host string.
 * Rejects URI schemes, slashes, query strings, and non-alphanumeric characters.
 *
 * Bước làm sạch từng host thô (từ biến môi trường) trước khi đưa vào allowlist:
 * - Từ chối chuỗi rỗng, có scheme `://`, hoặc chứa `/ ? #` và khoảng trắng.
 * - Nếu có `:port` (không phải IPv6 trong ngoặc []) thì bỏ phần cổng.
 * - Chỉ chấp nhận ký tự [a-zA-Z0-9.-] để tránh chèn ký tự đặc biệt.
 * Trả về hostname sạch hoặc `null` nếu không hợp lệ.
 */
export function sanitizeRelayHost(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("://") || /[/?#\s]/.test(trimmed)) {
    return null;
  }
  // Strip optional :port suffix for IPv4/domain
  // Tách bỏ hậu tố :port với IPv4/domain; giữ nguyên IPv6 dạng [::1] rồi bỏ ngoặc.
  const hostOnly = trimmed.includes(":") && !trimmed.startsWith("[")
    ? trimmed.split(":")[0]
    : trimmed.replace(/^\[|\]$/g, "");
  if (!hostOnly || !/^[a-zA-Z0-9.-]+$/.test(hostOnly)) {
    return null;
  }
  return hostOnly;
}

/**
 * Parses environment variables into a validated BridgeConfig.
 * Strips any invalid or private hostnames from `CROC_RELAY_HOSTS`.
 *
 * Thứ tự ưu tiên: biến môi trường -> nếu rỗng/sau khi lọc hết thì dùng mặc định.
 * Đầu vào : env (mặc định process.env) với các khóa:
 *   - CROC_RELAY_HOSTS     : danh sách host cách nhau bằng dấu phẩy
 *   - CROC_ALLOWED_PORTS   : danh sách cổng cách nhau bằng dấu phẩy
 *   - CROC_RELAY_PASSWORD  : mật khẩu relay công cộng
 * Đầu ra  : BridgeConfig đã chuẩn hóa, không trùng lặp, an toàn SSRF.
 */
export function parseBridgeConfig(
  env: Record<string, string | undefined> = process.env,
): BridgeConfig {
  // Bước 1: tách host, làm sạch từng host, loại host riêng tư/loopback.
  const rawHosts = (env.CROC_RELAY_HOSTS || "")
    .split(",")
    .map((h) => sanitizeRelayHost(h))
    .filter((h): h is string => Boolean(h) && !isPrivateOrLoopbackHost(h!));

  // Bước 2: khử trùng lặp; nếu không còn host nào thì quay về danh sách mặc định.
  const relayHosts = rawHosts.length > 0 ? Array.from(new Set(rawHosts)) : [...DEFAULT_PUBLIC_RELAY_HOSTS];

  // Bước 3: tách cổng, chỉ giữ cổng số 1..65535 hợp lệ, khử trùng lặp, fallback mặc định.
  const rawPorts = (env.CROC_ALLOWED_PORTS || "")
    .split(",")
    .map((p) => p.trim())
    .filter((p) => /^\d{1,5}$/.test(p) && Number(p) >= 1 && Number(p) <= 65535);

  const allowedPorts = rawPorts.length > 0 ? Array.from(new Set(rawPorts)) : [...DEFAULT_ALLOWED_PORTS];

  // Bước 4: mật khẩu relay; rỗng thì dùng hằng số công khai "pass123".
  const relayPassword = (env.CROC_RELAY_PASSWORD || "").trim() || PUBLIC_CROC_DEFAULT_PASS;

  return { relayHosts, allowedPorts, relayPassword };
}

/**
 * Kết quả phân giải mục tiêu tunnel:
 * - ok=true : host/port an toàn để mở kết nối TCP, kèm chỉ số relay.
 * - ok=false: mã HTTP cần trả (400 tham số sai, 403 bị cấm) và thông điệp lỗi.
 */
export type BridgeTargetResult =
  | { ok: true; host: string; port: number; relayIndex: number }
  | { ok: false; statusCode: 400 | 403; error: string };

/**
 * Resolves a client query (`?relay=0&port=9009`) against the server's allowlist.
 * Ensures the client cannot specify arbitrary hosts or ports outside the allowlist.
 *
 * Luồng kiểm tra (3 lớp):
 *   1. Tham số relay phải là số nguyên không âm và nằm trong phạm vi relayHosts.
 *   2. Cổng phải có mặt đúng trong allowedPorts (so sánh chuỗi).
 *   3. Host đã chọn phải không thuộc dải riêng tư/loopback (kiểm tra lại phòng thủ).
 */
export function resolveAllowedTarget(
  config: BridgeConfig,
  relayIndexParam: string | null | undefined,
  portParam: string | null | undefined,
): BridgeTargetResult {
  // Bước 1: xác thực chỉ số relay (mặc định "0" nếu không truyền).
  const relayIdxStr = (relayIndexParam ?? "0").trim();
  if (!/^\d+$/.test(relayIdxStr)) {
    return { ok: false, statusCode: 400, error: "Tham số relay phải là số nguyên dương" };
  }
  const idx = Number.parseInt(relayIdxStr, 10);
  if (idx < 0 || idx >= config.relayHosts.length) {
    return {
      ok: false,
      statusCode: 403,
      error: `Chỉ số relay ngoài danh sách cho phép (0..${config.relayHosts.length - 1})`,
    };
  }

  // Bước 2: xác thực cổng phải nằm đúng trong danh sách cổng Croc cho phép.
  const portStr = (portParam ?? "9009").trim();
  if (!config.allowedPorts.includes(portStr)) {
    return {
      ok: false,
      statusCode: 403,
      error: `Cổng ${portStr} không nằm trong danh sách cổng Croc cho phép`,
    };
  }

  // Bước 3: lấy host từ allowlist và kiểm tra lại lần nữa chống SSRF.
  const host = config.relayHosts[idx];
  if (isPrivateOrLoopbackHost(host)) {
    return {
      ok: false,
      statusCode: 403,
      error: "Địa chỉ relay thuộc dải mạng riêng tư/loopback không được phép làm bridge",
    };
  }

  // Hợp lệ: trả host/port đã kiểm duyệt cùng chỉ số relay ban đầu.
  return { ok: true, host, port: Number.parseInt(portStr, 10), relayIndex: idx };
}
