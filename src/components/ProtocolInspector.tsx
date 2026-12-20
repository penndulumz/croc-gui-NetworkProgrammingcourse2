/**
 * ProtocolInspector.tsx — Bảng "Soi Giao Thức" (Protocol Inspector) theo thời gian thực.
 *
 * Vai trò trong kiến trúc:
 * - Là lớp UI kết nối với event bus giao thức (protocolEventBus). Mọi hoạt động của tầng
 *   giao thức (bắt tay PAKE, phân bổ chunk, tốc độ, sự kiện chẩn đoán) đều phát sự kiện
 *   lên bus; component này đăng ký nhận snapshot và chỉ hiển thị, không tự xử lý giao thức.
 * - Hiển thị 4 khối chính:
 *   1) Tiến trình bắt tay PAKE SPAKE2 P-256 (4-5 mốc).
 *   2) Ma trận phân bổ chunk giữa Relay Alpha (chẵn) / Relay Beta (lẻ) kèm chú giải màu.
 *   3) Đồ thị sparkline thông lượng cuộn theo thời gian + tốc độ hiện tại.
 *   4) Nhật ký sự kiện chẩn đoán trực tiếp, kèm nút xuất Markdown.
 */

import { useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Circle,
  Download,
  Loader2,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import {
  protocolEventBus,
  type ChunkVisualState,
  type InspectorSnapshot,
  type ProtocolEvent,
} from "../protocol/event-bus";
import { downloadTextFile, formatBytes, formatSpeed, formatTimeShort } from "../lib/format";
import type { Locale, Translations } from "../lib/i18n";
import { getTranslations } from "../lib/i18n";
import { FlowWaveCanvas } from "./FlowWaveCanvas";

/**
 * Bảng ánh xạ trạng thái chunk (ChunkVisualState) sang lớp Tailwind màu nền tương ứng.
 * Một trạng thái có 2 màu: dạng sáng (mặc định) và dark mode (tiền tố dark:).
 * - pending : chưa truyền (màu nền trung tính)
 * - alpha   : đã gửi/nhận qua Relay Alpha (xanh ngọc)
 * - beta    : đã gửi/nhận qua Relay Beta (xanh dương)
 * - verified: đã xác minh toàn vẹn SHA-256 (xanh lá)
 * - resumed : lấy lại từ cache IndexedDB khi resume (chàm)
 * - failover: đã chuyển hướng sang relay còn lại (cam)
 */
const CHUNK_COLOR: Record<ChunkVisualState, string> = {
  pending: "bg-[var(--cf-surface-muted)]",
  alpha: "bg-[#0D9488] dark:bg-[#2DD4BF]",
  beta: "bg-[#0284C7] dark:bg-[#38BDF8]",
  verified: "bg-[#16A34A] dark:bg-[#22C55E]",
  resumed: "bg-[#4F46E5] dark:bg-[#818CF8]",
  failover: "bg-[#D97706] dark:bg-[#FBBF24]",
};

/**
 * Lấy tiêu đề sự kiện đã bản địa hóa theo eventCode.
 *
 * Đầu vào:
 * - ev: sự kiện giao thức từ bus (có eventCode, title, detail, kind, timestamp...).
 * - t: bộ chuỗi dịch của locale hiện tại.
 *
 * Đầu ra:
 * - Chuỗi tiêu đề theo ngôn ngữ cho 4 mã sự kiện vòng đời phiên;
 *   các mã khác dùng nguyên ev.title do tầng giao thức phát ra.
 */
function getLocalizedEventTitle(ev: ProtocolEvent, t: Translations): string {
  switch (ev.eventCode) {
    case "session-send-started":
      return t.inspector.busEvents.sendStarted;
    case "session-receive-started":
      return t.inspector.busEvents.receiveStarted;
    case "session-complete":
      return t.inspector.busEvents.sessionComplete;
    case "session-error":
      return t.inspector.busEvents.sessionError;
    default:
      return ev.title;
  }
}

/**
 * ThroughputSparkline — biểu đồ đường nhỏ (SVG polyline) thể hiện tốc độ truyền gần đây.
 *
 * Đầu vào:
 * - samples: lịch sử mẫu tốc độ [{bytesPerSecond, ...}] từ snapshot của bus.
 * - emptyText: thông điệp hiển thị khi chưa đủ dữ liệu (< 2 mẫu).
 * - ariaLabel: nhãn trợ năng cho phần tử SVG (role="img").
 *
 * Cách vẽ:
 * - Nếu < 2 mẫu -> hiển thị hộp thông báo rỗng thay vì đồ thị.
 * - Ngược lại chuẩn hóa mỗi mẫu thành tọa độ (x, y) trong viewBox 320×60:
 *   + x trải đều theo chỉ số mẫu.
 *   + y đảo ngược (0 ở trên) và tỉ lệ theo giá trị lớn nhất (tối thiểu 1 để tránh chia 0).
 * - Nối các điểm bằng <polyline> màu var(--cf-success).
 */
function ThroughputSparkline({
  samples,
  emptyText,
  ariaLabel,
}: {
  samples: InspectorSnapshot["throughputHistory"];
  emptyText: string;
  ariaLabel: string;
}) {
  // Bước 1: Chưa đủ 2 mẫu thì không vẽ đường, hiển thị trạng thái rỗng.
  if (samples.length < 2) {
    return (
      <div className="flex h-16 items-center justify-center rounded-xl border border-dashed border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3 text-center text-xs text-[var(--cf-text-muted)]">
        {emptyText}
      </div>
    );
  }
  // Bước 2: Tìm giá trị tốc độ lớn nhất (tối thiểu 1) làm thang đo cho trục y.
  const maxVal = Math.max(1, ...samples.map((s) => s.bytesPerSecond));
  const width = 320;
  const height = 60;
  // Bước 3: Chuyển từng mẫu thành cặp "x,y" — x trải đều, y tỉ lệ nghịch với tốc độ
  // (chừa lề trên/dưới 6px để nét vẽ không bị cắt).
  const points = samples
    .map((s, idx) => {
      const x = (idx / (samples.length - 1)) * width;
      const y = height - 6 - (s.bytesPerSecond / maxVal) * (height - 12);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  // Bước 4: Render SVG với polyline nối các điểm đã tính.
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      className="h-16 w-full overflow-visible rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-1"
      role="img"
      aria-label={ariaLabel}
    >
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="text-[var(--cf-success)]"
        points={points}
      />
    </svg>
  );
}

/**
 * Props của ProtocolInspector.
 */
export interface ProtocolInspectorProps {
  /** Ngôn ngữ hiển thị; mặc định "vi". */
  locale?: Locale;
}

/**
 * Real-time Protocol Inspector component.
 * Visualizes 5-step cryptographic PAKE (SPAKE2 P-256) handshake milestones,
 * concurrent chunk allocation matrix across Relay Alpha and Relay Beta,
 * rolling throughput sparkline, and live diagnostic event logs.
 *
 * Component soi giao thức theo thời gian thực.
 *
 * Luồng nối UI <-> giao thức (event bus):
 * 1. Khởi tạo state `snap` bằng snapshot hiện tại của protocolEventBus (lấy đồng bộ lần đầu).
 * 2. Trong useEffect (chỉ chạy 1 lần khi mount), gọi protocolEventBus.subscribe(setSnap).
 *    Bus sẽ gọi setSnap(snapshotMới) mỗi khi tầng giao thức phát sự kiện -> React re-render.
 *    Hàm unsubscribe được bus trả về và dùng làm cleanup khi component unmount.
 * 3. Các nút hành động (reset, export) gọi trực tiếp method của bus hoặc đọc snapshot-state.
 *
 * Component thuần hiển thị: không gọi mạng, không chạy logic mã hóa/truyền tải.
 */
export function ProtocolInspector({ locale = "vi" }: ProtocolInspectorProps) {
  // Bước 1: Khởi tạo snapshot từ trạng thái hiện tại của event bus (tránh nháy rỗng khi mount).
  const [snap, setSnap] = useState<InspectorSnapshot>(() => protocolEventBus.getSnapshot());
  // Bước 2: Lấy bộ chuỗi dịch theo locale và tiêu đề trạng thái chunk để dùng trong grid/legend.
  const t = getTranslations(locale);
  const titles = t.inspector.chunkTitles;

  // Bước 3: Đăng ký nhận cập nhật từ event bus. subscribe trả về hàm hủy đăng ký
  // -> useEffect dùng chính hàm đó làm cleanup khi unmount, tránh rò rỉ listener.
  useEffect(() => {
    return protocolEventBus.subscribe(setSnap);
  }, []);

  // ==========================================================================
  // XỬ LÝ XUẤT BÁO CÁO MARKDOWN
  // ==========================================================================
  /**
   * Tạo nội dung Markdown mô tả snapshot hiện tại và kích hoạt tải xuống.
   *
   * Cấu trúc báo cáo:
   * - Phần đầu: Session ID, chế độ, hướng truyền, tổng dung lượng, phân bổ chunk.
   * - Mục 1: danh sách bước bắt tay PAKE + AES-256-GCM dạng checkbox [x]/[ ].
   * - Mục 2: nhật ký sự kiện (thời gian, loại, tiêu đề đã dịch, chi tiết).
   * Có 2 bộ mẫu câu tương ứng locale "vi" và "en".
   */
  const handleExportMarkdown = () => {
    const isVi = locale === "vi";
    // Bước 1: Dựng mảng dòng Markdown theo ngôn ngữ hiện tại.
    const lines = isVi
      ? [
          "# Báo cáo Soi Giao Thức CrocFlow (Protocol Inspector Log)",
          "",
          `- **Session ID:** ${snap.sessionId ?? "Chưa có phiên"}`,
          `- **Chế độ:** ${snap.mode === "enhanced" ? t.history.modeDualRelay : snap.mode === "standard" ? t.modeSelector.standardTab : "N/A"}`,
          `- **Hướng:** ${snap.direction ?? "N/A"}`,
          `- **Tổng dung lượng:** ${formatBytes(snap.bytesTransferred)} / ${formatBytes(snap.totalBytes)}`,
          `- **Phân bổ Chunk:** Tổng ${snap.totalChunks} · Alpha (Chẵn): ${snap.alphaChunks} · Beta (Lẻ): ${snap.betaChunks} · Resume Cache: ${snap.resumedChunks} · Failover: ${snap.failoverChunks}`,
          "",
          `## 1. ${t.inspector.pakeHandshake} + AES-256-GCM`,
          ...snap.pakeSteps.map((s) => {
            const label = t.inspector.pakeSteps[s.id] ?? s.label;
            return `- [${s.status === "done" ? "x" : " "}] ${label} (${s.status})`;
          }),
          "",
          `## 2. ${t.inspector.eventLog}`,
          ...snap.events.map(
            (ev) =>
              `- \`${formatTimeShort(ev.timestamp)}\` **[${ev.kind.toUpperCase()}]** ${getLocalizedEventTitle(ev, t)} — ${ev.detail}`,
          ),
        ]
      : [
          "# CrocFlow Protocol Inspector Audit Log",
          "",
          `- **Session ID:** ${snap.sessionId ?? "None"}`,
          `- **Protocol Mode:** ${snap.mode === "enhanced" ? t.history.modeDualRelay : snap.mode === "standard" ? t.modeSelector.standardTab : "N/A"}`,
          `- **Direction:** ${snap.direction ?? "N/A"}`,
          `- **Transfer Volume:** ${formatBytes(snap.bytesTransferred)} / ${formatBytes(snap.totalBytes)}`,
          `- **Chunk Distribution:** Total ${snap.totalChunks} · Alpha (Even): ${snap.alphaChunks} · Beta (Odd): ${snap.betaChunks} · Resume Cache: ${snap.resumedChunks} · Failover: ${snap.failoverChunks}`,
          "",
          `## 1. ${t.inspector.pakeHandshake} + AES-256-GCM`,
          ...snap.pakeSteps.map((s) => {
            const label = t.inspector.pakeSteps[s.id] ?? s.label;
            return `- [${s.status === "done" ? "x" : " "}] ${label} (${s.status})`;
          }),
          "",
          `## 2. ${t.inspector.eventLog}`,
          ...snap.events.map(
            (ev) =>
              `- \`${formatTimeShort(ev.timestamp)}\` **[${ev.kind.toUpperCase()}]** ${getLocalizedEventTitle(ev, t)} — ${ev.detail}`,
          ),
        ];

    // Bước 2: Kích hoạt tải tệp .md; tên tệp gắn timestamp để không ghi đè nhau.
    downloadTextFile(`crocflow-inspector-${Date.now()}.md`, lines.join("\n"));
  };

  // Bước 4: Render giao diện. snap là nguồn dữ liệu duy nhất (single source of truth)
  // cho mọi khối bên dưới; mỗi lần bus phát snapshot mới, toàn bộ các khối tự cập nhật.
  return (
    <aside
      aria-label={t.inspector.title}
      className="flex flex-col rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)]"
    >
      {/* ===== KHỐI HEADER: tiêu đề, trạng thái phiên, nút xuất log & reset bus ===== */}
      {/* Header */}
      <div className="cf-wave-surface relative flex items-center justify-between gap-2 overflow-hidden rounded-t-2xl border-b border-[var(--cf-border)] px-4 py-3.5">
        <div className="cf-wave-scanlines pointer-events-none absolute inset-0" aria-hidden="true" />
        <div className="pointer-events-none absolute inset-0">
          <FlowWaveCanvas activity={snap.active ? "active" : "idle"} densityOpacity={0.78} />
        </div>
        <div className="relative z-10 flex min-w-0 items-center gap-2.5">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--cf-wave-badge-border)] bg-[var(--cf-wave-badge-bg)] text-[var(--cf-wave-badge-fg)]">
            <Activity className="h-4 w-4 shrink-0" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
              {t.inspector.title}
            </h2>
            <p className="truncate font-mono text-xs text-[var(--cf-text-muted)]">
              {snap.sessionId
                ? `${snap.mode === "enhanced" ? "Dual-Relay" : "Croc v11"} · ${snap.active ? t.inspector.statusRunning : t.inspector.statusDone}`
                : t.inspector.liveEngineHint}
            </p>
          </div>
        </div>
        <div className="relative z-10 flex shrink-0 items-center gap-2">
          {/* Nút xuất toàn bộ snapshot + event log ra tệp Markdown (vô hiệu khi chưa có sự kiện) */}
          <button
            type="button"
            onClick={handleExportMarkdown}
            disabled={snap.events.length === 0}
            aria-label={t.inspector.exportLogBtn}
            title={t.inspector.exportLogBtn}
            className="inline-flex min-h-[36px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)]/90 px-2.5 py-1 text-xs font-semibold text-[var(--cf-text)] backdrop-blur-xs transition-colors hover:bg-[var(--cf-surface-hover)] disabled:opacity-40"
          >
            <Download className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{t.inspector.exportShortBtn}</span>
          </button>
          {/* Nút reset event bus: xoá snapshot/sự kiện hiện tại để bắt đầu phiên mới */}
          <button
            type="button"
            onClick={() => protocolEventBus.reset()}
            aria-label={t.inspector.resetAria}
            title={t.inspector.resetAria}
            className="flex h-[36px] w-[36px] items-center justify-center rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)]/90 text-[var(--cf-text-muted)] backdrop-blur-xs transition-colors hover:bg-[var(--cf-surface-hover)] hover:text-[var(--cf-text)]"
          >
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="space-y-5 p-4">
        {/* ===== KHỐI 1: Dòng thời gian bắt tay PAKE (SPAKE2 P-256) ===== */}
        {/* 1. PAKE (SPAKE2 P-256) Handshake Timeline */}
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--cf-text-muted)]">
              {t.inspector.sectionHandshake}
            </h3>
            <span className="inline-flex items-center gap-1 rounded-md bg-[var(--cf-success-soft)] px-2 py-0.5 font-mono text-[11px] font-semibold text-[var(--cf-success)]">
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
              {t.inspector.handshakeTag}
            </span>
          </div>
          <ol className="space-y-1.5">
            {/* Với mỗi bước: lấy nhãn dịch theo step.id (fallback nhãn gốc), chọn icon
                theo trạng thái done/active/error/pending và hiện thời điểm hoàn tất nếu có */}
            {snap.pakeSteps.map((step) => {
              const stepLabel = t.inspector.pakeSteps[step.id] ?? step.label;
              return (
                <li
                  key={step.id}
                  className="flex items-center justify-between gap-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    {step.status === "done" ? (
                      <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
                    ) : step.status === "active" ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--cf-primary)]" aria-hidden="true" />
                    ) : step.status === "error" ? (
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-[var(--cf-danger)]" aria-hidden="true" />
                    ) : (
                      <Circle className="h-3.5 w-3.5 shrink-0 text-[var(--cf-border-strong)]" aria-hidden="true" />
                    )}
                    <span
                      className={`truncate ${
                        step.status === "done"
                          ? "font-medium text-[var(--cf-text)]"
                          : step.status === "active"
                            ? "font-semibold text-[var(--cf-text)]"
                            : step.status === "error"
                              ? "font-semibold text-[var(--cf-danger)]"
                              : "text-[var(--cf-text-muted)]"
                      }`}
                    >
                      {stepLabel}
                    </span>
                  </div>
                  {step.timestamp && (
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--cf-text-muted)]">
                      {formatTimeShort(step.timestamp)}
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </div>

        {/* ===== KHỐI 2: Ma trận phân bổ chunk Alpha/Beta + chú giải màu ===== */}
        {/* 2. Chunk Allocation Map */}
        <div>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider tabular-nums text-[var(--cf-text-muted)]">
              {t.inspector.sectionChunks} ({snap.totalChunks})
            </h3>
            <span className="font-mono text-[11px] font-semibold tabular-nums text-[var(--cf-text-muted)]">
              Alpha {snap.alphaChunks} · Beta {snap.betaChunks}
            </span>
          </div>

          {/* Grid 12 cột: mỗi ô là 1 chunk, màu lấy từ CHUNK_COLOR theo trạng thái chunkStates */}
          {snap.chunkStates.length > 0 ? (
            <div
              data-testid="chunk-grid"
              className="grid grid-cols-12 gap-1 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-2"
            >
              {snap.chunkStates.map((st, idx) => (
                <div
                  key={idx}
                  title={`Chunk #${idx}: ${titles[st]}`}
                  className={`h-3.5 rounded-[3px] transition-colors ${CHUNK_COLOR[st]}`}
                />
              ))}
            </div>
          ) : (
            <div className="rounded-xl border border-dashed border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3 py-4 text-center text-xs text-[var(--cf-text-muted)]">
              {t.inspector.chunksEmpty}
            </div>
          )}

          {/* Explicit Legend */}
          <div className="mt-2.5 flex flex-wrap gap-x-3 gap-y-1.5 text-[11px] text-[var(--cf-text-muted)]">
            <span className="inline-flex items-center gap-1 font-medium">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-[#0D9488] dark:bg-[#2DD4BF]" />
              <span>{t.inspector.legendAlpha}</span>
            </span>
            <span className="inline-flex items-center gap-1 font-medium">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-[#0284C7] dark:bg-[#38BDF8]" />
              <span>{t.inspector.legendBeta}</span>
            </span>
            <span className="inline-flex items-center gap-1 font-medium">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-[#16A34A] dark:bg-[#22C55E]" />
              <span>{t.inspector.legendVerified}</span>
            </span>
            <span className="inline-flex items-center gap-1 font-medium tabular-nums">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-[#4F46E5] dark:bg-[#818CF8]" />
              <span>
                {t.inspector.legendResumed} ({snap.resumedChunks})
              </span>
            </span>
            <span className="inline-flex items-center gap-1 font-medium tabular-nums">
              <span className="h-2.5 w-2.5 rounded-[2px] bg-[#D97706] dark:bg-[#FBBF24]" />
              <span>
                {t.inspector.legendFailover} ({snap.failoverChunks})
              </span>
            </span>
            <span className="inline-flex items-center gap-1 font-medium">
              <span className="h-2.5 w-2.5 rounded-[2px] border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)]" />
              <span>{t.inspector.legendPending}</span>
            </span>
          </div>
        </div>

        {/* ===== KHỐI 3: Tốc độ hiện tại + sparkline thông lượng cuộn ===== */}
        {/* 3. Throughput Metrics & Sparkline */}
        <div>
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[var(--cf-text-muted)]">
              {t.inspector.sectionThroughput}
            </h3>
            <span className="font-mono text-xs font-bold tabular-nums text-[var(--cf-text)]">
              {formatSpeed(snap.currentSpeedBps)} · {formatBytes(snap.bytesTransferred)}
            </span>
          </div>
          <ThroughputSparkline
            samples={snap.throughputHistory}
            emptyText={t.inspector.throughputEmpty}
            ariaLabel={t.inspector.throughputGraph}
          />
        </div>

        {/* ===== KHỐI 4: Nhật ký sự kiện chẩn đoán trực tiếp (tối đa 20 sự kiện mới nhất) ===== */}
        {/* 4. Event Stream */}
        <div>
          <h3 className="mb-2 text-[11px] font-semibold uppercase tracking-wider tabular-nums text-[var(--cf-text-muted)]">
            {t.inspector.sectionEvents} ({snap.events.length})
          </h3>
          {snap.events.length === 0 ? (
            <p className="text-xs text-[var(--cf-text-muted)]">
              {t.inspector.eventsEmpty}
            </p>
          ) : (
            <ul className="max-h-52 space-y-2 overflow-y-auto pr-1 text-xs">
              {/* Chỉ hiển thị 20 phần tử đầu của stream để giữ panel gọn */}
              {snap.events.slice(0, 20).map((ev) => (
                <li
                  key={ev.id}
                  className="border-b border-[var(--cf-border)] pb-1.5 last:border-b-0"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--cf-text)]">
                      {getLocalizedEventTitle(ev, t)}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--cf-text-muted)]">
                      {formatTimeShort(ev.timestamp)}
                    </span>
                  </div>
                  <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--cf-text-muted)]">
                    {ev.detail}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </aside>
  );
}
