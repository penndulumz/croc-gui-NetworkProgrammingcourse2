import React from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  Clock,
  Globe,
  Moon,
  Network,
  Sun,
} from "lucide-react";
import {
  getNavDestinations,
  type NavDestinationId,
} from "../types/navigation";
import type { ThemeMode } from "../lib/theme";
import type { RelayProfileMode } from "../lib/relay-manager";
import type { Locale } from "../lib/i18n";
import { getTranslations } from "../lib/i18n";
import { hasNativeDirectTcp } from "../protocol/croc/native-tcp";

const NAV_ICONS: Record<NavDestinationId, React.ComponentType<{ className?: string }>> = {
  send: ArrowUpFromLine,
  receive: ArrowDownToLine,
  relays: Network,
  history: Clock,
  docs: BookOpen,
};

export interface AppShellProps {
  activeNav: NavDestinationId;
  onSelectNav: (nav: NavDestinationId) => void;
  theme?: ThemeMode;
  onToggleTheme?: () => void;
  locale: Locale;
  onToggleLocale: () => void;
  bridgeHealthy: boolean | null;
  relayProfile?: RelayProfileMode;
  deviceAlias?: string;
  topBarAction?: React.ReactNode;
  children: React.ReactNode;
}

/**
 * CrocFlow application shell:
 * - Sticky header with brand mark, 5-tab navigation, theme & locale toggles, and PWA install action.
 * - Single-line compact status subbar for bridge health, device alias, and relay profile.
 * - Thumb-friendly bottom tab bar on mobile/tablet (< lg).
 */
export const AppShell: React.FC<AppShellProps> = ({
  activeNav,
  onSelectNav,
  theme = "light",
  onToggleTheme,
  locale,
  onToggleLocale,
  bridgeHealthy,
  relayProfile,
  deviceAlias,
  topBarAction,
  children,
}) => {
  const t = getTranslations(locale);
  const destinations = getNavDestinations(locale);
  const isLocalLab = relayProfile === "local-dual" || relayProfile === "local-lab";
  const androidDirectTcp = hasNativeDirectTcp();

  const bridgeLabel = androidDirectTcp
    ? t.common.bridgeAndroidDirect
    : bridgeHealthy === null
      ? t.common.bridgeConnecting
      : bridgeHealthy
        ? t.common.bridgeLocal
        : t.common.bridgeDisconnected;

  const bridgeDotClass = androidDirectTcp
    ? "bg-[var(--cf-success)]"
    : bridgeHealthy === null
      ? "bg-[var(--cf-warning)]"
      : bridgeHealthy
        ? "bg-[var(--cf-success)]"
        : "bg-[var(--cf-danger)]";

  return (
    <div className="min-h-dvh bg-[var(--cf-bg)] text-[var(--cf-text)] antialiased">
      <a href="#main-content" className="cf-skip-link">
        {t.common.skipToMain}
      </a>

      {/* Sticky Header + Compact Status Subbar */}
      <header className="sticky top-0 z-40 border-b border-[var(--cf-border)] bg-[var(--cf-surface)]">
        <div className="mx-auto flex h-16 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
          <a
            href="#send"
            onClick={(e) => {
              e.preventDefault();
              onSelectNav("send");
            }}
            className="group flex shrink-0 items-center gap-2.5 rounded-xl p-1 no-underline"
            aria-label={t.common.homeAria}
          >
            <span className="flex h-9 w-9 items-center justify-center">
              <svg
                viewBox="0 0 512 512"
                className="h-9 w-9"
                aria-hidden="true"
                focusable="false"
                fill="none"
              >
                <defs>
                  <linearGradient id="cf-nav-bg" x1="64" y1="32" x2="448" y2="480" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="#1E293B" />
                    <stop offset="100%" stopColor="#0F172A" />
                  </linearGradient>
                  <linearGradient id="cf-nav-alpha" x1="176" y1="215" x2="338" y2="215" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="#38BDF8" />
                    <stop offset="100%" stopColor="#60A5FA" />
                  </linearGradient>
                  <linearGradient id="cf-nav-beta" x1="176" y1="297" x2="338" y2="297" gradientUnits="userSpaceOnUse">
                    <stop offset="0%" stopColor="#22C55E" />
                    <stop offset="100%" stopColor="#4ADE80" />
                  </linearGradient>
                </defs>
                <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#cf-nav-bg)" stroke="#334155" strokeWidth="12" />
                <path
                  d="M256 102 L388 156 V264 C388 334 332 384 256 410 C180 384 124 334 124 264 V156 Z"
                  fill="#172554"
                  fillOpacity="0.6"
                  stroke="#3B82F6"
                  strokeWidth="26"
                  strokeLinejoin="round"
                />
                <path d="M178 186 H294 L338 215 L294 244 H178 L214 215 Z" fill="url(#cf-nav-alpha)" />
                <path d="M178 268 H294 L338 297 L294 326 H178 L214 297 Z" fill="url(#cf-nav-beta)" />
              </svg>
            </span>
            <span className="text-lg font-extrabold tracking-tight text-[var(--cf-text)]">
              CrocFlow
            </span>
            <span className="hidden rounded-md border border-[var(--cf-border)] bg-[var(--cf-surface-muted)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[var(--cf-text-muted)] sm:inline-block">
              E2E · v11
            </span>
          </a>

          {/* Desktop Primary Nav */}
          <nav
            aria-label={t.common.mainNavAria}
            className="hidden items-center gap-1 lg:flex"
          >
            {destinations.map((item) => {
              const Icon = NAV_ICONS[item.id];
              const isActive = item.id === activeNav;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => onSelectNav(item.id)}
                  aria-current={isActive ? "page" : undefined}
                  className={`inline-flex min-h-[40px] items-center gap-2 rounded-xl px-3.5 text-xs font-semibold whitespace-nowrap transition-colors ${
                    isActive
                      ? "bg-[var(--cf-primary)] text-[var(--cf-on-primary)]"
                      : "text-[var(--cf-text-muted)] hover:bg-[var(--cf-surface-muted)] hover:text-[var(--cf-text)]"
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{item.shortLabel}</span>
                </button>
              );
            })}
          </nav>

          {/* Header Utility Controls */}
          <div className="flex shrink-0 items-center gap-2">
            {onToggleTheme && (
              <button
                type="button"
                onClick={onToggleTheme}
                aria-label={theme === "dark" ? t.common.switchToLight : t.common.switchToDark}
                title={theme === "dark" ? t.common.switchToLight : t.common.switchToDark}
                className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-muted)]"
              >
                {theme === "dark" ? (
                  <Sun className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Moon className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            )}

            <button
              type="button"
              onClick={onToggleLocale}
              aria-label={t.common.switchLang}
              title={t.common.switchLang}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-[var(--cf-border-strong)] bg-[var(--cf-surface)] px-3 text-xs font-semibold text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-muted)]"
            >
              <Globe className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{locale.toUpperCase()}</span>
            </button>

            {topBarAction}
          </div>
        </div>

        {/* Compact Single-Line Status Subbar */}
        <div className="border-t border-[var(--cf-border)] bg-[var(--cf-surface-muted)]">
          <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 overflow-x-auto px-4 py-1.5 text-xs sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <span className="inline-flex shrink-0 items-center gap-1.5 text-[var(--cf-text-muted)]">
                <span
                  className={`h-2 w-2 shrink-0 rounded-full ${bridgeDotClass}`}
                  aria-hidden="true"
                />
                <span className="font-mono text-[11px] tabular-nums">{bridgeLabel}</span>
              </span>

              {deviceAlias && (
                <span className="hidden min-w-0 items-center gap-1.5 border-l border-[var(--cf-border-strong)] pl-3 text-[11px] text-[var(--cf-text-muted)] sm:inline-flex">
                  <span className="max-w-[180px] truncate font-medium text-[var(--cf-text)]">
                    {deviceAlias}
                  </span>
                </span>
              )}
            </div>

            {relayProfile && (
              <button
                type="button"
                onClick={() => onSelectNav("relays")}
                title={t.common.relayManageHint}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg px-2 py-0.5 text-[11px] font-medium text-[var(--cf-text)] transition-colors hover:bg-[var(--cf-surface-hover)]"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    isLocalLab ? "bg-[var(--cf-info)]" : "bg-[var(--cf-success)]"
                  }`}
                  aria-hidden="true"
                />
                <span>
                  {t.common.relayStatusPill}:{" "}
                  {isLocalLab ? t.common.relayLocalLabel : t.common.relayPublicLabel}
                </span>
              </button>
            )}
          </div>
        </div>
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto max-w-7xl px-4 pb-24 pt-5 outline-none sm:px-6 lg:pb-12"
      >
        {children}
      </main>

      {/* Mobile Bottom Navigation */}
      <nav
        aria-label={t.common.mobileNavAria}
        className="pb-safe fixed bottom-0 left-0 right-0 z-40 grid grid-cols-5 gap-1 border-t border-[var(--cf-border)] bg-[var(--cf-surface)] px-1.5 pt-1.5 lg:hidden"
      >
        {destinations.map((item) => {
          const Icon = NAV_ICONS[item.id];
          const isActive = item.id === activeNav;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onSelectNav(item.id)}
              aria-current={isActive ? "page" : undefined}
              className={`mb-1.5 flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-xl text-[11px] leading-none transition-colors ${
                isActive
                  ? "bg-[var(--cf-primary)] font-bold text-[var(--cf-on-primary)]"
                  : "font-medium text-[var(--cf-text-muted)] hover:bg-[var(--cf-surface-muted)] hover:text-[var(--cf-text)]"
              }`}
            >
              <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
              <span className="whitespace-nowrap">{item.shortLabel}</span>
            </button>
          );
        })}
      </nav>
    </div>
  );
};
