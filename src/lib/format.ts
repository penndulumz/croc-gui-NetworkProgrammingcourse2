/**
 * format.ts — Các hàm định dạng hiển thị dùng chung cho toàn bộ giao diện CrocFlow.
 *
 * Mục đích:
 * - Chuyển đổi số liệu kỹ thuật (byte, tốc độ, timestamp) thành chuỗi thân thiện với người dùng.
 * - Tập trung logic tải tệp xuống (văn bản / nhị phân) tại một nơi, có nhánh đặc biệt cho Android.
 *
 * Lưu ý: File này thuần tiện ích (pure helpers), không giữ trạng thái, không phụ thuộc React.
 */

import { hasAndroidFileSaver, saveBlobToAndroidDownloads } from "./android-native-bridge";

/**
 * Định dạng số byte thành chuỗi dễ đọc (B, KB, MB, GB) theo cơ số 1024 (binary).
 *
 * Đầu vào:
 * - bytes: số byte cần định dạng (có thể âm, NaN, Infinity do dữ liệu chưa sẵn sàng).
 *
 * Đầu ra:
 * - Chuỗi dạng "1.50 MB", "350 KB", "0 B".
 *
 * Quy tắc làm tròn:
 * - Đơn vị B (unitIndex === 0): không lấy phần thập phân.
 * - Giá trị >= 100: 0 chữ số thập phân.
 * - Giá trị >= 10: 1 chữ số thập phân.
 * - Còn lại: 2 chữ số thập phân.
 */
export function formatBytes(bytes: number): string {
  // Bước 1: Chặn đầu vào không hợp lệ hoặc không dương -> trả về "0 B".
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  // Bước 2: Danh sách đơn vị tăng dần và giá trị khởi điểm theo byte.
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  // Bước 3: Chia dần cho 1024 cho tới khi nhỏ hơn 1024 hoặc chạm đơn vị lớn nhất.
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  // Bước 4: Chọn số chữ số thập phân phù hợp với độ lớn và ghép chuỗi kết quả.
  const digits = unitIndex === 0 ? 0 : value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

// Tái xuất formatSpeed từ metrics.ts để nơi khác chỉ cần import từ "../lib/format".
export { formatSpeed } from "./metrics";

/**
 * Định dạng timestamp (ms kể từ epoch) thành giờ ngắn gọn HH:MM:SS theo locale vi-VN.
 *
 * Dùng cho nhật ký sự kiện (Event Stream), mốc thời gian từng bước bắt tay PAKE,
 * và dòng thời gian trong báo cáo Markdown xuất ra từ ProtocolInspector.
 */
export function formatTimeShort(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString("vi-VN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/**
 * Định dạng timestamp thành ngày giờ đầy đủ dd/MM/yyyy HH:mm theo locale vi-VN.
 *
 * Dùng cho danh sách lịch sử truyền tệp và các nhãn thời gian cần ngày tháng rõ ràng.
 */
export function formatDateTimeVi(timestamp: number): string {
  return new Date(timestamp).toLocaleString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Tạo và kích hoạt tải xuống một tệp văn bản (mặc định Markdown UTF-8) từ trình duyệt.
 *
 * Đầu vào:
 * - filename: tên tệp người dùng nhận được.
 * - content: nội dung văn bản.
 * - mimeType: kiểu MIME (mặc định "text/markdown;charset=utf-8").
 *
 * Cơ chế:
 * - Tạo Blob từ nội dung -> Object URL -> thẻ <a download> ẩn -> click -> dọn dẹp.
 */
export function downloadTextFile(filename: string, content: string, mimeType = "text/markdown;charset=utf-8") {
  // Bước 1: Đóng gói nội dung thành Blob với MIME tương ứng.
  const blob = new Blob([content], { type: mimeType });
  // Bước 2: Sinh URL tạm trỏ tới Blob trong bộ nhớ.
  const url = URL.createObjectURL(blob);
  // Bước 3: Tạo thẻ <a> ẩn, gắn URL và tên tệp, chèn vào DOM rồi kích hoạt click.
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Bước 4: Thu hồi Object URL sau 1 giây để tránh rò rỉ bộ nhớ.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Tạo và kích hoạt tải xuống một tệp nhị phân (mặc định MIME application/octet-stream).
 *
 * Đầu vào:
 * - filename: tên tệp đầu ra.
 * - bytes: nội dung nhị phân (Uint8Array).
 * - mimeType: kiểu MIME (mặc định "application/octet-stream").
 *
 * Đặc biệt:
 * - Sao chép dữ liệu sang Uint8Array mới để đảm bảo Blob sở hữu buffer độc lập
 *   (tránh lỗi khi bytes là view trên SharedArrayBuffer hoặc buffer lớn hơn).
 * - Trên Android (Capacitor), ưu tiên cầu nối native để lưu vào thư mục Downloads.
 * - Trên trình duyệt thường, dùng kỹ thuật Object URL + thẻ <a download>.
 */
export function downloadBinaryFile(filename: string, bytes: Uint8Array, mimeType = "application/octet-stream") {
  // Bước 1: Sao chép dữ liệu sang buffer riêng rồi bọc thành Blob.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy.buffer], { type: mimeType });
  // Bước 2: Nhánh Android native — giao cho bridge lưu tệp, báo lỗi nếu thất bại.
  if (hasAndroidFileSaver()) {
    void saveBlobToAndroidDownloads(filename, blob).catch((error: unknown) => {
      window.alert(`Không thể lưu tệp: ${error instanceof Error ? error.message : String(error)}`);
    });
    return;
  }
  // Bước 3: Nhánh trình duyệt — tạo Object URL và kích hoạt thẻ <a> tải xuống.
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Bước 4: Giải phóng Object URL sau 1 giây.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
