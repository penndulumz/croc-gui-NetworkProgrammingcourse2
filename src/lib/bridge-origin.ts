/**
 * Bridge Server origin resolution.
 *
 * A per-device origin override wins. Android/static builds can also bake in a
 * public Bridge Server origin with VITE_CROCFLOW_BRIDGE_ORIGIN. Otherwise web
 * builds keep using their own origin, and a native shell without either origin
 * has no Bridge Server configured.
 */
// =============================================================================
// src/lib/bridge-origin.ts — Phân giải origin của Bridge Server phía client
// =============================================================================
// Thứ tự ưu tiên khi chọn origin của Bridge Server:
//   1. Origin người dùng đã lưu riêng trên thiết bị (localStorage).
//   2. Origin mặc định nhúng lúc build (VITE_CROCFLOW_BRIDGE_ORIGIN).
//   3. Nếu là trang web thường: chính origin của trang (same-origin).
//   4. Nếu là native shell (Capacitor) mà không có (1)/(2): null — chưa cấu hình.
// Nhờ vậy cùng một codebase chạy được cho web, desktop, và APK Android; APK có
// thể trỏ tới Bridge Server chạy trên máy tính trong cùng mạng LAN.
// =============================================================================

/** Khóa localStorage lưu origin Bridge Server do người dùng chỉ định. */
export const BRIDGE_ORIGIN_KEY = "crocflow-bridge-origin-v1";

/** Giao diện tối thiểu của Storage (giúp test inject bộ nhớ giả). */
export interface BridgeOriginStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Thông tin location tối thiểu cần thiết (tránh phụ thuộc DOM thật khi test). */
export interface BridgeLocation {
  protocol: string;
  host: string;
  origin?: string;
}

/** Môi trường inject để test/resolve origin mà không phụ thuộc global thật. */
export interface BridgeOriginEnv {
  storage?: BridgeOriginStorage | null;
  location?: BridgeLocation | null;
  native?: boolean;
  defaultOrigin?: string | null;
}

/** Hình dạng tối thiểu của global `window.Capacitor` do native bridge chèn. */
interface CapacitorLike {
  isNativePlatform?: () => boolean;
}

/** Các protocol đặc trưng của WebView đóng gói (Capacitor/Ionic/file) — không phải web server. */
const NATIVE_SHELL_PROTOCOLS = new Set(["capacitor:", "ionic:", "file:"]);

/**
 * Derives the WebSocket bridge URL given a protocol, host, and optional path.
 * Normalizes http(s): and ws(s): schemes and ensures a clean URL.
 *
 * Đầu vào : protocol (http:/https:/ws:/wss:), host ("host:port"), path (mặc định "/ws").
 * Đầu ra  : URL ws:// hoặc wss:// hoàn chỉnh.
 * Lưu ý   : https/wss -> wss; còn lại -> ws; đảm bảo path bắt đầu bằng "/" và
 *           bỏ dấu "/" thừa cuối host.
 */
export function deriveBridgeURL(protocol: string, host: string, path = "/ws"): string {
  // Bước 1: xác định có dùng TLS hay không dựa trên protocol trang nguồn.
  const isSecure =
    protocol.startsWith("https") || protocol.startsWith("wss") || protocol === "wss:";
  const wsProto = isSecure ? "wss:" : "ws:";
  // Bước 2: chuẩn hóa path và host (bỏ slash cuối host).
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const cleanHost = host.replace(/\/+$/, "");
  // Bước 3: ghép URL WebSocket hoàn chỉnh.
  return `${wsProto}//${cleanHost}${cleanPath}`;
}

/**
 * Normalizes user input such as `192.168.1.10:3000`, `http://pc.local:3000/`
 * or `https://crocflow.example.com/some/path` into a bare `scheme://host[:port]`
 * origin. Only http: and https: are accepted. Returns null for invalid input.
 *
 * Chức năng: chuẩn hóa địa chỉ Bridge Server người dùng nhập về origin thuần
 * (`scheme://host[:port]`), bỏ path/query/hash. Chỉ nhận http/https, từ chối
 * thông tin đăng nhập (username/password) để tránh URL lạ.
 */
export function normalizeBridgeOrigin(input: string | null | undefined): string | null {
  // Bước 1: cắt khoảng trắng; rỗng -> null.
  const raw = (input ?? "").trim();
  if (!raw) return null;
  // Bước 2: nếu thiếu scheme thì mặc định thêm http:// (LAN thường không TLS).
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  // Bước 3: chỉ chấp nhận http: hoặc https: (chặn javascript:, file:, ws:...).
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  // Bước 4: phải có hostname và không được nhúng credential.
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  // Trả về origin chuẩn (không path, không trailing slash).
  return parsed.origin;
}

/** Lấy localStorage hiện tại nếu môi trường trình duyệt cho phép; lỗi -> null. */
function defaultStorage(): BridgeOriginStorage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Lấy window.location hiện tại nếu có (SSR/test không có window -> null). */
function defaultLocation(): BridgeLocation | null {
  return typeof window !== "undefined" && window.location ? window.location : null;
}

/**
 * True when the app runs inside a native shell (Capacitor WebView) where no
 * Bridge Server serves the page. Uses the `window.Capacitor` global injected by
 * the native bridge, so no @capacitor package dependency is needed.
 *
 * Phát hiện ứng dụng đang chạy trong WebView native: ưu tiên cờ
 * Capacitor.isNativePlatform(); nếu không có thì xét protocol đặc trưng.
 */
export function isNativeShell(
  // Mặc định lấy window thật; có thể truyền giả để test.
  win: { Capacitor?: CapacitorLike; location?: BridgeLocation } | undefined = typeof window !==
  "undefined"
    ? (window as unknown as { Capacitor?: CapacitorLike; location?: BridgeLocation })
    : undefined,
): boolean {
  if (!win) return false;
  // Bước 1: hỏi trực tiếp Capacitor nếu global tồn tại (bọc try vì có thể lỗi).
  try {
    if (win.Capacitor?.isNativePlatform?.() === true) return true;
  } catch {
    // Ignore a broken Capacitor global
  }
  // Bước 2: dự phòng — protocol capacitor:/ionic:/file: cũng là shell native.
  const protocol = win.location?.protocol ?? "";
  return NATIVE_SHELL_PROTOCOLS.has(protocol);
}

/** Đọc origin đã lưu trên thiết bị (đã chuẩn hóa); chưa có/lỗi -> null. */
export function loadSavedBridgeOrigin(
  storage: BridgeOriginStorage | null | undefined = defaultStorage(),
): string | null {
  try {
    return normalizeBridgeOrigin(storage?.getItem(BRIDGE_ORIGIN_KEY));
  } catch {
    return null;
  }
}

/** Saves a normalized origin. Returns the stored origin, or null if the input is invalid. */
/** Lưu origin sau khi chuẩn hóa; trả origin đã lưu hoặc null nếu đầu vào không hợp lệ. */
export function saveBridgeOrigin(
  input: string,
  storage: BridgeOriginStorage | null | undefined = defaultStorage(),
): string | null {
  const origin = normalizeBridgeOrigin(input);
  if (!origin) return null;
  try {
    storage?.setItem(BRIDGE_ORIGIN_KEY, origin);
  } catch {
    // Ignore storage write errors
  }
  return origin;
}

/** Xóa origin đã lưu riêng trên thiết bị (quay về mặc định build/trang). */
export function clearBridgeOrigin(
  storage: BridgeOriginStorage | null | undefined = defaultStorage(),
): void {
  try {
    storage?.removeItem(BRIDGE_ORIGIN_KEY);
  } catch {
    // Ignore storage write errors
  }
}

/**
 * Gom toàn bộ nguồn cấu hình (storage, location, native, build default) thành
 * một đối tượng chuẩn để các hàm resolve bên dưới dùng thống nhất.
 * - `configured` = origin thiết bị ?? origin build (đã chuẩn hóa).
 */
function resolveEnv(env: BridgeOriginEnv = {}) {
  const storage = env.storage !== undefined ? env.storage : defaultStorage();
  const location = env.location !== undefined ? env.location : defaultLocation();
  const native = env.native ?? isNativeShell();
  const saved = loadSavedBridgeOrigin(storage);
  // Đọc origin mặc định lúc build từ biến môi trường Vite nếu không truyền tường minh.
  const buildDefault = normalizeBridgeOrigin(
    env.defaultOrigin !== undefined
      ? env.defaultOrigin
      : import.meta.env?.VITE_CROCFLOW_BRIDGE_ORIGIN,
  );
  return { saved, buildDefault, configured: saved ?? buildDefault, location, native };
}

/** Returns a per-device override or the public Bridge Server baked into this build. */
/** Trả origin thiết bị hoặc origin build; null nếu chưa cấu hình gì. */
export function configuredBridgeOrigin(env?: BridgeOriginEnv): string | null {
  return resolveEnv(env).configured;
}

/**
 * Resolves the Bridge Server origin: device override, build default, then the
 * page's own origin for normal web pages. Returns null in an unconfigured shell.
 */
export function resolveBridgeOrigin(env?: BridgeOriginEnv): string | null {
  const { configured, location, native } = resolveEnv(env);
  // Bước 1: ưu tiên origin đã cấu hình (thiết bị/build).
  if (configured) return configured;
  // Bước 2: shell native không có cấu hình thì không có Bridge Server.
  if (native || !location) return null;
  // Bước 3: web thường chỉ chấp nhận trang http/https và dùng same-origin.
  if (location.protocol !== "http:" && location.protocol !== "https:") return null;
  return location.origin ?? `${location.protocol}//${location.host}`;
}

/** True when running natively with no Bridge Server origin configured. */
/** Cần người dùng nhập Bridge Server khi đang ở native shell và chưa cấu hình origin. */
export function needsBridgeOrigin(env?: BridgeOriginEnv): boolean {
  const { configured, native } = resolveEnv(env);
  return native && !configured;
}

/**
 * Builds an HTTP URL for a Bridge Server path. Without an explicit/default
 * origin the path stays relative, preserving same-origin web behavior.
 */
export function bridgeHttpURL(path: string, env?: BridgeOriginEnv): string {
  // Chuẩn hóa path có "/" đầu; nếu có origin cấu hình thì ghép tuyệt đối, ngược lại giữ tương đối.
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const { configured } = resolveEnv(env);
  return configured ? `${configured}${cleanPath}` : cleanPath;
}

/**
 * Builds a ws:// or wss:// URL for a Bridge Server path (`/ws`, `/ws-dual`).
 * Without an explicit/default origin it derives from the page location.
 */
export function bridgeWsURL(path: string, env?: BridgeOriginEnv): string {
  const { configured, location } = resolveEnv(env);
  // Bước 1: có origin cấu hình -> chuyển scheme http/https sang ws/wss qua deriveBridgeURL.
  if (configured) {
    const url = new URL(configured);
    return deriveBridgeURL(url.protocol, url.host, path);
  }
  // Bước 2: không cấu hình -> suy ra từ location của trang; fallback localhost:3000.
  return deriveBridgeURL(location?.protocol ?? "http:", location?.host ?? "localhost:3000", path);
}

/** Origin used for shareable receive links: the Bridge Server when known, else the page. */
/** Origin dùng để tạo link nhận chia sẻ: dùng Bridge Server nếu biết, nếu không dùng origin trang. */
export function shareLinkOrigin(env?: BridgeOriginEnv): string {
  const resolved = resolveBridgeOrigin(env);
  if (resolved) return resolved;
  const { location } = resolveEnv(env);
  return location?.origin ?? "";
}
