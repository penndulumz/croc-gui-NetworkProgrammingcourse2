import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import {
  AlertCircle,
  Check,
  Copy,
  FileText,
  FolderUp,
  QrCode,
  RefreshCw,
  Send,
  Trash2,
  Upload,
  WifiOff,
  X,
  Zap,
} from "lucide-react";
import { asCodephrase, generateCode, generateOptimizedCodephrase, isCodephrase, type Codephrase } from "../protocol/croc/codephrase";
import { prepareFiles, prepareText, sendFiles } from "../protocol/croc/client";
import { maxTextTransferBytes, type FileProgress as CrocFileProgress } from "../protocol/croc/types";
import {
  filesToManifestInputs,
  prepareEnhancedRelayContext,
  sendEnhancedTransfer,
  type EnhancedControlHandle,
  type EnhancedProgress,
} from "../protocol/enhanced/enhanced-client";
import { publicRelayUnavailableMessage, type BridgePublicConfig } from "../lib/bridge-client";
import { bridgeWsURL, shareLinkOrigin } from "../lib/bridge-origin";
import { hasNativeDirectTcp } from "../protocol/croc/native-tcp";
import {
  appendTransferHistory,
  loadPeerPresets,
  touchPeerPreset,
  type PeerPreset,
} from "../lib/history-store";
import { formatBytes } from "../lib/format";
import {
  RollingMetricsTracker,
  useRollingMetrics,
  formatEta,
  formatSpeed,
  calculateFileProgress,
  type FileProgress,
} from "../lib/metrics";
import {
  findFastestRelay,
  isLocalLabProfile,
  loadRelayLatencies,
  probePublicRelays,
  type RelayProfileMode,
} from "../lib/relay-manager";
import type { Locale } from "../lib/i18n";
import { getTranslations } from "../lib/i18n";
import { ModeSelector } from "./ModeSelector";
import { sanitizeCodephraseInput } from "./ReceiveView";
import { RelayProfileBanner } from "./RelayProfileBanner";
import { StreamInspectorDrawer } from "./StreamInspectorDrawer";
import { FlowWaveSurface } from "./FlowWaveSurface";

export interface SendViewProps {
  bridgeConfig: BridgePublicConfig | null;
  deviceAlias: string;
  relayProfile?: RelayProfileMode;
  onChangeRelayProfile?: (mode: RelayProfileMode) => void;
  prefillCode?: string;
  onClearPrefill?: () => void;
  onHistoryUpdated: () => void;
  selectedPeer?: PeerPreset;
  onClearSelectedPeer?: () => void;
  locale?: Locale;
}

type SendMode = "standard" | "enhanced";
type StandardPayloadKind = "files" | "text";

export function SendView({
  bridgeConfig,
  deviceAlias,
  relayProfile = "public",
  onChangeRelayProfile,
  prefillCode,
  onClearPrefill,
  onHistoryUpdated,
  selectedPeer,
  onClearSelectedPeer,
  locale = "vi",
}: SendViewProps) {
  const t = getTranslations(locale);
  // Hàm dịch theo locale hiện tại (mặc định "vi").

  // ===== STATE: chế độ truyền và dữ liệu người dùng chọn =====
  // Mode thao tác: "standard" (giao thức croc gốc, XXH64, 1 relay) hoặc "enhanced"
  // (Folder Manifest + SHA-256 + Dual-Relay Alpha/Beta). Mặc định ưu tiên "enhanced".
  const [mode, setMode] = useState<SendMode>("enhanced");
  // Loại payload chỉ dùng cho Standard Mode: gửi danh sách file hay gửi văn bản thuần.
  const [payloadKind, setPayloadKind] = useState<StandardPayloadKind>("files");
  // Danh sách File người dùng đã thêm (kéo-thả, chọn file, hoặc chọn thư mục).
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  // Nội dung văn bản khi gửi payload dạng text ở Standard Mode.
  const [textPayload, setTextPayload] = useState("");
  // Codephrase (mã phiên) dùng làm secret trao đổi giữa máy gửi và máy nhận;
  // khởi tạo bằng một mã ngẫu nhiên hợp lệ ngay lần render đầu tiên.
  const [codephrase, setCodephrase] = useState<string>(() => generateCode());
  // Bật/tắt Dual-Relay (dùng đồng thời Relay Alpha + Beta) ở Enhanced Mode.
  const [dualRelay, setDualRelay] = useState(true);
  // Bật/tắt việc nhắm Codephrase vào Relay Node có RTT thấp nhất (khi dùng public relays).
  const [targetFastestRelay, setTargetFastestRelay] = useState(true);
  // Kích thước mỗi chunk dữ liệu cho Enhanced Mode (mặc định 64 KiB).
  const [chunkSize, setChunkSize] = useState<number>(64 * 1024);
  // Thông tin Relay Node tối ưu đã được chọn để sinh Codephrase (index, host, RTT);
  // null nghĩa là không ở chế độ tối ưu hoặc chưa chọn được relay nào.
  const [optimizedRelay, setOptimizedRelay] = useState<{
    index: number;
    host: string;
    rttMs: number;
  } | null>(null);
  // Cặp RTT (ms) đã phân giải cho hai kênh Alpha/Beta, truyền xuống StreamInspectorDrawer.
  const [streamPairRtts, setStreamPairRtts] = useState<{
    alphaRttMs: number | null;
    betaRttMs: number | null;
  }>({ alphaRttMs: null, betaRttMs: null });

  // Danh sách Peer Preset (máy nhận quen thuộc) nạp từ bộ nhớ cục bộ ban đầu.
  const [peerPresets, setPeerPresets] = useState<PeerPreset[]>(() => loadPeerPresets());
  // Peer đang được chọn làm đích gửi; null nếu không chọn peer nào.
  const [activePeer, setActivePeer] = useState<PeerPreset | null>(null);

  // ===== STATE: trạng thái truyền, thông báo và tiến độ =====
  // busy = đang có phiên truyền chạy (khóa các control và đổi nút thành Cancel).
  const [busy, setBusy] = useState(false);
  // Dòng trạng thái hiện tại do protocol callbacks (onStatus) cập nhật liên tục.
  const [statusText, setStatusText] = useState("");
  // Thông báo lỗi hiển thị cho người dùng (validate hoặc lỗi từ protocol).
  const [errorText, setErrorText] = useState<string | null>(null);
  // Thông báo thành công sau khi truyền xong.
  const [successText, setSuccessText] = useState<string | null>(null);

  // Tiến độ của Standard Mode (từng file/byte từ sendFiles onProgress).
  const [stdProgress, setStdProgress] = useState<CrocFileProgress | null>(null);
  // Tiến độ của Enhanced Mode (chunk, từng file, trạng thái Alpha/Beta từ onProgress).
  const [enhProgress, setEnhProgress] = useState<EnhancedProgress | null>(null);
  // Tracker đo tốc độ/ETA theo thời gian trượt; gán mới mỗi khi bắt đầu phiên truyền.
  const metricsTrackerRef = useRef<RollingMetricsTracker | null>(null);
  // Metrics (tốc độ, ETA, cờ stalled) được hook rolling-metrics tính định kỳ khi busy.
  const [metrics, setMetrics] = useRollingMetrics(metricsTrackerRef, busy);
  // Nhãn item vừa sao chép ("code"/"cli"/"link") để hiện icon check tạm thời.
  const [copiedItem, setCopiedItem] = useState<string | null>(null);
  // Cờ kéo-thả file đang nằm trên vùng dropzone.
  const [isDragging, setIsDragging] = useState(false);
  // Mở/đóng modal QR & chia sẻ.
  const [showQRModal, setShowQRModal] = useState(false);

  // ===== REFS: điều khiển hủy, handle nâng cao và input ẩn =====
  // AbortController của phiên đang chạy; dùng để hủy prepareFiles/sendFiles/sendEnhancedTransfer.
  const abortRef = useRef<AbortController | null>(null);
  // Handle điều khiển Enhanced transfer (cancel, simulateAlphaDisconnect) sau khi onHandleReady.
  const enhancedHandleRef = useRef<EnhancedControlHandle | null>(null);
  // Ref tới input chọn file ẩn và input chọn thư mục ẩn.
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  // Bộ đếm đơn điệu và cờ khóa mã nhằm chống race condition khi probe độ trễ bất đồng bộ:
  // nếu người dùng tự sửa, sao chép, mở QR Codephrase, hoặc đang truyền thì mã hiển thị không bao giờ bị ghi đè ngầm.
  // Mirror các state cần đọc trong callback async/probe mà không gây stale closure.
  const targetFastestRelayRef = useRef(targetFastestRelay);
  targetFastestRelayRef.current = targetFastestRelay;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  // Số thứ tự lượt sinh Codephrase: tăng mỗi lần sinh/sửa để phát hiện kết quả async đã cũ.
  const codeGenSeqRef = useRef(0);
  // Cờ khóa Codephrase: true khi người dùng đã sửa/paste/copy/mở QR hoặc bắt đầu truyền,
  // ngăn probe nền ghi đè mã đang hiển thị.
  const userEditedCodeRef = useRef(false);
  // Đảm bảo chỉ tự sinh Codephrase một lần lúc mount.
  const initialAutoCodeDoneRef = useRef(false);
  // Thời điểm mount, dùng kiểm tra cửa sổ 300ms cho lần sinh mã tự động đầu tiên.
  const mountedAtRef = useRef(Date.now());
  // Tăng giá trị để buộc useMemo tính lại fastestProbedRelay sau khi probe RTT nền xong.
  const [probedLatenciesVersion, setProbedLatenciesVersion] = useState(0);

  // Tìm Relay Node nhanh nhất từ bảng RTT đã lưu (localStorage) và danh sách relay của bridge.
  const fastestProbedRelay = useMemo(() => {
    void probedLatenciesVersion;
    const relayAddresses = bridgeConfig?.relayAddresses ?? [];
    const latencies = loadRelayLatencies();
    return findFastestRelay(latencies, relayAddresses);
  }, [bridgeConfig, probedLatenciesVersion]);

  // Sinh Codephrase tối ưu độ trễ cho Standard Mode và Enhanced Mode khi dùng Hồ Sơ Relay Public Croc Relays:
  // chọn trước Relay Node có RTT thấp nhất rồi tìm Codephrase có hàm băm relayIndex trỏ đúng vào nút đó.
  const autoGenerateCode = useCallback(
    async (targetMode: SendMode = mode, probeIfMissing = false) => {
      // Tăng seq để mọi lượt sinh cũ đang await sẽ tự nhận ra mình lỗi thời.
      const seq = ++codeGenSeqRef.current;
      // Kiểm tra lượt sinh hiện tại đã lỗi thời chưa (có lượt mới hơn, đang truyền, hoặc người dùng đã khóa/sửa Codephrase).
      const isStale = () =>
        codeGenSeqRef.current !== seq || busyRef.current || userEditedCodeRef.current;

      const relayAddresses = bridgeConfig?.relayAddresses ?? [];
      // Nhánh 1: Native Direct TCP (không qua relay public/local-lab) -> chỉ cần mã ngẫu nhiên thường.
      if (hasNativeDirectTcp() && !isLocalLabProfile(relayProfile)) {
        if (isStale()) return;
        setOptimizedRelay(null);
        setCodephrase(generateCode());
        return;
      }
      // Nhánh 2: Có relay công cộng và đang ở chế độ cho phép tối ưu theo RTT
      // (Standard luôn tối ưu; Enhanced chỉ khi người dùng bật "targetFastestRelay").
      const shouldOptimizePublic =
        !isLocalLabProfile(relayProfile) &&
        relayAddresses.length > 0 &&
        (targetMode === "standard" || targetFastestRelayRef.current);
      if (shouldOptimizePublic) {
        let latencies = loadRelayLatencies();
        let fastest = findFastestRelay(latencies, relayAddresses);
        if (!fastest && !probeIfMissing) {
          // Đo RTT nền để cập nhật badge và phục vụ lần tạo mã tiếp theo mà không ghi đè ngầm mã đang hiển thị.
          void probePublicRelays(relayAddresses)
            .then(() => setProbedLatenciesVersion((v) => v + 1))
            .catch(() => undefined);
          return;
        }
        if (!fastest && probeIfMissing) {
          // Người dùng chủ động bấm tạo lại mã: probe đồng bộ (await) rồi mới chọn relay nhanh nhất.
          try {
            latencies = await probePublicRelays(relayAddresses);
            setProbedLatenciesVersion((v) => v + 1);
            fastest = findFastestRelay(latencies, relayAddresses);
          } catch {
            // Ignore probe errors
          }
        }
        if (isStale()) return;
        if (fastest) {
          // Sinh Codephrase sao cho hàm băm relayIndex trỏ đúng vào Relay Node nhanh nhất.
          const optimized = await generateOptimizedCodephrase(
            fastest.index,
            relayAddresses.length,
          );
          if (isStale()) return;
          setCodephrase(optimized);
          setOptimizedRelay(fastest);
          return;
        }
      }
      // Nhánh 3: Không tối ưu được (không có RTT/không có relay) -> sinh mã ngẫu nhiên nếu được yêu cầu.
      if (isStale()) return;
      setOptimizedRelay(null);
      if (probeIfMissing) {
        setCodephrase(generateCode());
      }
    },
    [bridgeConfig, mode, relayProfile],
  );

  // Effect 1: đồng bộ Codephrase nạp sẵn từ ngoài (prefill) và tự sinh mã tối ưu lần đầu.
  useEffect(() => {
    if (prefillCode) {
      // Đánh dấu Codephrase đã được nạp sẵn từ ngoài để hủy mọi probe tự động sinh mã đang chạy dở.
      codeGenSeqRef.current += 1;
      userEditedCodeRef.current = true;
      initialAutoCodeDoneRef.current = true;
      setCodephrase(sanitizeCodephraseInput(prefillCode));
      setOptimizedRelay(null);
      onClearPrefill?.();
      return;
    }
    // Chỉ tự sinh mã lần đầu khi chưa bị người dùng sửa và không đang truyền.
    if (!initialAutoCodeDoneRef.current && !userEditedCodeRef.current && !busyRef.current) {
      if (bridgeConfig && bridgeConfig.relayAddresses.length > 0) {
        initialAutoCodeDoneRef.current = true;
        // Chỉ chạy trong 300ms đầu sau mount để tránh probe lại mỗi lần quay lại view.
        if (Date.now() - mountedAtRef.current <= 300) {
          void autoGenerateCode(mode, false);
        }
      }
    }
  }, [prefillCode, onClearPrefill, autoGenerateCode, mode, bridgeConfig]);

  // Effect 2: khi người dùng chọn một Peer Preset từ view khác (ví dụ lịch sử), nạp peer vào đây.
  useEffect(() => {
    if (selectedPeer) {
      setActivePeer(selectedPeer);
      touchPeerPreset(selectedPeer.id);
      // Nếu peer thích một relay profile khác, yêu cầu đổi profile và đồng bộ lên App.
      if (
        selectedPeer.preferredRelayProfile &&
        onChangeRelayProfile &&
        selectedPeer.preferredRelayProfile !== relayProfile
      ) {
        onChangeRelayProfile(selectedPeer.preferredRelayProfile);
      }
      onClearSelectedPeer?.();
    }
  }, [selectedPeer, onChangeRelayProfile, relayProfile, onClearSelectedPeer]);

  // Chọn/bỏ chọn peer trong dropdown; cập nhật preset "mới dùng" và đổi relay profile theo peer.
  const handleSelectPeerPreset = (peer: PeerPreset | null) => {
    setActivePeer(peer);
    if (peer) {
      touchPeerPreset(peer.id);
      setPeerPresets(loadPeerPresets());
      if (
        peer.preferredRelayProfile &&
        onChangeRelayProfile &&
        peer.preferredRelayProfile !== relayProfile
      ) {
        onChangeRelayProfile(peer.preferredRelayProfile);
      }
    }
  };

  // Người dùng chủ động tạo lại Codephrase: mở khóa cờ sửa tay và bắt buộc probe nếu thiếu RTT.
  const regenerateCode = () => {
    userEditedCodeRef.current = false;
    void autoGenerateCode(mode, true);
  };

  // Sao chép một giá trị (code/cli/link) vào clipboard và hiện trạng thái "đã copy" 1.8 giây.
  const copyText = async (label: string, value: string) => {
    // Khóa codephrase hiện tại sau khi người dùng đã sao chép để chia sẻ cho máy nhận.
    userEditedCodeRef.current = true;
    try {
      await navigator.clipboard.writeText(value);
      setCopiedItem(label);
      setTimeout(() => setCopiedItem((prev) => (prev === label ? null : prev)), 1800);
    } catch {
      setErrorText(t.common.clipboardError);
    }
  };

  // Thêm file vào danh sách chọn, chống trùng theo đường dẫn tương đối (thư mục) hoặc tên file.
  const addFiles = (incoming: FileList | File[]) => {
    const list = Array.from(incoming);
    if (list.length === 0) return;
    setSelectedFiles((prev) => {
      const existing = new Set(
        prev.map((f) => (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name),
      );
      const merged = [...prev];
      for (const file of list) {
        const key =
          (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        if (!existing.has(key)) {
          existing.add(key);
          merged.push(file);
        }
      }
      return merged;
    });
    setErrorText(null);
    setSuccessText(null);
  };

  // Xóa một file khỏi danh sách theo chỉ số.
  const removeFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  // Tổng kích thước các file đã chọn (byte) và số byte UTF-8 của văn bản (để validate giới hạn).
  const totalSelectedBytes = selectedFiles.reduce((acc, f) => acc + f.size, 0);
  const textByteCount = new TextEncoder().encode(textPayload).byteLength;

  // Link chia sẻ mở ReceiveView với sẵn codephrase và mode (dùng cho nút copy link trong modal QR).
  const shareUrl =
    typeof window !== "undefined"
      ? `${shareLinkOrigin()}/?code=${encodeURIComponent(codephrase.trim())}&mode=${mode}`
      : "";

  // Lệnh CLI tương đương để máy nhận có thể nhận qua croc.
  const cliCommand = `croc ${codephrase.trim()}`;

  // Hủy phiên đang chạy: aborts controller gốc và yêu cầu handle Enhanced cancel,
  // đồng thời nhả trạng thái busy và cập nhật dòng trạng thái "đã hủy".
  const handleCancel = useCallback(() => {
    abortRef.current?.abort();
    enhancedHandleRef.current?.cancel();
    setBusy(false);
    setStatusText(t.send.cancelledStatus);
  }, [t.send.cancelledStatus]);

  // Phím tắt: Escape đóng modal QR nếu đang mở, nếu không thì hủy phiên đang truyền.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (showQRModal) {
          setShowQRModal(false);
          return;
        }
        if (busy) {
          handleCancel();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [showQRModal, busy, handleCancel]);

  // Giả lập ngắt Relay Alpha (chỉ có ý nghĩa ở Enhanced Dual-Relay) để kiểm chứng Failover sang Beta.
  const handleSimulateAlphaDisconnect = () => {
    enhancedHandleRef.current?.simulateAlphaDisconnect();
  };

  // ============================================================================
  // handleStartSend: Điểm vào chính khi người dùng bấm "Gửi".
  // Chịu trách nhiệm:
  //  - Reset toàn bộ trạng thái UI/tiến độ/metrics của phiên trước.
  //  - Validate Codephrase, payload (file/text) và cấu hình relay.
  //  - Phân nhánh theo mode: Standard (croc gốc) hoặc Enhanced (dual-relay).
  //  - Ghi lịch sử truyền, cập nhật thông báo thành công/lỗi, dọn dẹp trong finally.
  // ============================================================================
  const handleStartSend = async () => {
    // ---------- PHẦN 1: Reset trạng thái phiên trước ----------
    setErrorText(null);
    setSuccessText(null);
    setStdProgress(null);
    setEnhProgress(null);
    // Tạo tracker mới để đo tốc độ/ETA riêng cho phiên này.
    metricsTrackerRef.current = new RollingMetricsTracker();
    setMetrics({ speedBps: 0, etaSeconds: null, isStalled: false });

    // ---------- PHẦN 2: Validate Codephrase ----------
    const secret = codephrase.trim();
    if (!isCodephrase(secret)) {
      setErrorText(t.send.invalidCodeError);
      return;
    }
    // Khóa mã để không bị probe nền ghi đè trong/sau khi truyền.
    userEditedCodeRef.current = true;

    // ============================================================================
    // NHÁNH A: STANDARD MODE (croc gốc, mã hóa PAKE, kiểm tra XXH64, 1 relay)
    // ============================================================================
    if (mode === "standard") {
      // Bước A1: Validate payload theo loại đã chọn (files hoặc text).
      if (payloadKind === "files" && selectedFiles.length === 0) {
        setErrorText(t.send.noFilesStandardError);
        return;
      }
      if (payloadKind === "text") {
        if (textByteCount === 0) {
          setErrorText(t.send.noTextError);
          return;
        }
        if (textByteCount > maxTextTransferBytes) {
          setErrorText(t.send.textLimitError);
          return;
        }
      }
      // Bước A2: Standard Mode bắt buộc có bridge + danh sách relay công cộng.
      if (!bridgeConfig || bridgeConfig.relayAddresses.length === 0) {
        setErrorText(publicRelayUnavailableMessage(locale));
        return;
      }

      // Bước A3: Tạo AbortController cho toàn bộ phiên và bật cờ busy.
      const controller = new AbortController();
      abortRef.current = controller;
      setBusy(true);
      try {
        // Bước A4: Chuẩn bị payload -> danh sách PreparedFile.
        // - Text: prepareText mã hóa văn bản thành file ảo để gửi qua cùng pipeline.
        // - Files: prepareFiles đọc metadata/nội dung file và tính hash.
        // onStatus nhận thông báo tiến trình chuẩn bị; signal cho phép hủy giữa chừng.
        const prepared =
          payloadKind === "text"
            ? await prepareText(textPayload, { onStatus: setStatusText }, controller.signal)
            : await prepareFiles(selectedFiles, { onStatus: setStatusText }, controller.signal);

        // Bước A5: Dựng URL WebSocket của bridge và gọi sendFiles (offer/accept + truyền dữ liệu).
        // Các callback:
        //  - onStatus: cập nhật dòng trạng thái.
        //  - onProgress: cập nhật thanh tiến độ chuẩn (stdProgress) và metrics tốc độ/ETA.
        const bridgeURL = bridgeWsURL("/ws");

        await sendFiles({
          files: prepared,
          sendingText: payloadKind === "text",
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
          },
        });

        // Bước A6: Truyền xong -> tính tổng byte, cập nhật peer preset và ghi lịch sử.
        const totalBytes = prepared.reduce((acc, f) => acc + f.size, 0);
        const recordedAlias = activePeer ? `${deviceAlias} → ${activePeer.alias}` : deviceAlias;
        if (activePeer) {
          touchPeerPreset(activePeer.id);
        }
        appendTransferHistory({
          direction: "send",
          mode: "standard",
          dualRelay: false,
          codephrase: secret,
          fileCount: prepared.length,
          summaryName:
            payloadKind === "text"
              ? t.send.textHistoryName
              : prepared.length === 1
                ? prepared[0].name
                : `${prepared[0].name} (+${prepared.length - 1} ${t.send.moreFilesSuffix})`,
          totalBytes,
          status: "completed",
          verifiedHash: "XXH64",
          deviceAlias: recordedAlias,
        });
        onHistoryUpdated();
        setSuccessText(t.send.standardSuccess);
      } catch (err) {
        // Bỏ qua AbortError (người dùng chủ động hủy), các lỗi khác hiển thị thông báo.
        if (!(err instanceof DOMException && err.name === "AbortError")) {
          setErrorText(err instanceof Error ? err.message : String(err));
        }
      } finally {
        // Dọn dẹp: nhả busy và xóa AbortController của phiên.
        setBusy(false);
        abortRef.current = null;
      }
      return;
    }

    // ============================================================================
    // NHÁNH B: ENHANCED MODE (Folder Manifest + SHA-256 + Dual-Relay Transfer)
    // ============================================================================

    // Bước B1: Validate bắt buộc phải có ít nhất một file.
    if (selectedFiles.length === 0) {
      setErrorText(t.send.noFilesEnhancedError);
      return;
    }
    // Bước B2: Chuẩn bị ngữ cảnh Relay cho Enhanced Mode theo Hồ Sơ Relay đang chọn (`public` hoặc `local-lab`):
    // phân giải cặp Relay Alpha/Beta công cộng (nếu cần) và trích xuất RTT đo được cho từng kênh.
    let relayContext: Awaited<ReturnType<typeof prepareEnhancedRelayContext>>;
    try {
      relayContext = await prepareEnhancedRelayContext({
        codephrase: secret,
        relayProfile,
        bridgeConfig,
        latencies: loadRelayLatencies(),
        locale,
      });
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : String(err));
      return;
    }

    // Bước B3: Tạo AbortController và bật busy cho phiên Enhanced.
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    try {
      // Bước B4: Chuyển danh sách File thành manifest inputs (relativePath, size, nội dung)
      // để phía Enhanced dựng FolderManifest + hash SHA-256.
      const inputs = await filesToManifestInputs(selectedFiles);
      const wsDualUrl = bridgeWsURL("/ws-dual");
      // Cập nhật RTT của cặp kênh Alpha/Beta để StreamInspectorDrawer hiển thị ngay khi Phiên Truyền chạy.
      setStreamPairRtts(relayContext.streamPairRtts);

      // Bước B5: Gọi sendEnhancedTransfer - thực hiện bắt tay (offer/accept), truyền chunk
      // song song/qua hai relay Alpha & Beta, hỗ trợ resume và failover.
      // Callbacks:
      //  - onStatus: trạng thái hiện tại.
      //  - onProgress: cập nhật enhProgress, từng file và metrics tốc độ/ETA.
      //  - onHandleReady: lưu handle điều khiển để Cancel / giả lập ngắt Alpha.
      const res = await sendEnhancedTransfer({
        files: inputs,
        codephrase: secret,
        dualRelay,
        relayProfile,
        publicRelaySettings: relayContext.publicRelaySettings,
        chunkSize,
        // Đặt chunkDelayMs = 0 để không chèn setTimeout giữa các Chunk, tránh trình duyệt bóp timer ở tab nền.
        chunkDelayMs: 0,
        baseWsUrl: wsDualUrl,
        signal: controller.signal,
        onStatus: setStatusText,
        onProgress: (p) => {
          setEnhProgress(p);
          if (metricsTrackerRef.current) {
            setMetrics(metricsTrackerRef.current.update(p.bytesTransferred, p.totalBytes));
          }
        },
        onHandleReady: (h) => {
          enhancedHandleRef.current = h;
        },
      });

      // Bước B6: Truyền xong -> ghi lịch sử (phân biệt resumed nếu có chunk bỏ qua) + thông báo tổng kết.
      const recordedAlias = activePeer ? `${deviceAlias} → ${activePeer.alias}` : deviceAlias;
      if (activePeer) {
        touchPeerPreset(activePeer.id);
      }
      appendTransferHistory({
        direction: "send",
        mode: "enhanced",
        dualRelay,
        codephrase: secret,
        fileCount: res.manifest.totalFiles,
        summaryName:
          res.manifest.totalFiles === 1
            ? res.manifest.files[0].relativePath
            : `${res.manifest.files[0].relativePath} (+${res.manifest.totalFiles - 1} ${t.send.moreFilesSuffix})`,
        totalBytes: res.manifest.totalBytes,
        status: res.resumedChunks > 0 ? "resumed" : "completed",
        verifiedHash: "SHA-256",
        resumedChunks: res.resumedChunks,
        failoverTriggered: res.failoverRerouted > 0,
        deviceAlias: recordedAlias,
      });
      onHistoryUpdated();
      setSuccessText(
        `${t.send.sendSuccess} ${res.manifest.totalFiles} ${t.send.moreFilesSuffix} (${formatBytes(res.manifest.totalBytes)}) · ${t.streamInspector.relayAlpha}: ${res.alphaDelivered} · ${t.streamInspector.relayBeta}: ${res.betaDelivered}${res.failoverRerouted > 0 ? ` · ${t.streamInspector.failover}: ${res.failoverRerouted}` : ""}${res.resumedChunks > 0 ? ` · ${t.streamInspector.resumeDb}: ${res.resumedChunks}` : ""}.`,
      );
    } catch (err) {
      // Bỏ qua AbortError; lỗi khác hiển thị cho người dùng.
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    } finally {
      // Dọn dẹp: nhả busy, xóa controller và handle Enhanced.
      setBusy(false);
      abortRef.current = null;
      enhancedHandleRef.current = null;
    }
  };

  // Tính % tiến độ tổng:
  // - Standard: totalBytes / totalSize (byte đã truyền).
  // - Enhanced: completedChunks / totalChunks (theo chunk hoàn tất).
  // - Kẹp tối đa 100 để tránh vượt do sai số callback.
  const progressPercent =
    mode === "standard" && stdProgress && stdProgress.totalSize > 0
      ? Math.min(100, Math.round((stdProgress.totalBytes / stdProgress.totalSize) * 100))
      : mode === "enhanced" && enhProgress && enhProgress.totalChunks > 0
        ? Math.min(100, Math.round((enhProgress.completedChunks / enhProgress.totalChunks) * 100))
        : 0;

  // Danh sách tiến độ từng file cho thanh progress chi tiết (chỉ khi có >1 file):
  // - Standard: suy ra từ stdProgress (fileIndex/fileBytes) trên danh sách file gốc.
  // - Enhanced: ưu tiên enhProgress.fileProgress do protocol cung cấp; nếu chưa có thì tạo placeholder.
  const fileProgressList = useMemo<FileProgress[]>(() => {
    if (mode === "standard") {
      if (selectedFiles.length <= 1 || !stdProgress) return [];
      return calculateFileProgress(
        selectedFiles.map((f) => ({
          name: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
          size: f.size,
        })),
        stdProgress.fileIndex,
        stdProgress.fileBytes,
      );
    }
    if (mode === "enhanced") {
      if (enhProgress?.fileProgress && enhProgress.fileProgress.length > 1) {
        return enhProgress.fileProgress;
      }
      if (selectedFiles.length > 1 && enhProgress) {
        return calculateFileProgress(
          selectedFiles.map((f) => ({
            name: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
            size: f.size,
          })),
          0,
          0,
        );
      }
    }
    return [];
  }, [mode, selectedFiles, stdProgress, enhProgress]);

  return (
    <div className="space-y-5">
      {/* Page Title */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-[var(--cf-text)]">
            {t.send.title}
          </h1>
          <p className="mt-1 text-sm text-[var(--cf-text-muted)]">
            {t.send.subtitle}
          </p>
        </div>
      </div>

      {/* Compact Segmented Mode Selector with Info Modal */}
      {/* Chọn chế độ truyền Standard/Enhanced; đổi sang Standard sẽ tự sinh lại Codephrase tối ưu. */}
      <ModeSelector
        mode={mode}
        onChangeMode={(newMode) => {
          setMode(newMode);
          if (newMode === "standard") {
            void autoGenerateCode("standard");
          }
        }}
        disabled={busy}
        locale={locale}
      />

      {/* Main Transfer Card */}
      <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-4 sm:p-5">
        {/* Active Relay Profile Banner */}
        <RelayProfileBanner
          relayProfile={relayProfile}
          mode={mode}
          locale={locale}
          busy={busy}
          onChangeRelayProfile={onChangeRelayProfile}
        />

        {/* Header chọn payload: Standard hiện tab Files/Text; Enhanced hiện các tùy chọn Dual-Relay, relay nhanh nhất (kèm badge RTT) và kích thước chunk. */}
        {mode === "standard" ? (
          <div
            role="tablist"
            aria-label={t.send.optionsTitle}
            className="mb-4 flex items-center gap-2 border-b border-[var(--cf-border)] pb-3"
          >
            <button
              type="button"
              role="tab"
              aria-selected={payloadKind === "files"}
              disabled={busy}
              onClick={() => setPayloadKind("files")}
              className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors ${
                payloadKind === "files"
                  ? "bg-[var(--cf-primary)] text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)]"
                  : "text-[var(--cf-text-muted)] hover:bg-[var(--cf-surface-hover)] hover:text-[var(--cf-text)]"
              }`}
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              {t.send.payloadFiles}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={payloadKind === "text"}
              disabled={busy}
              onClick={() => setPayloadKind("text")}
              title={t.send.payloadTextTitle}
              className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors ${
                payloadKind === "text"
                  ? "bg-[var(--cf-primary)] text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)]"
                  : "text-[var(--cf-text-muted)] hover:bg-[var(--cf-surface-hover)] hover:text-[var(--cf-text)]"
              }`}
            >
              <FileText className="h-4 w-4" aria-hidden="true" />
              {t.send.payloadText}
            </button>
          </div>
        ) : (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--cf-border)] pb-3.5">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <label className="inline-flex min-h-[36px] cursor-pointer items-center gap-2 text-xs font-medium text-[var(--cf-text)]">
                <input
                  type="checkbox"
                  checked={dualRelay}
                  disabled={busy}
                  onChange={(e) => setDualRelay(e.target.checked)}
                  className="h-4 w-4 rounded border-[var(--cf-border-strong)]"
                />
                <span>{t.send.dualRelayOption}</span>
              </label>
              <label className="inline-flex min-h-[36px] cursor-pointer flex-wrap items-center gap-2 text-xs font-medium text-[var(--cf-text)]">
                <input
                  type="checkbox"
                  checked={targetFastestRelay}
                  disabled={busy}
                  onChange={(e) => setTargetFastestRelay(e.target.checked)}
                  className="h-4 w-4 rounded border-[var(--cf-border-strong)]"
                />
                <span>{t.send.fastestRelayOption}</span>
                {fastestProbedRelay && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-[var(--cf-success-soft)] px-2 py-0.5 font-mono text-xs font-medium tabular-nums text-emerald-800 dark:text-emerald-300">
                    <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span>
                      {fastestProbedRelay.host} · {fastestProbedRelay.rttMs} ms
                    </span>
                  </span>
                )}
              </label>
              <div className="flex items-center gap-2 text-xs text-[var(--cf-text-muted)]">
                <label htmlFor="chunk-size-select" className="font-medium text-[var(--cf-text)]">
                  {t.send.chunkSizeLabel}:
                </label>
                <select
                  id="chunk-size-select"
                  value={chunkSize}
                  disabled={busy}
                  onChange={(e) => setChunkSize(Number(e.target.value))}
                  className="min-h-[38px] rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[var(--cf-text)] focus:border-[var(--cf-primary)] focus:outline-none"
                >
                  <option value={16 * 1024}>{t.send.chunk16k}</option>
                  <option value={64 * 1024}>{t.send.chunk64k}</option>
                  <option value={256 * 1024}>{t.send.chunk256k}</option>
                </select>
              </div>
            </div>
          </div>
        )}

        {/* File / Folder Dropzone or Textarea */}
        {/* Vùng nhập payload: Standard+Text hiện textarea (giới hạn 1 MiB); còn lại hiện dropzone + danh sách file. */}
        {mode === "standard" && payloadKind === "text" ? (
          <div className="space-y-2">
            <label
              htmlFor="croc-text-payload"
              className="block text-xs font-semibold text-[var(--cf-text)]"
            >
              {t.send.textFieldLabel}
            </label>
            <textarea
              id="croc-text-payload"
              rows={5}
              value={textPayload}
              disabled={busy}
              onChange={(e) => setTextPayload(e.target.value)}
              placeholder={t.send.textFieldPlaceholder}
              className="w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3.5 py-2.5 text-sm text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] focus:outline-none"
            />
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--cf-text-muted)]">
              <span>{t.send.textFieldHint}</span>
              <span className="font-mono tabular-nums">
                {formatBytes(textByteCount)} / 1 MiB
              </span>
            </div>
          </div>
        ) : (
          <div>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <input
              ref={folderInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
              className="hidden"
              onChange={(e) => {
                if (e.target.files) addFiles(e.target.files);
                e.target.value = "";
              }}
            />

            {/* Unified Drag-and-Drop Canvas */}
            <FlowWaveSurface
              activity={isDragging || busy ? "active" : "idle"}
              watermarkIcon={<Send className="h-32 w-32" aria-hidden="true" />}
              onDragEnter={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={(e) => {
                e.preventDefault();
                setIsDragging(false);
              }}
              onDrop={(e) => {
                e.preventDefault();
                setIsDragging(false);
                if (!busy && e.dataTransfer.files) addFiles(e.dataTransfer.files);
              }}
              className={`border-2 border-dashed p-6 text-center transition-colors sm:p-7 ${
                isDragging
                  ? "!border-[var(--cf-success)] ring-2 ring-[var(--cf-success)]/35"
                  : "hover:border-[var(--cf-primary)]"
              }`}
            >
              <div className="flex flex-col items-center justify-center">
                <div className="inline-flex rounded-[20px] border border-dashed border-[var(--cf-wave-badge-ring)] p-1.5 transition-transform duration-300 group-hover/wave:scale-[1.03]">
                  <div className="flex h-12 w-12 items-center justify-center rounded-[14px] border border-[var(--cf-wave-badge-border)] bg-[var(--cf-wave-badge-bg)] text-[var(--cf-wave-badge-fg)] shadow-[0_0_24px_rgba(45,212,191,0.16)] backdrop-blur-xs">
                    <Upload className="h-6 w-6" aria-hidden="true" />
                  </div>
                </div>
                <p className="mt-3 text-sm font-semibold text-[var(--cf-text)]">
                  {t.send.dropTitle}
                </p>
                <p className="mt-1 max-w-md text-xs text-[var(--cf-text-muted)]">
                  {t.send.dropSubtitle}
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2.5">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors hover:bg-[var(--cf-primary-hover)] disabled:opacity-50"
                  >
                    <Upload className="h-4 w-4" aria-hidden="true" />
                    {t.send.browseFiles}
                  </button>
                  {mode === "enhanced" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => folderInputRef.current?.click()}
                      className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)]/90 px-4 py-2 text-xs font-semibold text-[var(--cf-text)] backdrop-blur-xs transition-colors hover:bg-[var(--cf-surface-hover)] disabled:opacity-50"
                    >
                      <FolderUp className="h-4 w-4" aria-hidden="true" />
                      {t.send.browseFolders}
                    </button>
                  )}
                </div>
              </div>
            </FlowWaveSurface>

            {selectedFiles.length > 0 && (
              <div className="mt-4 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-3.5">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold tabular-nums text-[var(--cf-text)]">
                      {selectedFiles.length} {t.send.selectedCount}
                    </span>
                    <span className="rounded-full border border-[var(--cf-border)] bg-[var(--cf-surface)] px-2.5 py-0.5 font-mono text-xs tabular-nums text-[var(--cf-text-muted)]">
                      {formatBytes(totalSelectedBytes)}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setSelectedFiles([])}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold text-red-700 transition-colors hover:bg-[var(--cf-danger-soft)] disabled:opacity-50 dark:text-red-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    {t.send.clearFiles}
                  </button>
                </div>
                <ul className="max-h-48 divide-y divide-[var(--cf-border)] overflow-y-auto rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface)]">
                  {selectedFiles.map((file, idx) => {
                    const rel =
                      (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
                      file.name;
                    return (
                      <li
                        key={`${rel}-${idx}`}
                        className="flex items-center justify-between gap-3 px-3 py-1.5 text-xs transition-colors hover:bg-[var(--cf-surface-hover)]/50"
                      >
                        <span className="truncate font-mono text-[var(--cf-text)]">
                          {rel}
                        </span>
                        <div className="flex shrink-0 items-center gap-2">
                          <span className="font-mono tabular-nums text-[var(--cf-text-muted)]">
                            {formatBytes(file.size)}
                          </span>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => removeFile(idx)}
                            aria-label={`${t.send.removeFileAriaPrefix} ${rel}`}
                            className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[var(--cf-text-muted)] transition-colors hover:bg-[var(--cf-surface-hover)] hover:text-red-700 disabled:opacity-50 dark:hover:text-red-300"
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </div>
        )}

        {/* Streamlined Transfer Target Bar */}
        <div className="mt-5 rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4">
          {/* Ô Codephrase: người dùng có thể sửa/paste tay (sẽ khóa mã và hủy tối ưu relay),
              kèm nút tạo lại mã và nút copy. Bên phải là chọn Peer Preset và nút mở QR. */}
          <div className="flex flex-col gap-3.5 lg:flex-row lg:items-end lg:justify-between">
            {/* Left: Codephrase display & actions */}
            <div className="flex-1">
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="send-codephrase-input"
                  className="text-xs font-semibold text-[var(--cf-text)]"
                >
                  {t.send.secretPhrase}
                </label>
                {optimizedRelay && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-[var(--cf-success-soft)] px-2 py-0.5 font-mono text-xs tabular-nums text-emerald-800 dark:text-emerald-300">
                    <Zap className="h-3 w-3 shrink-0" aria-hidden="true" />
                    Relay #{optimizedRelay.index + 1} ({optimizedRelay.host}, {optimizedRelay.rttMs} ms)
                  </span>
                )}
              </div>
              <div className="relative flex items-center">
                <input
                  id="send-codephrase-input"
                  type="text"
                  value={codephrase}
                  disabled={busy}
                  onChange={(e) => {
                    // Tăng seq và bật cờ chỉnh sửa thủ công để các probe độ trễ đang chạy không ghi đè giá trị người dùng nhập.
                    codeGenSeqRef.current += 1;
                    userEditedCodeRef.current = true;
                    setCodephrase(sanitizeCodephraseInput(e.target.value));
                    setOptimizedRelay(null);
                  }}
                  onPaste={(e) => {
                    e.preventDefault();
                    const pasted = e.clipboardData.getData("text");
                    codeGenSeqRef.current += 1;
                    userEditedCodeRef.current = true;
                    setCodephrase(sanitizeCodephraseInput(pasted));
                    setOptimizedRelay(null);
                  }}
                  className="min-h-[44px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] pl-3.5 pr-24 font-mono text-sm font-semibold text-[var(--cf-text)] focus:border-[var(--cf-primary)] focus:outline-none"
                />
                <div className="absolute right-1.5 flex items-center gap-1">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void regenerateCode()}
                    aria-label={t.send.regeneratePhrase}
                    title={t.send.regeneratePhrase}
                    className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--cf-text-muted)] transition-colors hover:bg-[var(--cf-surface-hover)] hover:text-[var(--cf-text)] disabled:opacity-50"
                  >
                    <RefreshCw className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void copyText("code", codephrase.trim())}
                    aria-label={t.common.copy}
                    title={t.common.copy}
                    className="flex h-9 w-9 items-center justify-center rounded-lg text-[var(--cf-text-muted)] transition-colors hover:bg-[var(--cf-surface-hover)] hover:text-[var(--cf-text)]"
                  >
                    {copiedItem === "code" ? (
                      <Check className="h-4 w-4 text-[var(--cf-success)]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-4 w-4" aria-hidden="true" />
                    )}
                  </button>
                </div>
              </div>
              <p className="mt-1.5 text-xs text-[var(--cf-text-muted)]">
                {t.send.phraseHint}
              </p>
            </div>

            {/* Right: Peer Selector & QR Modal Trigger */}
            <div className="flex flex-wrap items-center gap-2">
              {peerPresets.length > 0 && (
                <div className="flex items-center gap-1.5">
                  <select
                    aria-label={t.send.peerSelectPlaceholder}
                    value={activePeer?.id ?? ""}
                    onChange={(e) => {
                      const found = peerPresets.find((p) => p.id === e.target.value);
                      handleSelectPeerPreset(found ?? null);
                    }}
                    className="min-h-[44px] rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] pl-3 pr-8 text-xs font-semibold text-[var(--cf-text)] focus:border-[var(--cf-primary)] focus:outline-none"
                  >
                    <option value="">{t.send.peerSelectPlaceholder}</option>
                    {peerPresets.map((peer) => (
                      <option key={peer.id} value={peer.id}>
                        {peer.alias}
                      </option>
                    ))}
                  </select>
                  {activePeer && (
                    <button
                      type="button"
                      onClick={() => handleSelectPeerPreset(null)}
                      aria-label={t.send.clearPeerTitle}
                      title={t.send.clearPeerTitle}
                      className="inline-flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] text-red-700 transition-colors hover:bg-[var(--cf-danger-soft)] dark:text-red-300"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  )}
                </div>
              )}

              <button
                type="button"
                onClick={() => {
                  userEditedCodeRef.current = true;
                  setShowQRModal(true);
                }}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3.5 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
              >
                <QrCode className="h-4 w-4" aria-hidden="true" />
                <span>{t.send.qrBtn}</span>
              </button>
            </div>
          </div>
        </div>

        {/* QR & Share Modal */}
        {showQRModal && (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="qr-modal-title"
            className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--cf-scrim)] p-4"
            onClick={() => setShowQRModal(false)}
          >
            <div
              className="w-full max-w-sm rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5 text-center"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-[var(--cf-border)] pb-3">
                <h3 id="qr-modal-title" className="text-sm font-bold text-[var(--cf-text)]">
                  {t.send.qrTitle}
                </h3>
                <button
                  type="button"
                  onClick={() => setShowQRModal(false)}
                  aria-label={t.send.closeModalAria}
                  className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[var(--cf-text-muted)] transition-colors hover:bg-[var(--cf-surface-hover)] hover:text-[var(--cf-text)]"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              <div className="mt-4 flex justify-center rounded-xl border border-[var(--cf-border)] bg-white p-3">
                <QRCodeSVG value={codephrase.trim()} size={200} level="M" />
              </div>
              <p className="mt-2.5 text-xs text-[var(--cf-text-muted)]">
                {t.send.qrHint}
              </p>

              <div className="mt-4 space-y-2 text-left">
                <button
                  type="button"
                  onClick={() => void copyText("cli", cliCommand)}
                  className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3 py-2 font-mono text-xs text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
                >
                  <span className="truncate">
                    <span className="mr-1.5 font-sans text-[var(--cf-text-muted)]">
                      {t.send.copyCliPrefix}
                    </span>
                    {cliCommand}
                  </span>
                  {copiedItem === "cli" ? (
                    <Check className="h-4 w-4 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
                  ) : (
                    <Copy className="h-4 w-4 shrink-0 text-[var(--cf-text-muted)]" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void copyText("link", shareUrl)}
                  className="flex min-h-[44px] w-full items-center justify-between gap-2 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3 py-2 text-xs font-medium text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
                >
                  <span className="truncate">{t.send.copyLinkBtn}</span>
                  {copiedItem === "link" ? (
                    <Check className="h-4 w-4 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
                  ) : (
                    <Copy className="h-4 w-4 shrink-0 text-[var(--cf-text-muted)]" aria-hidden="true" />
                  )}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Primary Action Bar */}
        {/* Nút hành động chính: bắt đầu gửi / hủy phiên; ở Enhanced+dualRelay có thể giả lập ngắt Alpha để test failover. */}
        <div className="mt-5 flex flex-wrap items-center gap-3">
          {!busy ? (
            <button
              type="button"
              onClick={() => void handleStartSend()}
              className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl bg-[var(--cf-primary)] px-5 py-2.5 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors hover:bg-[var(--cf-primary-hover)]"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              {t.send.startSendBtn}
            </button>
          ) : (
            <>
              <button
                type="button"
                onClick={handleCancel}
                className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-[var(--cf-danger)]/35 bg-[var(--cf-danger-soft)] px-5 py-2.5 text-xs font-semibold text-red-700 transition-colors hover:opacity-90 dark:text-red-300"
              >
                <X className="h-4 w-4" aria-hidden="true" />
                {t.send.cancelBtn}
              </button>
              {/* Chỉ bật nút giả lập ngắt Relay Alpha khi Beta thực sự đang sống (`betaAlive === true`)
                  để tránh kích hoạt Failover khi phiên bị thu gọn về 1 kênh hoặc Beta chưa/không còn hoạt động. */}
              {mode === "enhanced" && dualRelay && (!enhProgress || (enhProgress.alphaAlive && enhProgress.betaAlive === true)) && (
                <button
                  type="button"
                  onClick={handleSimulateAlphaDisconnect}
                  className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-[var(--cf-warning)]/35 bg-[var(--cf-warning-soft)] px-4 py-2.5 text-xs font-semibold text-amber-800 transition-colors hover:opacity-90 dark:text-amber-200"
                >
                  <WifiOff className="h-4 w-4" aria-hidden="true" />
                  {t.send.simulateFailoverBtn}
                </button>
              )}
            </>
          )}
        </div>

        {/* Live Progress & Feedback */}
        {/* Khu vực phản hồi trực tiếp: trạng thái, tốc độ/ETA/stalled từ metrics, progress tổng,
            StreamInspectorDrawer (Enhanced), tiến độ từng file và thông báo lỗi/thành công. */}
        {(busy || statusText || errorText || successText) && (
          <div className="mt-5 space-y-3 rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4">
            {/* Primary Calm Telemetry */}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {busy && <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--cf-success)] animate-pulse" aria-hidden="true" />}
                <span className="truncate text-xs font-semibold text-[var(--cf-text)]">
                  {statusText || (busy ? t.send.transferring : "")}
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

            {/* Expandable Dual-Relay Stream Stats Drawer */}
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
              <div className="mt-3 space-y-2 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-3">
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
      </section>
    </div>
  );
}
