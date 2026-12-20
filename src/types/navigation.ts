/**
 * navigation.ts
 * ---------------------------------------------------------------------------
 * Định nghĩa mô hình điều hướng dùng chung cho ứng dụng CrocFlow.
 *
 * File cung cấp:
 * - Kiểu `NavDestinationId`: tập ID cố định của 5 tab/màn hình chính.
 * - Giao diện `NavDestination`: mô tả đầy đủ một mục điều hướng đã bản địa hóa.
 * - Hàm `getNavDestinations(locale)`: trả về danh sách mục điều hướng theo
 *   ngôn ngữ hiện tại (dùng cho AppShell và các nơi cần breadcrumb/label).
 * - Hằng `NAV_DESTINATIONS`: bản fallback tiếng Việt giữ lại để tương thích ngược.
 */
import type { Locale } from "../lib/i18n";
import { getTranslations } from "../lib/i18n";

/**
 * ID định danh cho 5 điểm đến điều hướng chính:
 * - "send": gửi tệp.
 * - "receive": nhận tệp.
 * - "relays": quản lý/hồ sơ relay.
 * - "history": lịch sử truyền tệp.
 * - "docs": tài liệu & hướng dẫn (hướng dẫn sử dụng, cài đặt).
 */
export type NavDestinationId = "send" | "receive" | "relays" | "history" | "docs";

/**
 * Mô tả một mục điều hướng đã được bản địa hóa.
 * Mỗi trường là chuỗi đã dịch theo locale hiện tại.
 */
export interface NavDestination {
  /** ID định danh điểm đến, dùng để so khớp tab đang active. */
  id: NavDestinationId;
  /** Nhãn đầy đủ của mục điều hướng. */
  label: string;
  /** Nhãn ngắn dùng trong thanh tab/nav (desktop, mobile, breadcrumb). */
  shortLabel: string;
  /** Chuỗi hiển thị trên breadcrumb của trang. */
  breadcrumb: string;
  /** Mô tả ngắn về chức năng của trang. */
  summary: string;
}

/**
 * Tạo danh sách 5 điểm đến điều hướng theo ngôn ngữ `locale`.
 * Lấy bộ từ điển từ getTranslations(locale) rồi ghép từng mục theo thứ tự
 * cố định: send → receive → relays → history → docs.
 */
export function getNavDestinations(locale: Locale): NavDestination[] {
  // Bước 1: Lấy bộ từ điển theo locale để truy cập nhóm chuỗi `nav`.
  const t = getTranslations(locale);
  // Bước 2: Trả về danh sách 5 mục điều hướng với nhãn đã bản địa hóa.
  return [
    {
      id: "send",
      label: t.nav.send,
      shortLabel: t.nav.sendShort,
      breadcrumb: t.nav.sendShort,
      summary: t.nav.sendSummary,
    },
    {
      id: "receive",
      label: t.nav.receive,
      shortLabel: t.nav.receiveShort,
      breadcrumb: t.nav.receiveShort,
      summary: t.nav.receiveSummary,
    },
    {
      id: "relays",
      label: t.nav.relays,
      shortLabel: t.nav.relaysShort,
      breadcrumb: t.nav.relaysShort,
      summary: t.nav.relaysSummary,
    },
    {
      id: "history",
      label: t.nav.history,
      shortLabel: t.nav.historyShort,
      breadcrumb: t.nav.historyShort,
      summary: t.nav.historySummary,
    },
    {
      id: "docs",
      label: t.nav.docs,
      shortLabel: t.nav.docsShort,
      breadcrumb: t.nav.docsShort,
      summary: t.nav.docsSummary,
    },
  ];
}

/**
 * Bản fallback tĩnh tiếng Việt của danh sách điều hướng.
 * Giữ lại để tương thích ngược với code cũ từng import trực tiếp hằng này;
 * code mới nên dùng getNavDestinations(locale) để có bản dịch động.
 */
/** Legacy fallback export for backward compatibility */
export const NAV_DESTINATIONS: NavDestination[] = getNavDestinations("vi");
