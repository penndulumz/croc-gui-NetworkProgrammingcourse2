// ============================================================================
// PWAInstallButton.tsx — Nút cài đặt ứng dụng PWA và chỉ báo trạng thái offline.
//   - PWAInstallButton: dùng hook usePWAInstall; nếu trình duyệt hỗ trợ prompt cài đặt
//     thì gọi promptInstall(), ngược lại mở modal hướng dẫn thủ công (iOS hoặc
//     Android/desktop). Khi đã cài (isInstalled) thì ẩn hoàn toàn.
//   - OfflineIndicator: dùng hook useOnlineStatus; chỉ hiện banner cảnh báo khi mất mạng.
// ============================================================================
import { useEffect, useState } from "react";
import { Download, Share, X, WifiOff } from "lucide-react";
import { usePWAInstall, useOnlineStatus } from "../hooks/usePWAInstall";
import { getTranslations, type Locale } from "../lib/i18n";

// Props của PWAInstallButton.
export interface PWAInstallButtonProps {
  /** Biến thể gọn (chỉ icon + nhãn ngắn, padding nhỏ hơn). */
  compact?: boolean;
  /** Cách chọn biến thể mới; nếu có sẽ ghi đè prop `compact`. */
  variant?: "compact" | "card";
  /** Ngôn ngữ giao diện, mặc định tiếng Việt. */
  locale?: Locale;
}

// Nút cài đặt PWA kèm modal hướng dẫn cài đặt thủ công.
export function PWAInstallButton({
  compact = false,
  variant,
  locale = "vi",
}: PWAInstallButtonProps) {
  // Trạng thái cài đặt từ hook PWA: có thể prompt, đã cài, là iOS, hàm kích hoạt prompt.
  const { canInstall, isInstalled, isIOS, promptInstall } = usePWAInstall();
  // Đóng/mở modal hướng dẫn cài đặt thủ công.
  const [showGuideModal, setShowGuideModal] = useState(false);
  const t = getTranslations(locale);
  // Xác định biến thể gọn: ưu tiên `variant` nếu được truyền, nếu không dùng `compact`.
  const isCompact = variant ? variant === "compact" : compact;

  // Effect: gắn listener Escape khi modal đang mở để đóng nhanh; gỡ khi đóng/unmount.
  useEffect(() => {
    if (!showGuideModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowGuideModal(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showGuideModal]);

  // Nếu ứng dụng đã được cài đặt thì không cần hiển thị nút nữa.
  if (isInstalled) {
    return null;
  }

  // Xử lý click: có prompt gốc thì gọi ngay, không thì mở modal hướng dẫn thủ công.
  const handleClick = async () => {
    if (canInstall) {
      await promptInstall();
    } else {
      setShowGuideModal(true);
    }
  };

  return (
    <>
      {/* Nút kích hoạt cài đặt (nhãn ngắn/dài tùy biến thể) */}
      <button
        type="button"
        onClick={() => void handleClick()}
        aria-label={t.pwa.installAria}
        className={`inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-muted)] ${
          isCompact ? "px-3" : "px-4"
        }`}
      >
        <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{isCompact ? t.pwa.installCompactBtn : t.pwa.installFullBtn}</span>
      </button>

      {/* Modal hướng dẫn cài PWA thủ công */}
      {showGuideModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={t.pwa.modalAria}
          onClick={() => setShowGuideModal(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--cf-scrim)] p-4"
        >
          {/* Nội dung modal; stopPropagation để click bên trong không đóng modal */}
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5 text-[var(--cf-text)] shadow-lg"
          >
            {/* Đầu modal: tiêu đề, phụ đề và nút đóng X */}
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-base font-semibold text-[var(--cf-text)]">
                  {t.pwa.modalTitle}
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                  {t.pwa.modalSubtitle}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                aria-label={t.pwa.closeModalAria}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl text-[var(--cf-text-muted)] transition-colors hover:bg-[var(--cf-surface-muted)] hover:text-[var(--cf-text)]"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            {/* Các bước cài đặt: iOS dùng nút Chia sẻ, còn lại dùng menu trình duyệt */}
            {isIOS ? (
              <ol className="mt-4 space-y-2.5 text-xs leading-relaxed text-[var(--cf-text)]">
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 font-mono text-xs font-semibold text-[var(--cf-primary)]">
                    01.
                  </span>
                  <span>
                    {t.pwa.iosStep1Prefix}{" "}
                    <Share className="mx-1 inline h-4 w-4" aria-hidden="true" />{" "}
                    <strong>{t.pwa.iosStep1Strong}</strong> {t.pwa.iosStep1Suffix}
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 font-mono text-xs font-semibold text-[var(--cf-primary)]">
                    02.
                  </span>
                  <span>
                    {t.pwa.iosStep2Prefix} <strong>{t.pwa.iosStep2Strong}</strong>.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 font-mono text-xs font-semibold text-[var(--cf-primary)]">
                    03.
                  </span>
                  <span>
                    {t.pwa.iosStep3Prefix} <strong>{t.pwa.iosStep3Strong}</strong>{" "}
                    {t.pwa.iosStep3Suffix}
                  </span>
                </li>
              </ol>
            ) : (
              <ol className="mt-4 space-y-2.5 text-xs leading-relaxed text-[var(--cf-text)]">
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 font-mono text-xs font-semibold text-[var(--cf-primary)]">
                    01.
                  </span>
                  <span>
                    <strong>{t.pwa.androidStepLabel}</strong> {t.pwa.androidStepBody}{" "}
                    <strong>{t.pwa.androidStepStrong}</strong>.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 font-mono text-xs font-semibold text-[var(--cf-primary)]">
                    02.
                  </span>
                  <span>
                    <strong>{t.pwa.desktopStepLabel}</strong> {t.pwa.desktopStepBody}{" "}
                    <strong>{t.pwa.desktopStepStrong}</strong>.
                  </span>
                </li>
                <li className="flex items-start gap-2.5">
                  <span className="mt-0.5 font-mono text-xs font-semibold text-[var(--cf-primary)]">
                    03.
                  </span>
                  <span>
                    <strong>{t.pwa.localTipLabel}</strong> {t.pwa.localTipBody}
                  </span>
                </li>
              </ol>
            )}

            {/* Chân modal: nút "Đã hiểu" đóng hướng dẫn */}
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                onClick={() => setShowGuideModal(false)}
                className="min-h-[40px] rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors hover:bg-[var(--cf-primary-hover)]"
              >
                {t.pwa.understoodBtn}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

// Banner cố định báo mất kết nối mạng; tự ẩn khi trực tuyến trở lại.
export function OfflineIndicator({ locale = "vi" }: { locale?: Locale }) {
  const isOnline = useOnlineStatus();
  const t = getTranslations(locale);
  // Không render gì khi đang online.
  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed bottom-20 left-1/2 z-50 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-[var(--cf-warning)]/40 bg-[var(--cf-warning-soft)] px-3.5 py-2 text-xs font-medium text-[var(--cf-warning)] shadow-md lg:bottom-5"
    >
      <WifiOff className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{t.pwa.offlineBanner}</span>
    </div>
  );
}
