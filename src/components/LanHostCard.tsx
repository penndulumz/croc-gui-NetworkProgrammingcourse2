import { useState } from "react";
import { CheckCircle2, Copy, Power, QrCode, Radio, Server } from "lucide-react";
import { QRCodeSVG } from "qrcode.react";
import {
  lanHostJoinOrigin,
  lanHostQrPayload,
  type LanHostControl,
  type LanHostStatus,
} from "../lib/lan-host";
import { type RelayProfileMode } from "../lib/relay-manager";
import { getTranslations, type Locale } from "../lib/i18n";

export interface LanHostCardProps {
  /** `null` means the status could not be read from the Bridge Server yet. */
  status: LanHostStatus | null;
  locale: Locale;
  relayProfile?: RelayProfileMode;
  onChangeRelayProfile?: (profile: RelayProfileMode) => void;
  /**
   * Desktop only: start/stop the listener owned by the Electron main process.
   * On Android the APK's native bridge provides the same control surface.
   * `null` in a browser or on a joined peer, which may only read the status.
   */
  control?: LanHostControl | null;
  /** Which device owns the listener, so the copy matches the platform. */
  platform?: "desktop" | "android";
  onStatusChange?: (status: LanHostStatus) => void;
}

/**
 * LAN Host panel: shows the join address as both a scannable QR code and
 * typeable HTTPS text, plus how a peer joins it as its Bridge Server origin.
 * The start/stop toggle is only rendered when the desktop shell provides a
 * control surface; a joined browser can never start or stop the host.
 */
export function LanHostCard({
  status,
  locale,
  relayProfile,
  onChangeRelayProfile,
  control,
  platform,
  onStatusChange,
}: LanHostCardProps) {
  const t = getTranslations(locale);
  const [copied, setCopied] = useState(false);
  const [pending, setPending] = useState<"start" | "stop" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const androidHost = platform === "android";
  const joinOrigin = lanHostJoinOrigin(status);
  const qrPayload = lanHostQrPayload(status);
  const running = status?.running === true;
  const profileActive = relayProfile === "lan-host";

  const copyJoinAddress = async () => {
    if (!joinOrigin) return;
    try {
      await navigator.clipboard.writeText(joinOrigin);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard access can be denied; the address stays selectable in the input.
    }
  };

  const toggleHost = async () => {
    if (!control || pending) return;
    const action = running ? "stop" : "start";
    setPending(action);
    setActionError(null);
    try {
      const next = action === "start" ? await control.start() : await control.stop();
      onStatusChange?.(next);
      // A failed start still returns a snapshot; surface its reason.
      if (next.error && !next.running) setActionError(next.error);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setPending(null);
    }
  };

  const toggleLabel =
    pending === "start"
      ? t.relays.lanHostStartingBtn
      : pending === "stop"
        ? t.relays.lanHostStoppingBtn
        : running
          ? t.relays.lanHostStopBtn
          : t.relays.lanHostStartBtn;

  return (
    <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5 sm:p-6">
      <div className="flex items-start gap-3">
        <div
          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
            running
              ? "bg-[var(--cf-success-soft)] text-[var(--cf-success)]"
              : "bg-[var(--cf-surface-muted)] text-[var(--cf-text-muted)]"
          }`}
        >
          <Radio className="h-4 w-4" aria-hidden="true" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
              {t.relays.lanHostTitle}
            </h2>
            {running && (
              <span className="inline-flex items-center gap-1 rounded-md bg-[var(--cf-success-soft)] px-2 py-0.5 text-xs font-semibold text-[var(--cf-success)]">
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                {t.relays.lanHostRunningBadge}
              </span>
            )}
            {control && (
              <button
                type="button"
                onClick={() => void toggleHost()}
                disabled={pending !== null}
                aria-busy={pending !== null}
                className={`ml-auto inline-flex min-h-[36px] items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition-colors disabled:opacity-60 ${
                  running
                    ? "border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)]"
                    : "bg-[var(--cf-primary)] text-[var(--cf-on-primary)] hover:opacity-90"
                }`}
              >
                <Power className="h-3.5 w-3.5" aria-hidden="true" />
                {toggleLabel}
              </button>
            )}
          </div>
          <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
            {androidHost ? t.relays.lanHostAndroidDesc : t.relays.lanHostDesc}
          </p>
          {actionError && actionError !== status?.error && (
            <p role="alert" className="mt-2 text-xs font-semibold text-[var(--cf-danger)]">
              {actionError}
            </p>
          )}

          {status === null ? (
            <p className="mt-3 text-xs text-[var(--cf-text-muted)]">{t.relays.lanHostUnknown}</p>
          ) : running && joinOrigin ? (
            <>
              <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start">
                <div className="min-w-0">
                  <label
                    htmlFor="lan-host-join-address"
                    className="block text-xs font-semibold text-[var(--cf-text)]"
                  >
                    {t.relays.lanHostJoinLabel}
                  </label>
                  <div className="mt-1.5 flex items-center gap-2">
                    <input
                      id="lan-host-join-address"
                      type="text"
                      readOnly
                      value={joinOrigin}
                      onFocus={(event) => event.currentTarget.select()}
                      className="min-h-[40px] w-full flex-1 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 font-mono text-xs text-[var(--cf-text)]"
                    />
                    <button
                      type="button"
                      onClick={() => void copyJoinAddress()}
                      className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-2 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                    >
                      {copied ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-[var(--cf-success)]" aria-hidden="true" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      {copied ? t.relays.lanHostCopied : t.relays.lanHostCopyBtn}
                    </button>
                  </div>

                  {status.addresses.length > 1 && (
                    <div className="mt-3">
                      <div className="text-xs font-semibold text-[var(--cf-text)]">
                        {t.relays.lanHostAddressesLabel}
                      </div>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {status.addresses.map((address) => (
                          <span
                            key={address}
                            className="rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-2 py-1 font-mono text-xs text-[var(--cf-text-muted)]"
                          >
                            {address}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <p className="mt-3 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                    {t.relays.lanHostJoinHint}
                  </p>
                  <p className="mt-2 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                    {t.relays.lanHostCertNote}
                  </p>
                  {androidHost && (
                    <p className="mt-2 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                      {t.relays.lanHostAndroidHint}
                    </p>
                  )}

                  {onChangeRelayProfile && !androidHost && (
                    <button
                      type="button"
                      onClick={() => onChangeRelayProfile("lan-host")}
                      disabled={profileActive}
                      className="mt-3 inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-2.5 py-1 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] disabled:opacity-60 transition-colors"
                    >
                      <Server className="h-3.5 w-3.5" aria-hidden="true" />
                      {profileActive ? t.relays.lanHostProfileActive : t.relays.lanHostUseProfileBtn}
                    </button>
                  )}
                </div>

                {qrPayload && (
                  <div className="flex flex-col items-center justify-self-start rounded-xl border border-[var(--cf-border)] bg-white p-3 sm:justify-self-end">
                    <QRCodeSVG value={qrPayload} size={156} level="M" />
                    <div className="mt-2 flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      <QrCode className="h-3 w-3" aria-hidden="true" />
                      {t.relays.lanHostJoinLabel}
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="mt-3 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-3.5">
              <div className="text-xs font-semibold text-[var(--cf-text)]">
                {t.relays.lanHostStoppedTitle}
              </div>
              <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                {status.error
                  ? status.error
                  : androidHost
                    ? t.relays.lanHostAndroidStoppedDesc
                    : control
                      ? t.relays.lanHostDesktopStoppedDesc
                      : t.relays.lanHostStoppedDesc}
              </p>
              {androidHost ? null : control ? (
                <p className="mt-2 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                  {t.relays.lanHostDesktopHint}
                </p>
              ) : (
                <code className="mt-2 block overflow-x-auto whitespace-nowrap rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface)] px-3 py-2 font-mono text-xs text-[var(--cf-text)]">
                  {t.relays.lanHostServerHint}
                </code>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
