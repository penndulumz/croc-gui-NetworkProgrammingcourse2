import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  extractBridgePublicConfig,
  fetchBridgeHealth,
  fetchBridgeStatus,
  refreshRuntimeConfig,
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
  loadCustomRelays,
  loadRelayProfile,
  saveRelayProfile,
  type RelayHint,
  type RelayProfileMode,
} from "./lib/relay-manager";
import { parseShareLink } from "./lib/share-link";
import {
  fetchLanHostStatus,
  readAndroidLanHostStatus,
  readRuntimeLanHostStatus,
  resolveAndroidLanHostControl,
  resolveDesktopLanHostControl,
  type LanHostStatus,
} from "./lib/lan-host";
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
import { hasNativeDirectTcp, configureNativeRelayAllowlist } from "./protocol/croc/native-tcp";

function readInitialQueryParams(): {
  nav: NavDestinationId;
  code?: string;
  mode?: "standard" | "enhanced";
  relay?: RelayHint;
} {
  if (typeof window === "undefined") return { nav: "send" };
  const params = new URLSearchParams(window.location.search);
  const code = params.get("code")?.trim();
  const modeParam = params.get("mode");
  const mode = modeParam === "standard" || modeParam === "enhanced" ? modeParam : undefined;
  if (code) {
    const relay = parseShareLink(window.location.href)?.relay ?? undefined;
    return { nav: "receive", code, mode, relay };
  }
  return { nav: "send" };
}

export const App: React.FC = () => {
  const initialQuery = useMemo(() => readInitialQueryParams(), []);

  const [activeNav, setActiveNav] = useState<NavDestinationId>(initialQuery.nav);
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const prefersDark =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    return resolveInitialTheme(
      typeof window !== "undefined" ? window.localStorage : null,
      prefersDark ?? true,
    );
  });

  const [locale, setLocale] = useState<Locale>(() => {
    return resolveInitialLocale(typeof window !== "undefined" ? window.localStorage : null);
  });

  const [bridgeHealthy, setBridgeHealthy] = useState<boolean | null>(null);
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatusResponse | null>(null);
  const [lanHostStatus, setLanHostStatus] = useState<LanHostStatus | null>(() =>
    // The APK hosts from the phone, so its first render can read the native
    // snapshot synchronously instead of waiting for a fetch that cannot exist
    // on the WebViewAssetLoader origin.
    readAndroidLanHostStatus(),
  );
  // Only the desktop shell or the Android APK exposes a start/stop surface;
  // browsers and joined peers get `null` and stay read-only.
  const desktopLanHostControl = useMemo(() => resolveDesktopLanHostControl(), []);
  const androidLanHostControl = useMemo(() => resolveAndroidLanHostControl(), []);
  const lanHostControl = desktopLanHostControl ?? androidLanHostControl;
  const [relayProfile, setRelayProfile] = useState<RelayProfileMode>(() =>
    hasNativeDirectTcp() ? "public" : loadRelayProfile(),
  );
  const [deviceAlias, setDeviceAlias] = useState<string>(() => loadDeviceAlias());
  const [history, setHistory] = useState<TransferHistoryEntry[]>(() => loadTransferHistory());

  const [targetPeerForSend, setTargetPeerForSend] = useState<PeerPreset | undefined>(undefined);
  const [prefillSendCode, setPrefillSendCode] = useState<string | undefined>(undefined);
  const [prefillReceiveCode, setPrefillReceiveCode] = useState<string | undefined>(
    initialQuery.code,
  );
  const [prefillReceiveMode, setPrefillReceiveMode] = useState<"standard" | "enhanced" | undefined>(
    initialQuery.mode,
  );
  const [prefillReceiveRelay, setPrefillReceiveRelay] = useState<RelayHint | undefined>(
    initialQuery.relay,
  );
  const [mobileInspectorOpen, setMobileInspectorOpen] = useState(false);

  const t = getTranslations(locale);

  useEffect(() => {
    applyThemeToDocument(theme);
    persistTheme(theme, window.localStorage);
  }, [theme]);

  // The Android native bridge only dials the public pool until it is told which
  // Custom Relays the user saved, so hand it the saved list at startup.
  useEffect(() => {
    configureNativeRelayAllowlist(loadCustomRelays());
  }, []);

  useEffect(() => {
    persistLocale(locale, window.localStorage);
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const loadBridge = useCallback(async (signal?: AbortSignal) => {
    try {
      // Re-read the runtime config from the active Bridge Server: a same-origin
      // page already has `/config.js` from startup, but starting or stopping a
      // LAN Host changes the advertised relay list at runtime.
      await refreshRuntimeConfig(signal);
      const [healthy, status, lanHost] = await Promise.all([
        fetchBridgeHealth(signal),
        fetchBridgeStatus(signal),
        // Android hosts through the native bridge; there is no `/api/lan-host`
        // on the WebViewAssetLoader origin, so never fetch it there.
        androidLanHostControl
          ? androidLanHostControl.status().catch(() => null)
          : fetchLanHostStatus(signal).catch(() => null),
      ]);
      setBridgeHealthy(healthy);
      setBridgeStatus(status);
      setLanHostStatus(lanHost ?? readRuntimeLanHostStatus());
    } catch {
      if (signal?.aborted) return;
      setBridgeHealthy(false);
    }
  }, [androidLanHostControl]);

  useEffect(() => {
    const controller = new AbortController();
    void loadBridge(controller.signal);
    return () => controller.abort();
  }, [loadBridge]);

  // A page served by a LAN Host must route Enhanced Mode through the host's
  // embedded dual relay (offline) instead of public Croc relays. Only override
  // the default `public` profile; an explicit local/lan-host choice is kept.
  // The Android host itself is not a peer: its WebView is served from
  // `http://localhost`, which cannot reach its own HTTPS listener, so it keeps
  // its normal profile and only advertises the join address to other devices.
  const lanHostProfileApplied = useRef(false);
  useEffect(() => {
    if (!lanHostStatus?.running || androidLanHostControl) {
      lanHostProfileApplied.current = false;
      return;
    }
    if (lanHostProfileApplied.current) return;
    lanHostProfileApplied.current = true;
    setRelayProfile((prev) => (prev === "public" ? "lan-host" : prev));
  }, [lanHostStatus?.running, androidLanHostControl]);

  const rawBridgeConfig = extractBridgePublicConfig(bridgeStatus);
  const bridgeConfigKey = rawBridgeConfig
    ? `${rawBridgeConfig.relayAddresses.join(",")}::${rawBridgeConfig.relayPassword}`
    : "";
  const bridgeConfig = useMemo(
    () => rawBridgeConfig,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [bridgeConfigKey],
  );

  const handleBridgeOriginChanged = useCallback(() => {
    setBridgeStatus(null);
    setBridgeHealthy(null);
    void loadBridge();
  }, [loadBridge]);

  // Starting or stopping the LAN Host changes what the server advertises (join
  // address, LAN profile routing), so refresh the bridge snapshot too.
  const handleLanHostStatusChange = useCallback(
    (next: LanHostStatus) => {
      setLanHostStatus(next);
      void loadBridge();
    },
    [loadBridge],
  );

  const handleToggleTheme = () => {
    setTheme((prev) => toggleThemeMode(prev));
  };

  const handleToggleLocale = () => {
    setLocale((prev) => (prev === "vi" ? "en" : "vi"));
  };

  const handleChangeRelayProfile = (next: RelayProfileMode) => {
    if (hasNativeDirectTcp() && next !== "public") return;
    setRelayProfile(next);
    saveRelayProfile(next);
  };

  const handleUpdateDeviceAlias = (next: string) => {
    const saved = saveDeviceAlias(next);
    setDeviceAlias(saved);
  };

  const handleRefreshHistory = useCallback(() => {
    setHistory(loadTransferHistory());
    void loadBridge();
  }, [loadBridge]);

  const handleUseCodeForSend = (code: string) => {
    setPrefillSendCode(code);
    setActiveNav("send");
  };

  const handleQuickSendToPeer = (peer: PeerPreset) => {
    setTargetPeerForSend(peer);
    setActiveNav("send");
  };

  const handleUseCodeForReceive = (code: string) => {
    setPrefillReceiveCode(code);
    setActiveNav("receive");
  };

  const showInspectorSplit = activeNav === "send" || activeNav === "receive";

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
      {showInspectorSplit ? (
        <div
          id="cf-workspace"
          className="grid scroll-mt-28 grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1fr)_380px] xl:items-start"
        >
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
                prefillRelay={prefillReceiveRelay}
                onClearPrefill={() => {
                  setPrefillReceiveCode(undefined);
                  setPrefillReceiveMode(undefined);
                  setPrefillReceiveRelay(undefined);
                }}
                onHistoryUpdated={handleRefreshHistory}
              />
            )}
          </div>

          {/* Desktop sticky inspector; Mobile collapsible drawer */}
          <div className="xl:sticky xl:top-28">
            <div className="xl:hidden">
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

            <div className="hidden xl:block">
              <ProtocolInspector locale={locale} />
            </div>
          </div>
        </div>
      ) : activeNav === "relays" ? (
        <RelaysView
          locale={locale}
          bridgeConfig={bridgeConfig}
          relayStatus={bridgeStatus}
          relayProfile={relayProfile}
          onChangeRelayProfile={handleChangeRelayProfile}
          onRefreshStatus={() => void loadBridge()}
          onBridgeOriginChanged={handleBridgeOriginChanged}
          lanHostStatus={lanHostStatus}
          lanHostControl={lanHostControl}
          onLanHostStatusChange={handleLanHostStatusChange}
        />
      ) : activeNav === "history" ? (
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
        <AppDocsHubView
          locale={locale}
          history={history}
          deviceAlias={deviceAlias}
          onHistoryUpdated={handleRefreshHistory}
        />
      )}

      <OfflineIndicator locale={locale} />
    </AppShell>
  );
};

export default App;
