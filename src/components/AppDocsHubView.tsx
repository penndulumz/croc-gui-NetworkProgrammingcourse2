import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowRight,
  BookOpen,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Database,
  FlaskConical,
  KeyRound,
  Laptop,
  Layers,
  Lock,
  Network,
  Play,
  Server,
  ShieldCheck,
  Smartphone,
  Square,
  Terminal,
  WifiOff,
  Zap,
} from "lucide-react";
import { PWAInstallButton } from "./PWAInstallButton";
import { FlowWaveSurface } from "./FlowWaveSurface";
import { usePWAInstall } from "../hooks/usePWAInstall";
import { getLearnGuide, type LearnSectionId } from "../data/learn-guide";
import { getTranslations, type Locale } from "../lib/i18n";
import type { TransferHistoryEntry } from "../lib/history-store";
import { RollingMetricsTracker, formatEta, formatSpeed, useRollingMetrics } from "../lib/metrics";
import { codeComponents, relayIndex } from "../protocol/croc/codephrase";
import {
  deriveEnhancedRoom,
  runLoopbackDualRelayFailoverDemo,
  runLoopbackFolderResumeDemo,
  type EnhancedControlHandle,
  type EnhancedProgress,
  type EnhancedSendResult,
} from "../protocol/enhanced/enhanced-client";

export interface AppDocsHubViewProps {
  history?: TransferHistoryEntry[];
  deviceAlias?: string;
  onHistoryUpdated?: () => void;
  locale?: Locale;
}

type CourierVisualMode = "normal" | "failover" | "resume";

const SAMPLE_CODEPHRASES = [
  "apple-river-cloud",
  "mango-solar-bridge",
  "tiger-piano-forest",
];

function formatLocalizedEta(
  etaSeconds: number | null,
  isStalled: boolean,
  stalledLabel: string,
  locale: Locale,
): string {
  if (isStalled) return stalledLabel;
  if (etaSeconds === null || !Number.isFinite(etaSeconds) || etaSeconds < 0) {
    return locale === "vi" ? "Đang tính..." : "Estimating...";
  }
  return formatEta(etaSeconds, false);
}

/**
 * Bilingual ("vi" / "en") Learn & Install view.
 * Explains NAT/Relay, PAKE P-256 + AES-256-GCM, Dual-Relay + IndexedDB Resume,
 * Bridge SSRF rules, Monthly Group Codes, and CLI/PWA setup with interactive
 * visual models and an isolated /ws-dual loopback lab.
 */
export function AppDocsHubView({ locale = "vi" }: AppDocsHubViewProps) {
  const t = getTranslations(locale);
  const guide = getLearnGuide(locale);
  const isVi = locale === "vi";
  const { isInstalled } = usePWAInstall();

  const [activeSection, setActiveSection] = useState<LearnSectionId>("relay-nat");

  // Interactive Room Split preview state (Tab 1)
  const [sampleCode, setSampleCode] = useState(SAMPLE_CODEPHRASES[0]);
  const [roomPreview, setRoomPreview] = useState<{
    standardRoom: string;
    standardPassphrase: string;
    standardRelaySlot: number;
    enhancedRoom: string;
  } | null>(null);

  // Interactive 4-Step Handshake Stepper state (Tab 2)
  const [activeStepIdx, setActiveStepIdx] = useState(0);

  // Visual 8-Chunk Courier diagram mode (Tab 3)
  const [courierMode, setCourierMode] = useState<CourierVisualMode>("normal");

  // Copy helper state (Tab 4)
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [clipboardErr, setClipboardErr] = useState<string | null>(null);

  // Isolated Loopback WebSocket Lab state (Tab 3)
  const [runningDemo, setRunningDemo] = useState<"demo1" | "demo2" | null>(null);
  const [statusText, setStatusText] = useState("");
  const [errorText, setErrorText] = useState<string | null>(null);
  const [successText, setSuccessText] = useState<string | null>(null);
  const [progress, setProgress] = useState<EnhancedProgress | null>(null);
  const [alphaSevered, setAlphaSevered] = useState(false);
  const [demo1Result, setDemo1Result] = useState<EnhancedSendResult | null>(null);
  const [demo2Result, setDemo2Result] = useState<{
    stage1CachedChunks: number;
    stage2Result: EnhancedSendResult;
    newFileDetected: string;
  } | null>(null);

  const metricsTrackerRef = useRef<RollingMetricsTracker | null>(null);
  const enhancedHandleRef = useRef<EnhancedControlHandle | null>(null);
  const [metrics, setMetrics] = useRollingMetrics(metricsTrackerRef, Boolean(runningDemo));

  useEffect(() => {
    let cancelled = false;
    const trimmed = sampleCode.trim();
    if (trimmed.length < 6) {
      setRoomPreview(null);
      return;
    }
    void Promise.all([
      codeComponents(trimmed),
      relayIndex(trimmed, 4),
      deriveEnhancedRoom(trimmed),
    ])
      .then(([std, idx, enhRoom]) => {
        if (cancelled) return;
        setRoomPreview({
          standardRoom: std.room,
          standardPassphrase: std.passphrase,
          standardRelaySlot: idx + 1,
          enhancedRoom: enhRoom,
        });
      })
      .catch(() => {
        if (!cancelled) setRoomPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sampleCode]);

  const handleCopy = async (id: string, text: string) => {
    setClipboardErr(null);
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      setClipboardErr(t.common.clipboardError);
    }
  };

  const handleRunDualRelayDemo = async () => {
    setErrorText(null);
    setSuccessText(null);
    setProgress(null);
    setDemo1Result(null);
    setDemo2Result(null);
    setAlphaSevered(false);
    metricsTrackerRef.current = new RollingMetricsTracker();
    setMetrics({ speedBps: 0, etaSeconds: null, isStalled: false });
    setRunningDemo("demo1");
    setStatusText(
      isVi
        ? "Đang mở cặp kênh Alpha & Beta qua /ws-dual..."
        : "Opening loopback Alpha & Beta lanes over /ws-dual...",
    );

    try {
      const res = await runLoopbackDualRelayFailoverDemo({
        codephrase: "4281-dual-relay-lab",
        onStatus: setStatusText,
        onProgress: (p) => {
          setProgress(p);
          if (metricsTrackerRef.current) {
            setMetrics(metricsTrackerRef.current.update(p.bytesTransferred, p.totalBytes));
          }
        },
        onHandleReady: (h) => {
          enhancedHandleRef.current = h;
        },
      });

      setDemo1Result(res);
      setSuccessText(
        isVi
          ? `Xong bài thử Failover: Alpha giao ${res.alphaDelivered} chunk chẵn, Beta giao ${res.betaDelivered} chunk (gồm ${res.failoverRerouted} chunk chuyển hướng). SHA-256 khớp toàn bộ.`
          : `Failover lab finished: Alpha delivered ${res.alphaDelivered} even chunks, Beta delivered ${res.betaDelivered} chunks (${res.failoverRerouted} rerouted). All SHA-256 checks passed.`,
      );
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setRunningDemo(null);
      enhancedHandleRef.current = null;
    }
  };

  const handleSimulateAlphaDisconnect = () => {
    if (enhancedHandleRef.current) {
      enhancedHandleRef.current.simulateAlphaDisconnect();
      setAlphaSevered(true);
      setStatusText(
        isVi
          ? "Đã ngắt Relay Alpha — chunk chẵn còn lại đang chuyển sang Relay Beta..."
          : "Relay Alpha severed — remaining even chunks rerouting to Relay Beta...",
      );
    }
  };

  const handleCancelDemo = () => {
    enhancedHandleRef.current?.cancel();
    setRunningDemo(null);
    setStatusText(isVi ? "Đã dừng bài thử." : "Lab run stopped.");
  };

  const handleRunResumeDemo = async () => {
    setErrorText(null);
    setSuccessText(null);
    setProgress(null);
    setDemo1Result(null);
    setDemo2Result(null);
    metricsTrackerRef.current = new RollingMetricsTracker();
    setMetrics({ speedBps: 0, etaSeconds: null, isStalled: false });
    setRunningDemo("demo2");
    setStatusText(
      isVi
        ? "Giai đoạn 1: lưu 6 chunk đầu vào IndexedDB rồi ngắt kết nối..."
        : "Stage 1: saving first 6 chunks into IndexedDB before disconnect...",
    );

    try {
      const res = await runLoopbackFolderResumeDemo({
        codephrase: "4281-folder-resume-lab",
        onStatus: setStatusText,
        onProgress: (p) => {
          setProgress(p);
          if (metricsTrackerRef.current) {
            setMetrics(metricsTrackerRef.current.update(p.bytesTransferred, p.totalBytes));
          }
        },
      });

      setDemo2Result({
        stage1CachedChunks: res.stage1CachedChunks,
        stage2Result: res.stage2Result,
        newFileDetected: res.newFileDetected,
      });
      setSuccessText(
        isVi
          ? `Xong bài thử Resume: bỏ qua ${res.stage2Result.resumedChunks} chunk đã lưu trong IndexedDB, phát hiện tệp mới "${res.newFileDetected}", khớp SHA-256.`
          : `Resume lab finished: skipped ${res.stage2Result.resumedChunks} cached chunks from IndexedDB, detected new file "${res.newFileDetected}", verified with SHA-256.`,
      );
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setRunningDemo(null);
    }
  };

  const progressPercent =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.bytesTransferred / progress.totalBytes) * 100))
      : 0;

  const currentStep = guide.pakeCrypto.steps[activeStepIdx] ?? guide.pakeCrypto.steps[0];

  const sectionIcons: Record<LearnSectionId, typeof Network> = {
    "relay-nat": Network,
    "pake-crypto": KeyRound,
    "dual-relay-resume": Layers,
    "bridge-and-cli": ShieldCheck,
  };

  const platformIcons = {
    pwa: BookOpen,
    "local-server": Server,
    android: Smartphone,
    desktop: Laptop,
    cli: Terminal,
  } as const;

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <header>
        <FlowWaveSurface
          activity={runningDemo ? "active" : "idle"}
          badgeIcon={<BookOpen className="h-5 w-5" aria-hidden="true" />}
          watermarkIcon={<BookOpen className="h-32 w-32" aria-hidden="true" />}
          badgeLayout="inline"
          className="p-5 sm:p-6"
        >
          <h1 className="font-display text-2xl font-bold tracking-tight text-[var(--cf-text)]">
            {t.docs.title}
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-[var(--cf-text-muted)]">
            {t.docs.subtitle}
          </p>
        </FlowWaveSurface>
      </header>

      {/* Section Navigation Tabs */}
      <div
        role="tablist"
        aria-label={t.docs.title}
        className="grid grid-cols-2 gap-2 sm:grid-cols-4"
      >
        {guide.sections.map((sec) => {
          const Icon = sectionIcons[sec.id];
          const isSelected = activeSection === sec.id;
          return (
            <button
              key={sec.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              onClick={() => setActiveSection(sec.id)}
              className={`flex min-h-[44px] items-center justify-center gap-2 rounded-xl border px-3 py-2.5 text-xs font-semibold transition-colors ${
                isSelected
                  ? "border-[var(--cf-primary)] bg-[var(--cf-primary)] text-[var(--cf-on-primary)]"
                  : "border-[var(--cf-border)] bg-[var(--cf-surface)] text-[var(--cf-text)] hover:bg-[var(--cf-surface-muted)]"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{sec.shortLabel}</span>
            </button>
          );
        })}
      </div>

      {/* SECTION 1: WHY A RELAY? (NAT & POST OFFICE ANALOGY) */}
      {activeSection === "relay-nat" && (
        <div className="space-y-5" role="tabpanel">
          <section className="cf-card p-5 sm:p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold text-[var(--cf-text)]">
              {guide.relayNat.title}
            </h2>
            <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4 space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-[var(--cf-primary)]">
                {guide.relayNat.analogyTitle}
              </p>
              <p className="text-sm leading-relaxed text-[var(--cf-text)]">
                {guide.relayNat.analogyBody}
              </p>
              <p className="text-xs leading-relaxed text-[var(--cf-text-muted)]">
                {guide.relayNat.technicalNote}
              </p>
            </div>

            {/* 4-Node Flow Diagram */}
            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-[var(--cf-text)]">
                {guide.relayNat.flowTitle}
              </h3>
              <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1fr] lg:items-center">
                {guide.relayNat.flowNodes.map((node, index) => {
                  const badgeStyle =
                    node.role === "relay"
                      ? "border-[var(--cf-info)] bg-[var(--cf-info-soft)]"
                      : node.role === "bridge"
                        ? "border-[var(--cf-warning)] bg-[var(--cf-warning-soft)]"
                        : "border-[var(--cf-border-strong)] bg-[var(--cf-surface)]";
                  return (
                    <div key={node.id} className="contents">
                      <div className={`rounded-xl border p-3.5 ${badgeStyle}`}>
                        <div className="text-xs font-semibold text-[var(--cf-text)]">
                          {node.label}
                        </div>
                        <div className="mt-1 text-xs leading-snug text-[var(--cf-text-muted)]">
                          {node.sublabel}
                        </div>
                      </div>
                      {index < guide.relayNat.flowNodes.length - 1 && (
                        <div className="flex justify-center text-[var(--cf-text-muted)]">
                          <ArrowRight
                            className="hidden h-4 w-4 lg:block"
                            aria-hidden="true"
                          />
                          <ArrowDown
                            className="h-4 w-4 lg:hidden"
                            aria-hidden="true"
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </section>

          {/* Interactive Codephrase Split Preview */}
          <section className="cf-card p-5 sm:p-6 space-y-4">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <h3 className="font-display text-base font-semibold text-[var(--cf-text)]">
                  {guide.relayNat.codeSplitTitle}
                </h3>
                <p className="mt-1 text-xs text-[var(--cf-text-muted)]">
                  {isVi
                    ? "Thử chọn hoặc gõ một mã 3 từ (tối thiểu 6 ký tự) để xem tên phòng SHA-256 thực tế:"
                    : "Pick or type a 3-word phrase (min 6 chars) to inspect the real SHA-256 room derivation:"}
                </p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {SAMPLE_CODEPHRASES.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setSampleCode(preset)}
                    className={`min-h-[36px] rounded-lg border px-2.5 py-1 font-mono text-xs transition-colors ${
                      sampleCode === preset
                        ? "border-[var(--cf-primary)] bg-[var(--cf-primary)] text-[var(--cf-on-primary)]"
                        : "border-[var(--cf-border)] bg-[var(--cf-surface-muted)] text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)]"
                    }`}
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label
                htmlFor="learn-sample-code"
                className="mb-1.5 block text-xs font-medium text-[var(--cf-text-muted)]"
              >
                {isVi ? "Codephrase thử nghiệm" : "Sample codephrase"}
              </label>
              <input
                id="learn-sample-code"
                type="text"
                value={sampleCode}
                onChange={(e) => setSampleCode(e.target.value)}
                placeholder={guide.relayNat.codeSplitExample}
                className="min-h-[44px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3.5 py-2 font-mono text-sm text-[var(--cf-text)]"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4 space-y-2">
                <div className="text-xs font-semibold text-[var(--cf-text)]">
                  {isVi ? "Chuẩn Croc v11" : "Standard Croc v11"}
                </div>
                <p className="text-xs leading-relaxed text-[var(--cf-text-muted)]">
                  {guide.relayNat.codeSplitStandard}
                </p>
                {roomPreview ? (
                  <dl className="space-y-1 pt-1 font-mono text-xs">
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--cf-text-muted)]">Room SHA-256:</dt>
                      <dd className="truncate font-semibold text-[var(--cf-text)]">
                        {roomPreview.standardRoom.slice(0, 20)}…
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--cf-text-muted)]">PAKE Secret:</dt>
                      <dd className="truncate font-semibold text-[var(--cf-primary)]">
                        {roomPreview.standardPassphrase}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--cf-text-muted)]">Relay Node:</dt>
                      <dd className="font-semibold text-[var(--cf-text)] tabular-nums">
                        #{roomPreview.standardRelaySlot}.getcroc.com:9009
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="text-xs text-[var(--cf-warning)]">
                    {isVi ? "Nhập ít nhất 6 ký tự." : "Enter at least 6 characters."}
                  </p>
                )}
              </div>

              <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4 space-y-2">
                <div className="text-xs font-semibold text-[var(--cf-text)]">
                  {isVi ? "Nâng cao CrocFlow" : "Enhanced CrocFlow"}
                </div>
                <p className="text-xs leading-relaxed text-[var(--cf-text-muted)]">
                  {guide.relayNat.codeSplitEnhanced}
                </p>
                {roomPreview ? (
                  <dl className="space-y-1 pt-1 font-mono text-xs">
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--cf-text-muted)]">Room ID:</dt>
                      <dd className="truncate font-semibold text-[var(--cf-text)]">
                        {roomPreview.enhancedRoom}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--cf-text-muted)]">PAKE Secret:</dt>
                      <dd className="truncate font-semibold text-[var(--cf-primary)]">
                        {sampleCode.trim()}
                      </dd>
                    </div>
                    <div className="flex justify-between gap-2">
                      <dt className="text-[var(--cf-text-muted)]">Dual Lanes:</dt>
                      <dd className="font-semibold text-[var(--cf-text)] tabular-nums">
                        Alpha (#{roomPreview.standardRelaySlot}) + Beta
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="text-xs text-[var(--cf-warning)]">
                    {isVi ? "Nhập ít nhất 6 ký tự." : "Enter at least 6 characters."}
                  </p>
                )}
              </div>
            </div>
          </section>
        </div>
      )}

      {/* SECTION 2: SECRET HANDSHAKE (PAKE P-256 + HKDF + AES-256-GCM) */}
      {activeSection === "pake-crypto" && (
        <div className="space-y-5" role="tabpanel">
          <section className="cf-card p-5 sm:p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold text-[var(--cf-text)]">
              {guide.pakeCrypto.title}
            </h2>
            <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4 space-y-1.5">
              <p className="text-xs font-semibold uppercase tracking-wide text-[var(--cf-primary)]">
                {guide.pakeCrypto.analogyTitle}
              </p>
              <p className="text-sm leading-relaxed text-[var(--cf-text)]">
                {guide.pakeCrypto.analogyBody}
              </p>
            </div>

            {/* Interactive 4-Step Handshake Stepper */}
            <div className="space-y-3 pt-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-[var(--cf-text)]">
                  {guide.pakeCrypto.stepperTitle}
                </h3>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={activeStepIdx === 0}
                    onClick={() => setActiveStepIdx((prev) => Math.max(0, prev - 1))}
                    aria-label={isVi ? "Bước trước" : "Previous step"}
                    className="inline-flex min-h-[38px] items-center gap-1 rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-muted)] disabled:opacity-40"
                  >
                    <ChevronLeft className="h-4 w-4" aria-hidden="true" />
                    <span>{isVi ? "Trước" : "Prev"}</span>
                  </button>
                  <button
                    type="button"
                    disabled={activeStepIdx === guide.pakeCrypto.steps.length - 1}
                    onClick={() =>
                      setActiveStepIdx((prev) =>
                        Math.min(guide.pakeCrypto.steps.length - 1, prev + 1),
                      )
                    }
                    aria-label={isVi ? "Bước tiếp theo" : "Next step"}
                    className="inline-flex min-h-[38px] items-center gap-1 rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-muted)] disabled:opacity-40"
                  >
                    <span>{isVi ? "Tiếp" : "Next"}</span>
                    <ChevronRight className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>

              {/* Step Pills */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                {guide.pakeCrypto.steps.map((step, idx) => {
                  const active = idx === activeStepIdx;
                  return (
                    <button
                      key={step.id}
                      type="button"
                      onClick={() => setActiveStepIdx(idx)}
                      className={`min-h-[44px] rounded-xl border px-3 py-2 text-left text-xs font-semibold transition-colors ${
                        active
                          ? "border-[var(--cf-primary)] bg-[var(--cf-primary)] text-[var(--cf-on-primary)]"
                          : "border-[var(--cf-border)] bg-[var(--cf-surface-muted)] text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)]"
                      }`}
                    >
                      <span className="font-mono tabular-nums">0{step.step}.</span>{" "}
                      <span>{step.id.toUpperCase()}</span>
                    </button>
                  );
                })}
              </div>

              {/* Active Step Card */}
              <div className="rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] p-4 sm:p-5 space-y-4">
                <div>
                  <div className="text-sm font-semibold text-[var(--cf-text)]">
                    {currentStep.title}
                  </div>
                  <p className="mt-1 text-xs font-medium text-[var(--cf-primary)]">
                    {currentStep.analogy}
                  </p>
                  <p className="mt-2 text-sm leading-relaxed text-[var(--cf-text-muted)]">
                    {currentStep.wireDetail}
                  </p>
                </div>

                {/* 3-Party Visibility Strip: Sender | Relay | Receiver */}
                <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
                  <div className="rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-3">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--cf-success)]">
                      {isVi ? "Máy gửi giữ" : "Sender holds"}
                    </div>
                    <p className="mt-1 text-xs text-[var(--cf-text)]">
                      {currentStep.id === "room" &&
                        (isVi ? "Codephrase + mã phòng băm" : "Codephrase + hashed room ID")}
                      {currentStep.id === "pake" &&
                        (isVi
                          ? "Số ngẫu nhiên bí mật + điểm Y"
                          : "Random secret scalar + point Y")}
                      {currentStep.id === "hkdf" &&
                        (isVi
                          ? "Khóa AES-256 + thẻ confirmationB"
                          : "AES-256 key + confirmationB tag")}
                      {currentStep.id === "lockbox" &&
                        (isVi
                          ? "Tệp gốc -> mã hóa AES-256-GCM"
                          : "Plaintext -> sealed AES-256-GCM")}
                    </p>
                  </div>

                  <div className="rounded-lg border border-[var(--cf-warning)] bg-[var(--cf-warning-soft)] p-3">
                    <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--cf-warning)]">
                      <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{isVi ? "Relay chỉ thấy" : "Relay only sees"}</span>
                    </div>
                    <p className="mt-1 text-xs text-[var(--cf-text)]">
                      {currentStep.id === "room" &&
                        (isVi
                          ? "Mã phòng (hash), không biết từ gốc"
                          : "Hashed room ID, never the words")}
                      {currentStep.id === "pake" &&
                        (isVi
                          ? "Các điểm X, Y đã che mờ & salt"
                          : "Blinded points X, Y & random salt")}
                      {currentStep.id === "hkdf" &&
                        (isVi
                          ? "2 thẻ HMAC, không giải được khóa"
                          : "HMAC tags only, cannot derive key")}
                      {currentStep.id === "lockbox" &&
                        (isVi
                          ? "Các khối byte ngẫu nhiên + IV 12B"
                          : "Random-looking ciphertext + 12B IV")}
                    </p>
                  </div>

                  <div className="rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-3">
                    <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--cf-info)]">
                      {isVi ? "Máy nhận giữ" : "Receiver holds"}
                    </div>
                    <p className="mt-1 text-xs text-[var(--cf-text)]">
                      {currentStep.id === "room" &&
                        (isVi ? "Codephrase + mã phòng băm" : "Codephrase + hashed room ID")}
                      {currentStep.id === "pake" &&
                        (isVi
                          ? "Số ngẫu nhiên bí mật + điểm X"
                          : "Random secret scalar + point X")}
                      {currentStep.id === "hkdf" &&
                        (isVi
                          ? "Khóa AES-256 + thẻ confirmationA"
                          : "AES-256 key + confirmationA tag")}
                      {currentStep.id === "lockbox" &&
                        (isVi
                          ? "Giải mã AES-GCM + kiểm tra hash"
                          : "AES-GCM decrypt + hash verify")}
                    </p>
                  </div>
                </div>

                <div className="rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3 py-2 font-mono text-xs text-[var(--cf-text)] overflow-x-auto">
                  {currentStep.packetSample}
                </div>
              </div>
            </div>
          </section>

          {/* Standard vs Enhanced Comparison Table */}
          <section className="cf-card p-5 sm:p-6 space-y-4">
            <h3 className="font-display text-base font-semibold text-[var(--cf-text)]">
              {guide.pakeCrypto.compareTitle}
            </h3>
            <div className="overflow-x-auto rounded-xl border border-[var(--cf-border)]">
              <table className="w-full border-collapse text-left text-xs sm:text-sm">
                <thead>
                  <tr className="bg-[var(--cf-surface-muted)] text-[var(--cf-text)]">
                    <th className="border-b border-[var(--cf-border)] px-3.5 py-2.5 font-semibold">
                      {guide.pakeCrypto.compareHeaders.feature}
                    </th>
                    <th className="border-b border-[var(--cf-border)] px-3.5 py-2.5 font-semibold">
                      {guide.pakeCrypto.compareHeaders.standard}
                    </th>
                    <th className="border-b border-[var(--cf-border)] px-3.5 py-2.5 font-semibold">
                      {guide.pakeCrypto.compareHeaders.enhanced}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--cf-border)]">
                  {guide.pakeCrypto.compareRows.map((row) => (
                    <tr key={row.feature} className="bg-[var(--cf-surface)]">
                      <td className="px-3.5 py-2.5 font-medium text-[var(--cf-text)]">
                        {row.feature}
                      </td>
                      <td className="px-3.5 py-2.5 text-[var(--cf-text-muted)]">
                        {row.standard}
                      </td>
                      <td className="px-3.5 py-2.5 text-[var(--cf-text-muted)]">
                        {row.enhanced}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}

      {/* SECTION 3: TWO COURIERS, FAILOVER & INDEXEDDB BOOKMARKS + LIVE LAB */}
      {activeSection === "dual-relay-resume" && (
        <div className="space-y-5" role="tabpanel">
          <section className="cf-card p-5 sm:p-6 space-y-4">
            <h2 className="font-display text-lg font-semibold text-[var(--cf-text)]">
              {guide.dualRelayResume.title}
            </h2>
            <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4 space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-[var(--cf-primary)]">
                {guide.dualRelayResume.analogyTitle}
              </p>
              <p className="text-sm leading-relaxed text-[var(--cf-text)]">
                {guide.dualRelayResume.analogyBody}
              </p>
              <ul className="list-disc space-y-1 pl-5 pt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                {guide.dualRelayResume.rules.map((rule) => (
                  <li key={rule}>{rule}</li>
                ))}
              </ul>
            </div>

            {/* Interactive 8-Chunk Visual Model */}
            <div className="space-y-3 pt-1">
              <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
                <h3 className="text-sm font-semibold text-[var(--cf-text)]">
                  {guide.dualRelayResume.visualTitle}
                </h3>
                <div className="flex flex-wrap gap-1.5">
                  {(["normal", "failover", "resume"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setCourierMode(m)}
                      className={`min-h-[38px] rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors ${
                        courierMode === m
                          ? "border-[var(--cf-primary)] bg-[var(--cf-primary)] text-[var(--cf-on-primary)]"
                          : "border-[var(--cf-border)] bg-[var(--cf-surface)] text-[var(--cf-text)] hover:bg-[var(--cf-surface-muted)]"
                      }`}
                    >
                      {guide.dualRelayResume.visualModes[m]}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-4 gap-2 sm:grid-cols-8">
                {guide.dualRelayResume.samples.map((chunk) => {
                  let cardClass =
                    "border-[var(--cf-success)] bg-[var(--cf-success-soft)] text-[var(--cf-success)]";
                  let laneTag = "Alpha";

                  if (courierMode === "normal") {
                    if (chunk.normalLane === "beta") {
                      cardClass =
                        "border-[var(--cf-info)] bg-[var(--cf-info-soft)] text-[var(--cf-info)]";
                      laneTag = "Beta";
                    }
                  } else if (courierMode === "failover") {
                    if (chunk.failoverStatus === "delivered-beta") {
                      cardClass =
                        "border-[var(--cf-info)] bg-[var(--cf-info-soft)] text-[var(--cf-info)]";
                      laneTag = "Beta";
                    } else if (chunk.failoverStatus === "rerouted-beta") {
                      cardClass =
                        "border-[var(--cf-warning)] bg-[var(--cf-warning-soft)] text-[var(--cf-warning)]";
                      laneTag = isVi ? "Chuyển -> Beta" : "-> Beta";
                    }
                  } else {
                    if (chunk.resumeStatus === "cached") {
                      cardClass =
                        "border-[var(--cf-primary)] bg-[var(--cf-surface-muted)] text-[var(--cf-primary)]";
                      laneTag = "IndexedDB";
                    } else {
                      cardClass =
                        chunk.normalLane === "alpha"
                          ? "border-[var(--cf-success)] bg-[var(--cf-success-soft)] text-[var(--cf-success)]"
                          : "border-[var(--cf-info)] bg-[var(--cf-info-soft)] text-[var(--cf-info)]";
                      laneTag = chunk.normalLane === "alpha" ? "Alpha" : "Beta";
                    }
                  }

                  return (
                    <div
                      key={chunk.index}
                      className={`rounded-xl border p-2.5 text-center ${cardClass}`}
                    >
                      <div className="font-mono text-xs font-bold tabular-nums">
                        #{chunk.index}
                      </div>
                      <div className="mt-1 truncate text-[11px] font-semibold">
                        {laneTag}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap gap-3 text-xs text-[var(--cf-text-muted)]">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[var(--cf-success)]" aria-hidden="true" />
                  {guide.dualRelayResume.visualLegend.alpha}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[var(--cf-info)]" aria-hidden="true" />
                  {guide.dualRelayResume.visualLegend.beta}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[var(--cf-warning)]" aria-hidden="true" />
                  {guide.dualRelayResume.visualLegend.rerouted}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2.5 w-2.5 rounded-sm bg-[var(--cf-primary)]" aria-hidden="true" />
                  {guide.dualRelayResume.visualLegend.cached}
                </span>
              </div>
            </div>
          </section>

          {/* Isolated Live WebSocket Lab (/ws-dual) */}
          <section className="cf-card p-5 sm:p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--cf-border)] pb-4">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--cf-surface-muted)] text-[var(--cf-primary)]">
                  <FlaskConical className="h-5 w-5" aria-hidden="true" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-display text-base font-semibold text-[var(--cf-text)]">
                      {t.docs.interactiveDemoTitle}
                    </h3>
                    <span className="rounded-full border border-[var(--cf-success)] bg-[var(--cf-success-soft)] px-2.5 py-0.5 text-[11px] font-semibold text-[var(--cf-success)]">
                      {t.docs.sandboxBadge}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-[var(--cf-text-muted)]">
                    {t.docs.sandboxNote}
                  </p>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {/* Lab 1: Dual-Relay & Failover */}
              <div className="flex flex-col justify-between rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4 space-y-4">
                <div className="space-y-3">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--cf-primary)] text-[var(--cf-on-primary)]">
                      <Zap className="h-4 w-4" aria-hidden="true" />
                    </div>
                    <div>
                      <h4 className="text-sm font-semibold text-[var(--cf-text)]">
                        {isVi ? "Bài thử 1: 2 Relay & Tự chuyển hướng" : "Lab 1: Dual-Relay & Failover"}
                      </h4>
                      <p className="text-xs text-[var(--cf-text-muted)]">
                        {isVi
                          ? "Chunk chẵn qua Alpha, lẻ qua Beta; ngắt Alpha giữa chừng."
                          : "Even chunks on Alpha, odd on Beta; sever Alpha mid-stream."}
                      </p>
                    </div>
                  </div>

                  {runningDemo === "demo1" && (
                    <div className="space-y-2.5 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-3 text-xs">
                      <div className="flex items-center justify-between gap-2 font-medium text-[var(--cf-text)]">
                        <span className="truncate">{statusText}</span>
                        {progressPercent > 0 && (
                          <span className="font-mono font-bold tabular-nums">
                            {progressPercent}%
                          </span>
                        )}
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--cf-surface-muted)]">
                        <div
                          className="h-full rounded-full bg-[var(--cf-primary)] transition-all duration-150"
                          style={{ width: `${progressPercent}%` }}
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2 font-mono text-[11px] sm:grid-cols-4">
                        <div className="rounded-lg bg-[var(--cf-surface-muted)] p-2">
                          <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
                            {t.common.speed}
                          </span>
                          <span className="font-bold tabular-nums text-[var(--cf-text)]">
                            {formatSpeed(metrics.speedBps)}
                          </span>
                        </div>
                        <div className="rounded-lg bg-[var(--cf-surface-muted)] p-2">
                          <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
                            {t.common.eta}
                          </span>
                          <span className="font-bold tabular-nums text-[var(--cf-text)]">
                            {formatLocalizedEta(
                              metrics.etaSeconds,
                              metrics.isStalled,
                              t.common.stalled,
                              locale,
                            )}
                          </span>
                        </div>
                        <div className="rounded-lg bg-[var(--cf-surface-muted)] p-2">
                          <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
                            Alpha
                          </span>
                          <span className="font-bold tabular-nums text-[var(--cf-success)]">
                            {progress?.alphaChunks ?? 0}
                          </span>
                        </div>
                        <div className="rounded-lg bg-[var(--cf-surface-muted)] p-2">
                          <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
                            Beta
                          </span>
                          <span className="font-bold tabular-nums text-[var(--cf-info)]">
                            {progress?.betaChunks ?? 0}
                            {progress && progress.failoverChunks > 0
                              ? ` (+${progress.failoverChunks})`
                              : ""}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  {demo1Result && !runningDemo && (
                    <div className="rounded-xl border border-[var(--cf-success)] bg-[var(--cf-success-soft)] p-3 text-xs text-[var(--cf-text)]">
                      <ul className="list-disc space-y-1 pl-4 tabular-nums">
                        <li>
                          {isVi
                            ? `Alpha giao ${demo1Result.alphaDelivered} chunk chẵn trước khi ngắt.`
                            : `Alpha delivered ${demo1Result.alphaDelivered} even chunks before cutoff.`}
                        </li>
                        <li>
                          {isVi
                            ? `Beta giao ${demo1Result.betaDelivered} chunk (gồm ${demo1Result.failoverRerouted} chunk failover).`
                            : `Beta delivered ${demo1Result.betaDelivered} chunks (${demo1Result.failoverRerouted} failover).`}
                        </li>
                      </ul>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--cf-border)]">
                  {runningDemo !== "demo1" ? (
                    <button
                      type="button"
                      disabled={runningDemo !== null}
                      onClick={() => void handleRunDualRelayDemo()}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] disabled:opacity-50"
                    >
                      <Play className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t.docs.runFailoverDemoBtn}</span>
                    </button>
                  ) : (
                    <>
                      {!alphaSevered && (
                        <button
                          type="button"
                          onClick={handleSimulateAlphaDisconnect}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--cf-warning)] bg-[var(--cf-warning-soft)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-warning)]"
                        >
                          <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t.docs.severAlphaBtn}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={handleCancelDemo}
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--cf-danger)] bg-[var(--cf-danger-soft)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-danger)]"
                      >
                        <Square className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>{t.docs.stopDemoBtn}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Lab 2: Folder Manifest & IndexedDB Resume */}
              <div className="flex flex-col justify-between rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4 space-y-4">
                <div className="space-y-3">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[var(--cf-primary)] text-[var(--cf-on-primary)]">
                      <Database className="h-4 w-4" aria-hidden="true" />
                    </div>
                    <div>
                      <h4 className="text-sm font-semibold text-[var(--cf-text)]">
                        {isVi
                          ? "Bài thử 2: Lưu đệm IndexedDB & Resume"
                          : "Lab 2: IndexedDB Bookmarks & Resume"}
                      </h4>
                      <p className="text-xs text-[var(--cf-text-muted)]">
                        {isVi
                          ? "Lưu 6 chunk, ngắt mạng, thêm tệp mới rồi tải tiếp phần thiếu."
                          : "Caches 6 chunks, drops, adds a new file, and fetches only missing bytes."}
                      </p>
                    </div>
                  </div>

                  {runningDemo === "demo2" && (
                    <div className="space-y-2.5 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-3 text-xs">
                      <div className="flex items-center justify-between gap-2 font-medium text-[var(--cf-text)]">
                        <span className="truncate">{statusText}</span>
                        {progressPercent > 0 && (
                          <span className="font-mono font-bold tabular-nums">
                            {progressPercent}%
                          </span>
                        )}
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--cf-surface-muted)]">
                        <div
                          className="h-full rounded-full bg-[var(--cf-primary)] transition-all duration-150"
                          style={{ width: `${progressPercent}%` }}
                        />
                      </div>
                      <div className="grid grid-cols-3 gap-2 font-mono text-[11px]">
                        <div className="rounded-lg bg-[var(--cf-surface-muted)] p-2">
                          <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
                            {t.common.speed}
                          </span>
                          <span className="font-bold tabular-nums text-[var(--cf-text)]">
                            {formatSpeed(metrics.speedBps)}
                          </span>
                        </div>
                        <div className="rounded-lg bg-[var(--cf-surface-muted)] p-2">
                          <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
                            Chunks
                          </span>
                          <span className="font-bold tabular-nums text-[var(--cf-text)]">
                            {progress?.completedChunks ?? 0}/{progress?.totalChunks ?? 0}
                          </span>
                        </div>
                        <div className="rounded-lg bg-[var(--cf-surface-muted)] p-2">
                          <span className="block font-sans text-[11px] text-[var(--cf-text-muted)]">
                            {isVi ? "Từ Cache" : "Cached"}
                          </span>
                          <span className="font-bold tabular-nums text-[var(--cf-success)]">
                            {progress?.resumedChunks ?? 0}
                          </span>
                        </div>
                      </div>
                    </div>
                  )}

                  {demo2Result && !runningDemo && (
                    <div className="rounded-xl border border-[var(--cf-success)] bg-[var(--cf-success-soft)] p-3 text-xs text-[var(--cf-text)]">
                      <ul className="list-disc space-y-1 pl-4 tabular-nums">
                        <li>
                          {isVi
                            ? `Giai đoạn 1 lưu ${demo2Result.stage1CachedChunks} chunk vào IndexedDB.`
                            : `Stage 1 saved ${demo2Result.stage1CachedChunks} chunks to IndexedDB.`}
                        </li>
                        <li>
                          {isVi
                            ? `Bỏ qua ${demo2Result.stage2Result.resumedChunks} chunk cũ; phát hiện tệp mới "${demo2Result.newFileDetected}".`
                            : `Skipped ${demo2Result.stage2Result.resumedChunks} cached chunks; detected "${demo2Result.newFileDetected}".`}
                        </li>
                      </ul>
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--cf-border)]">
                  <button
                    type="button"
                    disabled={runningDemo !== null}
                    onClick={() => void handleRunResumeDemo()}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] disabled:opacity-50"
                  >
                    <Play className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>
                      {runningDemo === "demo2" ? t.docs.demoRunning : t.docs.runResumeDemoBtn}
                    </span>
                  </button>
                </div>
              </div>
            </div>

            {(errorText || successText) && (
              <div className="space-y-2">
                {errorText && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-xl border border-[var(--cf-danger)] bg-[var(--cf-danger-soft)] px-3.5 py-2.5 text-xs text-[var(--cf-danger)]"
                  >
                    <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{errorText}</span>
                  </div>
                )}
                {successText && (
                  <div
                    role="status"
                    className="flex items-start gap-2 rounded-xl border border-[var(--cf-success)] bg-[var(--cf-success-soft)] px-3.5 py-2.5 text-xs text-[var(--cf-text)]"
                  >
                    <Check className="mt-0.5 h-4 w-4 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
                    <span>{successText}</span>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* SECTION 4: BRIDGE SAFETY, MONTHLY TEAM CODES, CLI INTEROP & INSTALL */}
      {activeSection === "bridge-and-cli" && (
        <div className="space-y-5" role="tabpanel">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Bridge SSRF Allowlist Card */}
            <section className="cf-card p-5 space-y-3">
              <div className="flex items-center gap-2.5">
                <ShieldCheck className="h-5 w-5 text-[var(--cf-primary)]" aria-hidden="true" />
                <h2 className="font-display text-base font-semibold text-[var(--cf-text)]">
                  {guide.bridgeAndCli.bridgeTitle}
                </h2>
              </div>
              <p className="text-sm leading-relaxed text-[var(--cf-text-muted)]">
                {guide.bridgeAndCli.bridgeBody}
              </p>
              <div className="space-y-2 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-3.5 text-xs">
                <div className="font-semibold text-[var(--cf-text)]">
                  {guide.bridgeAndCli.ssrfRuleTitle}
                </div>
                <p className="text-[var(--cf-success)]">{guide.bridgeAndCli.ssrfAllowed}</p>
                <p className="text-[var(--cf-danger)]">{guide.bridgeAndCli.ssrfBlocked}</p>
              </div>
            </section>

            {/* Monthly Rotating Group Passphrase Card */}
            <section className="cf-card p-5 space-y-3">
              <div className="flex items-center gap-2.5">
                <KeyRound className="h-5 w-5 text-[var(--cf-primary)]" aria-hidden="true" />
                <h2 className="font-display text-base font-semibold text-[var(--cf-text)]">
                  {guide.bridgeAndCli.groupTitle}
                </h2>
              </div>
              <p className="text-sm leading-relaxed text-[var(--cf-text-muted)]">
                {guide.bridgeAndCli.groupBody}
              </p>
              <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-3.5 font-mono text-xs leading-relaxed text-[var(--cf-text)]">
                {guide.bridgeAndCli.groupFormula}
              </div>
            </section>
          </div>

          {/* CLI Interop Snippets */}
          <section className="cf-card p-5 sm:p-6 space-y-4">
            <div className="flex items-center gap-2.5">
              <Terminal className="h-5 w-5 text-[var(--cf-primary)]" aria-hidden="true" />
              <h2 className="font-display text-base font-semibold text-[var(--cf-text)]">
                {t.docs.cliInteropTitle}
              </h2>
            </div>
            <p className="text-sm text-[var(--cf-text-muted)]">{t.docs.cliInteropBody}</p>

            {clipboardErr && (
              <div
                role="alert"
                className="rounded-xl border border-[var(--cf-danger)] bg-[var(--cf-danger-soft)] px-3.5 py-2 text-xs text-[var(--cf-danger)]"
              >
                {clipboardErr}
              </div>
            )}

            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {guide.bridgeAndCli.cliSnippets.map((item) => (
                <div
                  key={item.id}
                  className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4 space-y-2"
                >
                  <div className="text-xs font-semibold text-[var(--cf-text)]">
                    {item.label}
                  </div>
                  <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-2">
                    <code className="truncate font-mono text-xs text-[var(--cf-text)]">
                      {item.command}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopy(item.id, item.command)}
                      aria-label={`${t.common.copy}: ${item.command}`}
                      className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-2.5 py-1 text-xs font-medium text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)]"
                    >
                      {copiedId === item.id ? (
                        <>
                          <Check className="h-3.5 w-3.5 text-[var(--cf-success)]" aria-hidden="true" />
                          <span>{t.common.copied}</span>
                        </>
                      ) : (
                        <>
                          <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>{t.common.copy}</span>
                        </>
                      )}
                    </button>
                  </div>
                  <p className="text-xs text-[var(--cf-text-muted)]">{item.note}</p>
                </div>
              ))}
            </div>
          </section>

          {/* Platforms & Install */}
          <section className="space-y-3">
            <h2 className="font-display text-base font-semibold text-[var(--cf-text)]">
              {guide.bridgeAndCli.platformsTitle}
            </h2>
            <div
              className={`grid grid-cols-1 gap-4 ${
                isInstalled ? "md:grid-cols-3" : "md:grid-cols-2"
              }`}
            >
              {guide.bridgeAndCli.platforms
                .filter((item) => !(isInstalled && item.id === "pwa"))
                .map((item) => {
                const Icon = platformIcons[item.id];
                return (
                  <div
                    key={item.id}
                    className="cf-card flex flex-col justify-between p-5 space-y-4"
                  >
                    <div className="space-y-2">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--cf-surface-muted)] text-[var(--cf-primary)]">
                          <Icon className="h-4 w-4" aria-hidden="true" />
                        </div>
                        <div>
                          <h3 className="text-sm font-semibold text-[var(--cf-text)]">
                            {item.title}
                          </h3>
                          <p className="text-xs text-[var(--cf-text-muted)]">{item.summary}</p>
                        </div>
                      </div>
                      <p className="text-xs leading-relaxed text-[var(--cf-text-muted)]">
                        {item.detail}
                      </p>
                    </div>

                    {item.id === "pwa" && (
                      <div className="border-t border-[var(--cf-border)] pt-3">
                        <PWAInstallButton locale={locale} variant="card" />
                      </div>
                    )}

                    {item.command && (
                      <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3 py-2">
                        <code className="truncate font-mono text-xs text-[var(--cf-text)]">
                          {item.command}
                        </code>
                        <button
                          type="button"
                          onClick={() => void handleCopy(item.id, item.command!)}
                          aria-label={`${t.common.copy}: ${item.command}`}
                          className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-2.5 py-1 text-xs font-medium text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)]"
                        >
                          {copiedId === item.id ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-[var(--cf-success)]" aria-hidden="true" />
                              <span>{t.common.copied}</span>
                            </>
                          ) : (
                            <>
                              <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>{t.common.copy}</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
