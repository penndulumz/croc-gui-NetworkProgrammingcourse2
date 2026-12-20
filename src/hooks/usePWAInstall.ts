/**
 * Hook phát hiện khả năng cài đặt PWA và trạng thái mạng.
 *
 * - usePWAInstall(): theo dõi sự kiện `beforeinstallprompt` / `appinstalled`,
 *   phát hiện app đã được cài hoặc đang chạy trong môi trường native/desktop
 *   (Capacitor, Electron, iOS standalone...), và cung cấp hàm kích hoạt hộp thoại cài đặt.
 * - useOnlineStatus(): trả về trạng thái online/offline theo dõi qua sự kiện trình duyệt.
 */
import { useState, useEffect, useCallback, useRef } from "react";

/**
 * Kiểu sự kiện `beforeinstallprompt` của Chrome/Edge (không có trong lib.dom chuẩn).
 * Cho phép hoãn prompt mặc định để hiển thị nút cài đặt tùy chỉnh trong UI.
 */
interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: "accepted" | "dismissed";
    platform: string;
  }>;
  prompt(): Promise<void>;
}

// Bổ sung kiểu sự kiện trên WindowEventMap để addEventListener nhận đúng kiểu.
declare global {
  interface WindowEventMap {
    beforeinstallprompt: BeforeInstallPromptEvent;
  }
}

/**
 * Mở rộng Window với các cờ đánh dấu môi trường chạy:
 * - Capacitor: cầu nối app native.
 * - CrocDirectTcp / crocDesktop: cờ do bản desktop/Android nhúng vào.
 * - MSStream: nhận diện Windows Phone IE cũ (không phải iOS dù UA có "iPhone").
 */
type InstalledWindow = Window & {
  Capacitor?: { isNativePlatform?: () => boolean };
  CrocDirectTcp?: unknown;
  crocDesktop?: unknown;
  MSStream?: unknown;
};

/**
 * Mở rộng Navigator với các API không chuẩn:
 * - standalone: cờ iOS Safari khi mở từ màn hình chính.
 * - getInstalledRelatedApps: API Chrome trả danh sách app liên quan đã cài.
 */
type InstalledNavigator = Navigator & {
  standalone?: boolean;
  getInstalledRelatedApps?: () => Promise<unknown[]>;
};

// Các truy vấn media phát hiện app đang chạy dạng "đã cài" (cửa sổ độc lập).
const DISPLAY_MODE_QUERIES = [
  "(display-mode: standalone)",
  "(display-mode: window-controls-overlay)",
  "(display-mode: minimal-ui)",
] as const;

/**
 * Phát hiện đồng bộ xem CrocFlow có đang chạy như ứng dụng đã cài hay không.
 * Kiểm tra lần lượt: display-mode, iOS standalone, Capacitor native,
 * cờ desktop nhúng, và User-Agent Electron.
 * @returns true nếu phát hiện dấu hiệu đã cài/đang chạy native.
 */
function detectInstalledApp(): boolean {
  // Bước 1: Bảo vệ môi trường không có DOM (SSR/test).
  if (typeof window === "undefined") return false;
  const win = window as InstalledWindow;
  const nav = window.navigator as InstalledNavigator;

  // Bước 2: Kiểm tra các chế độ hiển thị cửa sổ độc lập qua matchMedia.
  if (typeof window.matchMedia === "function") {
    for (const query of DISPLAY_MODE_QUERIES) {
      if (window.matchMedia(query).matches) return true;
    }
  }

  // Bước 3: Kiểm tra cờ standalone của iOS Safari (đã thêm vào màn hình chính).
  if (nav.standalone === true) return true;

  // Bước 4: Kiểm tra app chạy trong Capacitor native (bọc try vì bridge có thể lỗi).
  try {
    if (win.Capacitor?.isNativePlatform?.() === true) return true;
  } catch {
    // Ignore malformed Capacitor bridge
  }
  // Bước 5: Kiểm tra cờ do bản desktop/Android nhúng vào window.
  if (win.CrocDirectTcp !== undefined) return true;
  if (win.crocDesktop !== undefined) return true;

  // Bước 6: Kiểm tra User-Agent Electron (bản desktop đóng gói Chromium).
  if (typeof nav.userAgent === "string" && nav.userAgent.includes("Electron")) {
    return true;
  }

  // Bước 7: Không có dấu hiệu nào → coi như chưa cài.
  return false;
}

/**
 * Hook cung cấp thông tin và hành động cài đặt PWA.
 * @returns
 * - canInstall: có thể hiện nút cài đặt (có prompt đã hoãn và chưa cài).
 * - isInstalled: ứng dụng đã được cài/đang chạy native hay chưa.
 * - isIOS: đang là iOS chưa cài (cần hướng dẫn thủ công thay vì prompt).
 * - promptInstall: kích hoạt hộp thoại cài đặt; trả về true nếu người dùng đồng ý.
 */
export function usePWAInstall() {
  // Sự kiện prompt đã hoãn lại; null khi chưa có hoặc đã dùng xong.
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  // Cờ ref ghi nhận đã xác nhận cài trong phiên này (không gây re-render, tránh bị ghi đè).
  const confirmedInstalledRef = useRef(false);
  // Trạng thái cài đặt, khởi tạo một lần bằng phát hiện đồng bộ (lazy initializer).
  const [isInstalled, setIsInstalled] = useState<boolean>(() => detectInstalledApp());

  // Nhận diện iOS (iPad/iPhone/iPod) nhưng loại trừ Windows Phone dùng MSStream.
  const isIOS =
    typeof navigator !== "undefined" &&
    /iPad|iPhone|iPod/.test(navigator.userAgent) &&
    !(window as InstalledWindow).MSStream;

  // Đăng ký các listener theo dõi cài đặt & thay đổi display-mode trong suốt vòng đời component.
  useEffect(() => {
    // Cờ hủy để tránh cập nhật state sau khi component unmount / effect bị dọn.
    let cancelled = false;

    // Đồng bộ lại trạng thái cài đặt khi display-mode thay đổi.
    const syncInstalled = () => {
      if (cancelled) return;
      if (confirmedInstalledRef.current || detectInstalledApp()) {
        setIsInstalled(true);
      } else {
        setIsInstalled(false);
      }
    };

    // Chặn prompt mặc định của trình duyệt và lưu lại để dùng khi người dùng bấm nút.
    const handleBeforeInstall = (e: BeforeInstallPromptEvent) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };

    // Khi app được cài xong: đánh dấu đã cài, ẩn prompt.
    const handleInstalled = () => {
      confirmedInstalledRef.current = true;
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    // Bước 1: Lắng nghe sự kiện cài đặt của trình duyệt.
    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    window.addEventListener("appinstalled", handleInstalled);

    // Bước 2: Lắng nghe thay đổi của các media query display-mode để tự cập nhật trạng thái.
    const mediaQueries =
      typeof window.matchMedia === "function"
        ? DISPLAY_MODE_QUERIES.map((q) => window.matchMedia(q))
        : [];
    for (const mq of mediaQueries) {
      mq.addEventListener("change", syncInstalled);
    }

    // Bước 3: Hỏi API Chrome xem có app liên quan đã cài chưa (bỏ qua lỗi ở iframe/ngữ cảnh hạn chế).
    const nav = window.navigator as InstalledNavigator;
    if (typeof nav.getInstalledRelatedApps === "function") {
      void nav
        .getInstalledRelatedApps()
        .then((apps) => {
          if (!cancelled && Array.isArray(apps) && apps.length > 0) {
            confirmedInstalledRef.current = true;
            setIsInstalled(true);
          }
        })
        .catch(() => {
          // Ignore browsers where getInstalledRelatedApps throws in non-top-level contexts
        });
    }

    // Bước 4: Dọn dẹp toàn bộ listener khi unmount để tránh rò rỉ bộ nhớ.
    return () => {
      cancelled = true;
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
      window.removeEventListener("appinstalled", handleInstalled);
      for (const mq of mediaQueries) {
        mq.removeEventListener("change", syncInstalled);
      }
    };
  }, []);

  /**
   * Hiển thị hộp thoại cài đặt gốc của trình duyệt và chờ người dùng quyết định.
   * @returns true nếu người dùng chấp nhận cài đặt, ngược lại false.
   */
  const promptInstall = useCallback(async () => {
    // Bước 1: Không có prompt khả dụng → thất bại.
    if (!deferredPrompt) return false;
    // Bước 2: Gọi prompt và chờ kết quả lựa chọn của người dùng.
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    // Bước 3: Nếu chấp nhận, đánh dấu đã cài; sau đó xóa prompt (chỉ dùng được một lần).
    if (outcome === "accepted") {
      confirmedInstalledRef.current = true;
      setIsInstalled(true);
    }
    setDeferredPrompt(null);
    return outcome === "accepted";
  }, [deferredPrompt]);

  // Giá trị trả về cho UI; isIOS chỉ true khi là iOS và chưa cài (để hiện hướng dẫn thủ công).
  return {
    canInstall: !!deferredPrompt && !isInstalled,
    isInstalled,
    isIOS: isIOS && !isInstalled,
    promptInstall,
  };
}

/**
 * Hook theo dõi trạng thái trực tuyến/ngoại tuyến của trình duyệt.
 * Khởi tạo từ navigator.onLine và cập nhật qua sự kiện `online` / `offline`.
 * @returns true nếu đang online.
 */
export function useOnlineStatus(): boolean {
  // Mặc định true nếu không có navigator (SSR), ngược lại đọc navigator.onLine.
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );

  // Đăng ký listener online/offline khi mount và gỡ khi unmount.
  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  return isOnline;
}
