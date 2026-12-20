// ============================================================================
// HistoryGroupView.tsx — Màn hình "Lịch sử, Danh tính thiết bị & Nhóm tháng".
// Gồm 4 khối chức năng lớn:
//   1) Bí danh thiết bị (Device Alias) — lưu cục bộ qua callback cha.
//   2) Cụm mật khẩu nhóm xoay vòng theo tháng (HKDF-SHA-256 phía group-passphrase).
//   3) Danh bạ thiết bị thường gặp (Peer Presets) — thêm/sửa/xóa/tìm/quick-send.
//   4) Bảng lịch sử truyền tệp có tìm kiếm, lọc hướng và xóa toàn bộ (2 bước xác nhận).
// Toàn bộ dữ liệu bền được đọc/ghi qua các module ../lib; component chỉ giữ UI state.
// ============================================================================
import { useEffect, useMemo, useState } from "react";
import {
  ArrowDownLeft,
  ArrowUpRight,
  CalendarClock,
  Check,
  Edit2,
  Globe,
  History,
  KeyRound,
  Plus,
  Search,
  Send,
  Smartphone,
  Trash2,
  Users,
  X,
  Zap,
} from "lucide-react";
import {
  deriveMonthlyGroupCode,
  formatMonthlyPeriod,
  loadGroupPassphrases,
  saveGroupPassphrases,
  type DerivedGroupCode,
  type GroupPassphraseRecord,
} from "../lib/group-passphrase";
import {
  clearTransferHistory,
  deletePeerPreset,
  loadPeerPresets,
  savePeerPreset,
  touchPeerPreset,
  type PeerPreset,
  type RelayProfileMode,
  type TransferHistoryEntry,
} from "../lib/history-store";
import { formatBytes, formatDateTimeVi } from "../lib/format";
import type { Locale } from "../lib/i18n";
import { getTranslations } from "../lib/i18n";

// Props của HistoryGroupView.
export interface HistoryGroupViewProps {
  /** Bí danh thiết bị hiện tại do App quản lý. */
  deviceAlias: string;
  /** Callback cập nhật bí danh khi người dùng lưu form. */
  onUpdateDeviceAlias: (nextAlias: string) => void;
  /** Danh sách bản ghi lịch sử truyền tệp đã tải sẵn từ cha. */
  history: TransferHistoryEntry[];
  /** Yêu cầu cha đọc lại lịch sử sau khi xóa toàn bộ. */
  onRefreshHistory: () => void;
  /** Điền mã nhóm tháng vào form Gửi. */
  onUseCodeForSend: (code: string) => void;
  /** Điền mã nhóm tháng vào form Nhận. */
  onUseCodeForReceive: (code: string) => void;
  /** Tùy chọn: kích hoạt gửi nhanh tới một peer preset. */
  onQuickSendToPeer?: (peer: PeerPreset) => void;
  /** Ngôn ngữ giao diện, mặc định tiếng Việt. */
  locale?: Locale;
}

/**
 * History, Device Identity & Monthly Group Passphrase View.
 * Provides custom Device Alias management, monthly rotating HKDF-SHA-256 group passphrases,
 * address book of recurring peer presets, and searchable transfer audit logs.
 */
export function HistoryGroupView({
  deviceAlias,
  onUpdateDeviceAlias,
  history,
  onRefreshHistory,
  onUseCodeForSend,
  onUseCodeForReceive,
  onQuickSendToPeer,
  locale = "vi",
}: HistoryGroupViewProps) {
  const t = getTranslations(locale);

  // --- State nhóm 1: Bí danh thiết bị ---
  // Bản nháp input (đồng bộ lại khi prop deviceAlias đổi) và cờ báo "đã lưu" tạm thời.
  const [aliasDraft, setAliasDraft] = useState(deviceAlias);
  const [aliasSaved, setAliasSaved] = useState(false);

  // --- State nhóm 2: Cụm mật khẩu nhóm xoay vòng theo tháng ---
  // groups: danh sách cụm đã lưu (khởi tạo lười từ localStorage).
  // derivedMap: map id -> mã nhóm đã dẫn xuất bất đồng bộ cho kỳ hiện tại.
  // groupName/groupSecret: input form thêm cụm; groupError: lỗi validate.
  const [groups, setGroups] = useState<GroupPassphraseRecord[]>(() => loadGroupPassphrases());
  const [derivedMap, setDerivedMap] = useState<Record<string, DerivedGroupCode>>({});
  const [groupName, setGroupName] = useState("");
  const [groupSecret, setGroupSecret] = useState("");
  const [groupError, setGroupError] = useState<string | null>(null);

  // --- State nhóm 3: Danh bạ peer thường gặp ---
  // peers: danh sách preset; peerSearchQuery: từ khóa lọc danh bạ.
  // Các input form thêm/sửa; editingPeerId khác null khi đang sửa một preset.
  // peerError/peerSuccess: phản hồi trạng thái form.
  const [peers, setPeers] = useState<PeerPreset[]>(() => loadPeerPresets());
  const [peerSearchQuery, setPeerSearchQuery] = useState("");
  const [peerAliasInput, setPeerAliasInput] = useState("");
  const [peerProfileInput, setPeerProfileInput] = useState<"default" | RelayProfileMode>("default");
  const [peerNotesInput, setPeerNotesInput] = useState("");
  const [editingPeerId, setEditingPeerId] = useState<string | null>(null);
  const [peerError, setPeerError] = useState<string | null>(null);
  const [peerSuccess, setPeerSuccess] = useState<string | null>(null);

  // --- State nhóm 4: Lịch sử truyền tệp ---
  // searchQuery: từ khóa tìm theo tên/mã/bí danh; directionFilter: lọc gửi/nhận/tất cả.
  // confirmClear: bật bước xác nhận thứ hai trước khi xóa sạch lịch sử.
  const [searchQuery, setSearchQuery] = useState("");
  const [directionFilter, setDirectionFilter] = useState<"all" | "send" | "receive">("all");
  const [confirmClear, setConfirmClear] = useState(false);

  // Kỳ tháng hiện tại dạng chuỗi (vd "2026-12") dùng làm muối cho HKDF.
  const currentPeriod = formatMonthlyPeriod(new Date());

  // ==========================================================================
  // PHẦN 2: Effects
  // ==========================================================================

  // Effect 1: Đồng bộ lại bản nháp bí danh mỗi khi prop deviceAlias thay đổi từ bên ngoài.
  useEffect(() => {
    setAliasDraft(deviceAlias);
  }, [deviceAlias]);

  // Effect 2: Dẫn xuất lại mã nhóm cho mọi cụm mỗi khi danh sách cụm hoặc kỳ tháng đổi.
  // Dùng cờ `active` để tránh setState sau khi component đã unmount / effect bị thay thế.
  useEffect(() => {
    let active = true;
    const computeAll = async () => {
      const entries: Record<string, DerivedGroupCode> = {};
      // Bước 1: Duyệt tuần tự từng cụm và tính mã cho kỳ hiện tại.
      for (const g of groups) {
        entries[g.id] = await deriveMonthlyGroupCode(g.sharedSecret, currentPeriod);
      }
      // Bước 2: Chỉ cập nhật state nếu effect này vẫn còn hiệu lực.
      if (active) setDerivedMap(entries);
    };
    void computeAll();
    return () => {
      active = false;
    };
  }, [groups, currentPeriod]);

  // ==========================================================================
  // PHẦN 3: Các handler xử lý sự kiện
  // ==========================================================================

  // Lưu bí danh thiết bị: chặn submit mặc định, đẩy lên cha và hiện "đã lưu" ~1.8s.
  const handleSaveAlias = (e: React.FormEvent) => {
    e.preventDefault();
    onUpdateDeviceAlias(aliasDraft);
    setAliasSaved(true);
    setTimeout(() => setAliasSaved(false), 1800);
  };

  // Thêm cụm mật khẩu nhóm mới.
  const handleAddGroup = (e: React.FormEvent) => {
    // Bước 1: Chặn submit và xóa lỗi cũ.
    e.preventDefault();
    setGroupError(null);
    // Bước 2: Chuẩn hóa input; tên không rỗng và bí mật tối thiểu 6 ký tự.
    const name = groupName.trim();
    const seed = groupSecret.trim();
    if (!name || seed.length < 6) {
      setGroupError(t.history.groupValidationError);
      return;
    }
    // Bước 3: Tạo bản ghi mới (id theo thời điểm) và đặt lên đầu danh sách.
    const next: GroupPassphraseRecord[] = [
      {
        id: `grp-${Date.now()}`,
        groupName: name,
        sharedSecret: seed,
        rotationCycle: "monthly",
        createdAt: Date.now(),
      },
      ...groups,
    ];
    // Bước 4: Cập nhật state, ghi bền xuống storage và xóa trắng form.
    setGroups(next);
    saveGroupPassphrases(next);
    setGroupName("");
    setGroupSecret("");
  };

  // Xóa một cụm theo id: lọc danh sách, cập nhật state và ghi bền.
  const handleRemoveGroup = (id: string) => {
    const next = groups.filter((g) => g.id !== id);
    setGroups(next);
    saveGroupPassphrases(next);
  };

  // --- Peer preset actions ---
  // Lưu preset peer (thêm mới hoặc cập nhật nếu đang ở chế độ sửa).
  const handleSavePeer = (e: React.FormEvent) => {
    // Bước 1: Chặn submit, xóa lỗi cũ, kiểm tra bí danh bắt buộc.
    e.preventDefault();
    setPeerError(null);
    const cleanAlias = peerAliasInput.trim();
    if (!cleanAlias) {
      setPeerError(t.history.peerAliasError);
      return;
    }

    // Bước 2: Ghi preset qua history-store; "default" nghĩa là không ưu tiên profile nào.
    const saved = savePeerPreset({
      id: editingPeerId || undefined,
      alias: cleanAlias,
      preferredRelayProfile: peerProfileInput === "default" ? undefined : peerProfileInput,
      notes: peerNotesInput.trim() || undefined,
    });

    // Bước 3: Tải lại danh sách, reset form, thoát chế độ sửa và báo thành công tạm thời.
    setPeers(loadPeerPresets());
    setPeerAliasInput("");
    setPeerProfileInput("default");
    setPeerNotesInput("");
    setEditingPeerId(null);
    setPeerSuccess(
      editingPeerId
        ? `${t.history.peerUpdatedPrefix} "${saved.alias}".`
        : `${t.history.peerSavedPrefix} "${saved.alias}".`,
    );
    setTimeout(() => setPeerSuccess(null), 2500);
  };

  // Đưa một preset vào form để chỉnh sửa: điền sẵn các trường và ghi nhớ id đang sửa.
  const handleStartEditPeer = (peer: PeerPreset) => {
    setEditingPeerId(peer.id);
    setPeerAliasInput(peer.alias);
    setPeerProfileInput(peer.preferredRelayProfile ?? "default");
    setPeerNotesInput(peer.notes ?? "");
    setPeerError(null);
  };

  // Hủy chế độ sửa: xóa id đang sửa và đưa form về mặc định.
  const handleCancelEditPeer = () => {
    setEditingPeerId(null);
    setPeerAliasInput("");
    setPeerProfileInput("default");
    setPeerNotesInput("");
    setPeerError(null);
  };

  // Xóa preset theo id; nếu preset đang được sửa thì hủy luôn chế độ sửa.
  const handleDeletePeer = (id: string) => {
    deletePeerPreset(id);
    setPeers(loadPeerPresets());
    if (editingPeerId === id) {
      handleCancelEditPeer();
    }
  };

  // Gửi nhanh tới peer: cập nhật mốc "lastSeen" (touch), tải lại danh sách rồi báo cha.
  const handleQuickSend = (peer: PeerPreset) => {
    touchPeerPreset(peer.id);
    setPeers(loadPeerPresets());
    if (onQuickSendToPeer) {
      onQuickSendToPeer(peer);
    }
  };

  // ==========================================================================
  // PHẦN 4: Giá trị dẫn xuất (memo hóa) & helper định dạng
  // ==========================================================================

  // Lọc danh bạ peer theo bí danh hoặc ghi chú (không phân biệt hoa/thường).
  const filteredPeers = useMemo(() => {
    const q = peerSearchQuery.trim().toLowerCase();
    if (!q) return peers;
    return peers.filter(
      (p) =>
        p.alias.toLowerCase().includes(q) ||
        (p.notes && p.notes.toLowerCase().includes(q)),
    );
  }, [peers, peerSearchQuery]);

  // Lọc lịch sử theo hướng gửi/nhận và từ khóa (tên tóm tắt, codephrase, bí danh thiết bị).
  const filteredHistory = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return history.filter((item) => {
      if (directionFilter !== "all" && item.direction !== directionFilter) return false;
      if (!q) return true;
      return (
        item.summaryName.toLowerCase().includes(q) ||
        item.codephrase.toLowerCase().includes(q) ||
        item.deviceAlias.toLowerCase().includes(q)
      );
    });
  }, [history, searchQuery, directionFilter]);

  // Định dạng mốc thời gian: tiếng Việt dùng formatDateTimeVi, ngôn ngữ khác dùng locale máy.
  const formatDate = (ts: number) => {
    return locale === "vi" ? formatDateTimeVi(ts) : new Date(ts).toLocaleString();
  };

  // ==========================================================================
  // PHẦN 5: Render giao diện
  // ==========================================================================
  return (
    <div className="space-y-6">
      {/* Khối tiêu đề trang */}
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight text-[var(--cf-text)]">
          {t.history.title}
        </h1>
        <p className="mt-1 text-sm text-[var(--cf-text-muted)]">
          {t.history.subtitle}
        </p>
      </div>

      {/* ====================================================================
          KHU VỰC A: Hàng trên — Thẻ bí danh thiết bị (5 cột) + Thẻ nhóm tháng (7 cột)
          ==================================================================== */}
      {/* Device Alias + Monthly Group Passphrase Row */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* A1. Thẻ bí danh thiết bị: form nhập tên hiển thị và nút lưu */}
        {/* Device Alias Card */}
        <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5 lg:col-span-5">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--cf-surface-muted)] text-[var(--cf-text)]">
              <Smartphone className="h-4 w-4" aria-hidden="true" />
            </div>
            <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
              {t.history.deviceAliasTitle}
            </h2>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--cf-text-muted)]">
            {t.history.deviceAliasHint}
          </p>
          <form onSubmit={handleSaveAlias} className="mt-4 space-y-3">
            <div>
              <label
                htmlFor="device-alias-input"
                className="block text-xs font-semibold text-[var(--cf-text)]"
              >
                {t.history.currentAliasLabel}
              </label>
              <input
                id="device-alias-input"
                type="text"
                maxLength={48}
                value={aliasDraft}
                onChange={(e) => setAliasDraft(e.target.value)}
                className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 text-xs text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
              />
            </div>
            <button
              type="submit"
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] transition-colors"
            >
              {aliasSaved ? (
                <>
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t.common.saved}</span>
                </>
              ) : (
                <span>{t.history.saveAliasBtn}</span>
              )}
            </button>
          </form>
        </section>

        {/* A2. Thẻ cụm mật khẩu nhóm xoay vòng theo tháng:
            hiển thị kỳ hiện tại, form thêm cụm, danh sách cụm kèm mã dẫn xuất + nút dùng/xóa */}
        {/* Monthly Rotating Group Passphrase Card */}
        <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--cf-surface-muted)] text-[var(--cf-text)]">
                <KeyRound className="h-4 w-4" aria-hidden="true" />
              </div>
              <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
                {t.history.groupPassphraseTitle}
              </h2>
            </div>
            <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-[var(--cf-text-muted)]">
              <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
              {currentPeriod}
            </span>
          </div>
          <p className="mt-2 text-xs leading-relaxed text-[var(--cf-text-muted)]">
            {t.history.groupPassphraseDesc}
          </p>

          <form onSubmit={handleAddGroup} className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3 sm:items-end">
            <div>
              <label
                htmlFor="group-name-input"
                className="block text-xs font-semibold text-[var(--cf-text)]"
              >
                {t.history.groupNameLabel}
              </label>
              <input
                id="group-name-input"
                type="text"
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                placeholder={t.history.groupNameLabel}
                className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 text-xs text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
              />
            </div>
            <div>
              <label
                htmlFor="group-secret-input"
                className="block text-xs font-semibold text-[var(--cf-text)]"
              >
                {t.history.groupSecretLabel}
              </label>
              <input
                id="group-secret-input"
                type="password"
                value={groupSecret}
                onChange={(e) => setGroupSecret(e.target.value)}
                placeholder={t.history.groupSecretPlaceholder}
                className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 text-xs text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
              />
            </div>
            <button
              type="submit"
              className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-[var(--cf-primary)] px-4 py-2 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] transition-colors"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>{t.history.newGroupBtn}</span>
            </button>
          </form>
          {/* Thông báo lỗi validate tên/bí mật nhóm (nếu có) */}
          {groupError && (
            <p role="alert" className="mt-2 text-xs font-semibold text-[var(--cf-danger)]">
              {groupError}
            </p>
          )}

          {/* Danh sách cụm đã lưu; mỗi cụm hiển thị mã dẫn xuất cho kỳ hiện tại */}
          {groups.length > 0 ? (
            <ul className="mt-4 divide-y divide-[var(--cf-border)] rounded-xl border border-[var(--cf-border)]">
              {groups.map((g) => {
                const derived = derivedMap[g.id];
                return (
                  <li
                    key={g.id}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                  >
                    <div className="min-w-0">
                      <div className="font-semibold text-[var(--cf-text)]">
                        {g.groupName}
                      </div>
                      <div className="mt-0.5 font-mono font-bold text-[var(--cf-text)]">
                        {derived ? derived.codephrase : t.history.groupDeriving}
                      </div>
                      {derived && (
                        <div className="mt-0.5 font-mono text-xs tabular-nums text-[var(--cf-text-muted)]">
                          {t.history.groupRotatesLabel} {derived.nextRotationDate} · {t.history.groupFingerprintLabel}: {derived.fingerprint}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      {derived && (
                        <>
                          <button
                            type="button"
                            onClick={() => onUseCodeForSend(derived.codephrase)}
                            className="min-h-[38px] rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                          >
                            {t.history.useForSendBtn}
                          </button>
                          <button
                            type="button"
                            onClick={() => onUseCodeForReceive(derived.codephrase)}
                            className="min-h-[38px] rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-1.5 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                          >
                            {t.history.useForReceiveBtn}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => handleRemoveGroup(g.id)}
                        aria-label={`${t.common.delete} ${g.groupName}`}
                        className="flex h-[38px] w-[38px] items-center justify-center rounded-xl border border-[var(--cf-border)] text-[var(--cf-text-muted)] hover:bg-[var(--cf-danger-soft)] hover:text-[var(--cf-danger)] transition-colors"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="mt-4 text-xs text-[var(--cf-text-muted)]">
              {t.history.groupEmpty}
            </p>
          )}
        </section>
      </div>

      {/* ====================================================================
          KHU VỰC B: Quản lý danh bạ peer thường gặp
          Gồm tiêu đề + ô tìm kiếm, form thêm/sửa preset, và danh sách preset đã lọc.
          ==================================================================== */}
      {/* Frequent Peer Presets Management Section */}
      <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--cf-surface-muted)] text-[var(--cf-text)]">
              <Users className="h-4 w-4" aria-hidden="true" />
            </div>
            <div>
              <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
                {t.history.peerPresetsTitle}
              </h2>
              <p className="text-xs text-[var(--cf-text-muted)]">
                {t.history.peerPresetsDesc}
              </p>
            </div>
          </div>

          {peers.length > 0 && (
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cf-text-muted)]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={peerSearchQuery}
                onChange={(e) => setPeerSearchQuery(e.target.value)}
                placeholder={t.history.searchPeersPlaceholder}
                aria-label={t.history.searchPeersAria}
                className="min-h-[38px] w-52 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] pl-9 pr-3 text-xs text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
              />
            </div>
          )}
        </div>

        {/* Biểu mẫu thêm mới hoặc chỉnh sửa preset peer:
            bí danh bắt buộc, profile relay ưu tiên (tùy chọn), ghi chú (tùy chọn) */}
        {/* Add / Edit Peer Form */}
        <form
          onSubmit={handleSavePeer}
          className="mt-4 rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-4"
        >
          <div className="text-xs font-semibold text-[var(--cf-text)]">
            {editingPeerId ? t.history.editPeerTitle : t.history.addPeerTitle}
          </div>

          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-12 sm:items-end">
            <div className="sm:col-span-4">
              <label
                htmlFor="peer-alias-input"
                className="block text-xs font-semibold text-[var(--cf-text)]"
              >
                {t.history.peerAliasLabel}
              </label>
              <input
                id="peer-alias-input"
                type="text"
                maxLength={48}
                value={peerAliasInput}
                onChange={(e) => setPeerAliasInput(e.target.value)}
                placeholder={t.history.peerAliasLabel}
                className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 text-xs text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] transition-colors"
              />
            </div>

            <div className="sm:col-span-3">
              <label
                htmlFor="peer-profile-select"
                className="block text-xs font-semibold text-[var(--cf-text)]"
              >
                {t.history.profileSelectAria}
              </label>
              <select
                id="peer-profile-select"
                value={peerProfileInput}
                onChange={(e) =>
                  setPeerProfileInput(e.target.value as "default" | RelayProfileMode)
                }
                className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-2.5 text-xs text-[var(--cf-text)] focus:border-[var(--cf-primary)] transition-colors"
              >
                <option value="default">{t.history.profileDefaultOption}</option>
                <option value="public">{t.history.profilePublicOption}</option>
                <option value="local-lab">{t.history.profileLocalOption}</option>
              </select>
            </div>

            <div className="sm:col-span-5 flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="min-w-0 flex-1">
                <label
                  htmlFor="peer-notes-input"
                  className="block text-xs font-semibold text-[var(--cf-text)]"
                >
                  {t.history.peerNotesLabel}
                </label>
                <input
                  id="peer-notes-input"
                  type="text"
                  maxLength={64}
                  value={peerNotesInput}
                  onChange={(e) => setPeerNotesInput(e.target.value)}
                  placeholder={t.history.peerNotesLabel}
                  className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 text-xs text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] transition-colors"
                />
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="submit"
                  className="inline-flex min-h-[40px] shrink-0 items-center gap-1.5 rounded-xl bg-[var(--cf-primary)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] transition-colors"
                >
                  {editingPeerId ? (
                    <>
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t.common.save}</span>
                    </>
                  ) : (
                    <>
                      <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{t.history.addPeerBtn}</span>
                    </>
                  )}
                </button>
                {editingPeerId && (
                  <button
                    type="button"
                    onClick={handleCancelEditPeer}
                    className="inline-flex min-h-[40px] shrink-0 items-center gap-1 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-2 text-xs font-medium text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t.common.cancel}</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          {peerError && (
            <p role="alert" className="mt-2 text-xs font-semibold text-[var(--cf-danger)]">
              {peerError}
            </p>
          )}
          {peerSuccess && (
            <p role="status" className="mt-2 text-xs font-semibold text-[var(--cf-success)]">
              {peerSuccess}
            </p>
          )}
        </form>

        {/* Danh sách peer sau khi lọc; mỗi dòng có nút gửi nhanh / sửa / xóa */}
        {/* Existing Peers List */}
        {filteredPeers.length > 0 ? (
          <ul className="mt-4 divide-y divide-[var(--cf-border)] rounded-xl border border-[var(--cf-border)]">
            {filteredPeers.map((p) => (
              <li
                key={p.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Smartphone className="h-4 w-4 shrink-0 text-[var(--cf-text-muted)]" aria-hidden="true" />
                    <span className="font-semibold text-[var(--cf-text)]">
                      {p.alias}
                    </span>
                    {p.preferredRelayProfile && (
                      <span
                        className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold ${
                          p.preferredRelayProfile === "local-dual" ||
                          p.preferredRelayProfile === "local-lab"
                            ? "border border-[var(--cf-info)]/30 bg-[var(--cf-info-soft)] text-[var(--cf-info)]"
                            : "border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] text-[var(--cf-text-muted)]"
                        }`}
                      >
                        {p.preferredRelayProfile === "local-dual" ||
                        p.preferredRelayProfile === "local-lab" ? (
                          <>
                            <Zap className="h-3 w-3" aria-hidden="true" />
                            <span>{t.history.badgeLocalLab}</span>
                          </>
                        ) : (
                          <>
                            <Globe className="h-3 w-3" aria-hidden="true" />
                            <span>{t.history.badgePublic}</span>
                          </>
                        )}
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--cf-text-muted)]">
                    {p.notes && <span>{p.notes}</span>}
                    <span className="tabular-nums">
                      {t.history.lastSeenPrefix} {formatDate(p.lastSeen)}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleQuickSend(p)}
                    className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl bg-[var(--cf-primary)] px-3 py-1.5 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] transition-colors"
                  >
                    <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>{t.history.quickSendBtn}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleStartEditPeer(p)}
                    aria-label={`${t.history.editPeerTitle}: ${p.alias}`}
                    className="flex h-[38px] w-[38px] items-center justify-center rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                  >
                    <Edit2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeletePeer(p.id)}
                    aria-label={`${t.common.delete} ${p.alias}`}
                    className="flex h-[38px] w-[38px] items-center justify-center rounded-xl border border-[var(--cf-border)] text-[var(--cf-text-muted)] hover:bg-[var(--cf-danger-soft)] hover:text-[var(--cf-danger)] transition-colors"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-4 text-xs text-[var(--cf-text-muted)]">
            {peerSearchQuery ? t.history.noPeersMatch : t.history.noPeersYet}
          </p>
        )}
      </section>

      {/* ====================================================================
          KHU VỰC C: Bảng lịch sử truyền tệp
          Thanh công cụ (đếm kết quả, tìm kiếm, lọc hướng, xóa có xác nhận 2 bước)
          + bảng kết quả hoặc trạng thái rỗng.
          ==================================================================== */}
      {/* Transfer History Table */}
      <section className="overflow-hidden rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--cf-border)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-[var(--cf-text-muted)]" aria-hidden="true" />
            <h2 className="font-display text-sm font-semibold tabular-nums text-[var(--cf-text)]">
              {t.history.transferHistoryTitle} ({filteredHistory.length})
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--cf-text-muted)]"
                aria-hidden="true"
              />
              <input
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                aria-label={t.history.searchHistoryAria}
                placeholder={t.history.searchPlaceholder}
                className="min-h-[38px] rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] pl-9 pr-3 text-xs text-[var(--cf-text)] placeholder:text-[var(--cf-text-muted)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
              />
            </div>

            <div className="inline-flex rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] p-0.5">
              {(["all", "send", "receive"] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  aria-pressed={directionFilter === f}
                  onClick={() => setDirectionFilter(f)}
                  className={`min-h-[36px] rounded-lg px-3 py-1 text-xs font-semibold transition-colors ${
                    directionFilter === f
                      ? "bg-[var(--cf-primary)] text-[var(--cf-on-primary)]"
                      : "text-[var(--cf-text-muted)] hover:text-[var(--cf-text)]"
                  }`}
                >
                  {f === "all" ? t.history.filterAll : f === "send" ? t.history.filterSend : t.history.filterReceive}
                </button>
              ))}
            </div>

            {/* Nút "Xóa lịch sử": bấm lần 1 chuyển sang cặp nút Xác nhận/Hủy */}
            {history.length > 0 &&
              (!confirmClear ? (
                <button
                  type="button"
                  onClick={() => setConfirmClear(true)}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-[var(--cf-danger)]/40 px-3 py-1.5 text-xs font-semibold text-[var(--cf-danger)] hover:bg-[var(--cf-danger-soft)] transition-colors"
                >
                  <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{t.history.clearHistoryBtn}</span>
                </button>
              ) : (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      clearTransferHistory();
                      onRefreshHistory();
                      setConfirmClear(false);
                    }}
                    className="min-h-[38px] rounded-xl bg-[var(--cf-danger)] px-3 py-1.5 text-xs font-semibold text-[var(--cf-on-primary)] transition-colors"
                  >
                    {t.common.confirm}
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmClear(false)}
                    className="min-h-[38px] rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 py-1.5 text-xs font-medium text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                  >
                    {t.common.cancel}
                  </button>
                </div>
              ))}
          </div>
        </div>

        {/* Trạng thái rỗng khi không có bản ghi khớp bộ lọc / chưa có lịch sử */}
        {filteredHistory.length === 0 ? (
          <div className="p-5">
            <div className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-5 py-8 text-center">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface)] text-[var(--cf-text-muted)]">
                <History className="h-5 w-5" aria-hidden="true" />
              </div>
              <p className="max-w-[44ch] text-xs font-medium text-[var(--cf-text-muted)]">
                {t.history.noHistoryYet}
              </p>
            </div>
          </div>
        ) : (
          /* Bảng lịch sử: hướng + tóm tắt, giao thức/xác minh, dung lượng, thời điểm */
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--cf-border)] bg-[var(--cf-surface-muted)] text-[var(--cf-text-muted)]">
                  <th className="px-5 py-3 font-semibold">{t.history.colDirectionPayload}</th>
                  <th className="hidden px-5 py-3 font-semibold md:table-cell">
                    {t.history.colProtocolVerify}
                  </th>
                  <th className="px-5 py-3 font-semibold whitespace-nowrap">{t.common.bytes}</th>
                  <th className="hidden px-5 py-3 font-semibold whitespace-nowrap sm:table-cell">
                    {t.history.colTimestamp}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--cf-border)]">
                {filteredHistory.map((item) => (
                  <tr key={item.id} className="hover:bg-[var(--cf-surface-muted)] transition-colors">
                    <td className="px-5 py-3.5">
                      <div className="flex items-start gap-2.5">
                        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--cf-surface-muted)] text-[var(--cf-text)]">
                          {item.direction === "send" ? (
                            <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
                          ) : (
                            <ArrowDownLeft className="h-3.5 w-3.5" aria-hidden="true" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="truncate font-semibold text-[var(--cf-text)]">
                            {item.summaryName}
                          </div>
                          <div className="mt-0.5 font-mono text-xs text-[var(--cf-text-muted)]">
                            {item.codephrase} · {item.deviceAlias}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td className="hidden px-5 py-3.5 text-[var(--cf-text-muted)] md:table-cell">
                      <div className="font-medium text-[var(--cf-text)]">
                        {item.mode === "enhanced"
                          ? item.dualRelay
                            ? t.history.modeDualRelay
                            : t.history.modeManifest
                          : "Croc v11"}{" "}
                        · {item.verifiedHash}
                      </div>
                      <div className="text-xs tabular-nums text-[var(--cf-text-muted)]">
                        {item.failoverTriggered ? `${t.history.failoverTriggeredTag} · ` : ""}
                        {item.resumedChunks
                          ? `${t.history.resumedChunksTag}: ${item.resumedChunks}`
                          : t.history.freshTransferTag}
                      </div>
                    </td>
                    <td className="px-5 py-3.5 font-mono font-semibold tabular-nums whitespace-nowrap text-[var(--cf-text)]">
                      {formatBytes(item.totalBytes)}
                    </td>
                    <td className="hidden px-5 py-3.5 font-mono tabular-nums whitespace-nowrap text-[var(--cf-text-muted)] sm:table-cell">
                      {formatDate(item.timestamp)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
