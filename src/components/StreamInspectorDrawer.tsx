// ============================================================================
// StreamInspectorDrawer.tsx — Bảng "thanh tra luồng" có thể mở/đóng trong lúc truyền.
// Hiển thị 4 ô số liệu của chế độ Enhanced:
//   1) Relay Alpha: số chunk chẵn + badge RTT hoặc trạng thái bị ngắt.
//   2) Relay Beta:  số chunk lẻ  + badge RTT hoặc trạng thái bị ngắt.
//   3) Failover:   số chunk đã định tuyến lại khi một kênh lỗi.
//   4) Resume DB:  số chunk bỏ qua nhờ cache nối tiếp phiên trước.
// Nội dung chi tiết chỉ render khi người dùng bấm nút mở rộng.
// ============================================================================
import { useState } from "react";
import { ChevronRight, Activity, Zap } from "lucide-react";
import type { EnhancedProgress } from "../protocol/enhanced/enhanced-client";
import { getTranslations, type Locale } from "../lib/i18n";

// Props của StreamInspectorDrawer.
export interface StreamInspectorDrawerProps {
  /** Dữ liệu tiến độ luồng Enhanced (chunk đã nhận theo từng kênh, failover, resume...). */
  progress: EnhancedProgress;
  /** Ngôn ngữ giao diện. */
  locale: Locale;
  /** RTT thực đo của kênh Alpha (ms); null/undefined nếu chưa có số liệu. */
  alphaRttMs?: number | null;
  /** RTT thực đo của kênh Beta (ms); null/undefined nếu chưa có số liệu. */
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

// Badge trạng thái kênh bị ngắt giữa phiên truyền (icon Activity + nhãn cảnh báo).
function renderSeveredBadge(label: string) {
  return (
    <span className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-sans text-[11px] font-medium bg-[var(--cf-warning-soft)] text-[var(--cf-warning)]">
      <Activity className="h-2.5 w-2.5" aria-hidden="true" />
      {label}
    </span>
  );
}

// Component bảng thanh tra luồng Enhanced: nút mở rộng + lưới 4 thẻ số liệu.
export function StreamInspectorDrawer({
  progress,
  locale,
  alphaRttMs,
  betaRttMs,
}: StreamInspectorDrawerProps) {
  // Trạng thái mở/đóng phần chi tiết (mặc định thu gọn).
  const [isOpen, setIsOpen] = useState(false);
  const t = getTranslations(locale);
  // Kiểm tra chặt `betaAlive === false` để phân biệt kênh Beta bị ngắt giữa phiên truyền
  // với trường hợp `undefined` ở chế độ 1 kênh (khi kênh Beta không được mở nên giữ `RTT: N/A`).
  const alphaSevered = !progress.alphaAlive;
  const betaSevered = progress.betaAlive === false;

  return (
    <div className="border-t border-[var(--cf-border)] pt-2">
      {/* Nút bật/tắt phần thanh tra; mũi tên xoay 90° khi đang mở */}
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

      {/* Lưới 4 thẻ số liệu chi tiết (chỉ render khi isOpen) */}
      {isOpen && (
        <div className="mt-2.5 grid grid-cols-2 gap-2.5 font-mono text-xs text-[var(--cf-text)] sm:grid-cols-4">
          {/* Thẻ 1: Relay Alpha — badge bị ngắt hoặc RTT, số chunk chẵn đã nhận */}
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

          {/* Thẻ 2: Relay Beta — badge bị ngắt hoặc RTT, số chunk lẻ đã nhận */}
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

          {/* Thẻ 3: Failover — số chunk phải định tuyến lại; badge ngắt nếu có kênh chết */}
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

          {/* Thẻ 4: Resume DB — số chunk nối tiếp được bỏ qua nhờ cache cục bộ */}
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
