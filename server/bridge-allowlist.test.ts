/**
 * Kiểm thử allowlist cấu hình Bridge Server (server/bridge-allowlist.ts).
 *
 * Hệ thống dưới kiểm thử:
 * - Quá trình phân tích biến môi trường (parseBridgeConfig) để lấy danh sách relay host
 *   và cổng được phép; mặc định dùng relay Croc công khai nếu không cấu hình.
 * - Hàm isPrivateOrLoopbackHost chặn các địa chỉ nội bộ (RFC1918, loopback, metadata,
 *   .local) nhằm ngăn SSRF: kẻ tấn công không thể ép bridge kết nối vào mạng LAN hoặc
 *   dịch vụ cloud metadata (169.254.169.254).
 * - Hàm resolveAllowedTarget kiểm tra chỉ số relay và cổng do client yêu cầu trước khi
 *   mở WebSocket, trả về mã lỗi HTTP rõ ràng (400 cho đầu vào sai định dạng, 403 cho
 *   tài nguyên ngoài allowlist).
 *
 * Tổ chức: các test độc lập, không sử dụng server thật, chỉ gọi hàm thuần nên chạy nhanh
 * và xác định. Thứ tự test đi từ mặc định -> lọc cấu hình -> chặn địa chỉ nội bộ ->
 * chấp nhận/ từ chối đích cụ thể.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_ALLOWED_PORTS,
  DEFAULT_PUBLIC_RELAY_HOSTS,
  isPrivateOrLoopbackHost,
  parseBridgeConfig,
  resolveAllowedTarget,
} from "./bridge-allowlist.ts";

// Kịch bản: biến môi trường rỗng. Kỳ vọng: rơi về danh sách relay công khai và cổng mặc định.
test("parseBridgeConfig falls back to official public Croc relays and ports", () => {
  // Chuẩn bị: env rỗng để kiểm tra nhánh mặc định.
  const cfg = parseBridgeConfig({});
  // Kiểm tra: cấu hình mặc định trùng với hằng số công khai của Croc.
  assert.deepEqual(cfg.relayHosts, DEFAULT_PUBLIC_RELAY_HOSTS);
  assert.deepEqual(cfg.allowedPorts, DEFAULT_ALLOWED_PORTS);
});

// Kịch bản: env chứa host nội bộ, host sai định dạng URL và cổng không hợp lệ.
// Kỳ vọng: chỉ giữ host công khai hợp lệ và cổng trong khoảng hợp lệ.
test("parseBridgeConfig filters out private, loopback, and malformed relay hosts", () => {
  // Chuẩn bị: trộn nhiều loại giá trị xấu để chắc chắn bộ lọc loại bỏ từng loại.
  // 99999 vượt quá 65535 (cổng TCP hợp lệ), "abc" không phải số.
  const cfg = parseBridgeConfig({
    CROC_RELAY_HOSTS: "127.0.0.1, localhost, 192.168.1.5, 169.254.169.254, relay.example.org, http://bad.host/x",
    CROC_ALLOWED_PORTS: "9009, 9010, 99999, abc",
  });
  assert.deepEqual(cfg.relayHosts, ["relay.example.org"]);
  assert.deepEqual(cfg.allowedPorts, ["9009", "9010"]);
});

// Kịch bản: kiểm tra từng địa chỉ nội bộ/loopback/metadata. Kỳ vọng: tất cả bị chặn (true),
// còn host công khai hợp lệ trả về false. Đây là lớp phòng thủ SSRF cốt lõi.
test("isPrivateOrLoopbackHost blocks internal RFC1918, loopback, and metadata addresses", () => {
  // Bước 1: các đích nhạy cảm bên trong (kể cả 169.254.169.254 của cloud metadata) phải bị chặn.
  for (const blocked of [
    "localhost",
    "127.0.0.1",
    "::1",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.0.10",
    "169.254.169.254",
    "printer.local",
  ]) {
    assert.equal(isPrivateOrLoopbackHost(blocked), true, `expected ${blocked} to be blocked`);
  }
  // Bước 2: host công khai không thuộc dải nội bộ nên được cho phép.
  assert.equal(isPrivateOrLoopbackHost("1.getcroc.com"), false);
  assert.equal(isPrivateOrLoopbackHost("relay.example.org"), false);
});

// Kịch bản: cấu hình mặc định, yêu cầu relay index "0" cổng "9009". Kỳ vọng: được phép,
// trả về đúng host/cổng/chỉ số đã phân giải.
test("resolveAllowedTarget permits allowlisted relay index and port", () => {
  // Chuẩn bị: cấu hình mặc định.
  const cfg = parseBridgeConfig({});
  // Thực hiện: phân giải đích relay 0, cổng 9009 (chuỗi từ query string).
  const result = resolveAllowedTarget(cfg, "0", "9009");
  // Kiểm tra: kết quả hợp lệ và cổng được chuyển sang số.
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.host, "1.getcroc.com");
    assert.equal(result.port, 9009);
    assert.equal(result.relayIndex, 0);
  }
});

// Kịch bản: index không phải số, index ngoài phạm vi, cổng không nằm trong allowlist.
// Kỳ vọng: lần lượt bị từ chối với 400 (dữ liệu sai), 403 (ngoài allowlist), 403.
test("resolveAllowedTarget rejects non-numeric indices, out-of-range indices, and disallowed ports", () => {
  // Chuẩn bị: cấu hình mặc định.
  const cfg = parseBridgeConfig({});

  // Bước 1: index "abc" không phải số nguyên -> lỗi định dạng 400.
  const badIdx = resolveAllowedTarget(cfg, "abc", "9009");
  assert.equal(badIdx.ok, false);
  if (!badIdx.ok) assert.equal(badIdx.statusCode, 400);

  // Bước 2: index 99 vượt quá số relay -> bị cấm 403.
  const outOfRange = resolveAllowedTarget(cfg, "99", "9009");
  assert.equal(outOfRange.ok, false);
  if (!outOfRange.ok) assert.equal(outOfRange.statusCode, 403);

  // Bước 3: cổng SSH 22 không có trong allowlist -> bị cấm 403.
  const badPort = resolveAllowedTarget(cfg, "0", "22");
  assert.equal(badPort.ok, false);
  if (!badPort.ok) assert.equal(badPort.statusCode, 403);
});
