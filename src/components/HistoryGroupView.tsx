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

export interface HistoryGroupViewProps {
  deviceAlias: string;
  onUpdateDeviceAlias: (nextAlias: string) => void;
  history: TransferHistoryEntry[];
  onRefreshHistory: () => void;
  onUseCodeForSend: (code: string) => void;
  onUseCodeForReceive: (code: string) => void;
  onQuickSendToPeer?: (peer: PeerPreset) => void;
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
  const [aliasDraft, setAliasDraft] = useState(deviceAlias);
  const [aliasSaved, setAliasSaved] = useState(false);

  // Group passphrases state
  const [groups, setGroups] = useState<GroupPassphraseRecord[]>(() => loadGroupPassphrases());
  const [derivedMap, setDerivedMap] = useState<Record<string, DerivedGroupCode>>({});
  const [groupName, setGroupName] = useState("");
  const [groupSecret, setGroupSecret] = useState("");
  const [groupError, setGroupError] = useState<string | null>(null);

  // Frequent Peer Presets state
  const [peers, setPeers] = useState<PeerPreset[]>(() => loadPeerPresets());
  const [peerSearchQuery, setPeerSearchQuery] = useState("");
  const [peerAliasInput, setPeerAliasInput] = useState("");
  const [peerProfileInput, setPeerProfileInput] = useState<"default" | RelayProfileMode>("default");
  const [peerNotesInput, setPeerNotesInput] = useState("");
  const [editingPeerId, setEditingPeerId] = useState<string | null>(null);
  const [peerError, setPeerError] = useState<string | null>(null);
  const [peerSuccess, setPeerSuccess] = useState<string | null>(null);

  // Transfer history state
  const [searchQuery, setSearchQuery] = useState("");
  const [directionFilter, setDirectionFilter] = useState<"all" | "send" | "receive">("all");
  const [confirmClear, setConfirmClear] = useState(false);

  const currentPeriod = formatMonthlyPeriod(new Date());

  useEffect(() => {
    setAliasDraft(deviceAlias);
  }, [deviceAlias]);

  useEffect(() => {
    let active = true;
    const computeAll = async () => {
      const entries: Record<string, DerivedGroupCode> = {};
      for (const g of groups) {
        entries[g.id] = await deriveMonthlyGroupCode(g.sharedSecret, currentPeriod);
      }
      if (active) setDerivedMap(entries);
    };
    void computeAll();
    return () => {
      active = false;
    };
  }, [groups, currentPeriod]);

  const handleSaveAlias = (e: React.FormEvent) => {
    e.preventDefault();
    onUpdateDeviceAlias(aliasDraft);
    setAliasSaved(true);
    setTimeout(() => setAliasSaved(false), 1800);
  };

  const handleAddGroup = (e: React.FormEvent) => {
    e.preventDefault();
    setGroupError(null);
    const name = groupName.trim();
    const seed = groupSecret.trim();
    if (!name || seed.length < 6) {
      setGroupError(t.history.groupValidationError);
      return;
    }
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
    setGroups(next);
    saveGroupPassphrases(next);
    setGroupName("");
    setGroupSecret("");
  };

  const handleRemoveGroup = (id: string) => {
    const next = groups.filter((g) => g.id !== id);
    setGroups(next);
    saveGroupPassphrases(next);
  };

  // Peer preset actions
  const handleSavePeer = (e: React.FormEvent) => {
    e.preventDefault();
    setPeerError(null);
    const cleanAlias = peerAliasInput.trim();
    if (!cleanAlias) {
      setPeerError(t.history.peerAliasError);
      return;
    }

    const saved = savePeerPreset({
      id: editingPeerId || undefined,
      alias: cleanAlias,
      preferredRelayProfile: peerProfileInput === "default" ? undefined : peerProfileInput,
      notes: peerNotesInput.trim() || undefined,
    });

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

  const handleStartEditPeer = (peer: PeerPreset) => {
    setEditingPeerId(peer.id);
    setPeerAliasInput(peer.alias);
    setPeerProfileInput(peer.preferredRelayProfile ?? "default");
    setPeerNotesInput(peer.notes ?? "");
    setPeerError(null);
  };

  const handleCancelEditPeer = () => {
    setEditingPeerId(null);
    setPeerAliasInput("");
    setPeerProfileInput("default");
    setPeerNotesInput("");
    setPeerError(null);
  };

  const handleDeletePeer = (id: string) => {
    deletePeerPreset(id);
    setPeers(loadPeerPresets());
    if (editingPeerId === id) {
      handleCancelEditPeer();
    }
  };

  const handleQuickSend = (peer: PeerPreset) => {
    touchPeerPreset(peer.id);
    setPeers(loadPeerPresets());
    if (onQuickSendToPeer) {
      onQuickSendToPeer(peer);
    }
  };

  const filteredPeers = useMemo(() => {
    const q = peerSearchQuery.trim().toLowerCase();
    if (!q) return peers;
    return peers.filter(
      (p) =>
        p.alias.toLowerCase().includes(q) ||
        (p.notes && p.notes.toLowerCase().includes(q)),
    );
  }, [peers, peerSearchQuery]);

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

  const formatDate = (ts: number) => {
    return locale === "vi" ? formatDateTimeVi(ts) : new Date(ts).toLocaleString();
  };

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl font-bold tracking-tight text-[var(--cf-text)]">
          {t.history.title}
        </h1>
        <p className="mt-1 text-sm text-[var(--cf-text-muted)]">
          {t.history.subtitle}
        </p>
      </div>

      {/* Device Alias + Monthly Group Passphrase Row */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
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
          {groupError && (
            <p role="alert" className="mt-2 text-xs font-semibold text-[var(--cf-danger)]">
              {groupError}
            </p>
          )}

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
