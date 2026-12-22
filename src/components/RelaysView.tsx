import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Copy,
  Globe,
  Link2,
  Pencil,
  Plus,
  Radio,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  Trash2,
  XCircle,
} from "lucide-react";
import type { BridgePublicConfig, RelayClusterStatus } from "../lib/bridge-client";
import {
  customRelayAddress,
  customRelayNotAllowedMessage,
  deleteCustomRelay,
  isLocalLabProfile,
  isValidCustomRelayHost,
  isValidCustomRelayPort,
  loadCustomRelays,
  pingRelayNode,
  rankRelaysByLatency,
  resolveCustomRelayIndex,
  saveCustomRelays,
  saveRelayLatencies,
  upsertCustomRelay,
  type CustomRelayConfig,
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
import type { LanHostControl, LanHostStatus } from "../lib/lan-host";
import { LanHostCard } from "./LanHostCard";
import { hasNativeDirectTcp, configureNativeRelayAllowlist } from "../protocol/croc/native-tcp";

export interface RelaysViewProps {
  bridgeConfig: BridgePublicConfig | null;
  relayStatus: RelayClusterStatus | null;
  relayProfile: RelayProfileMode;
  onChangeRelayProfile: (mode: RelayProfileMode) => void;
  onRefreshStatus: () => void;
  onBridgeOriginChanged?: () => void;
  /** Read-only LAN Host snapshot; `null` when the Bridge Server status is unknown. */
  lanHostStatus?: LanHostStatus | null;
  /** Desktop-only start/stop surface; `null`/absent in browsers and on joined peers. */
  lanHostControl?: LanHostControl | null;
  onLanHostStatusChange?: (status: LanHostStatus) => void;
  locale?: Locale;
}

function buildInitialNodes(
  bridgeConfig: BridgePublicConfig | null,
  t: Translations,
  customRelays: CustomRelayConfig[] = [],
): RelayNodeEntry[] {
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

  const pub = bridgeConfig?.relayAddresses ?? [];
  pub.forEach((addr, idx) => {
    const lastColon = addr.lastIndexOf(":");
    const host = lastColon > 0 ? addr.slice(0, lastColon) : addr;
    const port = lastColon > 0 ? addr.slice(lastColon + 1) : "9009";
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

  customRelays.forEach((relay) => {
    nodes.push({
      id: `custom-${relay.id}`,
      name: relay.name,
      host: relay.host,
      port: relay.port,
      address: customRelayAddress(relay),
      kind: "custom",
      rttMs: null,
      status: "idle",
    });
  });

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
  lanHostStatus,
  lanHostControl,
  onLanHostStatusChange,
  locale = "vi",
}: RelaysViewProps) {
  const t = getTranslations(locale);
  const androidDirectTcp = hasNativeDirectTcp();
  const [customRelays, setCustomRelays] = useState<CustomRelayConfig[]>(() => loadCustomRelays());
  const [nodes, setNodes] = useState<RelayNodeEntry[]>(() =>
    buildInitialNodes(bridgeConfig, t, loadCustomRelays()),
  );
  const [probing, setProbing] = useState(false);
  const [customDraft, setCustomDraft] = useState<{
    id?: string;
    name: string;
    host: string;
    port: string;
    password: string;
  } | null>(null);
  const [customError, setCustomError] = useState<"host" | "port" | null>(null);
  const [copiedGuide, setCopiedGuide] = useState<string | null>(null);

  const relayAddresses = bridgeConfig?.relayAddresses ?? [];
  const isCustomRelayAllowed = (relay: CustomRelayConfig): boolean =>
    androidDirectTcp || !bridgeConfig || resolveCustomRelayIndex({ relay, relayAddresses }).ok;

  const mergeCustomRelays = useCallback(
    (next: CustomRelayConfig[]) => {
      setCustomRelays(next);
      saveCustomRelays(next);
      // Keep the Android native allowlist in step with the saved Custom Relays.
      configureNativeRelayAllowlist(next);
      setNodes((prev) => {
        const prevMap = new Map(prev.map((n) => [n.id, n]));
        return buildInitialNodes(bridgeConfig, getTranslations(locale), next).map((fresh) => {
          const old = prevMap.get(fresh.id);
          return old ? { ...fresh, rttMs: old.rttMs, status: old.status, error: old.error } : fresh;
        });
      });
    },
    [bridgeConfig, locale],
  );

  const handleSaveCustomRelay = (e: React.FormEvent) => {
    e.preventDefault();
    const draft = customDraft ?? { name: "", host: "", port: "", password: "" };
    if (!isValidCustomRelayHost(draft.host)) {
      setCustomError("host");
      return;
    }
    if (!isValidCustomRelayPort(draft.port)) {
      setCustomError("port");
      return;
    }
    mergeCustomRelays(upsertCustomRelay(customRelays, draft));
    setCustomDraft(null);
    setCustomError(null);
  };

  const handleEditCustomRelay = (relay: CustomRelayConfig) => {
    setCustomDraft({ ...relay });
    setCustomError(null);
  };

  const handleDeleteCustomRelay = (relay: CustomRelayConfig) => {
    mergeCustomRelays(deleteCustomRelay(customRelays, relay.id));
    if (customDraft?.id === relay.id) setCustomDraft(null);
  };

  const handleProbeCustomRelay = async (relay: CustomRelayConfig) => {
    const nodeId = `custom-${relay.id}`;
    setNodes((prev) =>
      prev.map((n) => (n.id === nodeId ? { ...n, status: "probing", error: undefined } : n)),
    );
    try {
      const res = await pingRelayNode(
        {
          id: nodeId,
          name: relay.name,
          host: relay.host,
          port: relay.port,
          address: customRelayAddress(relay),
          kind: "custom",
          rttMs: null,
          status: "probing",
        },
        { relayAddresses, locale },
      );
      setNodes((prev) =>
        prev.map((n) =>
          n.id === nodeId
            ? {
                ...n,
                rttMs: res.rttMs,
                status: res.ok ? "online" : "offline",
                error: res.error,
              }
            : n,
        ),
      );
    } catch (err) {
      setNodes((prev) =>
        prev.map((n) =>
          n.id === nodeId
            ? {
                ...n,
                rttMs: null,
                status: "offline",
                error: err instanceof Error ? err.message : t.relays.pingError,
              }
            : n,
        ),
      );
    }
  };

  const copyGuide = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedGuide(label);
      window.setTimeout(() => {
        setCopiedGuide((prev) => (prev === label ? null : prev));
      }, 1800);
    } catch {
      // Clipboard access can be denied; the snippet stays selectable in the UI.
    }
  };

  const [savedOrigin, setSavedOrigin] = useState<string | null>(() => loadSavedBridgeOrigin());
  const [originInput, setOriginInput] = useState<string>(
    () => loadSavedBridgeOrigin() ?? configuredBridgeOrigin() ?? "",
  );
  const [originTest, setOriginTest] = useState<{
    state: "idle" | "testing" | "ok" | "fail" | "invalid";
    detail?: string;
  }>({ state: "idle" });
  const missingOrigin = !savedOrigin && needsBridgeOrigin();
  const activeOrigin = savedOrigin ?? resolveBridgeOrigin();
  const hasConfiguredOrigin = Boolean(savedOrigin ?? configuredBridgeOrigin());

  const handleSaveOrigin = (e: React.FormEvent) => {
    e.preventDefault();
    const stored = saveBridgeOrigin(originInput);
    if (!stored) {
      setOriginTest({ state: "invalid" });
      return;
    }
    setSavedOrigin(stored);
    setOriginInput(stored);
    setOriginTest({ state: "idle" });
    onBridgeOriginChanged?.();
  };

  const handleClearOrigin = () => {
    clearBridgeOrigin();
    setSavedOrigin(null);
    setOriginInput(configuredBridgeOrigin() ?? "");
    setOriginTest({ state: "idle" });
    onBridgeOriginChanged?.();
  };

  const handleTestOrigin = async () => {
    const target = originInput.trim() ? normalizeBridgeOrigin(originInput) : activeOrigin;
    if (!target) {
      setOriginTest({ state: "invalid" });
      return;
    }
    setOriginTest({ state: "testing" });
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${target}/healthz`, { cache: "no-store", signal: controller.signal });
      const ok = res.ok && (await res.text()).trim() === "ok";
      setOriginTest(ok ? { state: "ok", detail: target } : { state: "fail", detail: `HTTP ${res.status}` });
    } catch (err) {
      setOriginTest({ state: "fail", detail: err instanceof Error ? err.message : String(err) });
    } finally {
      window.clearTimeout(timer);
    }
  };

  useEffect(() => {
    const trans = getTranslations(locale);
    setNodes((prev) => {
      const prevMap = new Map(prev.map((n) => [n.id, n]));
      return buildInitialNodes(bridgeConfig, trans, customRelays).map((fresh) => {
        const old = prevMap.get(fresh.id);
        return old ? { ...fresh, rttMs: old.rttMs, status: old.status, error: old.error } : fresh;
      });
    });
  }, [bridgeConfig, locale, customRelays]);

  const handleProbeAll = useCallback(async () => {
    const trans = getTranslations(locale);
    setProbing(true);
    setNodes((prev) => prev.map((n) => ({ ...n, status: "probing", error: undefined })));

    const current = buildInitialNodes(bridgeConfig, trans, customRelays);
    const probed = await Promise.all(
      current.map(async (node): Promise<RelayNodeEntry> => {
        try {
          const res = await pingRelayNode(node, {
            relayAddresses: bridgeConfig?.relayAddresses ?? [],
            locale,
          });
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
    saveRelayLatencies(latenciesRecord);

    setNodes(rankRelaysByLatency(probed));
    onRefreshStatus();
    setProbing(false);
  }, [bridgeConfig, onRefreshStatus, locale, customRelays]);

  const localProfileActive = isLocalLabProfile(relayProfile);

  // Copyable self-host snippets: official `croc relay` plus the Bridge Server opt-in.
  const selfHostCommand = "croc relay --ports 9009,9010,9011,9012,9013 --pass <your-password>";
  const selfHostServerEnv =
    "CROC_PRIVATE_RELAY_HOSTS=192.168.1.50 CROC_ALLOWED_PORTS=9009,9010,9011,9012,9013 CROC_RELAY_PASSWORD=<your-password> npm run dev";

  return (
    <div className="space-y-6">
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

      {androidDirectTcp && (
        <section className="rounded-2xl border border-[var(--cf-success)]/35 bg-[var(--cf-success-soft)] p-4 text-xs leading-relaxed text-[var(--cf-success)]">
          {t.relays.androidDirectBanner}
        </section>
      )}

      {/* Bridge Server origin is retained for web, PWA, desktop and older APKs. */}
      {!androidDirectTcp && (
        <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5">
          <div className="flex items-center gap-2">
            <Link2 className="h-4 w-4 text-[var(--cf-text-muted)]" aria-hidden="true" />
            <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
              {t.relays.bridgeOriginTitle}
            </h2>
          </div>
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

      {/* Active Relay Profile Selector */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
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

      {/* Live Local Dual-Relay Counters */}
      <LanHostCard
        status={lanHostStatus ?? null}
        locale={locale}
        relayProfile={relayProfile}
        onChangeRelayProfile={onChangeRelayProfile}
        control={lanHostControl ?? null}
        platform={androidDirectTcp ? "android" : "desktop"}
        onStatusChange={onLanHostStatusChange}
      />

      {relayStatus && (
        <section className="grid grid-cols-1 gap-4 sm:grid-cols-2">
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
                      {node.kind === "custom" ? t.relays.customTag : t.relays.defaultTag}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Custom Relays: add / edit / delete / probe, persisted locally */}
      <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5 sm:p-6">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--cf-surface-muted)] text-[var(--cf-primary)]">
            <Server className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
              {t.relays.customTitle}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
              {t.relays.customDesc}
            </p>

            {customRelays.length === 0 ? (
              <p className="mt-3 text-xs text-[var(--cf-text-muted)]">{t.relays.customEmpty}</p>
            ) : (
              <ul className="mt-3 divide-y divide-[var(--cf-border)] rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)]">
                {customRelays.map((relay) => {
                  const node = nodes.find((n) => n.id === `custom-${relay.id}`);
                  const allowed = isCustomRelayAllowed(relay);
                  return (
                    <li
                      key={relay.id}
                      className="flex flex-wrap items-start justify-between gap-3 px-3.5 py-3"
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-[var(--cf-text)]">
                          {relay.name}
                        </div>
                        <div className="font-mono text-xs text-[var(--cf-text-muted)]">
                          {customRelayAddress(relay)}
                        </div>
                        {!allowed && (
                          <p
                            role="alert"
                            className="mt-1 max-w-xl text-xs leading-relaxed text-[var(--cf-warning)]"
                          >
                            {customRelayNotAllowedMessage(locale, customRelayAddress(relay))}
                          </p>
                        )}
                        {allowed && node?.error && (
                          <p className="mt-1 text-xs text-[var(--cf-warning)]">{node.error}</p>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs tabular-nums text-[var(--cf-text-muted)]">
                          {node?.status === "probing"
                            ? t.relays.measuring
                            : node?.rttMs != null
                              ? `${node.rttMs} ${t.relays.latencyMs}`
                              : "—"}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleProbeCustomRelay(relay)}
                          disabled={node?.status === "probing"}
                          className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-2.5 py-1 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] disabled:opacity-60 transition-colors"
                        >
                          <RefreshCw
                            className={`h-3.5 w-3.5 ${node?.status === "probing" ? "animate-spin" : ""}`}
                            aria-hidden="true"
                          />
                          {t.relays.customProbeBtn}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleEditCustomRelay(relay)}
                          aria-label={`${t.relays.customEditBtn} ${relay.name}`}
                          title={t.relays.customEditBtn}
                          className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                        >
                          <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteCustomRelay(relay)}
                          aria-label={`${t.relays.customDeleteBtn} ${relay.name}`}
                          title={t.relays.customDeleteBtn}
                          className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[var(--cf-border)] bg-[var(--cf-surface)] text-[var(--cf-danger)] hover:bg-[var(--cf-danger-soft)] transition-colors"
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            <form
              onSubmit={handleSaveCustomRelay}
              className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5 lg:items-end"
            >
              <div>
                <label htmlFor="custom-relay-name" className="block text-xs font-semibold text-[var(--cf-text)]">
                  {t.relays.customNameLabel}
                </label>
                <input
                  id="custom-relay-name"
                  type="text"
                  value={customDraft?.name ?? ""}
                  onChange={(e) =>
                    setCustomDraft({
                      ...(customDraft ?? { name: "", host: "", port: "", password: "" }),
                      name: e.target.value,
                    })
                  }
                  className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 text-xs text-[var(--cf-text)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
                />
              </div>
              <div>
                <label htmlFor="custom-relay-host" className="block text-xs font-semibold text-[var(--cf-text)]">
                  {t.relays.customHostLabel}
                </label>
                <input
                  id="custom-relay-host"
                  type="text"
                  inputMode="url"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  value={customDraft?.host ?? ""}
                  onChange={(e) => {
                    setCustomDraft({
                      ...(customDraft ?? { name: "", host: "", port: "", password: "" }),
                      host: e.target.value,
                    });
                    setCustomError(null);
                  }}
                  placeholder="relay.campus.edu"
                  className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 font-mono text-xs text-[var(--cf-text)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
                />
              </div>
              <div>
                <label htmlFor="custom-relay-port" className="block text-xs font-semibold text-[var(--cf-text)]">
                  {t.relays.customPortLabel}
                </label>
                <input
                  id="custom-relay-port"
                  type="text"
                  inputMode="numeric"
                  value={customDraft?.port ?? ""}
                  onChange={(e) => {
                    setCustomDraft({
                      ...(customDraft ?? { name: "", host: "", port: "", password: "" }),
                      port: e.target.value,
                    });
                    setCustomError(null);
                  }}
                  placeholder="9009"
                  className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 font-mono text-xs text-[var(--cf-text)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
                />
              </div>
              <div>
                <label htmlFor="custom-relay-password" className="block text-xs font-semibold text-[var(--cf-text)]">
                  {t.relays.customPasswordLabel}
                </label>
                <input
                  id="custom-relay-password"
                  type="text"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  value={customDraft?.password ?? ""}
                  onChange={(e) =>
                    setCustomDraft({
                      ...(customDraft ?? { name: "", host: "", port: "", password: "" }),
                      password: e.target.value,
                    })
                  }
                  placeholder="pass123"
                  className="mt-1 min-h-[40px] w-full rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface-muted)] px-3 font-mono text-xs text-[var(--cf-text)] focus:border-[var(--cf-primary)] focus:bg-[var(--cf-surface)] transition-colors"
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="submit"
                  className="inline-flex min-h-[40px] flex-1 items-center justify-center gap-1.5 rounded-xl bg-[var(--cf-primary)] px-3.5 py-2 text-xs font-semibold text-[var(--cf-on-primary)] hover:bg-[var(--cf-primary-hover)] transition-colors"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  {t.relays.saveRelayBtn}
                </button>
                {customDraft?.id && (
                  <button
                    type="button"
                    onClick={() => {
                      setCustomDraft(null);
                      setCustomError(null);
                    }}
                    className="inline-flex min-h-[40px] items-center justify-center rounded-xl border border-[var(--cf-border)] px-3 py-2 text-xs font-semibold text-[var(--cf-text-muted)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                  >
                    {t.relays.customCancelBtn}
                  </button>
                )}
              </div>
            </form>
            {customError && (
              <p role="alert" className="mt-2 text-xs font-semibold text-[var(--cf-danger)]">
                {customError === "host" ? t.relays.customInvalidHost : t.relays.customInvalidPort}
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Self-host guide: copyable official `croc relay` command + server opt-in */}
      <section className="rounded-2xl border border-[var(--cf-border)] bg-[var(--cf-surface)] p-5 sm:p-6">
        <div className="flex items-start gap-3">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--cf-surface-muted)] text-[var(--cf-primary)]">
            <Terminal className="h-4 w-4" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="font-display text-sm font-semibold text-[var(--cf-text)]">
              {t.relays.selfHostGuideTitle}
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
              {t.relays.selfHostGuideDesc}
            </p>

            <div className="mt-3">
              <div className="text-xs font-semibold text-[var(--cf-text)]">
                {t.relays.selfHostCommandLabel}
              </div>
              <div className="mt-1.5 flex items-center gap-2 overflow-x-auto rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3.5 py-2.5">
                <code className="flex-1 whitespace-nowrap font-mono text-xs text-[var(--cf-text)]">
                  {selfHostCommand}
                </code>
                <button
                  type="button"
                  onClick={() => void copyGuide("command", selfHostCommand)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-2 py-1 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                >
                  {copiedGuide === "command" ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-[var(--cf-success)]" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                  {copiedGuide === "command" ? t.relays.selfHostCopied : t.relays.selfHostCopyBtn}
                </button>
              </div>
            </div>

            {!androidDirectTcp && (
              <div className="mt-3">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--cf-text)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--cf-text-muted)]" aria-hidden="true" />
                  {t.relays.selfHostServerLabel}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-[var(--cf-text-muted)]">
                  {t.relays.selfHostedDesc}
                </p>
                <div className="mt-1.5 flex items-center gap-2 overflow-x-auto rounded-xl border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-3.5 py-2.5">
                  <code className="flex-1 whitespace-nowrap font-mono text-xs text-[var(--cf-text)]">
                    {selfHostServerEnv}
                  </code>
                  <button
                    type="button"
                    onClick={() => void copyGuide("server", selfHostServerEnv)}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-2 py-1 text-xs font-semibold text-[var(--cf-text)] hover:bg-[var(--cf-surface-hover)] transition-colors"
                  >
                    {copiedGuide === "server" ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-[var(--cf-success)]" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {copiedGuide === "server" ? t.relays.selfHostCopied : t.relays.selfHostCopyBtn}
                  </button>
                </div>
                {bridgeConfig && bridgeConfig.relayAddresses.length > 0 && (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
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
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
