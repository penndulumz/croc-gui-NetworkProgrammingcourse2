import React from "react";
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  BookOpen,
  Clock,
  Globe,
  Network,
} from "lucide-react";
import {
  getNavDestinations,
  type NavDestinationId,
} from "../types/navigation";
import type { ThemeMode } from "../lib/theme";
import type { RelayProfileMode } from "../lib/relay-manager";
import type { Locale } from "../lib/i18n";
import { getTranslations } from "../lib/i18n";
import { BitMascot } from "./BitMascot";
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
  /** Kept for API compatibility; the Cartoon Clubhouse skin is light-only. */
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
 * "Cartoon Clubhouse" application shell:
 * - Sticky paper navbar (2px ink rule) with the Bit logo, tabs and quick toggles.
 * - 1240px content column on a dotted cream page.
 * - Thumb-friendly bottom tab bar on small screens.
 */
export const AppShell: React.FC<AppShellProps> = ({
  activeNav,
  onSelectNav,
  locale,
  onToggleLocale,
  bridgeHealthy,
  relayProfile,
  deviceAlias,
  topBarAction,
  children,
}) => {
  const t = getTranslations(locale);
  const vi = locale === "vi";
  const destinations = getNavDestinations(locale);
  const isLocalLab = relayProfile === "local-dual" || relayProfile === "local-lab";
  const androidDirectTcp = hasNativeDirectTcp();

  const bridgeLabel = androidDirectTcp
    ? vi ? "Android · TCP Relay trực tiếp" : "Android · Direct Relay TCP"
    : bridgeHealthy === null
      ? vi ? "Đang gọi bridge…" : "Connecting bridge…"
      : bridgeHealthy
        ? vi ? "Bridge cục bộ · cổng 3000" : "Local bridge · port 3000"
        : vi ? "Chưa kết nối bridge" : "Bridge disconnected";
  const bridgeDot = androidDirectTcp
    ? "#5e9b6e"
    : bridgeHealthy === null ? "#ffcf56" : bridgeHealthy ? "#5e9b6e" : "#ed805d";

  return (
    <div className="min-h-screen text-[#29352d] antialiased">
      <a href="#main-content" className="cc-skip-link">
        {vi ? "Bỏ qua, tới nội dung chính" : "Skip to main content"}
      </a>

      {/* Navbar */}
      <header className="sticky top-0 z-40 border-b-2 border-[#29352d] bg-[#fffdf6]">
        <div className="mx-auto flex h-[64px] max-w-[1240px] items-center justify-between gap-3 px-4 sm:px-6">
          <a
            href="#send"
            onClick={(e) => {
              e.preventDefault();
              onSelectNav("send");
            }}
            className="group flex shrink-0 items-center gap-2.5 rounded-xl p-1 no-underline"
            aria-label={vi ? "CrocFlow — về trang Gửi" : "CrocFlow — go to Send"}
          >
            <span className="flex h-10 w-10 items-center justify-center rounded-[11px] border-2 border-[#29352d] bg-[#e2edd8] shadow-[2px_3px_0_#29352d] transition-transform group-hover:-rotate-6">
              <BitMascot variant="head" className="h-8 w-8" />
            </span>
            <span className="text-[19px] font-black leading-none tracking-[-0.04em] text-[#29352d]">
              CrocFlow
            </span>
            <span className="hidden -rotate-3 rounded-md border-2 border-[#29352d] bg-[#ffcf56] px-1.5 py-0.5 font-mono text-[10px] font-bold leading-none text-[#29352d] shadow-[1px_2px_0_#29352d] sm:inline-block">
              E2E · v11
            </span>
          </a>

          {/* Desktop tabs */}
          <nav
            aria-label={vi ? "Điều hướng chính" : "Main navigation"}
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
                  className="cc-tab"
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{item.shortLabel}</span>
                </button>
              );
            })}
          </nav>

          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onToggleLocale}
              aria-label={t.common.switchLang}
              title={t.common.switchLang}
              className="cc-btn cc-btn--paper cc-btn--sm"
            >
              <Globe className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{locale.toUpperCase()}</span>
            </button>

            {topBarAction}
          </div>
        </div>
      </header>

      {/* Status strip */}
      <div className="mx-auto flex max-w-[1240px] flex-wrap items-center gap-2 px-4 pt-5 sm:px-6">
        <span className="cc-pill" style={{ background: "#fffdf6" }}>
          <span className="cc-pill__dot" style={{ background: bridgeDot }} aria-hidden="true" />
          <span className="font-mono text-[11px] tabular-nums">{bridgeLabel}</span>
        </span>
        {deviceAlias && (
          <span className="cc-pill" style={{ background: "#f6c6b7" }}>
            <span className="cc-pill__dot" style={{ background: "#e9876a" }} aria-hidden="true" />
            <span className="max-w-[180px] truncate">{deviceAlias}</span>
          </span>
        )}
        {relayProfile && (
          <button
            type="button"
            onClick={() => onSelectNav("relays")}
            className="cc-pill cursor-pointer"
            title={vi ? "Bấm để xem cấu hình relay" : "Click to manage relays"}
            style={{ background: isLocalLab ? "#d3eac9" : "#b4d3ef" }}
          >
            <span className="cc-pill__dot" aria-hidden="true" />
            <span>Relay: {isLocalLab ? "Local Lab" : vi ? "Công cộng" : "Public"}</span>
          </button>
        )}
      </div>

      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto max-w-[1240px] px-4 pb-28 pt-5 outline-none sm:px-6 lg:pb-16"
      >
        {children}
      </main>

      {/* Mobile bottom tab bar */}
      <nav
        aria-label={vi ? "Thanh điều hướng di động" : "Mobile navigation"}
        className="pb-safe fixed bottom-0 left-0 right-0 z-40 grid grid-cols-5 gap-1 border-t-2 border-[#29352d] bg-[#fffdf6] px-1.5 pt-1.5 lg:hidden"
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
              className={`mb-1.5 flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-[11px] border-2 text-[11px] leading-none transition-transform ${
                isActive
                  ? "border-[#29352d] bg-[#ffcf56] font-extrabold text-[#29352d] shadow-[2px_3px_0_#29352d]"
                  : "border-transparent font-semibold text-[#465447] active:translate-y-0.5"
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