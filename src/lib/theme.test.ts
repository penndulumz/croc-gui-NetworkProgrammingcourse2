/**
 * Kiểm thử lưu trữ giao diện: theme sáng/tối (src/lib/theme.ts).
 *
 * Hệ thống dưới kiểm thử: resolveInitialTheme ưu tiên lựa chọn đã lưu của người dùng,
 * nếu chưa có hoặc không hợp lệ thì theo tùy chọn hệ điều hành; toggleThemeMode đảo sáng/tối;
 * persistTheme ghi lại. Yêu cầu: không văng lỗi khi storage rỗng hoặc chứa rác.
 *
 * Tổ chức: 3 test với storage giả trong bộ nhớ.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  persistTheme,
  resolveInitialTheme,
  THEME_STORAGE_KEY,
  toggleThemeMode,
} from "./theme.ts";

// Helper tạo đối tượng Storage tối giản bằng Map để cô lập test khỏi localStorage trình duyệt.
function makeMemoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

// Kịch bản: storage đã có "light" hoặc "dark" trong khi hệ điều hành ưu tiên ngược lại.
// Kỳ vọng: lựa chọn đã lưu thắng tùy chọn hệ điều hành (giữ trải nghiệm người dùng).
test("resolveInitialTheme restores persisted preference over OS default", () => {
  // Chuẩn bị: lưu "light" nhưng OS là dark -> vẫn trả "light".
  const storage = makeMemoryStorage();
  storage.setItem(THEME_STORAGE_KEY, "light");
  assert.equal(resolveInitialTheme(storage, true), "light");

  // Chuẩn bị: lưu "dark" nhưng OS là light -> vẫn trả "dark".
  storage.setItem(THEME_STORAGE_KEY, "dark");
  assert.equal(resolveInitialTheme(storage, false), "dark");
});

// Kịch bản: storage rỗng hoặc chứa giá trị lạ ("neon"). Kỳ vọng: rơi về theme hệ điều hành
// (darkMode true -> "dark", false -> "light"), không lỗi.
test("resolveInitialTheme falls back to system preference when storage is empty or invalid", () => {
  const storage = makeMemoryStorage();
  // Bước 1: chưa lưu gì -> dùng tùy chọn OS.
  assert.equal(resolveInitialTheme(storage, true), "dark");
  assert.equal(resolveInitialTheme(storage, false), "light");

  // Bước 2: giá trị không hợp lệ bị bỏ qua -> vẫn dùng tùy chọn OS.
  storage.setItem(THEME_STORAGE_KEY, "neon");
  assert.equal(resolveInitialTheme(storage, false), "light");
});

// Kịch bản: đảo từ "dark" sang "light", lưu lại và đọc lại. Kỳ vọng: đảo đúng và
// giá trị lưu được ưu tiên hơn OS dark khi khởi động lại.
test("toggleThemeMode and persistTheme round-trip cleanly", () => {
  const storage = makeMemoryStorage();
  const next = toggleThemeMode("dark");
  assert.equal(next, "light");
  persistTheme(next, storage);
  assert.equal(resolveInitialTheme(storage, true), "light");
});
