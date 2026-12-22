import { AlertCircle, Info } from "lucide-react";
import { getTranslations, type Locale } from "../lib/i18n";
import {
  isLanHostProfile,
  isLocalLabProfile,
  type RelayProfileMode,
} from "../lib/relay-manager";

export interface RelayProfileBannerProps {
  relayProfile: RelayProfileMode;
  mode: "standard" | "enhanced";
  locale: Locale;
  busy?: boolean;
  onChangeRelayProfile?: (profile: "public" | "local-lab") => void;
}

export function RelayProfileBanner({
  relayProfile,
  mode,
  locale,
  busy = false,
  onChangeRelayProfile,
}: RelayProfileBannerProps) {
  const t = getTranslations(locale);
  const isLocalProfile = isLocalLabProfile(relayProfile);
  const isLanHost = isLanHostProfile(relayProfile);
  const profileTitle =
    relayProfile === "lan-host"
      ? t.relayProfile.lanHostTitle
      : isLocalProfile
        ? t.relayProfile.localLabTitle
        : t.relayProfile.publicRelaysTitle;

  return (
    <>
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
            {profileTitle}
          </span>        </div>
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

      {mode === "standard" && isLocalProfile && !isLanHost && (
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

      {mode === "standard" && isLanHost && (
        <div className="mb-4 rounded-xl border border-[var(--cf-info)]/35 bg-[var(--cf-surface-muted)] p-3.5 text-xs text-[var(--cf-text)]">
          <div className="flex items-start gap-2.5">
            <Info
              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cf-info)]"
              aria-hidden="true"
            />
            <p className="leading-relaxed">{t.relayProfile.standardLanHostNotice}</p>
          </div>
        </div>
      )}
    </>
  );
}
