/**
 * Tiện ích quản lý chế độ giao diện (Sáng/Tối) cho CrocFlow.
 * Cung cấp đọc/ghi localStorage an toàn, suy ra theme ban đầu và áp dụng class `dark` lên <html>.
 * Không phụ thuộc React — có thể dùng ở mọi nơi (kể cả trước khi app mount).
 */

// Hai chế độ giao diện được hỗ trợ.
export type ThemeMode = "light" | "dark";

// Khóa lưu trong localStorage để nhớ lựa chọn theme giữa các phiên.
export const THEME_STORAGE_KEY = "crocflow-theme";

/**
 * Giao diện tối thiểu của Web Storage (localStorage/sessionStorage) hoặc đối tượng giả lập trong test.
 * Chỉ yêu cầu đúng 2 phương thức cần dùng nên dễ mock và tránh phụ thuộc kiểu DOM.
 */
export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Xác định theme ban đầu khi ứng dụng khởi động.
 * @param storage - Nơi lưu trữ (thường là localStorage); có thể null nếu không truy cập được.
 * @param prefersDark - Giá trị dự phòng khi chưa có lựa chọn đã lưu (mặc định: tối).
 * @returns "light" hoặc "dark".
 */
export function resolveInitialTheme(
  storage?: StorageLike | null,
  prefersDark = true,
): ThemeMode {
  try {
    // Bước 1: Đọc giá trị đã lưu; chỉ chấp nhận đúng chuỗi hợp lệ "light"/"dark".
    const saved = storage?.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") {
      return saved;
    }
  } catch {
    // Ignore storage access errors in restricted environments
    // (bỏ qua lỗi khi trình duyệt chặn truy cập storage, ví dụ chế độ riêng tư).
  }
  // Bước 2: Chưa có lựa chọn hợp lệ → dùng mặc định theo `prefersDark`.
  return prefersDark ? "dark" : "light";
}

/**
 * Đảo ngược theme hiện tại: dark -> light và ngược lại.
 * @param current - Theme hiện tại.
 * @returns Theme đối lập.
 */
export function toggleThemeMode(current: ThemeMode): ThemeMode {
  return current === "dark" ? "light" : "dark";
}

/**
 * Lưu theme đã chọn vào storage để nhớ cho lần mở sau.
 * Lỗi ghi (hết quota, bị chặn) được bỏ qua để không làm hỏng UI.
 */
export function persistTheme(mode: ThemeMode, storage?: StorageLike | null): void {
  try {
    storage?.setItem(THEME_STORAGE_KEY, mode);
  } catch {
    // Ignore storage write errors
  }
}

/**
 * Áp dụng theme lên tài liệu HTML:
 * - Bật/tắt class `dark` trên thẻ <html> (Tailwind dùng class này cho biến thể dark).
 * - Cập nhật `color-scheme` để thanh cuộn/control gốc của trình duyệt khớp theme.
 * Không làm gì nếu chạy ngoài môi trường có DOM (SSR).
 */
export function applyThemeToDocument(mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  const isDark = mode === "dark";
  document.documentElement.classList.toggle("dark", isDark);
  document.documentElement.style.colorScheme = mode;
}
