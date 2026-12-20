/**
 * Kiểm thử quản lý hồ sơ relay và xếp hạng độ trễ (src/lib/relay-manager.ts).
 *
 * Hệ thống dưới kiểm thử:
 * - Hồ sơ relay ("public", "local-dual", "local-lab") lưu trong storage; giá trị thiếu/lạ
 *   phải rơi về "public". Hai hồ sơ local-lab/local-dual đều là phòng lab LAN.
 * - getRelayProfileEndpoints suy ra URL WS chuẩn (/ws) và dual (/ws-dual) từ protocol/host,
 *   kèm nhãn hiển thị và badge; cắt dấu "/" thừa ở cuối host.
 * - rankRelaysByLatency: sắp node online theo RTT tăng dần, node offline xuống cuối.
 * - findFastestRelay: tìm relay nhanh nhất hỗ trợ khóa theo address, host hoặc index.
 * - resolveStreamPairRtts: trả RTT đo thật cho cặp alpha/beta, không bịa số; thiếu dữ liệu -> null.
 *
 * Tổ chức: mock storage trong bộ nhớ; các test đi từ đọc/ghi hồ sơ, endpoint theo hồ sơ,
 * xếp hạng độ trễ, tìm relay nhanh nhất tới phân giải RTT cho cặp stream.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  findFastestRelay,
  loadRelayProfile,
  saveRelayProfile,
  getRelayProfileEndpoints,
  isLocalLabProfile,
  rankRelaysByLatency,
  resolveStreamPairRtts,
  RELAY_PROFILE_KEY,
  type RelayNodeEntry,
  type StorageLike,
} from "./relay-manager.ts";

// Helper tạo storage giả tối giản (chỉ getItem/setItem) kèm map dữ liệu để kiểm tra.
function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key: string) => (key in data ? data[key] : null),
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  };
}

// Kịch bản: storage rỗng. Kỳ vọng: hồ sơ mặc định là "public" (relay Croc công cộng).
test("loadRelayProfile returns 'public' by default when storage is empty", () => {
  const storage = createMemoryStorage();
  const profile = loadRelayProfile(storage);
  assert.equal(profile, "public");
});

// Kịch bản: storage chứa giá trị lạ "invalid-profile" (dữ liệu cũ/bị sửa). Kỳ vọng: bỏ qua
// và trả "public" thay vì trả giá trị không hỗ trợ gây lỗi khi dựng endpoint.
test("loadRelayProfile returns 'public' when storage contains unexpected value", () => {
  const storage = createMemoryStorage({ [RELAY_PROFILE_KEY]: "invalid-profile" });
  const profile = loadRelayProfile(storage);
  assert.equal(profile, "public");
});

// Kịch bản: lưu "local-dual" rồi đọc lại. Kỳ vọng: ghi đúng khóa và đọc ra đúng giá trị.
test("saveRelayProfile persists 'local-dual' and loadRelayProfile retrieves it", () => {
  const storage = createMemoryStorage();
  saveRelayProfile("local-dual", storage);
  assert.equal(storage.data[RELAY_PROFILE_KEY], "local-dual");
  assert.equal(loadRelayProfile(storage), "local-dual");
});

// Kịch bản: lưu "local-lab" rồi đọc lại. Kỳ vọng: round-trip đúng (hồ sơ chuẩn mới).
test("saveRelayProfile persists 'local-lab' and loadRelayProfile retrieves it", () => {
  const storage = createMemoryStorage();
  saveRelayProfile("local-lab", storage);
  assert.equal(storage.data[RELAY_PROFILE_KEY], "local-lab");
  assert.equal(loadRelayProfile(storage), "local-lab");
});

// Kịch bản: kiểm tra mọi hồ sơ và giá trị null/undefined/khác. Kỳ vọng: chỉ "local-lab" và
// "local-dual" là lab LAN (true), còn lại đều false để logic "offline/LAN" không kích hoạt nhầm.
test("isLocalLabProfile recognizes both 'local-lab' and 'local-dual'", () => {
  assert.equal(isLocalLabProfile("local-lab"), true);
  assert.equal(isLocalLabProfile("local-dual"), true);
  assert.equal(isLocalLabProfile("public"), false);
  assert.equal(isLocalLabProfile(undefined), false);
  assert.equal(isLocalLabProfile(null), false);
});

// Kịch bản: môi trường không có storage (null, ví dụ bị chặn/private mode). Kỳ vọng:
// save không ném lỗi và load trả mặc định "public".
test("saveRelayProfile and loadRelayProfile handle null storage gracefully", () => {
  assert.doesNotThrow(() => saveRelayProfile("public", null));
  assert.equal(loadRelayProfile(null), "public");
});

// Kịch bản: hồ sơ "public" trên trang HTTP cổng 3000. Kỳ vọng: không phải local lab,
// nhãn/badge công khai, WS chuẩn ws://.../ws và dual ws://.../ws-dual.
test("getRelayProfileEndpoints derives correct endpoints for 'public' profile", () => {
  const endpoints = getRelayProfileEndpoints("public", "http:", "localhost:3000");
  assert.equal(endpoints.profile, "public");
  assert.equal(endpoints.isLocalLab, false);
  assert.equal(endpoints.label, "Public Relays");
  assert.equal(endpoints.badgeText, "Public Croc Relays");
  assert.equal(endpoints.standardBridgeURL, "ws://localhost:3000/ws");
  assert.equal(endpoints.enhancedDualURL, "ws://localhost:3000/ws-dual");
});

// Kịch bản: hồ sơ "local-dual" trên trang HTTPS. Kỳ vọng: nhận diện local lab, badge offline/LAN,
// và WS dùng wss:// (giữ bảo mật khi trang là HTTPS).
test("getRelayProfileEndpoints derives correct endpoints for 'local-dual' profile", () => {
  const endpoints = getRelayProfileEndpoints("local-dual", "https:", "crocflow.campus.edu");
  assert.equal(endpoints.profile, "local-dual");
  assert.equal(endpoints.isLocalLab, true);
  assert.equal(endpoints.label, "Local Lab");
  assert.equal(endpoints.badgeText, "Local Dual-Relay Lab (Offline/LAN)");
  assert.equal(endpoints.standardBridgeURL, "wss://crocflow.campus.edu/ws");
  assert.equal(endpoints.enhancedDualURL, "wss://crocflow.campus.edu/ws-dual");
});

// Kịch bản: hồ sơ "local-lab" trên trang HTTPS. Kỳ vọng: cùng nhãn/endpoint như local-dual
// (hai tên được xem là tương đương cho phòng lab cục bộ).
test("getRelayProfileEndpoints derives correct endpoints for 'local-lab' profile", () => {
  const endpoints = getRelayProfileEndpoints("local-lab", "https:", "crocflow.campus.edu");
  assert.equal(endpoints.profile, "local-lab");
  assert.equal(endpoints.isLocalLab, true);
  assert.equal(endpoints.label, "Local Lab");
  assert.equal(endpoints.badgeText, "Local Dual-Relay Lab (Offline/LAN)");
  assert.equal(endpoints.standardBridgeURL, "wss://crocflow.campus.edu/ws");
  assert.equal(endpoints.enhancedDualURL, "wss://crocflow.campus.edu/ws-dual");
});

// Kịch bản: host có "///" ở cuối. Kỳ vọng: cắt sạch trước khi ghép, URL WS hợp lệ.
test("getRelayProfileEndpoints handles trailing slashes in host", () => {
  const endpoints = getRelayProfileEndpoints("local-dual", "http:", "192.168.1.50:3000///");
  assert.equal(endpoints.standardBridgeURL, "ws://192.168.1.50:3000/ws");
  assert.equal(endpoints.enhancedDualURL, "ws://192.168.1.50:3000/ws-dual");
});

// Kịch bản: 4 node gồm 3 online (RTT 120, 25, 2ms) và 1 offline (rttMs null).
// Kỳ vọng: thứ tự alpha (2ms), node-2 (25ms), node-1 (120ms), node-3 offline cuối cùng.
// Việc đẩy node offline xuống cuối giúp tự động chọn relay tốt nhất mà không cần lọc thủ công.
test("rankRelaysByLatency sorts online nodes by RTT and offline nodes at the end", () => {
  // Chuẩn bị: danh sách node công khai + node local-alpha.
  const nodes: RelayNodeEntry[] = [
    {
      id: "node-1",
      name: "Public Relay 1",
      host: "1.getcroc.com",
      port: "9009",
      address: "1.getcroc.com:9009",
      kind: "public",
      rttMs: 120,
      status: "online",
    },
    {
      id: "node-2",
      name: "Public Relay 2",
      host: "2.getcroc.com",
      port: "9009",
      address: "2.getcroc.com:9009",
      kind: "public",
      rttMs: 25,
      status: "online",
    },
    {
      id: "node-3",
      name: "Public Relay 3",
      host: "3.getcroc.com",
      port: "9009",
      address: "3.getcroc.com:9009",
      kind: "public",
      rttMs: null,
      status: "offline",
    },
    {
      id: "node-alpha",
      name: "Local Relay Alpha",
      host: "localhost",
      port: "3000",
      address: "localhost:3000",
      kind: "local-alpha",
      rttMs: 2,
      status: "online",
    },
  ];

  // Thực hiện + kiểm tra: sắp xếp tăng dần theo RTT, node offline bị đẩy xuống cuối.
  const ranked = rankRelaysByLatency(nodes);
  assert.equal(ranked[0].id, "node-alpha"); // 2ms
  assert.equal(ranked[1].id, "node-2");     // 25ms
  assert.equal(ranked[2].id, "node-1");     // 120ms
  assert.equal(ranked[3].id, "node-3");     // offline
});

// Kịch bản: bảng độ trễ được khóa theo 3 kiểu (address, host, index), cộng các trường hợp rỗng.
// Kỳ vọng: tìm đúng relay nhanh nhất kèm index/host/rttMs; trả null khi không có số đo hợp lệ
// hoặc danh sách địa chỉ rỗng. Hỗ trợ nhiều kiểu khóa giúp tương thích các nguồn dữ liệu đo khác nhau.
test("findFastestRelay identifies lowest latency relay by address, host, or index", () => {
  // Chuẩn bị: danh sách 4 relay công khai.
  const addresses = [
    "1.getcroc.com:9009",
    "2.getcroc.com:9009",
    "3.getcroc.com:9009",
    "4.getcroc.com:9009",
  ];

  // Bước 1: khóa theo address đầy đủ "host:port" -> chọn 2.getcroc.com (25ms, index 1), bỏ qua null.
  // Address keyed
  const latenciesAddr: Record<string, number | null> = {
    "1.getcroc.com:9009": 140,
    "2.getcroc.com:9009": 25,
    "3.getcroc.com:9009": 85,
    "4.getcroc.com:9009": null,
  };
  const fastest1 = findFastestRelay(latenciesAddr, addresses);
  assert.notEqual(fastest1, null);
  assert.equal(fastest1?.index, 1);
  assert.equal(fastest1?.host, "2.getcroc.com");
  assert.equal(fastest1?.rttMs, 25);

  // Bước 2: khóa theo host (không kèm cổng) -> chọn 1.getcroc.com (15ms, index 0).
  // Host keyed
  const latenciesHost: Record<string, number | null> = {
    "1.getcroc.com": 15,
    "2.getcroc.com": 45,
  };
  const fastest2 = findFastestRelay(latenciesHost, addresses);
  assert.notEqual(fastest2, null);
  assert.equal(fastest2?.index, 0);
  assert.equal(fastest2?.host, "1.getcroc.com");
  assert.equal(fastest2?.rttMs, 15);

  // Bước 3: khóa theo index dạng chuỗi -> chọn index 2 (10ms).
  // Index keyed
  const latenciesIdx: Record<string, number | null> = {
    "2": 10,
    "3": 50,
  };
  const fastest3 = findFastestRelay(latenciesIdx, addresses);
  assert.notEqual(fastest3, null);
  assert.equal(fastest3?.index, 2);
  assert.equal(fastest3?.host, "3.getcroc.com");
  assert.equal(fastest3?.rttMs, 10);

  // Bước 4: không có số đo / toàn null / danh sách rỗng -> null (không bịa relay).
  // Returns null when no valid latencies or empty addresses
  assert.equal(findFastestRelay({}, addresses), null);
  assert.equal(findFastestRelay({ "1.getcroc.com": null }, addresses), null);
  assert.equal(findFastestRelay(latenciesAddr, []), null);
});

// Kịch bản: hồ sơ public (có/thiếu số đo beta), hồ sơ local-lab (có/không số đo).
// Kỳ vọng: trả đúng RTT đo được cho alpha/beta; chưa đo thì null thay vì tạo offset giả,
// để giao diện không hiển thị số liệu sai lệch.
test("resolveStreamPairRtts returns real measured latencies without fabricated offsets", () => {
  // Chuẩn bị: danh sách 4 địa chỉ relay công khai.
  const addresses = [
    "1.getcroc.com:9009",
    "2.getcroc.com:9009",
    "3.getcroc.com:9009",
    "4.getcroc.com:9009",
  ];
  // Bước 1: public đủ dữ liệu cho alpha (index 0) và beta (index 2).
  const publicRtts = resolveStreamPairRtts({
    relayProfile: "public",
    latencies: { "1.getcroc.com:9009": 42, "3.getcroc.com:9009": 95 },
    relayAddresses: addresses,
    alphaIndex: 0,
    betaIndex: 2,
  });
  assert.deepEqual(publicRtts, { alphaRttMs: 42, betaRttMs: 95 });

  // Bước 2: public chỉ đo alpha, beta thiếu -> betaRttMs phải là null.
  const missingBeta = resolveStreamPairRtts({
    relayProfile: "public",
    latencies: { "1.getcroc.com": 33 },
    relayAddresses: addresses,
    alphaIndex: 0,
    betaIndex: 1,
  });
  assert.deepEqual(missingBeta, { alphaRttMs: 33, betaRttMs: null });

  // Bước 3: local-lab dùng khóa cố định "local-alpha"/"local-beta" theo RTT đo.
  const localRtts = resolveStreamPairRtts({
    relayProfile: "local-lab",
    latencies: { "local-alpha": 1.2, "local-beta": 1.5 },
  });
  assert.deepEqual(localRtts, { alphaRttMs: 1.2, betaRttMs: 1.5 });

  // Bước 4: local-lab chưa có phép đo nào -> cả hai null.
  const localUnmeasured = resolveStreamPairRtts({
    relayProfile: "local-lab",
    latencies: {},
  });
  assert.deepEqual(localUnmeasured, { alphaRttMs: null, betaRttMs: null });
});
