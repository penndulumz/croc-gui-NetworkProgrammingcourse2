// ============================================================================
// RelayProfileBanner.tsx — Thanh trạng thái profile relay hiện hành.
// Hiển thị nhãn Public relays hoặc Local Dual-Relay Lab; nếu cha truyền
// onChangeRelayProfile thì có nút chuyển nhanh qua lại giữa hai profile.
// Khi ở chế độ Standard mà dùng profile local, hiện thêm thẻ cảnh báo giải thích.
// ============================================================================
import { AlertCircle } from "lucide-react";
import { getTranslations, type Locale } from "../lib/i18n";
import { isLocalLabProfile, type RelayProfileMode } from "../lib/relay-manager";

// Props của RelayProfileBanner.
export interface RelayProfileBannerProps {
  /** Profile relay đang hoạt động (public / local-lab / các biến thể local). */
  relayProfile: RelayProfileMode;
  /** Chế độ truyền hiện tại để quyết định có hiện cảnh báo Standard + Local hay không. */
  mode: "standard" | "enhanced";
  /** Ngôn ngữ giao diện. */
  locale: Locale;
  /** Khóa nút chuyển profile khi đang bận (vd đang probe/khởi tạo). */
  busy?: boolean;
  /** Callback chuyển profile; nếu không truyền thì ẩn nút chuyển. */
  onChangeRelayProfile?: (profile: "public" | "local-lab") => void;
}

// Banner trạng thái profile relay, kèm nút chuyển và cảnh báo khi cần.
export function RelayProfileBanner({
  relayProfile,
  mode,
  locale,
  busy = false,
  onChangeRelayProfile,
}: RelayProfileBannerProps) {
  const t = getTranslations(locale);
  // Xác định profile hiện tại có thuộc nhóm local lab hay không.
  const isLocalProfile = isLocalLabProfile(relayProfile);

  return (
    <>
      {/* Dòng trạng thái: nhãn + chấm màu + tên profile và (tùy chọn) nút chuyển */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3.5 py-2 text-xs">
        <div className="flex items-center gap-2">
          <span className="text-[var(--cf-text-muted)]">{t.relayProfile.activeLabel}</span>
          <span className="inline-flex items-center gap-1.5 font-medium text-[var(--cf-text)]">
            <span
              className={`h-2 w-2 rounded-full ${
                isLocalProfile ? "bg-[var(--cf-info)]" : "bg-[var(--cf-success)]"
              }`}
              aria-hidden="true"
            />
            {isLocalProfile ? t.relayProfile.localLabTitle : t.relayProfile.publicRelaysTitle}
          </span>
        </div>
        {/* Nút chuyển nhanh sang profile còn lại (chỉ hiện nếu có callback) */}
        {onChangeRelayProfile && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onChangeRelayProfile(isLocalProfile ? "public" : "local-lab")}
            title={
              isLocalProfile ? t.relayProfile.switchToPublicTitle : t.relayProfile.switchToLocalTitle
            }
            className="min-h-[32px] rounded-lg px-2.5 text-xs font-semibold text-[var(--cf-primary)] transition-colors hover:bg-[var(--cf-surface)] disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t.relayProfile.switchBtn}
          </button>
        )}
      </div>

      {/* Cảnh báo chỉ xuất hiện khi chế độ Standard đi kèm profile local lab */}
      {mode === "standard" && isLocalProfile && (
        <div className="mb-4 rounded-xl border border-[var(--cf-warning)]/35 bg-[var(--cf-warning-soft)] p-3.5 text-xs text-[var(--cf-text)]">
          <div className="flex items-start gap-2.5">
            <AlertCircle
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cf-warning)]"
              aria-hidden="true"
            />
            <div>
              <p className="font-semibold text-[var(--cf-warning)]">
                {t.relayProfile.standardLocalNoticeTitle}
              </p>
              <p className="mt-1 leading-relaxed text-[var(--cf-text)]">
                {t.relayProfile.standardLocalNoticeBody}
              </p>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
