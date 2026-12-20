/**
 * Kiểm thử lớp lưu trữ cục bộ (src/lib/history-store.ts): danh bạ peer preset, bí danh thiết bị
 * và lịch sử truyền file.
 *
 * Hệ thống dưới kiểm thử:
 * - Peer preset lưu trong localStorage dạng JSON; khi đọc phải chịu được JSON hỏng, dữ liệu
 *   không phải mảng, phần tử rác, và làm sạch profile relay không hợp lệ (tránh lỗi khi
 *   khởi động do dữ liệu cũ/hỏng).
 * - savePeerPreset chuẩn hóa alias (trim, tối đa 48 ký tự), tự sinh id, cập nhật theo id hoặc
 *   theo alias trùng (không phân biệt hoa/thường, khoảng trắng) để tránh nhân đôi danh bạ.
 * - touchPeerPreset cập nhật lastSeen (theo id hoặc alias), danh sách được sắp mới nhất trước.
 * - load/saveDeviceAlias, append/clearTransferHistory.
 *
 * Tổ chức: dùng createMockStorage (Map trong bộ nhớ) để cô lập; các test đi từ đọc/ghi cơ bản,
 * xử lý dữ liệu hỏng, chuẩn hóa, cập nhật/xóa tới lịch sử truyền file.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  loadPeerPresets,
  savePeerPreset,
  deletePeerPreset,
  touchPeerPreset,
  loadDeviceAlias,
  saveDeviceAlias,
  loadTransferHistory,
  appendTransferHistory,
  clearTransferHistory,
  type PeerPreset,
} from "./history-store.ts";

// Helper tạo Storage giả (Map) đầy đủ các phương thức của Web Storage.
function createMockStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
  };
}

// Kịch bản: storage trống, chưa có khóa preset. Kỳ vọng: trả mảng rỗng (không undefined/lỗi).
test("loadPeerPresets returns empty array on empty storage or missing key", () => {
  const storage = createMockStorage();
  // Thực hiện + kiểm tra: đọc lần đầu từ storage rỗng.
  const presets = loadPeerPresets(storage);
  assert.deepEqual(presets, []);
});

// Kịch bản: giá trị lưu bị cắt cụt/hỏng JSON. Kỳ vọng: bắt lỗi phân tích và trả [] thay vì crash
// (dữ liệu localStorage có thể bị người dùng hoặc phiên bản cũ ghi hỏng).
test("loadPeerPresets handles corrupted JSON gracefully", () => {
  const storage = createMockStorage();
  // Chuẩn bị: ghi JSON không hợp lệ vào khóa preset.
  storage.setItem("crocflow-peer-presets-v1", "{corrupted json invalid");
  const presets = loadPeerPresets(storage);
  // Kiểm tra: fallback an toàn về mảng rỗng.
  assert.deepEqual(presets, []);
});

// Kịch bản: JSON hợp lệ nhưng là object thay vì mảng. Kỳ vọng: trả [] (không duyệt nhầm object).
test("loadPeerPresets handles non-array JSON gracefully", () => {
  const storage = createMockStorage();
  storage.setItem("crocflow-peer-presets-v1", JSON.stringify({ key: "not an array" }));
  const presets = loadPeerPresets(storage);
  assert.deepEqual(presets, []);
});

// Kịch bản: mảng trộn phần tử hợp lệ và rác (object thiếu id, null, string, id rỗng, profile lạ).
// Kỳ vọng: chỉ giữ 3 preset hợp lệ, profile lạ bị làm sạch thành undefined, sắp xếp lastSeen giảm dần.
test("loadPeerPresets filters malformed objects and sorts by lastSeen descending", () => {
  // Chuẩn bị: ghi danh sách thô chứa cả hợp lệ lẫn không hợp lệ.
  const storage = createMockStorage();
  const rawList = [
    { id: "p1", alias: "Laptop Lab", lastSeen: 1000, preferredRelayProfile: "local-dual" },
    { notAValidPreset: true },
    null,
    "string-entry",
    { id: "", alias: "No ID" },
    { id: "p2", alias: "Phone", lastSeen: 2000, preferredRelayProfile: "public", notes: "My phone" },
    { id: "p3", alias: "Tablet", lastSeen: 1500, preferredRelayProfile: "invalid-profile" },
  ];
  storage.setItem("crocflow-peer-presets-v1", JSON.stringify(rawList));

  const loaded = loadPeerPresets(storage);
  // Bước 1: chỉ còn 3 preset hợp lệ (p1, p2, p3).
  assert.equal(loaded.length, 3);
  // Sorted by lastSeen descending
  // Bước 2: p2 (2000ms) mới nhất đứng đầu, giữ profile "public" và notes.
  assert.equal(loaded[0].id, "p2");
  assert.equal(loaded[0].preferredRelayProfile, "public");
  assert.equal(loaded[0].notes, "My phone");

  // Bước 3: p3 có profile "invalid-profile" bị làm sạch thành undefined; p1 xếp cuối (1000ms).
  assert.equal(loaded[1].id, "p3");
  assert.equal(loaded[1].preferredRelayProfile, undefined); // Invalid profile sanitized to undefined

  assert.equal(loaded[2].id, "p1");
  assert.equal(loaded[2].preferredRelayProfile, "local-dual");
});

// Kịch bản: lưu preset mới không có id, alias có khoảng trắng thừa. Kỳ vọng: tự sinh id "peer-*",
// trim alias, gán lastSeen dương và ghi bền vào storage để lần đọc sau thấy đúng.
test("savePeerPreset creates a new preset with auto-generated id and persists to storage", () => {
  const storage = createMockStorage();
  // Bước 1: lưu preset với alias có khoảng trắng đầu/cuối.
  const saved = savePeerPreset(
    {
      alias: "  Workstation RTX  ",
      preferredRelayProfile: "local-dual",
      notes: "Lab machine #1",
    },
    storage,
  );

  // Kiểm tra: các trường được chuẩn hóa đúng.
  assert.ok(saved.id.startsWith("peer-"));
  assert.equal(saved.alias, "Workstation RTX");
  assert.equal(saved.preferredRelayProfile, "local-dual");
  assert.equal(saved.notes, "Lab machine #1");
  assert.ok(saved.lastSeen > 0);

  // Bước 2: đọc lại từ storage xác nhận đã được ghi bền.
  const reloaded = loadPeerPresets(storage);
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].id, saved.id);
  assert.equal(reloaded[0].alias, "Workstation RTX");
});

// Kịch bản: lưu profile "local-lab" (tên chuẩn mới của phòng lab LAN). Kỳ vọng: giữ nguyên
// khi lưu và khi đọc lại (không bị chuẩn hóa nhầm sang giá trị khác).
test("savePeerPreset supports 'local-lab' as canonical relay profile", () => {
  const storage = createMockStorage();
  const saved = savePeerPreset(
    {
      alias: "Campus Cluster",
      preferredRelayProfile: "local-lab",
      notes: "Local LAN node",
    },
    storage,
  );
  assert.equal(saved.preferredRelayProfile, "local-lab");
  const loaded = loadPeerPresets(storage);
  assert.equal(loaded[0].preferredRelayProfile, "local-lab");
});

// Kịch bản: alias dài 60 ký tự "A". Kỳ vọng: bị cắt còn đúng 48 ký tự để giao diện không vỡ
// và giới hạn kích thước dữ liệu lưu.
test("savePeerPreset trims and truncates alias to 48 characters", () => {
  const storage = createMockStorage();
  // Chuẩn bị: chuỗi dài vượt giới hạn.
  const longName = "A".repeat(60);
  // Thực hiện + kiểm tra: alias bị cắt đúng 48 ký tự.
  const saved = savePeerPreset({ alias: longName }, storage);
  assert.equal(saved.alias.length, 48);
  assert.equal(saved.alias, "A".repeat(48));
});

// Kịch bản: lưu lần hai với alias trùng về ngữ nghĩa (khác hoa/thường, thêm khoảng trắng) và
// không truyền id. Kỳ vọng: cập nhật preset cũ thay vì tạo bản trùng; giữ nguyên id đầu tiên.
test("savePeerPreset handles duplicate alias by updating existing preset without duplicating", () => {
  const storage = createMockStorage();
  // Bước 1: tạo preset ban đầu.
  const first = savePeerPreset(
    { alias: "Minh Phone", preferredRelayProfile: "public", notes: "Initial note" },
    storage,
  );
  assert.equal(loadPeerPresets(storage).length, 1);

  // Bước 2: lưu lại với alias khác kiểu chữ/khoảng trắng ("  minh phone  ").
  // Save with matching alias (different case and spacing) without id
  const updated = savePeerPreset(
    { alias: "  minh phone  ", preferredRelayProfile: "local-dual", notes: "Updated note" },
    storage,
  );

  // Kiểm tra: vẫn 1 bản ghi, id không đổi, alias được trim và các trường được cập nhật.
  const all = loadPeerPresets(storage);
  assert.equal(all.length, 1, "Should not create duplicate entry");
  assert.equal(all[0].id, first.id);
  assert.equal(updated.id, first.id);
  assert.equal(all[0].alias, "minh phone");
  assert.equal(all[0].preferredRelayProfile, "local-dual");
  assert.equal(all[0].notes, "Updated note");
});

// Kịch bản: lưu lần hai có truyền id của preset gốc nhưng đổi alias/profile/notes.
// Kỳ vọng: cập nhật tại chỗ theo id, không tạo thêm bản ghi.
test("savePeerPreset updates existing preset when id is provided", () => {
  const storage = createMockStorage();
  // Bước 1: tạo preset gốc.
  const original = savePeerPreset({ alias: "Raspberry Pi 4" }, storage);

  // Bước 2: lưu với cùng id và dữ liệu mới.
  const modified = savePeerPreset(
    {
      id: original.id,
      alias: "Raspberry Pi 4 Cluster Node",
      preferredRelayProfile: "local-dual",
      notes: "Server node",
    },
    storage,
  );

  // Kiểm tra: id giữ nguyên, trường mới được ghi, danh sách chỉ còn 1 phần tử đã cập nhật.
  assert.equal(modified.id, original.id);
  assert.equal(modified.alias, "Raspberry Pi 4 Cluster Node");
  assert.equal(modified.preferredRelayProfile, "local-dual");
  assert.equal(modified.notes, "Server node");

  const list = loadPeerPresets(storage);
  assert.equal(list.length, 1);
  assert.equal(list[0].alias, "Raspberry Pi 4 Cluster Node");
});

// Kịch bản: tạo 2 preset, xóa theo id tồn tại rồi xóa id không tồn tại.
// Kỳ vọng: lần đầu trả true và chỉ còn preset kia; lần sau trả false (idempotent, không lỗi).
test("deletePeerPreset deletes preset by id and returns true, returns false if not found", () => {
  const storage = createMockStorage();
  // Chuẩn bị: tạo hai preset.
  const p1 = savePeerPreset({ alias: "Device 1" }, storage);
  const p2 = savePeerPreset({ alias: "Device 2" }, storage);
  assert.equal(loadPeerPresets(storage).length, 2);

  // Bước 1: xóa p1 -> thành công, còn lại p2.
  const deleted = deletePeerPreset(p1.id, storage);
  assert.equal(deleted, true);

  const remaining = loadPeerPresets(storage);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, p2.id);

  // Deleting non-existent returns false
  // Bước 2: xóa id không tồn tại -> trả false.
  const deleteNonExistent = deletePeerPreset("unknown-id", storage);
  assert.equal(deleteNonExistent, false);
});

// Kịch bản: cập nhật lastSeen cho p1 theo id, rồi p2 theo alias (khác hoa/thường/khoảng trắng),
// cuối cùng gọi với id/alias không tồn tại. Kỳ vọng: lastSeen tăng và phần tử vừa chạm lên đầu
// danh sách (sắp theo lastSeen giảm dần); giá trị không khớp bị bỏ qua không ném lỗi.
test("touchPeerPreset updates lastSeen by id or case-insensitive alias", async () => {
  const storage = createMockStorage();
  const p1 = savePeerPreset({ alias: "Alpha Node" }, storage);
  const p2 = savePeerPreset({ alias: "Beta Node" }, storage);

  const initialP1LastSeen = p1.lastSeen;

  // Wait a small amount to ensure timestamp changes
  // Đợi 15ms để Date.now() chắc chắn tăng.
  await new Promise((r) => setTimeout(r, 15));

  // Bước 1: chạm p1 theo id -> lastSeen lớn hơn và p1 đứng đầu.
  touchPeerPreset(p1.id, storage);
  let list = loadPeerPresets(storage);
  const updatedP1 = list.find((p) => p.id === p1.id);
  assert.ok(updatedP1);
  assert.ok(updatedP1.lastSeen > initialP1LastSeen);
  // p1 was touched, so it becomes top of the sorted list
  assert.equal(list[0].id, p1.id);

  // Wait again and touch p2 by alias
  // Bước 2: đợi tiếp rồi chạm p2 theo alias viết khác hoa/thường -> p2 lên đầu.
  await new Promise((r) => setTimeout(r, 15));
  touchPeerPreset("  beta node  ", storage);
  list = loadPeerPresets(storage);
  const updatedP2 = list.find((p) => p.id === p2.id);
  assert.ok(updatedP2);
  assert.equal(list[0].id, p2.id);

  // Touching unknown does not throw
  // Bước 3: chạm id rỗng/không tồn tại phải là no-op an toàn.
  touchPeerPreset("non-existent-device", storage);
  touchPeerPreset("", storage);
});

// Kịch bản: storage trống đọc bí danh thiết bị, sau đó lưu bí danh mới và đọc lại.
// Kỳ vọng: có bí danh mặc định khác rỗng; giá trị đã lưu được giữ nguyên khi đọc lại.
test("loadDeviceAlias and saveDeviceAlias work with storage", () => {
  const storage = createMockStorage();
  // Bước 1: lần đầu chưa lưu -> nhận tên mặc định.
  const defaultAlias = loadDeviceAlias(storage);
  assert.ok(defaultAlias.length > 0);

  // Bước 2: lưu tên mới -> đọc lại trả đúng tên đó.
  const saved = saveDeviceAlias("Lab MacBook Pro", storage);
  assert.equal(saved, "Lab MacBook Pro");
  assert.equal(loadDeviceAlias(storage), "Lab MacBook Pro");
});

// Kịch bản: lịch sử truyền ban đầu rỗng, thêm một bản ghi đã hoàn tất, rồi xóa toàn bộ.
// Kỳ vọng: serialize/đọc lại đúng bản ghi; clearTransferHistory đưa về mảng rỗng.
test("transfer history serialization and clearTransferHistory", () => {
  const storage = createMockStorage();
  // Bước 1: chưa có lịch sử -> mảng rỗng.
  assert.deepEqual(loadTransferHistory(storage), []);

  // Bước 2: thêm một bản ghi truyền file (gửi, enhanced, dual-relay, hoàn tất).
  const updated = appendTransferHistory(
    {
      direction: "send",
      mode: "enhanced",
      dualRelay: true,
      codephrase: "test-code",
      fileCount: 2,
      summaryName: "docs (+1 tệp)",
      totalBytes: 2048,
      status: "completed",
      verifiedHash: "SHA-256",
      deviceAlias: "Sender Device",
    },
    storage,
  );

  // Bước 3: xác nhận phần tử vừa thêm có mặt và được lưu bền trong storage.
  assert.equal(updated.length, 1);
  assert.equal(updated[0].codephrase, "test-code");
  assert.equal(loadTransferHistory(storage).length, 1);

  // Bước 4: xóa lịch sử -> trả về mảng rỗng.
  clearTransferHistory(storage);
  assert.deepEqual(loadTransferHistory(storage), []);
});
