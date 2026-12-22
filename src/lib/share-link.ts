import { isCodephrase } from "../protocol/croc/codephrase";
import type { RelayHint } from "./relay-manager";

export type ShareLinkMode = "standard" | "enhanced";

export interface ShareLinkPayload {
  codephrase: string;
  mode?: ShareLinkMode;
  relay: RelayHint | null;
}

export function sanitizeCodephraseInput(raw: string): string {
  let clean = raw.trim();
  if (/^croc\s+/i.test(clean)) {
    clean = clean.replace(/^croc\s+(?:send\s+)?/i, "").trim();
  }
  clean = clean.replace(/[\s_]+/g, "-");
  clean = clean.replace(/[^a-zA-Z0-9-]/g, "");
  clean = clean.replace(/-{2,}/g, "-");
  return clean.toLowerCase();
}

function normalizeMode(value: string | null | undefined): ShareLinkMode | undefined {
  return value === "standard" || value === "enhanced" ? value : undefined;
}

/** Rejects hosts that could smuggle a URL or inject extra query parameters. */
function isSafeRelayHost(host: string): boolean {
  return (
    host.length > 0 &&
    !host.includes("://") &&
    !/[/?#@\s\\]/.test(host) &&
    /^[a-zA-Z0-9.:[\]-]+$/.test(host)
  );
}

function isSafeRelayPort(port: string): boolean {
  return /^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

function normalizeRelayHint(host: string | null, port: string | null, password: string | null): RelayHint | null {
  const cleanHost = host?.trim() ?? "";
  const cleanPort = port?.trim() ?? "";
  if (!isSafeRelayHost(cleanHost) || !isSafeRelayPort(cleanPort)) return null;
  return { host: cleanHost, port: cleanPort, password: password ?? "" };
}

/** Builds the shareable receive link carrying the codephrase, mode, and optional relay hint. */
export function buildShareLink(params: {
  origin: string;
  codephrase: string;
  mode: ShareLinkMode;
  relay?: RelayHint | null;
}): string {
  const { origin, codephrase, mode, relay } = params;
  let link = `${origin}/?code=${encodeURIComponent(codephrase.trim())}&mode=${mode}`;
  if (relay && isSafeRelayHost(relay.host) && isSafeRelayPort(relay.port)) {
    link += `&relayHost=${encodeURIComponent(relay.host)}&relayPort=${encodeURIComponent(relay.port)}`;
    if (relay.password) link += `&relayPass=${encodeURIComponent(relay.password)}`;
  }
  return link;
}

/**
 * Reads a codephrase, mode, and optional relay hint from a share link, a plain
 * Codephrase, or a terminal command such as `croc send <codephrase>`. Returns
 * null when no valid codephrase can be found. A malformed relay hint is
 * ignored so that links written before relay hints existed still work.
 */
export function parseShareLink(raw: string): ShareLinkPayload | null {
  const value = raw.trim();
  const candidates: string[] = [];
  let mode: ShareLinkMode | undefined;
  let relay: RelayHint | null = null;

  try {
    const link = new URL(value, "http://localhost/");
    for (const key of ["code", "codephrase"]) {
      const candidate = link.searchParams.get(key);
      if (candidate) candidates.push(candidate);
    }
    mode = normalizeMode(link.searchParams.get("mode"));
    relay = normalizeRelayHint(
      link.searchParams.get("relayHost"),
      link.searchParams.get("relayPort"),
      link.searchParams.get("relayPass"),
    );

    // Also accept app links that put their query string in the URL fragment.
    const hashQuery = link.hash.match(/[?&](?:code|codephrase)=([^&]+)/i)?.[1];
    if (hashQuery) candidates.push(decodeURIComponent(hashQuery.replace(/\+/g, "%20")));
    const hashMode = normalizeMode(link.hash.match(/[?&]mode=(standard|enhanced)(?:&|$)/i)?.[1]?.toLowerCase());
    if (hashMode) mode = hashMode;
  } catch {
    // Plain codephrases are not URLs; validate them below.
  }

  candidates.push(value);
  for (const candidate of candidates) {
    const codephrase = sanitizeCodephraseInput(candidate);
    if (isCodephrase(codephrase)) return { codephrase, mode, relay };
  }
  return null;
}
