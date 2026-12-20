import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PluginListenerHandle } from "@capacitor/core";
import {
  AlertCircle,
  Archive,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Database,
  Download,
  FileText,
  Folder,
  FolderDown,
  FolderOpen,
  Inbox,
  RefreshCw,
  ScanQrCode,
  Trash2,
  X,
} from "lucide-react";
import { receiveFiles } from "../protocol/croc/client";
import { DownloadDestination, TextDestination } from "../protocol/croc/storage";
import type { FileProgress as CrocFileProgress, OfferedFile, TransferOffer } from "../protocol/croc/types";
import {
  prepareEnhancedRelayContext,
  receiveEnhancedTransfer,
  type EnhancedProgress,
  type ReceivedEnhancedFile,
} from "../protocol/enhanced/enhanced-client";
import type { FolderManifest, ResumePlan } from "../protocol/enhanced/manifest";
import {
  clearResumeCache,
  getResumeCacheSummary,
  type ResumeCacheSummary,
} from "../protocol/enhanced/resume-cache";
import { publicRelayUnavailableMessage, type BridgePublicConfig } from "../lib/bridge-client";
import { bridgeWsURL } from "../lib/bridge-origin";
import { isCodephrase } from "../protocol/croc/codephrase";
import { appendTransferHistory } from "../lib/history-store";
import { downloadBinaryFile, formatBytes } from "../lib/format";
import {
  RollingMetricsTracker,
  useRollingMetrics,
  formatEta,
  formatSpeed,
  calculateFileProgress,
  type FileProgress,
} from "../lib/metrics";
import { downloadZipArchive, saveEntriesToDirectory, type ZipEntry } from "../lib/zip";
import {
  isLocalLabProfile,
  loadRelayLatencies,
  type RelayProfileMode,
} from "../lib/relay-manager";
import type { Locale } from "../lib/i18n";
import { getTranslations } from "../lib/i18n";
import { ModeSelector } from "./ModeSelector";
import { RelayProfileBanner } from "./RelayProfileBanner";
import { StreamInspectorDrawer } from "./StreamInspectorDrawer";
import { FlowWaveSurface } from "./FlowWaveSurface";
import { hasNativeDirectTcp } from "../protocol/croc/native-tcp";

type AndroidBarcodeScannerModule = typeof import("@capacitor-mlkit/barcode-scanning");

export interface ReceiveViewProps {
  bridgeConfig: BridgePublicConfig | null;
  deviceAlias: string;
  relayProfile?: RelayProfileMode;
  onChangeRelayProfile?: (mode: RelayProfileMode) => void;
  prefillCode?: string;
  prefillMode?: "standard" | "enhanced";
  onClearPrefill?: () => void;
  onHistoryUpdated: () => void;
  locale?: Locale;
}

type ReceiveMode = "standard" | "enhanced";

interface PendingStandardOffer {
  offer: TransferOffer;
  resolve: (accepted: boolean) => void;
}

interface PendingEnhancedOffer {
  manifest: FolderManifest;
  resumePlan: ResumePlan;
  resolve: (accepted: boolean) => void;
}

export interface FolderTreeProps {
  files: ReceivedEnhancedFile[];
  onDownloadFile?: (file: ReceivedEnhancedFile) => void;
  locale?: Locale;
}

interface DirectoryTreeNode {
  name: string;
  path: string;
  files: ReceivedEnhancedFile[];
  subfolders: Map<string, DirectoryTreeNode>;
}

// Dựng cây thư mục từ danh sách file đã nhận Enhanced (mỗi file có relativePath có thể chứa "/" hoặc "\").
// Mỗi nút có tên, đường dẫn tương đối, danh sách file trực tiếp và Map thư mục con.
function buildDirectoryTree(files: ReceivedEnhancedFile[]): DirectoryTreeNode {
  // Nút gốc đại diện cho thư mục gốc của gói nhận được.
  const root: DirectoryTreeNode = {
    name: "",
    path: "",
    files: [],
    subfolders: new Map(),
  };

  for (const file of files) {
    // Chuẩn hóa đường dẫn: đổi "\" thành "/" và bỏ "/" đầu; tách thành các đoạn tên.
    const rawPath = file.relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = rawPath.split("/").filter(Boolean);
    let current = root;

    // Duyệt mọi đoạn trừ đoạn cuối (tên file) để tạo/cập nhật các thư mục cha.
    for (let i = 0; i < parts.length - 1; i++) {
      const folderName = parts[i];
      const folderPath = current.path ? `${current.path}/${folderName}` : folderName;
      let next = current.subfolders.get(folderName);
      if (!next) {
        next = {
          name: folderName,
          path: folderPath,
          files: [],
          subfolders: new Map(),
        };
        current.subfolders.set(folderName, next);
      }
      current = next;
    }
    // Gắn file vào thư mục lá tương ứng.
    current.files.push(file);
  }

  return root;
}

// Đệ quy tính tổng số file và tổng byte của một nhánh cây thư mục (dùng hiển thị badge thư mục).
function countTreeStats(node: DirectoryTreeNode): { totalCount: number; totalBytes: number } {
  let totalCount = node.files.length;
  let totalBytes = node.files.reduce((sum, f) => sum + f.size, 0);
  for (const sub of node.subfolders.values()) {
    const subStats = countTreeStats(sub);
    totalCount += subStats.totalCount;
    totalBytes += subStats.totalBytes;
  }
  return { totalCount, totalBytes };
}

interface FolderTreeNodeViewProps {
  node: DirectoryTreeNode;
  openFolders: Set<string>;
  onToggleFolder: (path: string) => void;
  onDownloadFile: (file: ReceivedEnhancedFile) => void;
  level: number;
  locale: Locale;
}

// Component con hiển thị đệ quy một nút cây thư mục: các thư mục con (sắp xếp theo tên,
// có thể mở/đóng) và các file trong nút (kèm nút lưu riêng từng file).
const FolderTreeNodeView: React.FC<FolderTreeNodeViewProps> = ({
  node,
  openFolders,
  onToggleFolder,
  onDownloadFile,
  level,
  locale,
}) => {
  const t = getTranslations(locale);
  // Sắp xếp thư mục và file theo tên để hiển thị ổn định.
  const sortedSubfolders = Array.from(node.subfolders.values()).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const sortedFiles = [...node.files].sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="space-y-1.5">
      {/* Subfolders */}
      {sortedSubfolders.map((sub) => {
        const isOpen = openFolders.has(sub.path);
        const { totalCount, totalBytes } = countTreeStats(sub);

        return (
          <div key={sub.path} className="overflow-hidden rounded-xl border border-[var(--cf-border)]">
            <button
              type="button"
              onClick={() => onToggleFolder(sub.path)}
              aria-expanded={isOpen}
              className="flex min-h-[40px] w-full items-center justify-between gap-2 bg-[var(--cf-surface)] px-3 py-2 text-left text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
              style={{ paddingLeft: `${Math.max(12, level * 16 + 12)}px` }}
            >
              <div className="flex min-w-0 items-center gap-2 truncate">
                {isOpen ? (
                  <ChevronDown className="h-4 w-4 shrink-0 text-[var(--cf-text-muted)]" aria-hidden="true" />
                ) : (
                  <ChevronRight className="h-4 w-4 shrink-0 text-[var(--cf-text-muted)]" aria-hidden="true" />
                )}
                {isOpen ? (
                  <FolderOpen className="h-4 w-4 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
                ) : (
                  <Folder className="h-4 w-4 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
                )}
                <span className="truncate font-mono">{sub.name}/</span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5 text-xs text-[var(--cf-text-muted)]">
                <span className="rounded bg-[var(--cf-surface-muted)] px-1.5 py-0.5 font-mono text-[11px] tabular-nums">
                  {totalCount} {t.receive.filesUnit}
                </span>
                <span className="font-mono tabular-nums">{formatBytes(totalBytes)}</span>
              </div>
            </button>

            {isOpen && (
              <div className="bg-[var(--cf-surface-muted)] p-1.5">
                <FolderTreeNodeView
                  node={sub}
                  openFolders={openFolders}
                  onToggleFolder={onToggleFolder}
                  onDownloadFile={onDownloadFile}
                  level={level + 1}
                  locale={locale}
                />
              </div>
            )}
          </div>
        );
      })}

      {/* Files */}
      {sortedFiles.map((file) => (
        <div
          key={file.relativePath}
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] px-3 py-2 text-xs"
          style={{ paddingLeft: `${Math.max(12, level * 16 + 12)}px` }}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <FileText className="h-4 w-4 shrink-0 text-[var(--cf-text-muted)]" aria-hidden="true" />
            <div className="min-w-0">
              <div className="truncate font-mono font-medium text-[var(--cf-text)]">
                {file.name}
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs text-[var(--cf-text-muted)]">
                <span className="font-mono tabular-nums">{formatBytes(file.size)}</span>
                <span className="inline-flex items-center gap-1 rounded bg-[var(--cf-success-soft)] px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-emerald-800 dark:text-emerald-300">
                  <CheckCircle2 className="h-3 w-3 shrink-0" aria-hidden="true" />
                  SHA-256 · {file.sha256.slice(0, 10)}…
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => onDownloadFile(file)}
            className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {t.receive.saveFileBtn}
          </button>
        </div>
      ))}
    </div>
  );
};

// FolderTree: dựng cây thư mục từ danh sách file, mặc định mở tất cả thư mục
// và cung cấp hàm toggle trạng thái mở/đóng cho từng đường dẫn.
// onDownloadFile mặc định tải file xuống trực tiếp qua downloadBinaryFile.
export const FolderTree: React.FC<FolderTreeProps> = ({
  files,
  onDownloadFile = (f) => downloadBinaryFile(f.name, f.bytes, f.mimeType),
  locale = "vi",
}) => {
  // Cây thư mục được memo hóa theo danh sách file đầu vào.
  const rootNode = useMemo(() => buildDirectoryTree(files), [files]);

  // Tập hợp tất cả đường dẫn thư mục (trừ gốc) để khởi tạo trạng thái mở.
  const allFolderPaths = useMemo(() => {
    const paths = new Set<string>();
    const collect = (n: DirectoryTreeNode) => {
      if (n.path) paths.add(n.path);
      for (const sub of n.subfolders.values()) collect(sub);
    };
    collect(rootNode);
    return paths;
  }, [rootNode]);

  // Các thư mục đang mở; mặc định mở toàn bộ.
  const [openFolders, setOpenFolders] = useState<Set<string>>(() => new Set(allFolderPaths));

  // Khi danh sách file/cây thay đổi (ví dụ nhận gói mới), mở lại toàn bộ thư mục.
  useEffect(() => {
    setOpenFolders(new Set(allFolderPaths));
  }, [allFolderPaths]);

  // Đảo trạng thái mở/đóng của một thư mục theo đường dẫn (tạo Set mới để kích hoạt re-render).
  const handleToggleFolder = (path: string) => {
    setOpenFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      return next;
    });
  };

  return (
    <div className="rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-2">
      <FolderTreeNodeView
        node={rootNode}
        openFolders={openFolders}
        onToggleFolder={handleToggleFolder}
        onDownloadFile={onDownloadFile}
        level={0}
        locale={locale}
      />
    </div>
  );
};

// Làm sạch chuỗi người dùng nhập/paste thành Codephrase hợp lệ:
// - trim, bỏ tiền tố "croc " / "croc send " nếu dán cả lệnh CLI;
// - đổi khoảng trắng/gạch dưới thành "-", bỏ ký tự không phải chữ/số/"-";
// - gộp nhiều "-" liên tiếp, chuyển về chữ thường.
export function sanitizeCodephraseInput(raw: string): string {
  let clean = raw.trim();
  if (/^croc\s+/i.test(clean)) {
    clean = clean.replace(/^croc\s+(?:send\s+)?/i, "").trim();
  }
  clean = clean.replace(/[\s_]+/g, "-");
  clean = clean.replace(/[^a-zA-Z0-9-]/g, "");
  clean = clean.replace(/-{2,}/g, "-");
  return clean.toLowerCase();
}

// Trích Codephrase (và mode nếu có) từ nội dung QR:
// chấp nhận URL có query ?code= / ?codephrase= (hoặc trong fragment #...), hoặc chuỗi mã thuần.
function extractCodephraseFromQr(raw: string): { codephrase: string; mode?: ReceiveMode } | null {
  const value = raw.trim();
  const candidates: string[] = [];
  let mode: ReceiveMode | undefined;

  try {
    // Thử parse như URL tương đối so với origin hiện tại.
    const link = new URL(value, window.location.origin);
    for (const key of ["code", "codephrase"]) {
      const candidate = link.searchParams.get(key);
      if (candidate) candidates.push(candidate);
    }
    const modeParam = link.searchParams.get("mode");
    if (modeParam === "standard" || modeParam === "enhanced") mode = modeParam;

    // Also accept app links that put their query string in the URL fragment.
    const hashQuery = link.hash.match(/[?&](?:code|codephrase)=([^&]+)/i)?.[1];
    if (hashQuery) candidates.push(decodeURIComponent(hashQuery.replace(/\+/g, "%20")));
    const hashMode = link.hash.match(/[?&]mode=(standard|enhanced)(?:&|$)/i)?.[1]?.toLowerCase();
    if (hashMode === "standard" || hashMode === "enhanced") mode = hashMode;
  } catch {
    // Plain Codephrases are not URLs; validate them below.
  }

  // Thêm giá trị gốc làm ứng viên cuối (trường hợp QR chỉ chứa mã thuần).
  candidates.push(value);
  for (const candidate of candidates) {
    const codephrase = sanitizeCodephraseInput(candidate);
    if (isCodephrase(codephrase)) return { codephrase, mode };
  }
  return null;
}

export function ReceiveView({
  bridgeConfig,
  deviceAlias,
  relayProfile = "public",
  onChangeRelayProfile,
  prefillCode,
  prefillMode,
  onClearPrefill,
  onHistoryUpdated,
  locale = "vi",
}: ReceiveViewProps) {
  const t = getTranslations(locale);
  // ===== STATE: chế độ nhận và mã phiên =====
  // Mode nhận: "standard" (croc gốc) hoặc "enhanced" (manifest + SHA-256 + dual-relay).
  // Ưu tiên prefillMode nếu được truyền vào từ link/QR, mặc định "enhanced".
  const [mode, setMode] = useState<ReceiveMode>(prefillMode ?? "enhanced");
  // Codephrase người dùng nhập/quét QR; nếu có prefillCode thì làm sạch và điền sẵn.
  const [codephrase, setCodephrase] = useState(() =>
    prefillCode ? sanitizeCodephraseInput(prefillCode) : "",
  );
  // Bật/tắt Dual-Relay ở Enhanced Mode (hai đầu phải thống nhất qua bắt tay).
  const [dualRelay, setDualRelay] = useState(true);

  // ===== STATE: trạng thái phiên, thông báo và tiến độ =====
  // busy = đang có phiên nhận chạy (khóa input, đổi nút thành Cancel).
  const [busy, setBusy] = useState(false);
  // Dòng trạng thái do protocol báo qua onStatus.
  const [statusText, setStatusText] = useState("");
  // Lỗi hiển thị cho người dùng (validate, QR, protocol...).
  const [errorText, setErrorText] = useState<string | null>(null);
  // Thông báo thành công sau khi nhận xong.
  const [successText, setSuccessText] = useState<string | null>(null);

  // Tiến độ Standard Mode (byte/file từ receiveFiles onProgress).
  const [stdProgress, setStdProgress] = useState<CrocFileProgress | null>(null);
  // Tiến độ Enhanced Mode (chunk/file/trạng thái kênh từ receiveEnhancedTransfer onProgress).
  const [enhProgress, setEnhProgress] = useState<EnhancedProgress | null>(null);
  // Cặp RTT Alpha/Beta đã phân giải, truyền xuống StreamInspectorDrawer.
  const [streamPairRtts, setStreamPairRtts] = useState<{
    alphaRttMs: number | null;
    betaRttMs: number | null;
  }>({ alphaRttMs: null, betaRttMs: null });
  // Danh sách file được máy gửi chào (offer) ở Standard Mode, dùng cho preview và progress từng file.
  const [offeredFiles, setOfferedFiles] = useState<OfferedFile[] | null>(null);
  // Tracker tốc độ/ETA thời gian trượt; tạo mới mỗi phiên nhận.
  const metricsTrackerRef = useRef<RollingMetricsTracker | null>(null);
  const [metrics, setMetrics] = useRollingMetrics(metricsTrackerRef, busy);
  // Offer Standard đang chờ người dùng Accept/Reject (Promise resolve boolean).
  const [pendingStdOffer, setPendingStdOffer] = useState<PendingStandardOffer | null>(null);
  // Offer Enhanced (manifest + resumePlan) đang chờ người dùng Accept/Reject.
  const [pendingEnhOffer, setPendingEnhOffer] = useState<PendingEnhancedOffer | null>(null);

  // Văn bản nhận được ở Standard Mode (hiển thị, không tự tải xuống).
  const [receivedText, setReceivedText] = useState<string | null>(null);
  // Trạng thái nút copy văn bản đã nhận (hiện "đã copy" tạm thời).
  const [copiedText, setCopiedText] = useState(false);
  // Các file Enhanced đã nhận xong (có bytes + sha256) để lưu/zip.
  const [receivedFiles, setReceivedFiles] = useState<ReceivedEnhancedFile[]>([]);
  // Manifest Enhanced gốc (metadata thư mục, tổng file/byte).
  const [receivedManifest, setReceivedManifest] = useState<FolderManifest | null>(null);
  // Thống kê IndexedDB resume cache để hiển thị và cho phép xóa.
  const [cacheSummary, setCacheSummary] = useState<ResumeCacheSummary>({
    totalChunks: 0,
    totalBytes: 0,
    sessions: [],
  });

  // ===== REFS: hủy phiên và quản lý QR scanner native =====
  // AbortController của phiên nhận đang chạy.
  const abortRef = useRef<AbortController | null>(null);
  // Module BarcodeScanner native (Capacitor ML Kit) khi đang quét QR.
  const qrScannerRef = useRef<AndroidBarcodeScannerModule["BarcodeScanner"] | null>(null);
  // Listener sự kiện "barcodesScanned" cần remove khi đóng scanner.
  const qrScannerListenerRef = useRef<PluginListenerHandle | null>(null);
  // Cờ chống xử lý nhiều lần kết quả quét (chỉ nhận barcode đầu tiên hợp lệ).
  const qrScanResultHandledRef = useRef(false);
  // Trạng thái UI overlay scanner và cờ đang khởi động scanner.
  const [qrScannerOpen, setQrScannerOpen] = useState(false);
  const [qrScanStarting, setQrScanStarting] = useState(false);

  // Cờ phụ thuộc hồ sơ relay: local-lab hay public.
  const isLocalProfile = isLocalLabProfile(relayProfile);
  // Chỉ thiết bị có native direct TCP (app Android) mới hỗ trợ quét QR native.
  const supportsNativeQrScan = hasNativeDirectTcp();

  // Dừng QR scanner native: remove listener, stopScan (bỏ qua lỗi đóng), gỡ class overlay
  // khỏi html/body và reset trạng thái UI scanner.
  const stopQrScanner = useCallback(async () => {
    const listener = qrScannerListenerRef.current;
    const scanner = qrScannerRef.current;
    qrScannerListenerRef.current = null;
    qrScannerRef.current = null;

    try {
      await listener?.remove();
    } catch {
      // The scanner may already have removed its listener while shutting down.
    }
    try {
      await scanner?.stopScan();
    } catch {
      // Ignore native stop errors while closing the scanner UI.
    }

    document.documentElement.classList.remove("cf-android-qr-scanning");
    document.body.classList.remove("cf-android-qr-scanning");
    setQrScannerOpen(false);
    setQrScanStarting(false);
  }, []);

  // Bắt đầu quét QR native: import động module, xin quyền camera, đăng ký listener,
  // mở overlay rồi startScan camera sau. Khi có kết quả -> dừng scanner, trích Codephrase/mode.
  const handleScanQr = async () => {
    // Chống gọi trùng khi đang khởi động hoặc scanner đã mở.
    if (!supportsNativeQrScan || qrScanStarting || qrScannerOpen) return;
    setErrorText(null);
    setSuccessText(null);
    setQrScanStarting(true);

    try {
      // Bước 1: Nạp module quét mã native và xin quyền camera.
      const scannerModule = await import("@capacitor-mlkit/barcode-scanning");
      const permission = await scannerModule.BarcodeScanner.requestPermissions();
      if (permission.camera !== "granted") {
        setErrorText(t.receive.cameraPermissionError);
        setQrScanStarting(false);
        return;
      }

      // Bước 2: Đăng ký listener nhận kết quả; chỉ xử lý barcode hợp lệ đầu tiên.
      qrScanResultHandledRef.current = false;
      qrScannerRef.current = scannerModule.BarcodeScanner;
      qrScannerListenerRef.current = await scannerModule.BarcodeScanner.addListener(
        "barcodesScanned",
        ({ barcodes }) => {
          if (qrScanResultHandledRef.current) return;
          const scannedValue = barcodes.find((barcode) => barcode.rawValue?.trim())?.rawValue?.trim();
          if (!scannedValue) return;

          // Đánh dấu đã xử lý -> dừng scanner -> trích mã và điền vào form.
          qrScanResultHandledRef.current = true;
          void stopQrScanner().then(() => {
            const scannedPayload = extractCodephraseFromQr(scannedValue);
            if (!scannedPayload) {
              setErrorText(t.receive.invalidQrError);
              return;
            }
            setCodephrase(scannedPayload.codephrase);
            if (scannedPayload.mode) setMode(scannedPayload.mode);
            setSuccessText(t.receive.qrScannedSuccess);
          });
        },
      );

      // Bước 3: Bật overlay UI, chờ 2 animation frame để layout ổn định rồi mới startScan.
      document.documentElement.classList.add("cf-android-qr-scanning");
      document.body.classList.add("cf-android-qr-scanning");
      setQrScannerOpen(true);
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });

      // Bước 4: Quét QR camera sau; nếu lỗi thì dọn scanner và báo lỗi.
      await scannerModule.BarcodeScanner.startScan({
        formats: [scannerModule.BarcodeFormat.QrCode],
        lensFacing: scannerModule.LensFacing.Back,
      });
      setQrScanStarting(false);
    } catch {
      await stopQrScanner();
      setErrorText(t.receive.qrScanError);
    }
  };

  // Cleanup khi unmount: gỡ class overlay và remove listener/stopScan nếu scanner còn mở.
  useEffect(() => () => {
    document.documentElement.classList.remove("cf-android-qr-scanning");
    document.body.classList.remove("cf-android-qr-scanning");
    void qrScannerListenerRef.current?.remove();
    void qrScannerRef.current?.stopScan();
  }, []);

  // Khi có prefillCode (từ link/QR ở view khác): điền codephrase, mode và xóa prefill.
  useEffect(() => {
    if (prefillCode) {
      setCodephrase(sanitizeCodephraseInput(prefillCode));
      if (prefillMode) setMode(prefillMode);
      onClearPrefill?.();
    }
  }, [prefillCode, prefillMode, onClearPrefill]);

  // Đọc lại thống kê resume cache trong IndexedDB.
  const refreshCacheSummary = async () => {
    const summary = await getResumeCacheSummary();
    setCacheSummary(summary);
  };

  // Nạp thống kê cache lần đầu khi mount.
  useEffect(() => {
    void refreshCacheSummary();
  }, []);

  // Xóa toàn bộ resume cache rồi làm mới thống kê hiển thị.
  const handleClearCache = async () => {
    await clearResumeCache();
    await refreshCacheSummary();
  };

  // Hủy phiên nhận đang chạy:
  // - Reject (resolve false) mọi offer đang chờ để protocol không tiếp tục chờ người dùng.
  // - Abort controller gốc, nhả busy và cập nhật trạng thái "đã hủy".
  const handleCancel = useCallback(() => {
    pendingStdOffer?.resolve(false);
    pendingEnhOffer?.resolve(false);
    setPendingStdOffer(null);
    setPendingEnhOffer(null);
    abortRef.current?.abort();
    setBusy(false);
    setStatusText(t.receive.cancelledStatus);
  }, [pendingStdOffer, pendingEnhOffer, t.receive.cancelledStatus]);

  // Sao chép văn bản đã nhận vào clipboard và hiện trạng thái "đã copy" 1.8 giây.
  const handleCopyReceivedText = async () => {
    if (receivedText === null) return;
    try {
      await navigator.clipboard.writeText(receivedText);
      setCopiedText(true);
      setTimeout(() => setCopiedText(false), 1800);
    } catch {
      setErrorText(t.common.clipboardError);
    }
  };

  // Phím tắt Escape để hủy phiên nhận khi đang busy.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && busy) {
        handleCancel();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [busy, handleCancel]);

  // ============================================================================
  // handleStartReceive: Điểm vào chính khi người dùng bấm "Kết nối" / Enter / quét QR.
  // Chịu trách nhiệm:
  //  - Reset toàn bộ trạng thái/kết quả phiên trước (progress, file, text, manifest...).
  //  - Validate Codephrase và cấu hình relay.
  //  - Phân nhánh Standard (receiveFiles, XXH64) hoặc Enhanced (receiveEnhancedTransfer).
  //  - Xử lý offer/accept/refuse, chọn đích lưu file (DownloadDestination/TextDestination),
  //    lưu lịch sử và dọn dẹp trong finally.
  // ============================================================================
  const handleStartReceive = async () => {
    // ---------- PHẦN 1: Reset toàn bộ trạng thái phiên trước ----------
    setErrorText(null);
    setSuccessText(null);
    setStdProgress(null);
    setEnhProgress(null);
    setOfferedFiles(null);
    // Tracker mới cho phép đo tốc độ/ETA riêng của phiên này.
    metricsTrackerRef.current = new RollingMetricsTracker();
    setMetrics({ speedBps: 0, etaSeconds: null, isStalled: false });
    setReceivedText(null);
    setReceivedFiles([]);
    setReceivedManifest(null);

    // ---------- PHẦN 2: Validate Codephrase ----------
    const secret = codephrase.trim();
    if (!isCodephrase(secret)) {
      setErrorText(t.receive.invalidCodeError);
      return;
    }

    // ---------- PHẦN 3: Tạo AbortController và bật busy ----------
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);

    // ============================================================================
    // NHÁNH A: STANDARD MODE (croc gốc, kiểm tra XXH64, 1 relay)
    // ============================================================================
    if (mode === "standard") {
      // Bước A1: Standard Mode yêu cầu bridge + danh sách relay công cộng.
      if (!bridgeConfig || bridgeConfig.relayAddresses.length === 0) {
        setErrorText(publicRelayUnavailableMessage(locale));
        setBusy(false);
        return;
      }

      try {
        const bridgeURL = bridgeWsURL("/ws");

        // Bước A2: Gọi receiveFiles - kết nối bridge/relay, chờ offer từ máy gửi.
        // Các callback:
        //  - onStatus: cập nhật dòng trạng thái.
        //  - onProgress: cập nhật stdProgress + metrics tốc độ/ETA.
        //  - onOffer: hiển thị preview offer và chờ người dùng Accept/Reject:
        //      * Trả về false -> từ chối (refuse) offer, protocol dừng.
        //      * Accepted + kind "text" -> TextDestination (gom văn bản vào receivedText).
        //      * Accepted + kind "files" -> DownloadDestination (trình duyệt tải file về thư mục Downloads).
        const offer = await receiveFiles({
          secret,
          settings: {
            bridgeURL,
            relayAddresses: bridgeConfig.relayAddresses,
            relayPassword: bridgeConfig.relayPassword,
            storeAPI: "",
          },
          signal: controller.signal,
          callbacks: {
            onStatus: setStatusText,
            onProgress: (p) => {
              setStdProgress(p);
              if (metricsTrackerRef.current) {
                setMetrics(metricsTrackerRef.current.update(p.totalBytes, p.totalSize));
              }
            },
            onOffer: async (incomingOffer) => {
              // Lưu offer để UI render khối xác nhận; Promise resolve khi người dùng bấm nút.
              setOfferedFiles(incomingOffer.files);
              const accepted = await new Promise<boolean>((resolve) => {
                setPendingStdOffer({ offer: incomingOffer, resolve });
              });
              setPendingStdOffer(null);
              // Người dùng từ chối -> không trả destination, protocol từ chối offer.
              if (!accepted) return false;
              // Chọn đích lưu: text hiển thị trong app, file tải xuống qua trình duyệt.
              if (incomingOffer.kind === "text") {
                return new TextDestination((txt) => setReceivedText(txt));
              }
              return new DownloadDestination();
            },
          },
        });

        // Bước A3: Nhận xong -> ghi lịch sử (XXH64) và hiển thị thông báo thành công.
        appendTransferHistory({
          direction: "receive",
          mode: "standard",
          dualRelay: false,
          codephrase: secret,
          fileCount: offer.files.length,
          summaryName:
            offer.kind === "text"
              ? t.send.textHistoryName
              : offer.files.length === 1
                ? offer.files[0].path
                : `${offer.files[0].path} (+${offer.files.length - 1} ${t.receive.filesUnit})`,
          totalBytes: offer.totalSize,
          status: "completed",
          verifiedHash: "XXH64",
          deviceAlias,
        });
        onHistoryUpdated();
        setSuccessText(
          offer.kind === "text"
            ? t.receive.textSuccess
            : `${t.receive.standardFilesPrefix} ${offer.files.length} ${t.receive.filesUnit} (${formatBytes(offer.totalSize)}).`,
        );
      } catch (err) {
        // Bỏ qua AbortError; lỗi khác hiển thị thông báo.
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          setErrorText(err instanceof Error ? err.message : String(err));
        }
      } finally {
        // Dọn dẹp: nhả busy, xóa offer treo và AbortController.
        setBusy(false);
        setPendingStdOffer(null);
        abortRef.current = null;
      }
      return;
    }

    // ============================================================================
    // NHÁNH B: ENHANCED MODE RECEIVE (Folder Manifest + SHA-256 + Dual-Relay)
    // ============================================================================
    // Enhanced Mode Receive:
    // Chuẩn bị ngữ cảnh Relay (cấu hình Public Croc Relays hoặc Local Dual-Relay Lab cùng cặp RTT Alpha/Beta)
    // trước khi mở kênh nhận. Máy nhận có thể khởi động trước máy gửi: endpoint sẽ phát `peer_count` khi
    // đối tác vào phòng để máy nhận gửi `pake-init` idempotent, sau đó phản hồi `resume-plan` kèm cờ
    // `dualRelayAccepted` giúp hai đầu thống nhất chạy Dual-Relay Transfer hay thu gọn về 1 kênh Relay Alpha.
    try {
      const wsDualUrl = bridgeWsURL("/ws-dual");
      // Bước B1: Chuẩn bị ngữ cảnh relay (phân giải cặp Alpha/Beta + RTT + cấu hình public relay).
      const relayContext = await prepareEnhancedRelayContext({
        codephrase: secret,
        relayProfile,
        bridgeConfig,
        latencies: loadRelayLatencies(),
        locale,
      });
      // Nạp cặp RTT Alpha/Beta đã đo/phân giải để truyền xuống StreamInspectorDrawer khi hiển thị.
      setStreamPairRtts(relayContext.streamPairRtts);

      // Bước B2: Gọi receiveEnhancedTransfer - nhận offer manifest (onManifestOffer), chờ Accept/Reject,
      // sau đó nhận chunk theo kế hoạch resume (bỏ qua chunk đã cache) và kiểm tra SHA-256.
      // Callbacks:
      //  - onStatus: trạng thái hiện tại.
      //  - onProgress: cập nhật enhProgress + metrics tốc độ/ETA.
      //  - onManifestOffer: lưu manifest + resumePlan vào state để UI hiển thị xác nhận;
      //    Promise resolve true = accept, false = refuse; finally luôn xóa offer treo.
      const res = await receiveEnhancedTransfer({
        codephrase: secret,
        dualRelay,
        relayProfile,
        publicRelaySettings: relayContext.publicRelaySettings,
        baseWsUrl: wsDualUrl,
        signal: controller.signal,
        onStatus: setStatusText,
        onProgress: (p) => {
          setEnhProgress(p);
          if (metricsTrackerRef.current) {
            setMetrics(metricsTrackerRef.current.update(p.bytesTransferred, p.totalBytes));
          }
        },
        onManifestOffer: (manifest, resumePlan) =>
          new Promise<boolean>((resolve) => {
            setPendingEnhOffer({ manifest, resumePlan, resolve });
          }).finally(() => setPendingEnhOffer(null)),
      });

      // Bước B3: Nhận xong -> lưu file/manifest vào state để người dùng tải/zip/lưu thư mục.
      setReceivedFiles(res.files);
      setReceivedManifest(res.manifest);
      // Làm mới thống kê resume cache (các chunk đã nhận có thể được ghi vào IndexedDB).
      await refreshCacheSummary();

      // Bước B4: Ghi lịch sử (đánh dấu "resumed" nếu có chunk bỏ qua) + thông báo thành công.
      appendTransferHistory({
        direction: "receive",
        mode: "enhanced",
        dualRelay,
        codephrase: secret,
        fileCount: res.files.length,
        summaryName:
          res.files.length === 1
            ? res.files[0].relativePath
            : `${res.files[0].relativePath} (+${res.files.length - 1} ${t.receive.filesUnit})`,
        totalBytes: res.manifest.totalBytes,
        status: res.resumePlan.skippedChunks.length > 0 ? "resumed" : "completed",
        verifiedHash: "SHA-256",
        resumedChunks: res.resumePlan.skippedChunks.length,
        deviceAlias,
      });
      onHistoryUpdated();
      setSuccessText(
        `${t.receive.enhancedFilesPrefix} ${res.files.length} ${t.receive.filesUnit} (${formatBytes(res.manifest.totalBytes)}). ${res.resumePlan.skippedChunks.length} ${t.receive.skippedChunksSuffix}`,
      );
    } catch (err) {
      // Bỏ qua AbortError; lỗi khác hiển thị. Vẫn refresh cache summary vì có thể đã lưu một phần chunk.
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
      await refreshCacheSummary();
    } finally {
      // Dọn dẹp: nhả busy, xóa offer Enhanced treo và AbortController.
      setBusy(false);
      setPendingEnhOffer(null);
      abortRef.current = null;
    }
  };

  // Tính % tiến độ tổng:
  // - Standard: totalBytes / totalSize (byte đã nhận).
  // - Enhanced: completedChunks / totalChunks (theo chunk hoàn tất).
  // - Kẹp tối đa 100 để tránh vượt do sai số callback.
  const progressPercent =
    mode === "standard" && stdProgress && stdProgress.totalSize > 0
      ? Math.min(100, Math.round((stdProgress.totalBytes / stdProgress.totalSize) * 100))
      : mode === "enhanced" && enhProgress && enhProgress.totalChunks > 0
        ? Math.min(100, Math.round((enhProgress.completedChunks / enhProgress.totalChunks) * 100))
        : 0;

  // Danh sách tiến độ từng file cho thanh progress chi tiết (chỉ khi có >1 file):
  // - Standard: suy ra từ offeredFiles + stdProgress (fileIndex/fileBytes).
  // - Enhanced: ưu tiên enhProgress.fileProgress; nếu chưa có thì dựng placeholder từ manifest đang chờ accept.
  const fileProgressList = useMemo<FileProgress[]>(() => {
    if (mode === "standard") {
      if (!offeredFiles || offeredFiles.length <= 1 || !stdProgress) return [];
      return calculateFileProgress(
        offeredFiles.map((f) => ({ name: f.path, size: f.size })),
        stdProgress.fileIndex,
        stdProgress.fileBytes,
      );
    }
    if (mode === "enhanced") {
      if (enhProgress?.fileProgress && enhProgress.fileProgress.length > 1) {
        return enhProgress.fileProgress;
      }
      if (pendingEnhOffer?.manifest && pendingEnhOffer.manifest.files.length > 1) {
        return pendingEnhOffer.manifest.files.map((f) => ({
          name: f.relativePath,
          size: f.size,
          transferred: 0,
          done: false,
        }));
      }
    }
    return [];
  }, [mode, offeredFiles, stdProgress, enhProgress, pendingEnhOffer]);

  return (
    <div className="space-y-5">
      {/* Overlay quét QR native Android (render qua portal vào body); hiển thị khi qrScannerOpen. */}
      {qrScannerOpen && typeof document !== "undefined" && createPortal(
        <div
          className="cf-android-qr-scanner-overlay fixed inset-0 z-[100] flex flex-col items-center justify-between bg-black/20 px-5 py-[max(1.25rem,env(safe-area-inset-top))] text-white"
          role="dialog"
          aria-modal="true"
          aria-labelledby="android-qr-scanner-title"
        >
          <div className="flex w-full max-w-md items-start justify-between gap-4 rounded-2xl bg-black/70 p-4 backdrop-blur-sm">
            <div>
              <h2 id="android-qr-scanner-title" className="text-base font-bold">
                {t.receive.scanQrTitle}
              </h2>
              <p className="mt-1 text-sm text-white/85">{t.receive.scanQrInstruction}</p>
            </div>
            <button
              type="button"
              onClick={() => void stopQrScanner()}
              aria-label={t.common.cancel}
              className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-white/15 hover:bg-white/25"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
          </div>
          <div className="pointer-events-none flex aspect-square w-[min(72vw,19rem)] items-center justify-center rounded-3xl border-[3px] border-emerald-300 shadow-[0_0_0_999px_rgba(0,0,0,0.22)]">
            <ScanQrCode className="h-12 w-12 text-emerald-200/80" aria-hidden="true" />
          </div>
          <div className="h-14" aria-hidden="true" />
        </div>,
        document.body,
      )}
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight text-[var(--cf-text)]">
          {t.receive.title}
        </h1>
        <p className="mt-1 text-sm text-[var(--cf-text-muted)]">
          {t.receive.subtitle}
        </p>
      </div>

      {/* Compact Segmented Mode Selector with Info Modal */}
      <ModeSelector
        mode={mode}
        onChangeMode={setMode}
        disabled={busy}
        locale={locale}
      />

      {/* Main Receive Input Card */}
      <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-4 sm:p-5">
        {/* Active Relay Profile Banner */}
        <RelayProfileBanner
          relayProfile={relayProfile}
          mode={mode}
          locale={locale}
          busy={busy}
          onChangeRelayProfile={onChangeRelayProfile}
        />

        {/* Khối nhập Codephrase + nút quét QR (chỉ mobile native) + nút Kết nối/Hủy + tùy chọn Dual-Relay (Enhanced). */}
        <FlowWaveSurface
          activity={busy ? "active" : "idle"}
          badgeIcon={<Inbox className="h-5 w-5" aria-hidden="true" />}
          watermarkIcon={<Inbox className="h-28 w-28" aria-hidden="true" />}
          badgeLayout="inline"
          className="p-4 sm:p-5"
        >
          <label
            htmlFor="receive-codephrase-input"
            className="block text-xs font-semibold text-[var(--cf-text)]"
          >
            {t.receive.codeInputLabel}
          </label>
          <div className="mt-2 flex flex-col gap-2.5 sm:flex-row">
            <input
              id="receive-codephrase-input"
              type="text"
              value={codephrase}
              disabled={busy}
              onChange={(e) => setCodephrase(sanitizeCodephraseInput(e.target.value))}
              onPaste={(e) => {
                e.preventDefault();
                const pasted = e.clipboardData.getData("text");
                setCodephrase(sanitizeCodephraseInput(pasted));
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !busy) void handleStartReceive();
              }}
              placeholder={t.receive.codePlaceholder}
              className="min-h-[44px] flex-1 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)]/90 px-3.5 font-mono text-sm font-semibold text-[var(--cf-text)] backdrop-blur-xs placeholder:font-sans placeholder:font-normal placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] focus:outline-none"
            />
            <div className="flex shrink-0 gap-2">
              {supportsNativeQrScan && !busy && (
                <button
                  type="button"
                  onClick={() => void handleScanQr()}
                  disabled={qrScanStarting || qrScannerOpen}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-4 py-2.5 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)] disabled:cursor-wait disabled:opacity-60"
                >
                  <ScanQrCode className="h-4 w-4" aria-hidden="true" />
                  {t.receive.scanQrBtn}
                </button>
              )}
              {!busy ? (
                <button
                  type="button"
                  onClick={() => void handleStartReceive()}
                  className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-xl bg-[var(--cf-primary)] px-5 py-2.5 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors hover:bg-[var(--cf-primary-hover)]"
                >
                  <Inbox className="h-4 w-4" aria-hidden="true" />
                  {t.receive.connectBtn}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="inline-flex min-h-[44px] shrink-0 items-center justify-center gap-2 rounded-xl border border-[var(--cf-danger)]/35 bg-[var(--cf-danger-soft)] px-5 py-2.5 text-xs font-semibold text-red-700 transition-colors hover:opacity-90 dark:text-red-300"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                  {t.common.cancel}
                </button>
              )}
            </div>
          </div>

          {mode === "enhanced" && (
            <div className="mt-3">
              <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 text-xs font-medium text-[var(--cf-text)]">
                <input
                  type="checkbox"
                  checked={dualRelay}
                  disabled={busy}
                  onChange={(e) => setDualRelay(e.target.checked)}
                  className="h-4 w-4 rounded border-[var(--cf-border-strong)]"
                />
                <span>{t.receive.dualRelayOption}</span>
              </label>
            </div>
          )}
        </FlowWaveSurface>

        {/* Standard Mode Offer Preview: hiển thị thông tin offer máy gửi chào;
            Accept -> resolve(true), Reject -> resolve(false) (protocol sẽ refuse). */}
        {pendingStdOffer && (
          <div className="mt-4 rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4">
            <h3 className="text-sm font-semibold text-[var(--cf-text)] tabular-nums">
              {pendingStdOffer.offer.kind === "text"
                ? t.receive.confirmTextOffer
                : `${t.receive.confirmFilesOffer} ${pendingStdOffer.offer.files.length} ${t.receive.filesUnit}`}{" "}
              ({formatBytes(pendingStdOffer.offer.totalSize)})
            </h3>
            <ul className="mt-2 max-h-32 space-y-1 overflow-y-auto font-mono text-xs text-[var(--cf-text-muted)]">
              {pendingStdOffer.offer.files.map((f, idx) => (
                <li key={idx} className="flex justify-between gap-2">
                  <span className="truncate text-[var(--cf-text)]">{f.path}</span>
                  <span className="shrink-0 tabular-nums">{formatBytes(f.size)}</span>
                </li>
              ))}
            </ul>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => pendingStdOffer.resolve(true)}
                className="min-h-[44px] rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors hover:bg-[var(--cf-primary-hover)]"
              >
                {t.receive.acceptBtn}
              </button>
              <button
                type="button"
                onClick={() => pendingStdOffer.resolve(false)}
                className="min-h-[44px] rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-4 py-2 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
              >
                {t.receive.rejectBtn}
              </button>
            </div>
          </div>
        )}

        {/* Enhanced Mode Manifest & Resume Offer Preview: hiển thị tổng file, số chunk có thể
            resume/bỏ qua và dữ liệu còn phải nhận; Accept/Reject quyết định tiếp tục hay từ chối. */}
        {pendingEnhOffer && (
          <div className="mt-4 rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4">
            <h3 className="text-sm font-semibold text-[var(--cf-text)] tabular-nums">
              {t.receive.confirmFilesOffer} {pendingEnhOffer.manifest.totalFiles} {t.receive.filesUnit} ({formatBytes(pendingEnhOffer.manifest.totalBytes)})
            </h3>
            <p className="mt-1 text-xs text-[var(--cf-text-muted)]">
              {t.receive.resumeMatchesPrefix}{" "}
              <strong className="font-mono tabular-nums text-[var(--cf-text)]">
                {pendingEnhOffer.resumePlan.skippedChunks.length}/{pendingEnhOffer.manifest.totalChunks}
              </strong>{" "}
              {t.receive.chunksAvailable}{" "}
              <strong className="font-mono tabular-nums text-[var(--cf-text)]">
                {formatBytes(pendingEnhOffer.resumePlan.bytesRemaining)}
              </strong>{" "}
              <span className="font-mono tabular-nums">
                ({formatBytes(pendingEnhOffer.resumePlan.bytesSkipped)})
              </span>
              .
            </p>
            <ul className="mt-2 max-h-36 space-y-1 overflow-y-auto font-mono text-xs text-[var(--cf-text-muted)]">
              {pendingEnhOffer.manifest.files.map((f) => (
                <li key={f.relativePath} className="flex justify-between gap-2">
                  <span className="truncate text-[var(--cf-text)]">{f.relativePath}</span>
                  <span className="shrink-0 tabular-nums">{formatBytes(f.size)}</span>
                </li>
              ))}
            </ul>
            <div className="mt-3 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => pendingEnhOffer.resolve(true)}
                className="min-h-[44px] rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors hover:bg-[var(--cf-primary-hover)]"
              >
                {t.receive.acceptBtn}
              </button>
              <button
                type="button"
                onClick={() => pendingEnhOffer.resolve(false)}
                className="min-h-[44px] rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-4 py-2 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
              >
                {t.receive.rejectBtn}
              </button>
            </div>
          </div>
        )}

        {/* Khu vực phản hồi trực tiếp: trạng thái, metrics (tốc độ/ETA/stalled), progress tổng,
            StreamInspectorDrawer (Enhanced), tiến độ từng file và lỗi/thành công. */}
        {(busy || statusText || errorText || successText) && (
          <div className="mt-4 space-y-3 border-t border-[var(--cf-border)] pt-4">
            {/* Primary Calm Telemetry */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {busy && <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--cf-success)] animate-pulse" aria-hidden="true" />}
                <span className="truncate text-xs font-semibold text-[var(--cf-text)]">
                  {statusText || (busy ? t.receive.receivingStatus : "")}
                </span>
                {metrics.isStalled && (
                  <span className="rounded-md bg-[var(--cf-warning-soft)] px-2 py-0.5 text-xs font-semibold text-amber-800 dark:text-amber-200">
                    {t.common.stalled}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3 font-mono text-xs tabular-nums text-[var(--cf-text-muted)]">
                {(busy || metrics.speedBps > 0) && (
                  <span className="font-semibold text-[var(--cf-text)]">{formatSpeed(metrics.speedBps)}</span>
                )}
                {(busy || (metrics.etaSeconds !== null && metrics.etaSeconds > 0)) && (
                  <span>
                    {t.common.eta} {formatEta(metrics.etaSeconds, metrics.isStalled)}
                  </span>
                )}
                {progressPercent > 0 && (
                  <span className="text-sm font-bold text-[var(--cf-text)]">
                    {progressPercent}%
                  </span>
                )}
              </div>
            </div>

            {/* Smooth Progress Bar */}
            {(busy || progressPercent > 0) && (
              <div className="h-2 w-full overflow-hidden rounded-full bg-[var(--cf-surface-hover)]">
                <div
                  className="h-full rounded-full bg-[var(--cf-success)] transition-all duration-200"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            )}

            {/* Bảng soi luồng Dual-Relay: truyền RTT cặp Alpha/Beta từ `streamPairRtts` đã phân giải */}
            {mode === "enhanced" && enhProgress && (
              <StreamInspectorDrawer
                progress={enhProgress}
                locale={locale}
                alphaRttMs={streamPairRtts.alphaRttMs}
                betaRttMs={streamPairRtts.betaRttMs}
              />
            )}

            {/* Granular Per-File Progress Bars for Multi-File Transfers */}
            {fileProgressList.length > 1 && (
              <div className="mt-3 space-y-2 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-3">
                <div className="flex items-center justify-between text-xs font-medium text-[var(--cf-text)]">
                  <span className="tabular-nums">
                    {t.send.perFileProgress} ({fileProgressList.filter((f) => f.done).length}/{fileProgressList.length} {t.send.doneCount})
                  </span>
                  <span className="font-mono text-xs tabular-nums text-[var(--cf-text-muted)]">
                    {Math.round(
                      (fileProgressList.filter((f) => f.done).length / fileProgressList.length) * 100,
                    )}
                    %
                  </span>
                </div>
                <div className="max-h-48 space-y-2 overflow-y-auto pr-1">
                  {fileProgressList.map((fp, idx) => {
                    const filePct =
                      fp.size > 0
                        ? Math.min(100, Math.round((fp.transferred / fp.size) * 100))
                        : fp.done
                          ? 100
                          : 0;
                    return (
                      <div key={`${fp.name}-${idx}`} className="space-y-1">
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <div className="flex min-w-0 items-center gap-1.5 truncate">
                            {fp.done ? (
                              <Check className="h-3.5 w-3.5 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
                            ) : (
                              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--cf-primary)] animate-pulse" aria-hidden="true" />
                            )}
                            <span className="truncate font-mono text-[var(--cf-text)]">{fp.name}</span>
                          </div>
                          <div className="shrink-0 font-mono tabular-nums text-[var(--cf-text-muted)]">
                            {formatBytes(fp.transferred)} / {formatBytes(fp.size)} ({filePct}%)
                          </div>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--cf-surface-hover)]">
                          <div
                            className={`h-full rounded-full transition-all duration-150 ${
                              fp.done ? "bg-[var(--cf-success)]" : "bg-[var(--cf-primary)]"
                            }`}
                            style={{ width: `${filePct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {errorText && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-xl border border-[var(--cf-danger)]/35 bg-[var(--cf-danger-soft)] px-3.5 py-2.5 text-xs text-red-700 dark:text-red-300"
              >
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{errorText}</span>
              </div>
            )}
            {successText && (
              <div
                role="status"
                className="flex items-start gap-2 rounded-xl border border-[var(--cf-success)]/35 bg-[var(--cf-success-soft)] px-3.5 py-2.5 text-xs text-emerald-800 dark:text-emerald-300"
              >
                <Check className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{successText}</span>
              </div>
            )}
          </div>
        )}

        {/* Văn bản nhận được ở Standard Mode: chỉ hiển thị, không tự tải xuống; có nút copy. */}
        {receivedText !== null && (
          <div className="mt-4 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4">
            <div className="mb-2 flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-[var(--cf-text-muted)]">
                {t.receive.decryptedTextLabel}
              </span>
              <button
                type="button"
                onClick={() => void handleCopyReceivedText()}
                className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold text-[var(--cf-primary)] transition-colors hover:bg-[var(--cf-surface-hover)]"
              >
                {copiedText ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
                {copiedText ? t.common.copied : t.common.copy}
              </button>
            </div>
            <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-[var(--cf-text)]">
              {receivedText}
            </pre>
          </div>
        )}

        {/* Đích lưu file Enhanced: đóng gói Zip toàn bộ, lưu vào thư mục chọn qua File System Access API,
            hoặc tải lẻ từng file; FolderTree hiển thị cấu trúc thư mục gốc. */}
        {receivedFiles.length > 0 && (() => {
          // Có manifest hoặc >1 file thì coi là gói thư mục/nhiều file -> cho phép tải Zip/lưu thư mục.
          const isFolderOrMultiple = Boolean(receivedManifest) || receivedFiles.length > 1;
          // Chỉ trình duyệt hỗ trợ showDirectoryPicker (Chromium) mới hiện nút lưu vào thư mục.
          const isDirectoryPickerSupported =
            typeof window !== "undefined" &&
            typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === "function";

          // Đóng gói toàn bộ file đã nhận thành 1 file Zip và kích hoạt tải xuống.
          const handleDownloadZip = () => {
            const entries: ZipEntry[] = receivedFiles.map((file) => ({
              path: file.relativePath,
              data: file.bytes,
            }));
            const zipName = receivedManifest?.manifestId
              ? `crocflow-folder-${receivedManifest.manifestId}.zip`
              : `crocflow-transfer-${Date.now()}.zip`;
            downloadZipArchive(zipName, entries);
          };

          // Lưu trực tiếp các file vào thư mục người dùng chọn (giữ nguyên cấu trúc relativePath).
          // Nếu người dùng đóng hộp thoại chọn thư mục (AbortError) thì bỏ qua, không báo lỗi.
          const handleDirectorySave = async () => {
            try {
              const picker = (
                window as unknown as {
                  showDirectoryPicker: () => Promise<FileSystemDirectoryHandle>;
                }
              ).showDirectoryPicker;
              const dirHandle = await picker();
              const entries: ZipEntry[] = receivedFiles.map((file) => ({
                path: file.relativePath,
                data: file.bytes,
              }));
              const count = await saveEntriesToDirectory(entries, dirHandle);
              setSuccessText(`${t.receive.savedToFolderPrefix} ${count} ${t.receive.savedToFolderSuffix}`);
            } catch (err) {
              if (err instanceof DOMException && err.name === "AbortError") {
                return;
              }
              setErrorText(err instanceof Error ? err.message : String(err));
            }
          };

          return (
            <div className="mt-4 space-y-3 border-t border-[var(--cf-border)] pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold tabular-nums text-[var(--cf-text)]">
                    {t.receive.verifiedFilesHeading} ({receivedFiles.length})
                  </h3>
                  {receivedManifest && (
                    <p className="mt-0.5 text-xs tabular-nums text-[var(--cf-text-muted)]">
                      {t.receive.originalFolderPrefix} {receivedManifest.totalFiles} {t.receive.filesUnit} · {formatBytes(receivedManifest.totalBytes)}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {isFolderOrMultiple && (
                    <button
                      type="button"
                      onClick={handleDownloadZip}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[var(--cf-primary)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors hover:bg-[var(--cf-primary-hover)]"
                    >
                      <Archive className="h-4 w-4" aria-hidden="true" />
                      {t.receive.downloadZipBtn}
                    </button>
                  )}
                  {isFolderOrMultiple && isDirectoryPickerSupported && (
                    <button
                      type="button"
                      onClick={() => void handleDirectorySave()}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
                    >
                      <FolderDown className="h-4 w-4" aria-hidden="true" />
                      {t.receive.saveFolderBtn}
                    </button>
                  )}
                  {/* Tải lẻ từng file đã nhận về thư mục Downloads của trình duyệt. */}
                  <button
                    type="button"
                    onClick={() => {
                      for (const file of receivedFiles) {
                        downloadBinaryFile(file.name, file.bytes, file.mimeType);
                      }
                    }}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
                  >
                    <Download className="h-4 w-4" aria-hidden="true" />
                    {t.receive.saveAllFilesBtn}
                  </button>
                </div>
              </div>
              <FolderTree
                files={receivedFiles}
                locale={locale}
                onDownloadFile={(file) => downloadBinaryFile(file.name, file.bytes, file.mimeType)}
              />
            </div>
          );
        })()}
      </section>

      {/* Quản lý resume cache trong IndexedDB: xem tổng chunk/byte/phiên, làm mới hoặc xóa cache. */}
      <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] text-[var(--cf-text)]">
              <Database className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
                {t.receive.resumeCacheTitle}
              </h2>
              <p className="text-xs text-[var(--cf-text-muted)]">
                {t.receive.resumeCacheSummary}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void refreshCacheSummary()}
              aria-label={t.receive.resumeRefreshAria}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              {t.common.refresh}
            </button>
            <button
              type="button"
              disabled={cacheSummary.totalChunks === 0}
              onClick={() => void handleClearCache()}
              className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-[var(--cf-danger)]/35 bg-[var(--cf-danger-soft)] px-3 py-1.5 text-xs font-semibold text-red-700 transition-colors hover:opacity-90 disabled:opacity-40 dark:text-red-300"
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
              {t.receive.clearResumeCacheBtn}
            </button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-6 border-t border-[var(--cf-border)] pt-3.5 text-xs">
          <div>
            <div className="text-[var(--cf-text-muted)]">{t.receive.cachedChunksLabel}</div>
            <div className="mt-0.5 font-mono text-base font-bold tabular-nums text-[var(--cf-text)]">
              {cacheSummary.totalChunks}
            </div>
          </div>
          <div>
            <div className="text-[var(--cf-text-muted)]">{t.receive.cachedSizeLabel}</div>
            <div className="mt-0.5 font-mono text-base font-bold tabular-nums text-[var(--cf-text)]">
              {formatBytes(cacheSummary.totalBytes)}
            </div>
          </div>
          <div>
            <div className="text-[var(--cf-text-muted)]">{t.receive.cachedSessionsLabel}</div>
            <div className="mt-0.5 font-mono text-base font-bold tabular-nums text-[var(--cf-text)]">
              {cacheSummary.sessions.length}
            </div>
          </div>
        </div>

        {cacheSummary.sessions.length > 0 && (
          <ul className="mt-3 space-y-1.5 text-xs text-[var(--cf-text-muted)]">
            {cacheSummary.sessions.map((s) => (
              <li
                key={s.sessionKey}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3 py-2"
              >
                <span className="truncate font-mono text-[var(--cf-text)]">
                  {s.filePaths.join(", ")}
                </span>
                <span className="shrink-0 font-mono tabular-nums">
                  {s.chunkCount} chunks · {formatBytes(s.totalBytes)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
