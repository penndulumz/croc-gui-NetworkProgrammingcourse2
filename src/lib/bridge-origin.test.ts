/**
 * Kiểm thử quản lý origin của Bridge Server (src/lib/bridge-origin.ts).
 *
 * Hệ thống dưới kiểm thử:
 * - normalizeBridgeOrigin: chuẩn hóa chuỗi người dùng nhập (host:port hoặc URL đầy đủ) về
 *   origin http/https sạch; từ chối scheme lạ, input rỗng, URL nhúng thông tin đăng nhập
 *   (user:pass@) nhằm tránh chèn dữ liệu xấu vào URL kết nối.
 * - save/load/clear origin vào storage; bỏ qua giá trị hỏng.
 * - isNativeShell: nhận diện vỏ Capacitor hoặc giao thức capacitor:/file: (trang không có
 *   HTTP origin riêng nên cần người dùng chỉ định bridge).
 * - resolveBridgeOrigin/needsBridgeOrigin/bridgeHttpURL/bridgeWsURL/shareLinkOrigin: khi chạy
 *   trên web server thông thường thì giữ URL tương đối như cũ; khi chạy vỏ native có origin
 *   đã lưu thì định tuyến request HTTP/WS tới Bridge Server LAN đó.
 *
 * Tổ chức: các test độc lập dùng MemoryStorage và đối tượng BridgeLocation giả; nhóm đầu
 * kiểm tra chuẩn hóa/lưu trữ, nhóm sau kiểm tra cách định tuyến URL theo từng ngữ cảnh.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  BRIDGE_ORIGIN_KEY,
  bridgeHttpURL,
  bridgeWsURL,
  clearBridgeOrigin,
  isNativeShell,
  loadSavedBridgeOrigin,
  needsBridgeOrigin,
  normalizeBridgeOrigin,
  resolveBridgeOrigin,
  saveBridgeOrigin,
  shareLinkOrigin,
  type BridgeLocation,
  type BridgeOriginStorage,
} from "./bridge-origin.ts";

// Storage giả trong bộ nhớ để kiểm thử save/load/clear không phụ thuộc localStorage.
class MemoryStorage implements BridgeOriginStorage {
  private data = new Map<string, string>();
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
}

// Các vị trí trang mẫu: web HTTP, web HTTPS và trang vỏ Capacitor.
const servedHttp: BridgeLocation = {
  protocol: "http:",
  host: "localhost:3000",
  origin: "http://localhost:3000",
};
const servedHttps: BridgeLocation = {
  protocol: "https:",
  host: "crocflow.campus.edu",
  origin: "https://crocflow.campus.edu",
};
const capacitorPage: BridgeLocation = {
  protocol: "http:",
  host: "localhost",
  origin: "http://localhost",
};

// Kịch bản: nhập host:port, URL có khoảng trắng/đường dẫn/query, chữ hoa, IPv6.
// Kỳ vọng: chuẩn hóa về scheme thường + host[:port] thường, cắt bỏ path/query/khoảng trắng.
test("normalizeBridgeOrigin accepts host:port, full URLs and strips paths", () => {
  assert.equal(normalizeBridgeOrigin("192.168.1.10:3000"), "http://192.168.1.10:3000");
  assert.equal(normalizeBridgeOrigin("  http://192.168.1.10:3000/  "), "http://192.168.1.10:3000");
  assert.equal(normalizeBridgeOrigin("https://crocflow.example.com/a/b?c=1"), "https://crocflow.example.com");
  assert.equal(normalizeBridgeOrigin("HTTP://PC.LOCAL:3000"), "http://pc.local:3000");
  assert.equal(normalizeBridgeOrigin("http://[fe80::1]:3000"), "http://[fe80::1]:3000");
});

// Kịch bản: input rỗng/khoảng trắng/null, scheme không phải http(s) (ws, file, javascript),
// URL có user:pass và URL thiếu host. Kỳ vọng: tất cả trả null.
// Vì sao quan trọng: javascript:file:... có thể dẫn tới thực thi/đọc file độc hại; thông tin
// đăng nhập nhúng trong URL dễ bị lộ qua log hoặc dùng để qua mặt kiểm tra host.
test("normalizeBridgeOrigin rejects empty, non-http(s) and credentialed input", () => {
  // Bước 1: giá trị rỗng/không phải chuỗi.
  assert.equal(normalizeBridgeOrigin(""), null);
  assert.equal(normalizeBridgeOrigin("   "), null);
  assert.equal(normalizeBridgeOrigin(null), null);
  assert.equal(normalizeBridgeOrigin("ws://192.168.1.10:3000"), null);
  assert.equal(normalizeBridgeOrigin("file:///etc/passwd"), null);
  assert.equal(normalizeBridgeOrigin("javascript://alert(1)"), null);
  assert.equal(normalizeBridgeOrigin("http://user:pw@192.168.1.10:3000"), null);
  assert.equal(normalizeBridgeOrigin("http://"), null);
});

// Kịch bản: lưu, đọc, lưu giá trị lỗi rồi xóa. Kỳ vọng: round-trip đúng dạng đã chuẩn hóa;
// giá trị lỗi không ghi đè giá trị cũ; sau khi xóa thì trả null.
test("save/load/clear round-trips a normalized origin", () => {
  const storage = new MemoryStorage();
  // Ban đầu chưa có gì.
  assert.equal(loadSavedBridgeOrigin(storage), null);
  // Lưu host:port có dấu "/" cuối -> được chuẩn hóa trước khi ghi.
  assert.equal(saveBridgeOrigin("192.168.1.10:3000/", storage), "http://192.168.1.10:3000");
  assert.equal(storage.getItem(BRIDGE_ORIGIN_KEY), "http://192.168.1.10:3000");
  assert.equal(loadSavedBridgeOrigin(storage), "http://192.168.1.10:3000");
  // Lưu URL ftp:// không hợp lệ -> trả null và không làm hỏng giá trị đã có.
  assert.equal(saveBridgeOrigin("ftp://nope", storage), null);
  assert.equal(loadSavedBridgeOrigin(storage), "http://192.168.1.10:3000");
  // Xóa -> trở về null.
  clearBridgeOrigin(storage);
  assert.equal(loadSavedBridgeOrigin(storage), null);
});

// Kịch bản: storage chứa chuỗi rác (bị sửa tay/hỏng). Kỳ vọng: trả null thay vì văng lỗi
// hoặc tạo URL không hợp lệ khi khởi động ứng dụng.
test("loadSavedBridgeOrigin ignores a corrupted stored value", () => {
  const storage = new MemoryStorage();
  storage.setItem(BRIDGE_ORIGIN_KEY, "not a url at all ::");
  assert.equal(loadSavedBridgeOrigin(storage), null);
});

// Kịch bản: biến thể location/Capacitor/protocol khác nhau. Kỳ vọng: chỉ true khi có
// Capacitor.isNativePlatform() trả true, hoặc protocol là capacitor:/file:.
// Lưu ý: http://localhost thông thường (kể cả bên trong Capacitor khi chạy web) không tính là native.
test("isNativeShell detects the Capacitor global and native-shell protocols only", () => {
  // Bước 1: không có global/window hoặc trang web thường -> false.
  assert.equal(isNativeShell(undefined), false);
  assert.equal(isNativeShell({ location: servedHttp }), false);
  assert.equal(isNativeShell({ location: servedHttps }), false);
  assert.equal(isNativeShell({ location: capacitorPage }), false);
  // Bước 2: có Capacitor báo native -> true; báo không native -> false.
  assert.equal(
    isNativeShell({ location: capacitorPage, Capacitor: { isNativePlatform: () => true } }),
    true,
  );
  assert.equal(
    isNativeShell({ location: servedHttp, Capacitor: { isNativePlatform: () => false } }),
    false,
  );
  // Bước 3: protocol capacitor:/file: luôn là vỏ native -> true.
  assert.equal(
    isNativeShell({ location: { protocol: "capacitor:", host: "localhost" } }),
    true,
  );
  assert.equal(isNativeShell({ location: { protocol: "file:", host: "" } }), true);
});

// Kịch bản: web server phục vụ trang (http/https), chưa lưu origin nào.
// Kỳ vọng: hành vi giữ nguyên như trước — HTTP vẫn gọi tương đối cùng origin (không cần CORS),
// WS suy ra từ location (ws/wss), shareLinkOrigin trả origin trang.
test("served by the Bridge Server with nothing saved, URLs resolve exactly as before", () => {
  // Chuẩn bị: môi trường web HTTP không native, storage rỗng.
  const storage = new MemoryStorage();
  const env = { storage, location: servedHttp, native: false };
  // Kiểm tra 1: origin hiện tại và không cần người dùng nhập bridge.
  assert.equal(resolveBridgeOrigin(env), "http://localhost:3000");
  assert.equal(needsBridgeOrigin(env), false);
  // HTTP stays relative (same-origin fetch, unchanged).
  // Kiểm tra 2: URL HTTP được chuẩn hóa thêm "/" đầu khi thiếu.
  assert.equal(bridgeHttpURL("/healthz", env), "/healthz");
  assert.equal(bridgeHttpURL("api/relays/status", env), "/api/relays/status");
  assert.equal(
    bridgeHttpURL("/api/relays/ping?target=public&index=0", env),
    "/api/relays/ping?target=public&index=0",
  );
  // WebSocket derives from the page location, as deriveBridgeURL(location...) did.
  assert.equal(bridgeWsURL("/ws", env), "ws://localhost:3000/ws");
  assert.equal(bridgeWsURL("/ws-dual", env), "ws://localhost:3000/ws-dual");
  assert.equal(shareLinkOrigin(env), "http://localhost:3000");

  // Kiểm tra 3: trang HTTPS sinh wss:// (không hạ cấp xuống ws://) và HTTP vẫn tương đối.
  const secure = { storage, location: servedHttps, native: false };
  assert.equal(bridgeWsURL("/ws", secure), "wss://crocflow.campus.edu/ws");
  assert.equal(bridgeWsURL("/ws-dual", secure), "wss://crocflow.campus.edu/ws-dual");
  assert.equal(bridgeHttpURL("/healthz", secure), "/healthz");
});

// Kịch bản: vỏ native (Capacitor) chưa lưu bridge. Kỳ vọng: không xác định được origin
// (null) và cần người dùng nhập địa chỉ Bridge Server.
test("native shell with nothing saved reports a missing origin", () => {
  const env = { storage: new MemoryStorage(), location: capacitorPage, native: true };
  assert.equal(resolveBridgeOrigin(env), null);
  assert.equal(needsBridgeOrigin(env), true);
});

// Kịch bản: vỏ native đã lưu origin Bridge LAN (http rồi https). Kỳ vọng: mọi URL HTTP/WS
// và link chia sẻ đều trỏ tuyệt đối tới bridge đã lưu; scheme WS đổi theo http/https.
test("a saved origin routes HTTP and WebSocket URLs to the LAN Bridge Server", () => {
  const storage = new MemoryStorage();
  // Bước 1: lưu bridge LAN http.
  saveBridgeOrigin("http://192.168.1.10:3000", storage);
  const env = { storage, location: capacitorPage, native: true };
  assert.equal(resolveBridgeOrigin(env), "http://192.168.1.10:3000");
  assert.equal(needsBridgeOrigin(env), false);
  // Bước 2: HTTP/WS/link chia sẻ đều dùng host của bridge.
  assert.equal(bridgeHttpURL("/healthz", env), "http://192.168.1.10:3000/healthz");
  assert.equal(bridgeHttpURL("/api/runtime-config", env), "http://192.168.1.10:3000/api/runtime-config");
  assert.equal(bridgeWsURL("/ws", env), "ws://192.168.1.10:3000/ws");
  assert.equal(bridgeWsURL("/ws-dual", env), "ws://192.168.1.10:3000/ws-dual");
  assert.equal(shareLinkOrigin(env), "http://192.168.1.10:3000");

  // Bước 3: đổi bridge sang https -> WS thành wss, HTTP thành https.
  saveBridgeOrigin("https://crocflow.example.com", storage);
  assert.equal(bridgeWsURL("/ws", env), "wss://crocflow.example.com/ws");
  assert.equal(bridgeHttpURL("/healthz", env), "https://crocflow.example.com/healthz");
});

// Kịch bản: không có window.location (ví dụ môi trường test/SSR) và không storage.
// Kỳ vọng: WS vẫn rơi về mặc định cũ ws://localhost:3000/ws-dual, resolve origin trả null
// (giữ tương thích ngược với hành vi trước khi thêm cơ chế bridge origin).
test("without a window location the WebSocket fallback matches the old default", () => {
  const env = { storage: null, location: null, native: false };
  assert.equal(bridgeWsURL("/ws-dual", env), "ws://localhost:3000/ws-dual");
  assert.equal(resolveBridgeOrigin(env), null);
});
