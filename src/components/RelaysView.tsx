// ============================================================================
// RelaysView.tsx — Màn hình "Relay & Giám sát mạng".
// Chức năng chính:
//   1) Hiển thị & cấu hình Bridge Server origin (cho web/PWA/desktop/APK cũ).
//   2) Chuyển profile relay: Public relays <-> Local Dual-Relay Lab.
//   3) Đo RTT thực tế (ping song song) tới mọi node, xếp hạng theo độ trễ và lưu cache.
//   4) Hiển thị bộ đếm trực tiếp của local dual-relay và giải thích allowlist relay tự host.
// Lưu ý: trên Android có native direct TCP thì ẩn cấu hình origin / allowlist và khóa profile local.
// ============================================================================
import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Globe,
  Link2,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  XCircle,
} from "lucide-react";
import type { BridgePublicConfig, RelayClusterStatus } from "../lib/bridge-client";
import {
  isLocalLabProfile,
  pingRelayNode,
  rankRelaysByLatency,
  saveRelayLatencies,
  type RelayNodeEntry,
  type RelayProfileMode,
} from "../lib/relay-manager";
import {
  clearBridgeOrigin,
  configuredBridgeOrigin,
  loadSavedBridgeOrigin,
  needsBridgeOrigin,
  normalizeBridgeOrigin,
  resolveBridgeOrigin,
  saveBridgeOrigin,
} from "../lib/bridge-origin";
import { formatBytes } from "../lib/format";
import type { Locale, Translations } from "../lib/i18n";
import { getTranslations } from "../lib/i18n";
import { hasNativeDirectTcp } from "../protocol/croc/native-tcp";

// Props của RelaysView.
export interface RelaysViewProps {
  /** Cấu hình công khai của bridge (chứa danh sách relayAddresses) hoặc null nếu chưa tải. */
  bridgeConfig: BridgePublicConfig | null;
  /** Thống kê cluster relay (bộ đếm alpha/beta) hoặc null nếu không có. */
  relayStatus: RelayClusterStatus | null;
  /** Profile relay đang chọn. */
  relayProfile: RelayProfileMode;
  /** Callback đổi profile relay. */
  onChangeRelayProfile: (mode: RelayProfileMode) => void;
  /** Yêu cầu cha làm mới trạng thái cluster sau khi đo RTT. */
  onRefreshStatus: () => void;
  /** Thông báo cho cha khi origin bridge được lưu hoặc xóa. */
  onBridgeOriginChanged?: () => void;
  /** Ngôn ngữ giao diện, mặc định tiếng Việt. */
  locale?: Locale;
}

// ============================================================================
// Hàm dựng danh sách node relay ban đầu từ cấu hình bridge và bản dịch:
//   - Trên nền tảng không có native direct TCP: thêm trước 2 node local alpha/beta
//     (trỏ 127.0.0.1:3000, kênh ws-dual tương ứng).
//   - Sau đó thêm từng relay công khai trong bridgeConfig.relayAddresses,
//     tách host/cổng tại dấu ":" cuối cùng (mặc định cổng 9009 nếu không có).
// Tất cả node khởi tạo ở trạng thái "idle" với rttMs = null.
// ============================================================================
function buildInitialNodes(
  bridgeConfig: BridgePublicConfig | null,
  t: Translations,
): RelayNodeEntry[] {
  // Bước 1: Khởi tạo danh sách node local (rỗng nếu có native direct TCP).
  const nodes: RelayNodeEntry[] = hasNativeDirectTcp()
    ? []
    : [
        {
          id: "local-alpha",
          name: t.relays.localAlphaName,
          host: "127.0.0.1",
          port: "3000/ws-dual?channel=alpha",
          address: "local://relay-alpha",
          kind: "local-alpha",
          rttMs: null,
          status: "idle",
        },
        {
          id: "local-beta",
          name: t.relays.localBetaName,
          host: "127.0.0.1",
          port: "3000/ws-dual?channel=beta",
          address: "local://relay-beta",
          kind: "local-beta",
          rttMs: null,
          status: "idle",
        },
      ];

  // Bước 2: Duyệt các địa chỉ relay công khai và tách host/port.
  const pub = bridgeConfig?.relayAddresses ?? [];
  pub.forEach((addr, idx) => {
    const lastColon = addr.lastIndexOf(":");
    const host = lastColon > 0 ? addr.slice(0, lastColon) : addr;
    const port = lastColon > 0 ? addr.slice(lastColon + 1) : "9009";
    // Node công khai đầu tiên mang tên "primary", các node sau đánh số thứ tự.
    nodes.push({
      id: `public-${idx}`,
      name: idx === 0 ? t.relays.publicPrimaryName : `${t.relays.publicNodePrefix}${idx + 1}`,
      host,
      port,
      address: addr,
      kind: "public",
      publicIndex: idx,
      rttMs: null,
      status: "idle",
    });
  });

  // Bước 3: Trả về danh sách node hoàn chỉnh.
  return nodes;
}

/**
 * Relay & Network Monitoring View.
 * Displays latency telemetry, allows switching between Public relays and Local Dual-Relay Lab,
 * measures real-time RTT pings across all allowlisted endpoints, and explains server allowlist configuration.
 */
export function RelaysView({
  bridgeConfig,
  relayStatus,
  relayProfile,
  onChangeRelayProfile,
  onRefreshStatus,
  onBridgeOriginChanged,
  locale = "vi",
}: RelaysViewProps) {
  const t = getTranslations(locale);
  // Có native direct TCP (Android) hay không — quyết định nhiều nhánh UI.
  const androidDirectTcp = hasNativeDirectTcp();

  // ==========================================================================
  // PHẦN 1: State của component
  // ==========================================================================
  // Danh sách node relay kèm kết quả đo RTT gần nhất (khởi tạo từ bridgeConfig).
  const [nodes, setNodes] = useState<RelayNodeEntry[]>(() =>
    buildInitialNodes(bridgeConfig, t),
  );
  // Cờ báo đang đo RTT tất cả node (khóa nút đo, xoay icon refresh).
  const [probing, setProbing] = useState(false);

  // --- State cấu hình Bridge Server origin ---
  // savedOrigin: origin người dùng đã lưu (localStorage) hoặc null.
  // originInput: nội dung ô nhập (ưu tiên savedOrigin, rồi origin cấu hình sẵn).
  // originTest: trạng thái kiểm tra /healthz (idle/testing/ok/fail/invalid + chi tiết).
  const [savedOrigin, setSavedOrigin] = useState<string | null>(() => loadSavedBridgeOrigin());
  const [originInput, setOriginInput] = useState<string>(
    () => loadSavedBridgeOrigin() ?? configuredBridgeOrigin() ?? "",
  );
  const [originTest, setOriginTest] = useState<{
    state: "idle" | "testing" | "ok" | "fail" | "invalid";
    detail?: string;
  }>({ state: "idle" });

  // Các giá trị dẫn xuất về origin:
  // missingOrigin: chưa lưu origin nhưng môi trường bắt buộc phải có.
  // activeOrigin: origin đang có hiệu lực (đã lưu hoặc phân giải tự động).
  // hasConfiguredOrigin: có origin đến từ cấu hình/người dùng (khác same-origin mặc định).
  const missingOrigin = !savedOrigin && needsBridgeOrigin();
  const activeOrigin = savedOrigin ?? resolveBridgeOrigin();
  const hasConfiguredOrigin = Boolean(savedOrigin ?? configuredBridgeOrigin());

  // ==========================================================================
  // PHẦN 2: Các handler xử lý sự kiện
  // ==========================================================================

  // Lưu origin bridge: chuẩn hóa & ghi storage; nếu không hợp lệ thì báo "invalid".
  const handleSaveOrigin = (e: React.FormEvent) => {
    e.preventDefault();
    const stored = saveBridgeOrigin(originInput);
    if (!stored) {
      setOriginTest({ state: "invalid" });
      return;
    }
    // Thành công: đồng bộ state, reset trạng thái test và báo cha tải lại cấu hình.
    setSavedOrigin(stored);
    setOriginInput(stored);
    setOriginTest({ state: "idle" });
    onBridgeOriginChanged?.();
  };

  // Xóa origin đã lưu: đưa về origin cấu hình sẵn (nếu có) và báo cha.
  const handleClearOrigin = () => {
    clearBridgeOrigin();
    setSavedOrigin(null);
    setOriginInput(configuredBridgeOrigin() ?? "");
    setOriginTest({ state: "idle" });
    onBridgeOriginChanged?.();
  };

  // Kiểm tra kết nối tới origin bằng GET /healthz (hủy sau 5 giây bằng AbortController).
  const handleTestOrigin = async () => {
    // Bước 1: Xác định target — chuẩn hóa ô nhập nếu có, không thì dùng activeOrigin.
    const target = originInput.trim() ? normalizeBridgeOrigin(originInput) : activeOrigin;
    if (!target) {
      setOriginTest({ state: "invalid" });
      return;
    }
    // Bước 2: Chuyển trạng thái sang "testing" và tạo timeout hủy request.
    setOriginTest({ state: "testing" });
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    try {
      // Bước 3: Gọi /healthz, coi là OK khi HTTP ok và nội dung đúng là "ok".
      const res = await fetch(`${target}/healthz`, { cache: "no-store", signal: controller.signal });
      const ok = res.ok && (await res.text()).trim() === "ok";
      setOriginTest(ok ? { state: "ok", detail: target } : { state: "fail", detail: `HTTP ${res.status}` });
    } catch (err) {
      // Bước 4: Lỗi mạng/timeout -> báo "fail" kèm thông điệp lỗi.
      setOriginTest({ state: "fail", detail: err instanceof Error ? err.message : String(err) });
    } finally {
      window.clearTimeout(timer);
    }
  };

  // ==========================================================================
  // PHẦN 3: Effects
  // ==========================================================================

  // Effect: dựng lại danh sách node khi bridgeConfig hoặc locale đổi,
  // giữ lại rttMs/status/error cũ của các node trùng id để không mất kết quả đo.
  useEffect(() => {
    const trans = getTranslations(locale);
    setNodes((prev) => {
      const prevMap = new Map(prev.map((n) => [n.id, n]));
      return buildInitialNodes(bridgeConfig, trans).map((fresh) => {
        const old = prevMap.get(fresh.id);
        return old ? { ...fresh, rttMs: old.rttMs, status: old.status, error: old.error } : fresh;
      });
    });
  }, [bridgeConfig, locale]);

  // ==========================================================================
  // PHẦN 4: Đo RTT tất cả node (useCallback vì phụ thuộc bridgeConfig/locale/refresh)
  // ==========================================================================
  const handleProbeAll = useCallback(async () => {
    const trans = getTranslations(locale);

    // Bước 1: Bật cờ probing, đặt mọi node sang trạng thái "probing" và xóa lỗi cũ.
    setProbing(true);
    setNodes((prev) => prev.map((n) => ({ ...n, status: "probing", error: undefined })));

    // Bước 2: Ping song song mọi node; lỗi của node nào chỉ ảnh hưởng node đó.
    const current = buildInitialNodes(bridgeConfig, trans);
    const probed = await Promise.all(
      current.map(async (node): Promise<RelayNodeEntry> => {
        try {
          const res = await pingRelayNode(node);
          return {
            ...node,
            rttMs: res.rttMs,
            status: res.ok ? "online" : "offline",
            error: res.error,
          };
        } catch (err) {
          return {
            ...node,
            rttMs: null,
            status: "offline",
            error: err instanceof Error ? err.message : trans.relays.pingError,
          };
        }
      }),
    );

    // Bước 3: Gom RTT vào bảng tra cứu theo nhiều khóa (address, host, id, publicIndex)
    // để tầng relay-manager có thể tìm lại độ trễ theo bất kỳ cách định danh nào.
    const latenciesRecord: Record<string, number | null> = {};
    for (const p of probed) {
      if (p.rttMs !== null) {
        latenciesRecord[p.address] = p.rttMs;
        latenciesRecord[p.host] = p.rttMs;
        latenciesRecord[p.id] = p.rttMs;
        if (typeof p.publicIndex === "number") {
          latenciesRecord[String(p.publicIndex)] = p.rttMs;
        }
      }
    }
    // Bước 4: Lưu cache độ trễ, sắp xếp node theo RTT tăng dần và tắt cờ probing.
    saveRelayLatencies(latenciesRecord);

    setNodes(rankRelaysByLatency(probed));
    onRefreshStatus();
    setProbing(false);
  }, [bridgeConfig, onRefreshStatus, locale]);

  // Cờ cho biết profile hiện tại là local lab (dùng để tô trạng thái nút chọn).
  const localProfileActive = isLocalLabProfile(relayProfile);

  // ==========================================================================
  // PHẦN 5: Render giao diện
  // ==========================================================================
  return (
    <div className="space-y-6">
      {/* ====================================================================
          KHU VỰC 1: Tiêu đề trang + nút "Đo RTT" (kích hoạt handleProbeAll)
          ==================================================================== */}
      {/* Top Header */}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-[var(--cf-text)]">
            {t.relays.title}
          </h1>
          <p className="mt-1 text-sm text-[var(--cf-text-muted)]">
            {t.relays.subtitle}
          </p>
        </div>
        <button
          type="button"
          disabled={probing}
          onClick={() => void handleProbeAll()}
          className="inline-flex min-h-[40px] items-center gap-2 rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] disabled:opacity-60 transition-colors"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${probing ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>{probing ? t.relays.measuring : t.relays.measureRttBtn}</span>
        </button>
      </div>

      {/* ====================================================================
          KHU VỰC 2: Banner thông báo Android dùng native direct TCP
          (khi đó không cần bridge origin / allowlist relay)
          ==================================================================== */}
      {androidDirectTcp && (
        <section className="rounded-2xl border border-[var(--cf-success)]/35 bg-[var(--cf-success-soft)] p-4 text-xs leading-relaxed text-[var(--cf-success)]">
          {t.relays.androidDirectBanner}
        </section>
      )}

      {/* ====================================================================
          KHU VỰC 3: Cấu hình Bridge Server origin (chỉ hiện khi không phải Android direct TCP)
          Gồm: trạng thái origin hiện tại, form nhập origin, nút Kiểm tra / Lưu / Xóa
          và các dòng phản hồi kết quả test (/healthz).
          ==================================================================== */}
      {/* Bridge Server origin is retained for web, PWA, desktop and older APKs. */}
      {!androidDirectTcp && (
        <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5">
          <div className="flex items-center gap-2">
            <Link2 className="h-4 w-4 text-[var(--cf-text-muted)]" aria-hidden="true" />
            <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
              {t.relays.bridgeOriginTitle}
            </h2>
          </div>
          {/* Dòng mô tả trạng thái origin: cảnh báo nếu thiếu, ngược lại hiện origin hiệu lực */}
          {missingOrigin ? (
            <p
              role="alert"
              className="mt-2 rounded-xl border border-[var(--cf-warning)]/35 bg-[var(--cf-warning-soft)] px-3 py-2 text-xs font-medium text-[var(--cf-warning)]"
            >
              {t.relays.bridgeOriginNativeNotice}
            </p>
          ) : (
            <p className="mt-1.5 text-xs text-[var(--cf-text-muted)]">
              {hasConfiguredOrigin ? t.relays.bridgeOriginActive : t.relays.bridgeOriginSameOrigin}
              {activeOrigin && (
                <>
                  {": "}
                  <span className="font-mono text-[var(--cf-text)]">{activeOrigin}</span>
                </>
              )}
            </p>
          )}
          <p className="mt-1 text-xs text-[var(--cf-text-muted)]">{t.relays.bridgeOriginDesc}</p>

          {/* Form cấu hình origin: ô nhập + nút Test / Lưu / Xóa (Xóa chỉ hiện khi đã lưu) */}
          <form onSubmit={handleSaveOrigin} className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="flex-1">
              <label htmlFor="bridge-origin" className="block text-xs font-semibold text-[var(--cf-text)]">
                {t.relays.bridgeOriginLabel}
              </label>
              <input
                id="bridge-origin"
                type="text"
                inputMode="url"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                value={originInput}
                onChange={(e) => {
                  // Khi người dùng sửa input, xóa kết quả test cũ (trừ lúc đang test).
                  setOriginInput(e.target.value);
                  if (originTest.state !== "testing") setOriginTest({ state: "idle" });
                }}
                placeholder="http://192.168.1.10:3000"
                className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 font-mono text-xs text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={originTest.state === "testing"}
                onClick={() => void handleTestOrigin()}
                className="inline-flex min-h-[40px] items-center justify-center rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] disabled:opacity-60 transition-colors"
              >
                {originTest.state === "testing" ? t.relays.bridgeOriginTesting : t.relays.bridgeOriginTestBtn}
              </button>
              <button
                type="submit"
                className="inline-flex min-h-[40px] items-center justify-center rounded-xl bg-[var(--cf-primary)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] transition-colors"
              >
                {t.relays.bridgeOriginSaveBtn}
              </button>
              {savedOrigin && (
                <button
                  type="button"
                  onClick={handleClearOrigin}
                  className="inline-flex min-h-[40px] items-center justify-center rounded-xl border border-[var(--cf-border)] px-3 py-2 text-xs font-semibold text-[var(--cf-text-muted)] hover:bg-[var(--cf-danger-soft)] hover:text-[var(--cf-danger)] transition-colors"
                >
                  {t.relays.bridgeOriginClearBtn}
                </button>
              )}
            </div>
          </form>
          {/* Phản hồi validate / kết quả test origin */}
          {originTest.state === "invalid" && (
            <p role="alert" className="mt-2 text-xs font-semibold text-[var(--cf-danger)]">
              {t.relays.bridgeOriginInvalid}
            </p>
          )}
          {originTest.state === "ok" && (
            <p className="mt-2 flex flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--cf-success)]">
              <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t.relays.bridgeOriginTestOk}</span>
              {originTest.detail && <span className="font-mono font-normal">({originTest.detail})</span>}
            </p>
          )}
          {originTest.state === "fail" && (
            <p role="alert" className="mt-2 flex flex-wrap items-center gap-1.5 text-xs font-semibold text-[var(--cf-danger)]">
              <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{t.relays.bridgeOriginTestFail}</span>
              {originTest.detail && <span className="font-mono font-normal">({originTest.detail})</span>}
            </p>
          )}
        </section>
      )}

      {/* ====================================================================
          KHU VỰC 4: Bộ chọn profile relay (2 thẻ: Public relays / Local Dual-Relay Lab)
          Thẻ local bị vô hiệu hóa khi đang dùng native direct TCP trên Android.
          ==================================================================== */}
      {/* Active Relay Profile Selector */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        {/* Thẻ chọn Public relays */}
        <button
          type="button"
          aria-pressed={relayProfile === "public"}
          onClick={() => onChangeRelayProfile("public")}
          className={`flex min-h-[44px] items-start gap-3.5 rounded-2xl border p-4 text-left transition-colors ${
            relayProfile === "public"
              ? "border-[var(--cf-primary)] bg-[var(--cf-info-soft)] ring-1 ring-[var(--cf-primary)]"
              : "border-[var(--cf-border)] bg-[var(--cf-surface)] hover:bg-[var(--cf-surface-muted)]"
          }`}
        >
          <div
            className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors ${
              relayProfile === "public"
                ? "bg-[var(--cf-primary)] text-[var(--cf-on-primary)]"
                : "bg-[var(--cf-surface-muted)] text-[var(--cf-text-muted)]"
            }`}
          >
            <Globe className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <div className="text-sm font-semibold text-[var(--cf-text)]">
              {t.relays.profilePublic}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
              {t.relays.profilePublicDesc}
            </p>
          </div>
        </button>

        {/* Thẻ chọn Local Dual-Relay Lab */}
        <button
          type="button"
          aria-pressed={localProfileActive}
          onClick={() => onChangeRelayProfile("local-lab")}
          disabled={androidDirectTcp}
          className={`flex min-h-[44px] items-start gap-3.5 rounded-2xl border p-4 text-left transition-colors ${
            localProfileActive
              ? "border-[var(--cf-primary)] bg-[var(--cf-info-soft)] ring-1 ring-[var(--cf-primary)]"
              : "border-[var(--cf-border)] bg-[var(--cf-surface)] hover:bg-[var(--cf-surface-muted)]"
          } ${androidDirectTcp ? "cursor-not-allowed opacity-50" : ""}`}
        >
          <div
            className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl transition-colors ${
              localProfileActive
                ? "bg-[var(--cf-primary)] text-[var(--cf-on-primary)]"
                : "bg-[var(--cf-surface-muted)] text-[var(--cf-text-muted)]"
            }`}
          >
            <Server className="h-4 w-4" aria-hidden="true" />
          </div>
          <div>
            <div className="text-sm font-semibold text-[var(--cf-text)]">
              {t.relays.profileLocalLab}
            </div>
            <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
              {androidDirectTcp ? t.relays.androidLocalLabDisabled : t.relays.profileLocalLabDesc}
            </p>
          </div>
        </button>
      </div>

      {/* ====================================================================
          KHU VỰC 5: Bộ đếm trực tiếp của local dual-relay (alpha & beta)
          Chỉ render khi relayStatus khác null; mỗi thẻ hiển thị bytes/chunks/rooms.
          ==================================================================== */}
      {/* Live Local Dual-Relay Counters */}
      {relayStatus && (
        <section className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {/* Thẻ Alpha */}
          <div className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-[var(--cf-success)]">
                {t.relays.alphaCardTitle}
              </span>
              <Radio className="h-4 w-4 shrink-0 text-[var(--cf-success)]" aria-hidden="true" />
            </div>
            <div className="mt-3 flex flex-wrap items-baseline gap-5 font-mono tabular-nums">
              <div>
                <div className="text-xl font-bold tabular-nums text-[var(--cf-text)]">
                  {formatBytes(relayStatus.localDualRelay.alpha.bytesRelayed)}
                </div>
                <div className="font-sans text-xs text-[var(--cf-text-muted)]">{t.relays.bytesRelayed}</div>
              </div>
              <div>
                <div className="text-xl font-bold tabular-nums text-[var(--cf-text)]">
                  {relayStatus.localDualRelay.alpha.chunksRelayed}
                </div>
                <div className="font-sans text-xs text-[var(--cf-text-muted)]">{t.relays.chunks}</div>
              </div>
              <div>
                <div className="text-xl font-bold tabular-nums text-[var(--cf-text)]">
                  {relayStatus.localDualRelay.alpha.activeRooms}
                </div>
                <div className="font-sans text-xs text-[var(--cf-text-muted)]">
                  {t.relays.activeRooms}
                </div>
              </div>
            </div>
          </div>

          {/* Thẻ Beta */}
          <div className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold uppercase tracking-wider text-[var(--cf-info)]">
                {t.relays.betaCardTitle}
              </span>
              <Activity className="h-4 w-4 shrink-0 text-[var(--cf-info)]" aria-hidden="true" />
            </div>
            <div className="mt-3 flex flex-wrap items-baseline gap-5 font-mono tabular-nums">
              <div>
                <div className="text-xl font-bold tabular-nums text-[var(--cf-text)]">
                  {formatBytes(relayStatus.localDualRelay.beta.bytesRelayed)}
                </div>
                <div className="font-sans text-xs text-[var(--cf-text-muted)]">{t.relays.bytesRelayed}</div>
              </div>
              <div>
                <div className="text-xl font-bold tabular-nums text-[var(--cf-text)]">
                  {relayStatus.localDualRelay.beta.chunksRelayed}
                </div>
                <div className="font-sans text-xs text-[var(--cf-text-muted)]">{t.relays.chunks}</div>
              </div>
              <div>
                <div className="text-xl font-bold tabular-nums text-[var(--cf-text)]">
                  {relayStatus.localDualRelay.beta.activeRooms}
                </div>
                <div className="font-sans text-xs text-[var(--cf-text-muted)]">
                  {t.relays.activeRooms}
                </div>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* ====================================================================
          KHU VỰC 6: Bảng node relay đã xếp hạng theo RTT
          Cột: tên node (+ lỗi nếu có), địa chỉ, độ trễ (màu theo ngưỡng),
          trạng thái online/offline/probing/idle, hành động (nhãn mặc định).
          ==================================================================== */}
      {/* Ranked Relay Table */}
      <section className="overflow-hidden rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)]">
        <div className="border-b border-[var(--cf-border)] px-5 py-3.5">
          <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
            {t.relays.rankTitle}
          </h2>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--cf-border)] bg-[var(--cf-surface-muted)] text-[var(--cf-text-muted)]">
                <th className="px-5 py-3 font-semibold">{t.relays.colNode}</th>
                <th className="hidden px-5 py-3 font-semibold sm:table-cell">
                  {t.relays.colAddress}
                </th>
                <th className="px-5 py-3 font-semibold whitespace-nowrap">{t.relays.colLatency}</th>
                <th className="px-5 py-3 font-semibold whitespace-nowrap">{t.common.status}</th>
                <th className="px-5 py-3 text-right font-semibold">{t.common.actions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--cf-border)]">
              {nodes.map((node) => (
                <tr key={node.id} className="hover:bg-[var(--cf-surface-muted)] transition-colors">
                  <td className="px-5 py-3.5 font-medium text-[var(--cf-text)]">
                    <div className="font-semibold">{node.name}</div>
                    <div className="font-mono text-xs text-[var(--cf-text-muted)] sm:hidden">
                      {node.address}
                    </div>
                    {node.error && (
                      <div className="mt-0.5 text-xs text-[var(--cf-warning)]">
                        {node.error}
                      </div>
                    )}
                  </td>
                  <td className="hidden px-5 py-3.5 font-mono text-[var(--cf-text-muted)] sm:table-cell">
                    {node.address}
                  </td>
                  {/* Cột độ trễ: đang đo / giá trị RTT tô màu theo ngưỡng (<60 tốt, <150 cảnh báo) / chưa có */}
                  <td className="px-5 py-3.5 font-mono font-bold tabular-nums whitespace-nowrap text-[var(--cf-text)]">
                    {node.status === "probing" ? (
                      <span className="text-[var(--cf-text-muted)]">{t.relays.measuring}</span>
                    ) : node.rttMs !== null ? (
                      <span
                        className={
                          node.rttMs < 60
                            ? "text-[var(--cf-success)]"
                            : node.rttMs < 150
                              ? "text-[var(--cf-warning)]"
                              : "text-[var(--cf-danger)]"
                        }
                      >
                        {node.rttMs} {t.relays.latencyMs}
                      </span>
                    ) : (
                      "—"
                    )}
                  </td>
                  {/* Cột trạng thái: online / offline / đang đo / chờ */}
                  <td className="px-5 py-3.5 whitespace-nowrap">
                    {node.status === "online" ? (
                      <span className="inline-flex items-center gap-1 font-semibold text-[var(--cf-success)]">
                        <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                        {t.common.online}
                      </span>
                    ) : node.status === "offline" ? (
                      <span className="inline-flex items-center gap-1 font-semibold text-[var(--cf-danger)]">
                        <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
                        {t.common.offline}
                      </span>
                    ) : node.status === "probing" ? (
                      <span className="text-[var(--cf-text-muted)]">{t.relays.measuring}</span>
                    ) : (
                      <span className="text-[var(--cf-text-muted)]">{t.common.idle}</span>
                    )}
                  </td>
                  <td className="px-5 py-3.5 text-right whitespace-nowrap">
                    <span className="inline-flex items-center rounded-md bg-[var(--cf-surface-muted)] px-2 py-0.5 font-mono text-xs text-[var(--cf-text-muted)]">
                      {t.relays.defaultTag}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* ====================================================================
          KHU VỰC 7: Giải thích allowlist relay tự host (chỉ đọc, ẩn trên Android direct TCP)
          Gồm mô tả, ví dụ dòng lệnh biến môi trường và chip các relay đang cấu hình.
          ==================================================================== */}
      {/* Read-only Self-Hosted Relay Allowlist Explanation */}
      {!androidDirectTcp && (
        <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5 sm:p-6">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--cf-surface-muted)] text-[var(--cf-primary)]">
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
                {t.relays.selfHostedTitle}
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                {t.relays.selfHostedDesc}
              </p>

              <div className="mt-3 overflow-x-auto rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3.5 py-2.5">
                <div className="flex items-center gap-2 font-mono text-xs text-[var(--cf-text)]">
                  <Terminal className="h-3.5 w-3.5 shrink-0 text-[var(--cf-text-muted)]" aria-hidden="true" />
                  <code className="whitespace-nowrap">
                    CROC_RELAY_HOSTS=relay1.example.com,relay2.example.com CROC_ALLOWED_PORTS=9009,9010 CROC_RELAY_PASSWORD=pass123 npm run dev
                  </code>
                </div>
              </div>

              {/* Danh sách chip các địa chỉ relay công khai đang được bridge cấu hình */}
              {bridgeConfig && bridgeConfig.relayAddresses.length > 0 && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  {bridgeConfig.relayAddresses.map((addr) => (
                    <span
                      key={addr}
                      className="rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-2 py-1 font-mono text-xs text-[var(--cf-text-muted)]"
                    >
                      {addr}
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>
      )}
    </div>
  );
}
