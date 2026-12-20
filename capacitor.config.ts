/**
 * Cấu hình Capacitor để đóng gói bản web của CrocFlow thành ứng dụng Android (APK).
 * Định nghĩa appId, tên app, thư mục web build, scheme nội bộ và tùy chọn WebView.
 */
import type { CapacitorConfig } from "@capacitor/cli";

const config: CapacitorConfig = {
  // Mã định danh duy nhất của ứng dụng trên Android/iOS (applicationId).
  appId: "app.crocflow.mobile",
  // Tên hiển thị dưới icon trên thiết bị.
  appName: "CrocFlow",
  // Thư mục chứa bundle web đã build (đầu ra của `vite build`).
  webDir: "dist",
  server: {
    // Keep localhost on a secure context for Web Crypto, IndexedDB and service
    // workers. The current Android APK uses its native TCP transport for public
    // Croc relays; http://localhost also retains compatibility with older APKs
    // and optional LAN Bridge Server connections.
    //
    // Trade-off: with `androidScheme: "https"` the page origin is
    // `https://localhost`, and the WebView blocks every `http://` / `ws://`
    // request from it as mixed content. The alternative that keeps https,
    // `android.allowMixedContent: true`, switches the WebView to
    // MIXED_CONTENT_ALWAYS_ALLOW for all hosts and all resource types, which is
    // broader. Serving the bundle as `http://localhost` instead removes the
    // mixed-content problem only for our own requests, and `localhost` is still
    // a secure context, so Web Crypto, IndexedDB and service workers keep
    // working. Cost: the origin changes from https://localhost, so data saved
    // under the old origin (localStorage / IndexedDB) is not carried over.
    // Scheme phục vụ bundle trong WebView: dùng "http" để localhost vẫn là secure context
    // và tránh chặn mixed-content với Bridge Server LAN (đổi origin so với https://localhost).
    androidScheme: "http",
    // Retain cleartext compatibility for optional LAN Bridge Server connections
    // and older APK builds. Direct TCP relay sockets do not use HTTP or WebSocket.
    // Cho phép HTTP không mã hóa (cleartext) — cần cho Bridge Server LAN và APK cũ.
    cleartext: true,
  },
  android: {
    // Không cho phép WebView tải nội dung mixed-content (vì đã dùng scheme http ở trên).
    allowMixedContent: false,
    // Ghi nhận input bàn phím/cảm ứng đúng cách trong WebView.
    captureInput: true,
    // Tắt debug WebView trong bản phát hành cho gọn & an toàn.
    webContentsDebuggingEnabled: false,
  },
};

// Xuất cấu hình cho Capacitor CLI đọc.
export default config;
