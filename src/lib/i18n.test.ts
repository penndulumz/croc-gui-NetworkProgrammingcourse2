/**
 * Kiểm thử hệ thống đa ngôn ngữ (src/lib/i18n) gồm từ điển vi/en, lưu locale, và ánh xạ
 * các bước PAKE của protocolEventBus sang nhãn inspector đã dịch.
 *
 * Hệ thống dưới kiểm thử:
 * - resolveInitialLocale/persistLocale: đọc/ghi locale vào localStorage; thiếu hoặc giá trị
 *   lạ phải rơi về mặc định "vi" (tiếng Việt) thay vì để giao diện trống.
 * - DICTIONARY: hai ngôn ngữ phải có cùng cấu trúc khóa, mọi giá trị là chuỗi không rỗng,
 *   để không xuất hiện chữ thô hoặc key thiếu khi đổi ngôn ngữ.
 * - Các khóa kết thúc bằng "Btn" phải ngắn 1-3 từ (quy ước nhãn nút gọn trên giao diện).
 * - Mỗi bước PAKE có id ổn định và bản dịch vi/en khớp với nhãn fallback tiếng Anh.
 *
 * Tổ chức: test đầu kiểm tra locale/hàm lấy bản dịch; giữa kiểm tra tính toàn vẹn từ điển
 * bằng hàm đệ quy; cuối kiểm tra liên kết với protocolEventBus.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DICTIONARY,
  getTranslations,
  persistLocale,
  resolveInitialLocale,
} from "./i18n";
import { protocolEventBus } from "../protocol/event-bus";

// Storage giả (Map) cài đặt đầy đủ interface Storage của trình duyệt.
class MemoryStorage implements Storage {
  private data = new Map<string, string>();
  get length(): number {
    return this.data.size;
  }
  clear(): void {
    this.data.clear();
  }
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.data.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.data.delete(key);
  }
  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }
}

// Kịch bản: storage đã lưu "en" hoặc "vi". Kỳ vọng: khôi phục đúng locale đã lưu.
test("resolveInitialLocale restores persisted locale", () => {
  const storage = new MemoryStorage();
  // Bước 1: locale tiếng Anh đã lưu.
  storage.setItem("crocflow-locale", "en");
  assert.equal(resolveInitialLocale(storage), "en");

  // Bước 2: locale tiếng Việt đã lưu.
  storage.setItem("crocflow-locale", "vi");
  assert.equal(resolveInitialLocale(storage), "vi");
});

// Kịch bản: storage rỗng, chứa locale không hợp lệ ("invalid-lang"), hoặc storage null.
// Kỳ vọng: luôn rơi về "vi" an toàn, không ném lỗi (tránh crash khi localStorage bị chặn).
test("resolveInitialLocale falls back cleanly when empty or malformed", () => {
  const storage = new MemoryStorage();
  // Bước 1: rỗng -> mặc định tiếng Việt.
  assert.equal(resolveInitialLocale(storage), "vi");

  // Bước 2: giá trị lạ -> vẫn tiếng Việt.
  storage.setItem("crocflow-locale", "invalid-lang");
  assert.equal(resolveInitialLocale(storage), "vi");

  // Bước 3: không có storage -> vẫn tiếng Việt.
  assert.equal(resolveInitialLocale(null), "vi");
});

// Kịch bản: ghi lần lượt "en" rồi "vi". Kỳ vọng: khóa "crocflow-locale" phản ánh giá trị mới nhất.
test("persistLocale stores locale cleanly", () => {
  const storage = new MemoryStorage();
  persistLocale("en", storage);
  assert.equal(storage.getItem("crocflow-locale"), "en");
  persistLocale("vi", storage);
  assert.equal(storage.getItem("crocflow-locale"), "vi");
});

// Kịch bản: so sánh đệ quy toàn bộ từ điển vi và en. Kỳ vọng: tập khóa giống hệt nhau ở mọi
// cấp, mọi lá là chuỗi không rỗng. Bảo đảm không sót bản dịch khi thêm khóa mới.
test("all translation keys match between vi and en", () => {
  const vi = DICTIONARY.vi;
  const en = DICTIONARY.en;

  // Hàm đệ quy so sánh cây khóa và kiểm tra kiểu/độ dài giá trị từng lá.
  const compareKeys = (objA: Record<string, any>, objB: Record<string, any>, path = "") => {
    const keysA = Object.keys(objA).sort();
    const keysB = Object.keys(objB).sort();
    assert.deepEqual(
      keysA,
      keysB,
      `Mismatch in translation keys at ${path || "root"}: ${JSON.stringify(keysA)} vs ${JSON.stringify(keysB)}`,
    );

    for (const key of keysA) {
      if (typeof objA[key] === "object" && objA[key] !== null) {
        compareKeys(objA[key], objB[key], `${path}.${key}`);
      } else {
        assert.equal(typeof objA[key], "string", `Key ${path}.${key} in vi is not a string`);
        assert.equal(typeof objB[key], "string", `Key ${path}.${key} in en is not a string`);
        assert.ok(objA[key].length > 0, `Key ${path}.${key} in vi is empty`);
        assert.ok(objB[key].length > 0, `Key ${path}.${key} in en is empty`);
      }
    }
  };

  // Bắt đầu so sánh từ gốc của hai từ điển.
  compareKeys(vi, en);
});

// Kịch bản: lấy bản dịch vi và en. Kỳ vọng: tên ứng dụng giữ nguyên "CrocFlow" ở cả hai,
// còn nhãn tên ngôn ngữ được bản địa hóa đúng ("Tiếng Việt" / "English").
test("getTranslations returns matching translations", () => {
  const viT = getTranslations("vi");
  assert.equal(viT.common.appName, "CrocFlow");
  assert.equal(viT.common.vietnamese, "Tiếng Việt");

  const enT = getTranslations("en");
  assert.equal(enT.common.appName, "CrocFlow");
  assert.equal(enT.common.english, "English");
});

// Kịch bản: duyệt mọi khóa kết thúc bằng "Btn" ở cả hai ngôn ngữ. Kỳ vọng: mỗi nhãn nút
// có 1-3 từ để không tràn nút trên giao diện hẹp (điện thoại/vỏ app).
test("all action button translations strictly enforce 1 to 3 word economy", () => {
  // Hàm đệ quy kiểm đếm số từ của từng nhãn nút ("*Btn").
  const checkButtons = (obj: Record<string, any>, lang: string, path = "") => {
    for (const [key, value] of Object.entries(obj)) {
      if (typeof value === "object" && value !== null) {
        checkButtons(value, lang, `${path}.${key}`);
      } else if (key.endsWith("Btn")) {
        const words = value.trim().split(/\s+/).filter(Boolean);
        assert.ok(
          words.length >= 1 && words.length <= 3,
          `Button label '${value}' at ${path}.${key} in ${lang} has ${words.length} words; expected 1-3 words`,
        );
      }
    }
  };

  // Kiểm tra cả hai bộ từ điển vi và en.
  checkButtons(DICTIONARY.vi, "vi");
  checkButtons(DICTIONARY.en, "en");
});

// Kịch bản: reset protocolEventBus rồi lấy snapshot. Kỳ vọng: đúng 5 bước PAKE, mỗi bước có
// id ổn định trùng step, có nhãn fallback không rỗng, và đều có bản dịch vi/en không rỗng.
// Vì sao quan trọng: inspector hiển thị tiến trình bắt tay PAKE; thiếu khóa dịch sẽ gây lỗi runtime.
test("protocolEventBus PAKE steps map cleanly to localized inspector.pakeSteps", () => {
  // Chuẩn bị: đưa event bus về trạng thái ban đầu để snapshot xác định.
  protocolEventBus.reset();
  const snap = protocolEventBus.getSnapshot();
  assert.ok(snap.pakeSteps.length === 5);

  // Kiểm tra từng bước có id khớp và bản dịch đầy đủ ở cả hai ngôn ngữ.
  for (const step of snap.pakeSteps) {
    assert.ok(step.id, "Step must include stable id");
    assert.equal(step.id, step.step);
    assert.ok(step.label.length > 0, "Step must include English fallback label");
    assert.ok(
      DICTIONARY.vi.inspector.pakeSteps[step.id].length > 0,
      `Missing vi label for step ${step.id}`,
    );
    assert.ok(
      DICTIONARY.en.inspector.pakeSteps[step.id].length > 0,
      `Missing en label for step ${step.id}`,
    );
  }
});
