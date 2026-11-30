import { useState } from "react";
import { ChevronRight, Activity, Zap } from "lucide-react";
import type { EnhancedProgress } from "../protocol/enhanced/enhanced-client";
import { getTranslations, type Locale } from "../lib/i18n";

export interface StreamInspectorDrawerProps {
  progress: EnhancedProgress;
  locale: Locale;
  alphaRttMs?: number | null;
  betaRttMs?: number | null;
}

// Phân biệt badge độ trễ thực đo (`<rttMs>ms`) với trạng thái chưa có dữ liệu đo (`RTT: N/A` khi `null`/`undefined`).
function renderRttBadge(rttLabel: string, rttMs?: number | null) {
  if (typeof rttMs === "number") {
    return (
      <span className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-sans text-[11px] font-medium tabular-nums bg-[var(--cf-success-soft)] text-[var(--cf-success)]">
        <Zap className="h-2.5 w-2.5" aria-hidden="true" />
        {rttMs}ms
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded px-1.5 py-0.5 font-sans text-[11px] font-medium bg-[var(--cf-surface-muted)] text-[var(--cf-text-muted)]">
      {rttLabel}: N/A
    </span>
  );
}

function renderSeveredBadge(label: string) {
  return (
    <span className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-sans text-[11px] font-medium bg-[var(--cf-warning-soft)] text-[var(--cf-warning)]">
      <Activity className="h-2.5 w-2.5" aria-hidden="true" />
      {label}
    </span>
  );
}

export function StreamInspectorDrawer({
  progress,
  locale,
  alphaRttMs,
  betaRttMs,
}: StreamInspectorDrawerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const t = getTranslations(locale);
  // Kiểm tra chặt `betaAlive === false` để phân biệt kênh Beta bị ngắt giữa phiên truyền
  // với trường hợp `undefined` ở chế độ 1 kênh (khi kênh Beta không được mở nên giữ `RTT: N/A`).
  const alphaSevered = !progress.alphaAlive;
  const betaSevered = progress.betaAlive === false;

  return (
    <div className="border-t border-[var(--cf-border)] pt-2">
      <button
        type="button"
        aria-expanded={isOpen}
        onClick={() => setIsOpen((prev) => !prev)}
        className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg px-1.5 text-xs font-semibold text-[var(--cf-text-muted)] hover:bg-[var(--cf-surface-muted)] hover:text-[var(--cf-text)] transition-colors"
      >
        <ChevronRight
          className={`h-3.5 w-3.5 transition-transform ${isOpen ? "rotate-90" : ""}`}
          aria-hidden="true"
        />
        <span>{t.streamInspector.toggleBtn}</span>
      </button>

      {isOpen && (
        <div className="mt-2.5 grid grid-cols-2 gap-2.5 font-mono text-xs text-[var(--cf-text)] sm:grid-cols-4">
          <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-3">
            <div className="flex items-center justify-between gap-1">
              <span className="block font-sans text-[11px] font-semibold uppercase tracking-wider text-[var(--cf-text-muted)]">
                {t.streamInspector.relayAlpha}
              </span>
              {alphaSevered
                ? renderSeveredBadge(t.streamInspector.statusSevered)
                : renderRttBadge(t.streamInspector.rttLabel, alphaRttMs)}
            </div>
            <span className="mt-1 block text-sm font-bold tabular-nums text-[var(--cf-text)]">
              {progress.alphaChunks}
            </span>
            <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
              {t.streamInspector.evenChunks}
            </span>
          </div>

          <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-3">
            <div className="flex items-center justify-between gap-1">
              <span className="block font-sans text-[11px] font-semibold uppercase tracking-wider text-[var(--cf-text-muted)]">
                {t.streamInspector.relayBeta}
              </span>
              {betaSevered
                ? renderSeveredBadge(t.streamInspector.statusSevered)
                : renderRttBadge(t.streamInspector.rttLabel, betaRttMs)}
            </div>
            <span className="mt-1 block text-sm font-bold tabular-nums text-[var(--cf-text)]">
              {progress.betaChunks}
            </span>
            <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
              {t.streamInspector.oddChunks}
            </span>
          </div>

          <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-3">
            <div className="flex items-center justify-between gap-1">
              <span className="block font-sans text-[11px] font-semibold uppercase tracking-wider text-[var(--cf-text-muted)]">
                {t.streamInspector.failover}
              </span>
              {(alphaSevered || betaSevered) && renderSeveredBadge(t.streamInspector.statusSevered)}
            </div>
            <span
              className={`mt-1 block text-sm font-bold tabular-nums ${
                progress.failoverChunks > 0
                  ? "text-[var(--cf-warning)]"
                  : "text-[var(--cf-text)]"
              }`}
            >
              {progress.failoverChunks}
            </span>
            <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
              {t.streamInspector.failoverRerouted}
            </span>
          </div>

          <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-3">
            <span className="block font-sans text-[11px] font-semibold uppercase tracking-wider text-[var(--cf-text-muted)]">
              {t.streamInspector.resumeDb}
            </span>
            <span className="mt-1 block text-sm font-bold tabular-nums text-[var(--cf-success)]">
              {progress.resumedChunks}
            </span>
            <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
              {t.streamInspector.cachedSkip}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
