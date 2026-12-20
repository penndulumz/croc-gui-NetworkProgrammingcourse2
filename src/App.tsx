/**
 * App.tsx — Thành phần gốc (root) của ứng dụng CrocFlow.
 *
 * Vai trò trong kiến trúc:
 * - Là "bộ điều phối trung tâm" (orchestrator) kết nối tầng giao thức/bridge với các màn hình UI.
 * - Nắm giữ toàn bộ state cấp ứng dụng:
 *   + Điều hướng (activeNav), giao diện (theme), ngôn ngữ (locale).
 *   + Trạng thái Bridge Server (bridgeHealthy, bridgeStatus) và cấu hình public relay
 *     (bridgeConfig — relay addresses + mật khẩu relay) được truyền xuống Send/Receive/Relays.
 *   + Hồ sơ Relay (relayProfile), bí danh thiết bị (deviceAlias), lịch sử truyền (history).
 *   + Dữ liệu prefill khi điều hướng từ History/URL sang tab Gửi/Nhận (mã code, chế độ, peer).
 * - Chứa các handler cầu nối UI -> lưu trữ cục bộ (localStorage) và UI -> bridge-client.
 * - Bố cục: AppShell bao ngoài; khi ở tab send/receive thì chia cột (workspace trái +
 *   ProtocolInspector phải, trên mobile là drawer thu gọn).
 */

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Activity, ChevronDown, ChevronUp } from "lucide-react";
import { AppShell } from "./components/AppShell";
import { SendView } from "./components/SendView";
import { ReceiveView } from "./components/ReceiveView";
import { RelaysView } from "./components/RelaysView";
import { HistoryGroupView } from "./components/HistoryGroupView";
import { AppDocsHubView } from "./components/AppDocsHubView";
import { ProtocolInspector } from "./components/ProtocolInspector";
import { OfflineIndicator, PWAInstallButton } from "./components/PWAInstallButton";
import {
  ensureRuntimeConfig,
  extractBridgePublicConfig,
  fetchBridgeHealth,
  fetchBridgeStatus,
  type BridgeStatusResponse,
} from "./lib/bridge-client";
import {
  loadDeviceAlias,
  loadTransferHistory,
  saveDeviceAlias,
  type PeerPreset,
  type TransferHistoryEntry,
} from "./lib/history-store";
import {
  loadRelayProfile,
  saveRelayProfile,
  type RelayProfileMode,
} from "./lib/relay-manager";
import {
  applyThemeToDocument,
  persistTheme,
  resolveInitialTheme,
  toggleThemeMode,
  type ThemeMode,
} from "./lib/theme";
import {
  getTranslations,
  persistLocale,
  resolveInitialLocale,
  type Locale,
} from "./lib/i18n";
import type { NavDestinationId } from "./types/navigation";
import { hasNativeDirectTcp } from "./protocol/croc/native-tcp";

/**
 * Đọc tham số truy vấn trên URL lúc khởi động để prefill tab Nhận.
 *
 * Ví dụ: ?code=apple-river-cloud&mode=enhanced
 * - Nếu có `code` hợp lệ -> mở thẳng tab "receive" với codephrase và chế độ tương ứng.
 * - Ngược lại -> mặc định tab "send".
 *
 * Đầu ra:
 * - { nav, code?, mode? } — nav là đích điều hướng ban đầu; mode chỉ nhận
 *   "standard" | "enhanced" (giá trị khác bị bỏ qua).
 */
function readInitialQueryParams(): {
  nav: NavDestinationId;
  code?: string;
  mode?: "standard" | "enhanced";
} {
  // Bước 1: Môi trường SSR/không có window -> mặc định tab gửi.
  if (typeof window === "undefined") return { nav: "send" };
  // Bước 2: Phân tích query string và lọc giá trị mode hợp lệ.
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code")?.trim();
  const modeParam = params.get("mode");
  const mode = modeParam === "standard" || modeParam === "enhanced" ? modeParam : undefined;
  // Bước 3: Có code thì điều hướng sang nhận kèm prefill; không thì về tab gửi.
  if (code) {
    return { nav: "receive", code, mode };
  }
  return { nav: "send" };
}

/**
 * Component App — root component, quản lý state toàn cục và điều phối màn hình.
 */
export const App: React.FC = () => {
  // Bước 1: Đọc query URL một lần duy nhất (useMemo []) để lấy nav/code/mode ban đầu.
  const initialQuery = useMemo(() => readInitialQueryParams(), []);

  // ==========================================================================
  // STATE CẤP ỨNG DỤNG
  // ==========================================================================
  // Điều hướng hiện tại giữa các tab (send / receive / relays / history / docs...).
  const [activeNav, setActiveNav] = useState<NavDestinationId>(initialQuery.nav);
  // Theme sáng/tối: đọc từ localStorage, nếu chưa có thì theo prefers-color-scheme (mặc định tối).
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const prefersDark =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    return resolveInitialTheme(
      typeof window !== "undefined" ? window.localStorage : null,
      prefersDark ?? true,
    );
  });

  // Ngôn ngữ giao diện (vi/en), khôi phục từ localStorage hoặc mặc định.
  const [locale, setLocale] = useState<Locale>(() => {
    return resolveInitialLocale(typeof window !== "undefined" ? window.localStorage : null);
  });

  // Trạng thái kết nối Bridge: null = chưa kiểm tra, true = khỏe, false = lỗi/không kết nối.
  const [bridgeHealthy, setBridgeHealthy] = useState<boolean | null>(null);
  // Phản hồi /status của bridge (chứa cấu hình public relay, trạng thái...).
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatusResponse | null>(null);
  // Hồ sơ Relay: nếu có native TCP (APK Android) thì luôn dùng "public"; còn lại đọc từ storage.
  const [relayProfile, setRelayProfile] = useState<RelayProfileMode>(() =>
    hasNativeDirectTcp() ? "public" : loadRelayProfile(),
  );
  // Bí danh thiết bị của người dùng (dùng trong lịch sử, peer preset...).
  const [deviceAlias, setDeviceAlias] = useState<string>(() => loadDeviceAlias());
  // Lịch sử truyền tệp cục bộ (tối đa 100 mục).
  const [history, setHistory] = useState<TransferHistoryEntry[]>(() => loadTransferHistory());

  // Peer đích được chọn khi bấm "gửi nhanh" từ tab History -> prefill cho SendView.
  const [targetPeerForSend, setTargetPeerForSend] = useState<PeerPreset | undefined>(undefined);
  // Codephrase prefill cho SendView (khi dùng lại mã từ lịch sử).
  const [prefillSendCode, setPrefillSendCode] = useState<string | undefined>(undefined);
  // Codephrase prefill cho ReceiveView (từ URL ?code=... hoặc từ History).
  const [prefillReceiveCode, setPrefillReceiveCode] = useState<string | undefined>(
    initialQuery.code,
  );
  // Chế độ prefill cho ReceiveView (từ URL ?mode=...).
  const [prefillReceiveMode, setPrefillReceiveMode] = useState<"standard" | "enhanced" | undefined>(
    initialQuery.mode,
  );
  // Trạng thái mở/đóng drawer ProtocolInspector trên mobile.
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  // Bộ chuỗi dịch theo locale hiện tại.
  const t = getTranslations(locale);

  // ==========================================================================
  // EFFECT: ĐỒNG BỘ THEME & NGÔN NGỮ VỚI DOM VÀ LOCALSTORAGE
  // ==========================================================================
  // Mỗi khi theme đổi: áp biến CSS/class lên <html> và lưu lựa chọn vào localStorage.
  useEffect(() => {
    applyThemeToDocument(theme);
    persistTheme(theme, window.localStorage);
  }, [theme]);

  // Mỗi khi locale đổi: lưu vào localStorage và cập nhật thuộc tính lang của tài liệu.
  useEffect(() => {
    persistLocale(locale, window.localStorage);
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  // ==========================================================================
  // TẢI THÔNG TIN BRIDGE (health + status)
  // ==========================================================================
  /**
   * Tải cấu hình runtime, kiểm tra sức khỏe bridge và lấy trạng thái bridge.
   *
   * Đầu vào:
   * - signal?: AbortSignal để có thể hủy khi component unmount.
   *
   * Luồng:
   * 1. ensureRuntimeConfig() — đảm bảo bridge origin/runtime config đã sẵn sàng.
   * 2. Gọi song song fetchBridgeHealth() và fetchBridgeStatus() để tiết kiệm thời gian.
   * 3. Cập nhật bridgeHealthy + bridgeStatus (hoặc false nếu lỗi, trừ khi đã bị abort).
   */
  const loadBridge = useCallback(async (signal?: AbortSignal) => {
    try {
      // Bước 1: Đảm bảo runtime config của bridge đã được nạp.
      await ensureRuntimeConfig(signal);
      // Bước 2: Gọi song song health check và lấy status.
      const [healthy, status] = await Promise.all([
        fetchBridgeHealth(signal),
        fetchBridgeStatus(signal),
      ]);
      // Bước 3: Cập nhật state khi cả hai thành công.
      setBridgeHealthy(healthy);
      setBridgeStatus(status);
    } catch {
      // Bước 4: Nếu bị abort do unmount thì bỏ qua; ngược lại đánh dấu bridge không khỏe.
      if (signal?.aborted) return;
      setBridgeHealthy(false);
    }
  }, []);

  // Chạy loadBridge một lần khi mount; cleanup abort request còn dang dở.
  useEffect(() => {
    const controller = new AbortController();
    void loadBridge(controller.signal);
    return () => controller.abort();
  }, [loadBridge]);

  // ==========================================================================
  // CẤU HÌNH PUBLIC RELAY TỪ BRIDGE STATUS
  // ==========================================================================
  // Trích cấu hình public (danh sách relay + relay password) từ status bridge.
  const rawBridgeConfig = extractBridgePublicConfig(bridgeStatus);
  // Khóa so sánh chuỗi: chỉ thay đổi khi danh sách relay hoặc mật khẩu thực sự đổi,
  // giúp giữ nguyên tham chiếu bridgeConfig giữa các lần poll status liên tiếp
  // (tránh re-render/khởi động lại kết nối không cần thiết ở Send/ReceiveView).
  const bridgeConfigKey = rawBridgeConfig
    ? `${rawBridgeConfig.relayAddresses.join(",")}::${rawBridgeConfig.relayPassword}`
    : "";
  // Memo hóa bridgeConfig theo bridgeConfigKey (bỏ qua cảnh báo exhaustive-deps có chủ đích).
  const bridgeConfig = useMemo(
    () => rawBridgeConfig,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bridgeConfigKey],
  );

  /**
   * Xử lý khi người dùng đổi Bridge origin (ví dụ trong tab Relays):
   * xoá trạng thái cũ và tải lại thông tin bridge mới.
   */
  const handleBridgeOriginChanged = useCallback(() => {
    setBridgeStatus(null);
    setBridgeHealthy(null);
    void loadBridge();
  }, [loadBridge]);

  // ==========================================================================
  // CÁC HANDLER CẬP NHẬT STATE / LƯU TRỮ CỤC BỘ
  // ==========================================================================
  /** Đảo theme sáng <-> tối. */
  const handleToggleTheme = () => {
    setTheme((prev) => toggleThemeMode(prev));
  };

  /** Đảo ngôn ngữ vi <-> en. */
  const handleToggleLocale = () => {
    setLocale((prev) => (prev === "vi" ? "en" : "vi"));
  };

  /** Đổi hồ sơ Relay và lưu lại; nếu có native TCP thì khóa ở "public". */
  const handleChangeRelayProfile = (next: RelayProfileMode) => {
    if (hasNativeDirectTcp() && next !== "public") return;
    setRelayProfile(next);
    saveRelayProfile(next);
  };

  /** Lưu bí danh thiết bị mới và cập nhật state theo giá trị đã chuẩn hóa. */
  const handleUpdateDeviceAlias = (next: string) => {
    const saved = saveDeviceAlias(next);
    setDeviceAlias(saved);
  };

  /**
   * Làm mới lịch sử từ localStorage và tải lại trạng thái bridge.
   * Được truyền xuống Send/Receive/History/AppDocsHub qua prop onHistoryUpdated/onRefreshHistory.
   */
  const handleRefreshHistory = useCallback(() => {
    setHistory(loadTransferHistory());
    void loadBridge();
  }, [loadBridge]);

  /** Dùng lại codephrase cho tab Gửi: set prefill rồi chuyển tab. */
  const handleUseCodeForSend = (code: string) => {
    setPrefillSendCode(code);
    setActiveNav("send");
  };

  /** Gửi nhanh tới một peer preset: chọn peer đích rồi chuyển sang tab Gửi. */
  const handleQuickSendToPeer = (peer: PeerPreset) => {
    setTargetPeerForSend(peer);
    setActiveNav("send");
  };

  /** Dùng lại codephrase cho tab Nhận: set prefill rồi chuyển tab. */
  const handleUseCodeForReceive = (code: string) => {
    setPrefillReceiveCode(code);
    setActiveNav("receive");
  };

  // Chỉ hiển thị cột ProtocolInspector cạnh workspace khi đang ở tab Gửi hoặc Nhận.
  const showInspectorSplit = activeNav === "send" || activeNav === "receive";

  // ==========================================================================
  // RENDER: AppShell -> nội dung theo activeNav -> OfflineIndicator
  // ==========================================================================
  return (
    <AppShell
      activeNav={activeNav}
      onSelectNav={setActiveNav}
      theme={theme}
      onToggleTheme={handleToggleTheme}
      locale={locale}
      onToggleLocale={handleToggleLocale}
      bridgeHealthy={bridgeHealthy}
      relayProfile={relayProfile}
      deviceAlias={deviceAlias}
      topBarAction={<PWAInstallButton compact locale={locale} />}
    >
      {/* ===== NHÁNH 1: TAB GỬI / NHẬN — workspace + ProtocolInspector ===== */}
      {showInspectorSplit ? (
        <div
          id="cf-workspace"
          className="grid scroll-mt-28 grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start"
        >
          {/* Cột trái: màn hình nghiệp vụ Gửi hoặc Nhận, nhận bridgeConfig + prefill props */}
          <div>
            {activeNav === "send" ? (
              <SendView
                locale={locale}
                bridgeConfig={bridgeConfig}
                deviceAlias={deviceAlias}
                relayProfile={relayProfile}
                onChangeRelayProfile={handleChangeRelayProfile}
                prefillCode={prefillSendCode}
                onClearPrefill={() => setPrefillSendCode(undefined)}
                onHistoryUpdated={handleRefreshHistory}
                selectedPeer={targetPeerForSend}
                onClearSelectedPeer={() => setTargetPeerForSend(undefined)}
              />
            ) : (
              <ReceiveView
                locale={locale}
                bridgeConfig={bridgeConfig}
                deviceAlias={deviceAlias}
                relayProfile={relayProfile}
                onChangeRelayProfile={handleChangeRelayProfile}
                prefillCode={prefillReceiveCode}
                prefillMode={prefillReceiveMode}
                onClearPrefill={() => {
                  // Xoá cả code lẫn mode prefill sau khi đã tiêu thụ.
                  setPrefillReceiveCode(undefined);
                  setPrefillReceiveMode(undefined);
                }}
                onHistoryUpdated={handleRefreshHistory}
              />
            )}
          </div>

          {/* Desktop sticky inspector; Mobile collapsible drawer */}
          {/* Cột phải: ProtocolInspector. Desktop: dính (sticky) cạnh workspace.
              Mobile (< xl): nút bấm mở/đóng drawer chứa inspector. */}
          <div className="xl:sticky xl:top-28">
            <div className="xl:hidden">
              {/* Nút bật/tắt drawer inspector trên mobile */}
              <button
                type="button"
                aria-expanded={mobileInspectorOpen}
                onClick={() => setMobileInspectorOpen((prev) => !prev)}
                className="flex min-h-[44px] w-full items-center justify-between rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] px-4 py-2.5 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-muted)]"
              >
                <span className="inline-flex items-center gap-2">
                  <Activity className="h-4 w-4 text-[var(--cf-primary)]" aria-hidden="true" />
                  <span>{t.nav.mobileInspectorToggle}</span>
                </span>
                {mobileInspectorOpen ? (
                  <ChevronUp className="h-4 w-4 shrink-0" aria-hidden="true" />
                ) : (
                  <ChevronDown className="h-4 w-4 shrink-0" aria-hidden="true" />
                )}
              </button>
              {mobileInspectorOpen && (
                <div className="mt-3">
                  <ProtocolInspector locale={locale} />
                </div>
              )}
            </div>

            {/* Bản desktop: luôn hiển thị inspector ở cột phải */}
            <div className="hidden xl:block">
              <ProtocolInspector locale={locale} />
            </div>
          </div>
        </div>
      ) : activeNav === "relays" ? (
        /* ===== NHÁNH 2: TAB RELAY — cấu hình/trạng thái Relay & Bridge origin ===== */
        <RelaysView
          locale={locale}
          bridgeConfig={bridgeConfig}
          relayStatus={bridgeStatus}
          relayProfile={relayProfile}
          onChangeRelayProfile={handleChangeRelayProfile}
          onRefreshStatus={() => void loadBridge()}
          onBridgeOriginChanged={handleBridgeOriginChanged}
        />
      ) : activeNav === "history" ? (
        /* ===== NHÁNH 3: TAB LỊCH SỬ & NHÓM — lịch sử truyền, bí danh, peer, mã nhóm ===== */
        <HistoryGroupView
          locale={locale}
          deviceAlias={deviceAlias}
          onUpdateDeviceAlias={handleUpdateDeviceAlias}
          history={history}
          onRefreshHistory={handleRefreshHistory}
          onUseCodeForSend={handleUseCodeForSend}
          onUseCodeForReceive={handleUseCodeForReceive}
          onQuickSendToPeer={handleQuickSendToPeer}
        />
      ) : (
        /* ===== NHÁNH 4: TAB TÀI LIỆU / HƯỚNG DẪN (mặc định còn lại) ===== */
        <AppDocsHubView
          locale={locale}
          history={history}
          deviceAlias={deviceAlias}
          onHistoryUpdated={handleRefreshHistory}
        />
      )}

      {/* Chỉ báo mất kết nối mạng, đặt cuối AppShell để nổi toàn cục */}
      <OfflineIndicator locale={locale} />
    </AppShell>
  );
};

export default App;
