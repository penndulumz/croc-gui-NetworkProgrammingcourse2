/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

/**
 * vite-env.d.ts
 * ---------------------------------------------------------------------------
 * Khai báo kiểu TypeScript cho môi trường Vite và PWA của CrocFlow.
 *
 * - Hai dòng triple-slash ở trên nạp kiểu toàn cục:
 *   + vite/client: import.meta.env, import.meta.hot, asset imports...
 *   + vite-plugin-pwa/client: các API đăng ký service worker/PWA của plugin.
 * - `CrocRuntimeConfig`: cấu hình runtime có thể được nhúng vào window lúc chạy
 *   (ví dụ bởi local server/bridge), cho phép ghi đè URL bridge, relay cục bộ,
 *   danh sách địa chỉ relay và mật khẩu relay mà không cần build lại.
 * - Khối `declare global`:
 *   + Bổ sung biến môi trường VITE_CROCFLOW_BRIDGE_ORIGIN vào ImportMetaEnv.
 *   + Khai báo Window.__CROC_RUNTIME_CONFIG__ để truy cập cấu hình runtime an toàn kiểu.
 * - `export {}` biến file thành module để `declare global` hoạt động đúng.
 */
interface CrocRuntimeConfig {
  /** URL gốc của bridge cục bộ (nếu có). */
  bridgeURL?: string;
  /** URL của relay kép cục bộ dùng cho chế độ local lab (nếu có). */
  localDualRelayURL?: string;
  /** Danh sách địa chỉ relay tùy chỉnh có thể ghi đè mặc định. */
  relayAddresses?: string[];
  /** Mật khẩu relay tùy chỉnh (nếu có). */
  relayPassword?: string;
}

declare global {
  /** Biến môi trường Vite có tiền tố VITE_ được nhúng lúc build. */
  interface ImportMetaEnv {
    /** Origin của bridge CrocFlow; tùy chọn, dùng khi chạy qua Vite env. */
    readonly VITE_CROCFLOW_BRIDGE_ORIGIN?: string;
  }

  /** Mở rộng Window để chứa cấu hình runtime do server nhúng vào trang. */
  interface Window {
    /** Đối tượng cấu hình runtime toàn cục, có thể không tồn tại. */
    __CROC_RUNTIME_CONFIG__?: CrocRuntimeConfig;
  }
}

export {};
