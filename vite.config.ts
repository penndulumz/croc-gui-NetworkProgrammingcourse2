/**
 * Cấu hình Vite cho CrocFlow (build web, PWA và dev server).
 * - resolve.dedupe / optimizeDeps: tránh trùng lặp React và pre-bundle sẵn các thư viện hay dùng.
 * - plugins: React (JSX/Fast Refresh), Tailwind CSS v4, và VitePWA (service worker + manifest).
 * - server.hmr: tắt HMR để ổn định trong môi trường chạy/đóng gói của dự án.
 */
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  resolve: {
    // Ép Vite chỉ dùng một bản react/react-dom duy nhất (tránh lỗi hooks khi có bản lồng nhau).
    dedupe: ["react", "react-dom"],
  },
  optimizeDeps: {
    // Danh sách dependency được pre-bundle ngay khi dev để tránh reload giữa chừng.
    include: [
      "react",
      "react-dom",
      "react-dom/client",
      "react/jsx-runtime",
      "react/jsx-dev-runtime",
      "lucide-react",
      "qrcode.react",
      "lossless-json",
    ],
  },
  plugins: [
    // Hỗ trợ JSX + React Fast Refresh.
    react(),
    // Tích hợp Tailwind CSS v4 qua plugin chính thức (xử lý @import "tailwindcss").
    tailwindcss(),
    // Sinh service worker (Workbox) & manifest để cài đặt như PWA.
    VitePWA({
      // Tự động cập nhật service worker mới và reload khi có phiên bản mới.
      registerType: "autoUpdate",
      // Các asset tĩnh ngoài bundle JS/CSS cần được chép/đưa vào precache.
      includeAssets: [
        "icon.svg",
        "icon-maskable.svg",
        "favicon.ico",
        "favicon-16x16.png",
        "favicon-32x32.png",
        "apple-touch-icon.png",
        "pwa-192x192.png",
        "pwa-512x512.png",
        "pwa-maskable-512x512.png",
      ],
      // Web App Manifest: thông tin hiển thị khi cài ứng dụng lên thiết bị.
      manifest: {
        id: "/", // Định danh cố định của PWA trong phạm vi site.
        name: "CrocFlow — Encrypted File Transfer",
        short_name: "CrocFlow",
        description:
          "End-to-end encrypted file transfer app compatible with croc CLI — folder transfers, dual-relay streaming, and browser resume.",
        // Màu thanh tiêu đề và màu nền splash screen (khớp nền tối #0F172A).
        theme_color: "#0F172A",
        background_color: "#0F172A",
        // Chạy dạng cửa sổ riêng, không có thanh địa chỉ trình duyệt.
        display: "standalone",
        start_url: "/",
        scope: "/",
        // Bộ icon cho PWA: 2 icon chuẩn (any) và 1 icon maskable cho Android.
        icons: [
          {
            src: "/pwa-192x192.png",
            sizes: "192x192",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/pwa-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "any",
          },
          {
            src: "/pwa-maskable-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      // Cấu hình Workbox: precache asset build và cache runtime cho Google Fonts.
      workbox: {
        // Các loại file trong dist sẽ được đưa vào precache để chạy offline.
        globPatterns: ["**/*.{js,css,html,ico,png,svg,woff,woff2}"],
        // Không trả về index.html cho các đường dẫn API/WebSocket/health/config
        // (tránh service worker "nuốt" request động khi offline).
        navigateFallbackDenylist: [/^\/api\//, /^\/ws/, /^\/healthz/, /^\/config\.js/],
        runtimeCaching: [
          // Cache CSS phông chữ từ Google Fonts: ưu tiên cache, tối đa 10 bản, 1 năm.
          {
            urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "google-fonts-cache",
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              // Chấp nhận response opaque (0) và 200 OK.
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          // Cache file phông chữ thực tế từ fonts.gstatic.com: cùng chiến lược CacheFirst.
          {
            urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
            handler: "CacheFirst",
            options: {
              cacheName: "gstatic-fonts-cache",
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
        ],
      },
      // Bật service worker cả ở chế độ dev, dùng ES module cho dễ debug.
      devOptions: {
        enabled: true,
        type: "module",
      },
    }),
  ],
  server: {
    // Tắt Hot Module Replacement để tránh reload/websocket nhiễu khi phát triển local.
    hmr: false,
  },
});
