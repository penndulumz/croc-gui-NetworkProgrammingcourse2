import { useState, useEffect, useCallback, useRef } from "react";

interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{
    outcome: "accepted" | "dismissed";
    platform: string;
  }>;
  prompt(): Promise<void>;
}

declare global {
  interface WindowEventMap {
    beforeinstallprompt: BeforeInstallPromptEvent;
  }
}

type InstalledWindow = Window & {
  Capacitor?: { isNativePlatform?: () => boolean };
  CrocDirectTcp?: unknown;
  crocDesktop?: unknown;
  MSStream?: unknown;
};

type InstalledNavigator = Navigator & {
  standalone?: boolean;
  getInstalledRelatedApps?: () => Promise<unknown[]>;
};

const DISPLAY_MODE_QUERIES = [
  "(display-mode: standalone)",
  "(display-mode: window-controls-overlay)",
  "(display-mode: minimal-ui)",
] as const;

function detectInstalledApp(): boolean {
  if (typeof window === "undefined") return false;
  const win = window as InstalledWindow;
  const nav = window.navigator as InstalledNavigator;

  if (typeof window.matchMedia === "function") {
    for (const query of DISPLAY_MODE_QUERIES) {
      if (window.matchMedia(query).matches) return true;
    }
  }

  if (nav.standalone === true) return true;

  try {
    if (win.Capacitor?.isNativePlatform?.() === true) return true;
  } catch {
    // Ignore malformed Capacitor bridge
  }
  if (win.CrocDirectTcp !== undefined) return true;
  if (win.crocDesktop !== undefined) return true;

  if (typeof nav.userAgent === "string" && nav.userAgent.includes("Electron")) {
    return true;
  }

  return false;
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const confirmedInstalledRef = useRef(false);
  const [isInstalled, setIsInstalled] = useState<boolean>(() => detectInstalledApp());

  const isIOS =
    typeof navigator !== "undefined" &&
    /iPad|iPhone|iPod/.test(navigator.userAgent) &&
    !(window as InstalledWindow).MSStream;

  useEffect(() => {
    let cancelled = false;

    const syncInstalled = () => {
      if (cancelled) return;
      if (confirmedInstalledRef.current || detectInstalledApp()) {
        setIsInstalled(true);
      } else {
        setIsInstalled(false);
      }
    };

    const handleBeforeInstall = (e: BeforeInstallPromptEvent) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };

    const handleInstalled = () => {
      confirmedInstalledRef.current = true;
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener("beforeinstallprompt", handleBeforeInstall);
    window.addEventListener("appinstalled", handleInstalled);

    const mediaQueries =
      typeof window.matchMedia === "function"
        ? DISPLAY_MODE_QUERIES.map((q) => window.matchMedia(q))
        : [];
    for (const mq of mediaQueries) {
      mq.addEventListener("change", syncInstalled);
    }

    const nav = window.navigator as InstalledNavigator;
    if (typeof nav.getInstalledRelatedApps === "function") {
      void nav
        .getInstalledRelatedApps()
        .then((apps) => {
          if (!cancelled && Array.isArray(apps) && apps.length > 0) {
            confirmedInstalledRef.current = true;
            setIsInstalled(true);
          }
        })
        .catch(() => {
          // Ignore browsers where getInstalledRelatedApps throws in non-top-level contexts
        });
    }

    return () => {
      cancelled = true;
      window.removeEventListener("beforeinstallprompt", handleBeforeInstall);
      window.removeEventListener("appinstalled", handleInstalled);
      for (const mq of mediaQueries) {
        mq.removeEventListener("change", syncInstalled);
      }
    };
  }, []);

  const promptInstall = useCallback(async () => {
    if (!deferredPrompt) return false;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === "accepted") {
      confirmedInstalledRef.current = true;
      setIsInstalled(true);
    }
    setDeferredPrompt(null);
    return outcome === "accepted";
  }, [deferredPrompt]);

  return {
    canInstall: !!deferredPrompt && !isInstalled,
    isInstalled,
    isIOS: isIOS && !isInstalled,
    promptInstall,
  };
}

export function useOnlineStatus(): boolean {
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  return isOnline;
}
