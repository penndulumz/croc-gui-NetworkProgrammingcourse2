// =============================================================================
// src/lib/android-native-bridge.ts — Kiểu & tiện ích cho cầu native Android
// =============================================================================
// Mô tả interface `window.CrocDirectTcp` do lớp Java CrocDirectTcpBridge gắn vào
// WebView, và cung cấp hàm lưu tệp Blob vào thư mục Downloads của Android qua
// cầu đó. Chỉ dùng khi chạy trong APK Capacitor; trên web các hàm trả false/không
// có hiệu lực.
// =============================================================================

/** Hợp đồng của đối tượng Java được expose qua addJavascriptInterface(..., "CrocDirectTcp"). */
export interface AndroidNativeBridge {
  /** Mở kết nối TCP tới host:port với id do JS cấp. */
  connect(connectionId: string, host: string, port: number): void;
  /** Gửi dữ liệu nhị phân đã mã hóa Base64 qua kết nối. */
  send(connectionId: string, base64Data: string): void;
  /** Đóng kết nối theo id. */
  close(connectionId: string): void;
  /** Lưu tệp vào Downloads; trả chuỗi JSON {saved, path|error} (tùy chọn — bản APK cũ có thể thiếu). */
  saveFile?(filename: string, mimeType: string, base64Data: string): string;
}

// Bổ sung kiểu toàn cục cho window để TypeScript biết thuộc tính native do Java chèn.
declare global {
  interface Window {
    CrocDirectTcp?: AndroidNativeBridge;
  }
}

/** Kiểm tra APK có cung cấp hàm saveFile hay không (phân biệt bản APK hỗ trợ lưu tệp). */
export function hasAndroidFileSaver() {
  return typeof window !== "undefined" && typeof window.CrocDirectTcp?.saveFile === "function";
}

/**
 * Mã hóa Uint8Array sang Base64 an toàn với mảng lớn:
 * duyệt từng khối 0x8000 (32KB) để tránh tràn ngăn xếp khi spread quá nhiều đối số
 * vào String.fromCharCode, rồi gọi btoa trên chuỗi nhị phân kết quả.
 */
function toBase64(bytes: Uint8Array) {
  let binary = "";
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + stride, bytes.length)));
  }
  return btoa(binary);
}

/** Saves a completed file to Android's public Downloads folder via MediaStore. */
/**
 * Lưu tệp hoàn chỉnh vào Downloads trên Android thông qua cầu native (MediaStore).
 * Đầu vào: filename, blob.
 * Đầu ra : true nếu đã lưu thành công; false nếu nền tảng không hỗ trợ (không phải
 *          APK Android, hoặc Android < 10 — Java trả supported:false).
 * Ném lỗi: nếu JSON trả về không hợp lệ hoặc Java báo saved=false kèm error.
 *
 * Luồng:
 *   1. Lấy hàm saveFile từ window.CrocDirectTcp; thiếu -> false (fallback web).
 *   2. Đọc Blob thành byte và mã hóa Base64.
 *   3. Gọi saveFile.call(...) để giữ đúng `this` là đối tượng native.
 *   4. Parse JSON kết quả; xử lý 3 trường hợp: không hỗ trợ / lỗi / thành công.
 */
export async function saveBlobToAndroidDownloads(filename: string, blob: Blob) {
  // Bước 1: kiểm tra cầu native có hàm saveFile.
  const saveFile = window.CrocDirectTcp?.saveFile;
  if (!saveFile) return false;

  // Bước 2: chuyển Blob sang Uint8Array rồi Base64 để truyền qua cầu JS.
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const resultJson = saveFile.call(
    window.CrocDirectTcp,
    filename,
    // Nếu Blob không có type thì gửi MIME chung application/octet-stream.
    blob.type || "application/octet-stream",
    toBase64(bytes),
  );
  // Bước 3: parse phản hồi JSON từ Java; JSON hỏng -> báo lỗi giao tiếp.
  let result: { saved?: boolean; supported?: boolean; error?: string };
  try {
    result = JSON.parse(resultJson) as { saved?: boolean; supported?: boolean; error?: string };
  } catch {
    throw new Error("Android không trả về trạng thái lưu tệp hợp lệ.");
  }
  // Bước 4: phân loại kết quả.
  // supported === false: thiết bị không hỗ trợ (Android < 10) -> để caller fallback.
  if (result.supported === false) return false;
  // Không lưu được vì lỗi thực sự -> ném lỗi kèm message từ native.
  if (!result.saved) throw new Error(result.error || "Android không thể lưu tệp.");
  return true;
}
