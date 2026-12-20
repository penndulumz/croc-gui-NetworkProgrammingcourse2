/**
 * AppDocsHubView.tsx
 * ---------------------------------------------------------------------------
 * Màn hình "Tài liệu & Hướng dẫn" (Learn & Install Hub) của CrocFlow.
 *
 * Vai trò chính:
 * - Hiển thị nội dung giải thích song ngữ Việt/Anh về kiến trúc CrocFlow:
 *   1) Relay/NAT (vì sao cần relay, cách chia codephrase thành phòng).
 *   2) Bắt tay bí mật PAKE P-256 + HKDF + mã hóa AES-256-GCM.
 *   3) Dual-Relay failover + IndexedDB resume + phòng thí nghiệm /ws-dual.
 *   4) Quy tắc SSRF của Bridge, mã nhóm xoay vòng theo tháng, CLI và cài đặt.
 * - Cung cấp các mô hình tương tác: xem trước mã phòng từ codephrase,
 *   stepper 4 bước bắt tay, sơ đồ 8 chunk, và 2 bài thử loopback.
 * - Không thay đổi dữ liệu ứng dụng thật; các bài thử chỉ chạy trong sandbox
 *   loopback để minh họa luồng mạng.
 *
 * Quy ước comment: chỉ tài liệu hóa, không sửa mã thực thi.
 */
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

/**
 * Props của AppDocsHubView.
 * Hiện tại component chủ yếu dùng `locale`; các prop còn lại được giữ để
 * tương thích với hợp đồng props từ App và có thể dùng cho phần mở rộng sau.
 */
export interface AppDocsHubViewProps {
  /** Lịch sử truyền tệp (tùy chọn) — không bắt buộc cho màn hình tài liệu. */
  history?: TransferHistoryEntry[];
  /** Bí danh thiết bị (tùy chọn) — không bắt buộc cho màn hình tài liệu. */
  deviceAlias?: string;
  /** Callback báo lịch sử đã cập nhật (tùy chọn). */
  onHistoryUpdated?: () => void;
  /** Ngôn ngữ hiển thị: "vi" hoặc "en". Mặc định là "vi". */
  locale?: Locale;
}

/** Chế độ hiển thị của sơ đồ 8 chunk (Courier visual): bình thường, failover, resume. */
type CourierVisualMode = "normal" | "failover" | "resume";

/** Danh sách codephrase mẫu để người dùng bấm thử ở phần chia phòng. */
const SAMPLE_CODEPHRASES = [
  "apple-river-cloud",
  "mango-solar-bridge",
  "tiger-piano-forest",
];

/**
 * Định dạng thời gian còn lại (ETA) theo ngôn ngữ hiện tại.
 * - Nếu đang bị treo: trả về nhãn "stalledLabel".
 * - Nếu chưa có ETA hợp lệ: trả về chuỗi "Đang tính..." / "Estimating...".
 * - Ngược lại: dùng helper formatEta của lib/metrics.
 */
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
  // =========================================================================
  // PHẦN 1: KHỞI TẠO DỮ LIỆU DỊCH, HƯỚNG DẪN VÀ TRẠNG THÁI UI
  // =========================================================================

  // Lấy bộ từ điển dịch theo locale hiện tại.
  const t = getTranslations(locale);
  // Lấy nội dung hướng dẫn học theo locale (tiêu đề, ví dụ, bước bắt tay...).
  const guide = getLearnGuide(locale);
  // Cờ tiện ích để chọn chuỗi tiếng Việt/Anh trong một số chỗ nội tuyến.
  const isVi = locale === "vi";
  // Trạng thái PWA: biết ứng dụng đã được cài hay chưa để ẩn thẻ cài PWA.
  const { isInstalled } = usePWAInstall();

  // Tab nội dung đang mở (mặc định là phần Relay/NAT).
  const [activeSection, setActiveSection] = useState<LearnSectionId>("relay-nat");

  // -------------------------------------------------------------------------
  // State cho Tab 1: Xem trước cách chia phòng từ codephrase
  // -------------------------------------------------------------------------
  // Mã codephrase mẫu đang nhập/chọn.
  const [sampleCode, setSampleCode] = useState(SAMPLE_CODEPHRASES[0]);
  // Kết quả suy ra phòng chuẩn và phòng nâng cao; null khi mã quá ngắn/lỗi.
  const [roomPreview, setRoomPreview] = useState<{
    standardRoom: string;
    standardPassphrase: string;
    standardRelaySlot: number;
    enhancedRoom: string;
  } | null>(null);

  // -------------------------------------------------------------------------
  // State cho Tab 2: Stepper 4 bước bắt tay PAKE
  // -------------------------------------------------------------------------
  // Chỉ số bước bắt tay đang chọn (0..3).
  const [activeStepIdx, setActiveStepIdx] = useState(0);

  // -------------------------------------------------------------------------
  // State cho Tab 3: Sơ đồ 8 chunk và bộ sao chép lệnh CLI
  // -------------------------------------------------------------------------
  // Chế độ mô phỏng của sơ đồ 8 chunk.
  const [courierMode, setCourierMode] = useState<CourierVisualMode>("normal");
  // ID của mục vừa sao chép (để hiện nhãn "Đã sao chép" tạm thời).
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // Lỗi clipboard gần nhất (nếu trình duyệt chặn quyền ghi clipboard).
  const [clipboardErr, setClipboardErr] = useState<string | null>(null);

  // -------------------------------------------------------------------------
  // State cho phòng thí nghiệm loopback /ws-dual (Tab 3)
  // -------------------------------------------------------------------------
  // Bài thử đang chạy: "demo1" (failover), "demo2" (resume) hoặc null.
  const [runningDemo, setRunningDemo] = useState<"demo1" | "demo2" | null>(null);
  // Dòng trạng thái hiện tại do bài thử báo về.
  const [statusText, setStatusText] = useState("");
  // Thông báo lỗi (nếu có) của bài thử.
  const [errorText, setErrorText] = useState<string | null>(null);
  // Thông báo thành công sau khi bài thử hoàn tất.
  const [successText, setSuccessText] = useState<string | null>(null);
  // Tiến độ chi tiết (byte, chunk, lane...) của bài thử.
  const [progress, setProgress] = useState<EnhancedProgress | null>(null);
  // Đánh dấu đã mô phỏng ngắt kênh Alpha trong bài thử 1 hay chưa.
  const [alphaSevered, setAlphaSevered] = useState(false);
  // Kết quả bài thử 1 (failover).
  const [demo1Result, setDemo1Result] = useState<EnhancedSendResult | null>(null);
  // Kết quả bài thử 2 (resume): số chunk lưu cache, kết quả giai đoạn 2, tệp mới.
  const [demo2Result, setDemo2Result] = useState<{
    stage1CachedChunks: number;
    stage2Result: EnhancedSendResult;
    newFileDetected: string;
  } | null>(null);

  // Bộ theo dõi tốc độ/ETA dạng cửa sổ trượt cho bài thử đang chạy.
  const metricsTrackerRef = useRef<RollingMetricsTracker | null>(null);
  // Handle điều khiển bài thử (ngắt Alpha / hủy) do enhanced-client trả về.
  const enhancedHandleRef = useRef<EnhancedControlHandle | null>(null);
  // Metrics đã tính (tốc độ, ETA, cờ stalled), tự cập nhật khi runningDemo bật.
  const [metrics, setMetrics] = useRollingMetrics(metricsTrackerRef, Boolean(runningDemo));

  // =========================================================================
  // PHẦN 2: EFFECT & CÁC HÀM XỬ LÝ SỰ KIỆN
  // =========================================================================

  /**
   * Effect: mỗi khi `sampleCode` đổi, tính lại room chuẩn (SHA-256),
   * vị trí relay và room ID nâng cao. Cờ `cancelled` tránh cập nhật state
   * sau khi component unmount hoặc khi mã thay đổi liên tục.
   */
  useEffect(() => {
    let cancelled = false;
    const trimmed = sampleCode.trim();
    // Bước 1: Kiểm tra độ dài tối thiểu; nếu quá ngắn thì xóa kết quả xem trước.
    if (trimmed.length < 6) {
      setRoomPreview(null);
      return;
    }
    // Bước 2: Gọi song song 3 phép suy dẫn từ codephrase.
    void Promise.all([
      codeComponents(trimmed),
      relayIndex(trimmed, 4),
      deriveEnhancedRoom(trimmed),
    ])
      .then(([std, idx, enhRoom]) => {
        // Bước 3: Nếu còn hiệu lực, lưu kết quả vào state để hiển thị.
        if (cancelled) return;
        setRoomPreview({
          standardRoom: std.room,
          standardPassphrase: std.passphrase,
          standardRelaySlot: idx + 1,
          enhancedRoom: enhRoom,
        });
      })
      .catch(() => {
        // Bước 4: Lỗi bất kỳ → xóa xem trước thay vì hiển thị dữ liệu sai.
        if (!cancelled) setRoomPreview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sampleCode]);

  /**
   * Sao chép một chuỗi vào clipboard và hiển thị phản hồi "Đã sao chép"
   * trong ~1.8 giây cho đúng mục `id`. Nếu trình duyệt từ chối, báo lỗi.
   */
  const handleCopy = async (id: string, text: string) => {
    // Bước 1: Xóa lỗi cũ trước khi thử lại.
    setClipboardErr(null);
    try {
      // Bước 2: Ghi văn bản vào clipboard và đánh dấu mục đã sao chép.
      await navigator.clipboard.writeText(text);
      setCopiedId(id);
      // Bước 3: Tự động bỏ đánh dấu sau 1800ms nếu vẫn là cùng mục.
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1800);
    } catch {
      // Bước 4: Ghi nhận lỗi clipboard để hiện cảnh báo cho người dùng.
      setClipboardErr(t.common.clipboardError);
    }
  };

  /**
   * Chạy Bài thử 1: Dual-Relay & Failover qua loopback /ws-dual.
   * - Reset toàn bộ trạng thái kết quả cũ.
   * - Tạo tracker metrics mới và bật runningDemo="demo1".
   * - Nhận tiến độ/handle từ enhanced-client; lưu kết quả hoặc lỗi.
   */
  const handleRunDualRelayDemo = async () => {
    // Bước 1: Dọn sạch lỗi/thành công/kết quả và bộ đo cũ.
    setErrorText(null);
    setSuccessText(null);
    setProgress(null);
    setDemo1Result(null);
    setDemo2Result(null);
    setAlphaSevered(false);
    metricsTrackerRef.current = new RollingMetricsTracker();
    setMetrics({ speedBps: 0, etaSeconds: null, isStalled: false });
    // Bước 2: Đánh dấu bài thử 1 đang chạy và đặt trạng thái mở kênh.
    setRunningDemo("demo1");
    setStatusText(
      isVi
        ? "Đang mở cặp kênh Alpha & Beta qua /ws-dual..."
        : "Opening loopback Alpha & Beta lanes over /ws-dual...",
    );

    try {
      // Bước 3: Gọi API thử nghiệm loopback; đăng ký callback trạng thái,
      // tiến độ và handle điều khiển (dùng để ngắt Alpha/hủy giữa chừng).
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

      // Bước 4: Lưu kết quả và hiển thị thông báo thành công theo ngôn ngữ.
      setDemo1Result(res);
      setSuccessText(
        isVi
          ? `Xong bài thử Failover: Alpha giao ${res.alphaDelivered} chunk chẵn, Beta giao ${res.betaDelivered} chunk (gồm ${res.failoverRerouted} chunk chuyển hướng). SHA-256 khớp toàn bộ.`
          : `Failover lab finished: Alpha delivered ${res.alphaDelivered} even chunks, Beta delivered ${res.betaDelivered} chunks (${res.failoverRerouted} rerouted). All SHA-256 checks passed.`,
      );
    } catch (err) {
      // Bước 5: Bỏ qua AbortError (do người dùng chủ động hủy); lỗi khác thì báo.
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    } finally {
      // Bước 6: Luôn kết thúc trạng thái chạy và xóa handle điều khiển.
      setRunningDemo(null);
      enhancedHandleRef.current = null;
    }
  };

  /**
   * Mô phỏng việc ngắt kênh Relay Alpha khi bài thử 1 đang chạy.
   * Yêu cầu handle điều khiển đã sẵn sàng; sau đó cập nhật UI để cho thấy
   * các chunk chẵn còn lại sẽ được chuyển hướng sang Beta.
   */
  const handleSimulateAlphaDisconnect = () => {
    if (enhancedHandleRef.current) {
      // Bước 1: Gọi lệnh ngắt Alpha trên handle hiện tại.
      enhancedHandleRef.current.simulateAlphaDisconnect();
      // Bước 2: Đánh dấu đã ngắt và cập nhật dòng trạng thái.
      setAlphaSevered(true);
      setStatusText(
        isVi
          ? "Đã ngắt Relay Alpha — chunk chẵn còn lại đang chuyển sang Relay Beta..."
          : "Relay Alpha severed — remaining even chunks rerouting to Relay Beta...",
      );
    }
  };

  /** Hủy bài thử đang chạy (nếu có) và đặt lại trạng thái UI về trạng thái dừng. */
  const handleCancelDemo = () => {
    // Bước 1: Yêu cầu enhanced-client hủy tác vụ hiện tại.
    enhancedHandleRef.current?.cancel();
    // Bước 2: Xóa cờ đang chạy và báo người dùng bài thử đã dừng.
    setRunningDemo(null);
    setStatusText(isVi ? "Đã dừng bài thử." : "Lab run stopped.");
  };

  /**
   * Chạy Bài thử 2: Folder Manifest & IndexedDB Resume.
   * - Giai đoạn 1: lưu 6 chunk đầu vào IndexedDB rồi ngắt kết nối.
   * - Giai đoạn 2: tải tiếp phần thiếu, phát hiện tệp mới, kiểm SHA-256.
   */
  const handleRunResumeDemo = async () => {
    // Bước 1: Dọn sạch trạng thái cũ và khởi tạo bộ đo metrics mới.
    setErrorText(null);
    setSuccessText(null);
    setProgress(null);
    setDemo1Result(null);
    setDemo2Result(null);
    metricsTrackerRef.current = new RollingMetricsTracker();
    setMetrics({ speedBps: 0, etaSeconds: null, isStalled: false });
    // Bước 2: Đánh dấu bài thử 2 đang chạy và báo trạng thái giai đoạn 1.
    setRunningDemo("demo2");
    setStatusText(
      isVi
        ? "Giai đoạn 1: lưu 6 chunk đầu vào IndexedDB rồi ngắt kết nối..."
        : "Stage 1: saving first 6 chunks into IndexedDB before disconnect...",
    );

    try {
      // Bước 3: Chạy demo resume loopback, cập nhật tiến độ và metrics.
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

      // Bước 4: Lưu gọn kết quả demo 2 và hiển thị thông báo thành công.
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
      // Bước 5: Bỏ qua AbortError; các lỗi khác được hiển thị cho người dùng.
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    } finally {
      // Bước 6: Kết thúc trạng thái chạy.
      setRunningDemo(null);
    }
  };

  // =========================================================================
  // PHẦN 3: CÁC GIÁ TRỊ SUY DẪN TỪ STATE
  // =========================================================================

  // Phần trăm tiến độ (0..100) dựa trên số byte đã truyền và tổng byte.
  const progressPercent =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.bytesTransferred / progress.totalBytes) * 100))
      : 0;

  // Bước bắt tay đang hiển thị; fallback về bước đầu nếu chỉ số không hợp lệ.
  const currentStep = guide.pakeCrypto.steps[activeStepIdx] ?? guide.pakeCrypto.steps[0];

  // Bảng ánh xạ ID tab nội dung → icon lucide tương ứng.
  const sectionIcons: Record<LearnSectionId, typeof Network> = {
    "relay-nat": Network,
    "pake-crypto": KeyRound,
    "dual-relay-resume": Layers,
    "bridge-and-cli": ShieldCheck,
  };

  // Bảng ánh xạ ID nền tảng → icon tương ứng trong mục cài đặt.
  const platformIcons = {
    pwa: BookOpen,
    "local-server": Server,
    android: Smartphone,
    desktop: Laptop,
    cli: Terminal,
  } as const;

  // =========================================================================
  // PHẦN 4: GIAO DIỆN (JSX)
  // =========================================================================

  return (
    <div className="space-y-6">
      {/* ===== Phần đầu trang: tiêu đề tài liệu và mô tả ===== */}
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

      {/* ===== Thanh chuyển tab giữa 4 chủ đề tài liệu ===== */}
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

      {/* =========================================================================
          TAB 1: VÌ SAO CẦN RELAY? (NAT & PHÉP SO SÁNH BƯU ĐIỆN)
          Gồm: đoạn giải thích, sơ đồ 4 nút (Máy gửi → Relay → Bridge → Máy nhận)
          và bảng xem trước cách chia phòng từ codephrase.
          ========================================================================= */}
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

            {/* ===== Sơ đồ luồng 4 nút: giải thích đường đi gói tin ===== */}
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

          {/* ===== Mô hình tương tác: nhập/chọn codephrase để xem phòng suy dẫn ===== */}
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

      {/* =========================================================================
          TAB 2: BẮT TAY BÍ MẬT (PAKE P-256 + HKDF + AES-256-GCM)
          Gồm: stepper 4 bước tương tác (xem máy gửi/relay/máy nhận thấy gì)
          và bảng so sánh Croc chuẩn với CrocFlow nâng cao.
          ========================================================================= */}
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

            {/* ===== Stepper tương tác 4 bước bắt tay PAKE → HKDF → khóa AES ===== */}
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

              {/* ===== Bảng so sánh Croc chuẩn và CrocFlow nâng cao ===== */}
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

      {/* =========================================================================
          TAB 3: HAI NGƯỜI ĐƯA THƯ, FAILOVER & INDEXEDDB RESUME + PHÒNG THÍ NGHIỆM
          Gồm: sơ đồ 8 chunk theo 3 chế độ (normal/failover/resume), sau đó là
          2 bài thử loopback /ws-dual chạy thật trong sandbox trình duyệt.
          ========================================================================= */}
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

            {/* ===== Sơ đồ 8 chunk tương tác: đổi chế độ normal/failover/resume ===== */}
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

          {/* ===== Phòng thí nghiệm loopback /ws-dual: chạy demo thật trong sandbox ===== */}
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
              {/* ===== Bài thử 1: chia chunk chẵn/lẻ cho Alpha/Beta và mô phỏng ngắt Alpha ===== */}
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

              {/* ===== Bài thử 2: lưu cache IndexedDB rồi tải tiếp phần còn thiếu ===== */}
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

      {/* =========================================================================
          TAB 4: AN TOÀN BRIDGE (SSRF), MÃ NHÓM THEO THÁNG, CLI & CÀI ĐẶT
          Gồm: 2 thẻ thông tin Bridge/Mã nhóm, danh sách lệnh CLI có nút sao chép,
          và các thẻ nền tảng (PWA, local server, Android, desktop, CLI).
          ========================================================================= */}
      {/* SECTION 4: BRIDGE SAFETY, MONTHLY TEAM CODES, CLI INTEROP & INSTALL */}
      {activeSection === "bridge-and-cli" && (
        <div className="space-y-5" role="tabpanel">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* ===== Thẻ quy tắc SSRF của Bridge: nêu rõ đích nào được phép/chặn ===== */}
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

            {/* ===== Thẻ mã nhóm xoay vòng theo tháng: giải thích công thức ===== */}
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

          {/* ===== Danh sách lệnh CLI tương thích Croc, mỗi lệnh có nút sao chép ===== */}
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

          {/* ===== Các nền tảng cài đặt: PWA (ẩn nếu đã cài), local server, Android, desktop, CLI ===== */}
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
