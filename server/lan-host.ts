import { createHash, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, RequestListener } from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import selfsigned from "selfsigned";
import type { LanHostStatus } from "../src/lib/lan-host.ts";
import { PUBLIC_CROC_DEFAULT_PASS } from "./bridge-allowlist.ts";
import { CrocRelay, DEFAULT_CROC_RELAY_PORTS } from "./croc-relay.ts";

/**
 * LAN Host: a second HTTPS listener on the local network that serves the same
 * express app and WebSocket endpoints as the loopback/desktop listener.
 *
 * HTTPS is mandatory rather than cosmetic: browsers only expose
 * `crypto.subtle` in a secure context, so `http://192.168.x.x:port` cannot run
 * PAKE/PBKDF2/AES-GCM and every transfer fails. The self-signed certificate is
 * generated once, persisted, and reused across restarts.
 */
export interface LanHostServerOptions {
  enabled?: boolean;
  /** HTTPS port. 0 asks the OS for an ephemeral port. */
  port?: number;
  /** Interface to bind. Defaults to 0.0.0.0 so peers on the LAN can reach it. */
  bindHost?: string;
  /** Directory holding the generated certificate. Defaults to `<home>/.crocflow/lan-host`. */
  certDir?: string;
  /**
   * Per-launch secret the desktop shell uses to start/stop the host over
   * loopback HTTP. Absent means the control routes stay disabled, so a plain
   * `npm run dev` server exposes a read-only LAN Host like before.
   */
  controlToken?: string | null;
  /** Control port first, then data ports, for the embedded Croc relay. */
  relayPorts?: number[];
  /** Embedded Croc relay admission password. Defaults to Croc's `pass123`. */
  relayPassword?: string;
}

export interface ResolvedLanHostOptions {
  enabled: boolean;
  port: number;
  bindHost: string;
  certDir: string;
  controlToken: string | null;
  relayPorts: number[];
  relayPassword: string;
}

export const DEFAULT_LAN_HOST_PORT = 3443;

const EMPTY_STATUS: LanHostStatus = {
  running: false,
  joinUrl: null,
  addresses: [],
  port: null,
  host: null,
  certFingerprint: null,
  relay: null,
};

/** Snapshot used while the LAN Host is off (and in runtime config before it starts). */
export function emptyLanHostStatus(): LanHostStatus {
  return { ...EMPTY_STATUS, addresses: [] };
}

export function resolveLanHostOptions(input?: LanHostServerOptions): ResolvedLanHostOptions {
  const envEnabled = /^(1|true|yes|on)$/i.test((process.env.CROCFLOW_LAN_HOST ?? "").trim());
  const envPort = Number(process.env.CROCFLOW_LAN_HOST_PORT ?? "");
  const requestedPort = input?.port ?? (Number.isFinite(envPort) && envPort > 0 ? envPort : DEFAULT_LAN_HOST_PORT);
  const requestedToken = input?.controlToken ?? process.env.CROCFLOW_LAN_HOST_TOKEN ?? "";
  const rawRelayPorts = (process.env.CROCFLOW_LAN_RELAY_PORTS ?? "").trim();
  const envRelayPorts = rawRelayPorts
    ? rawRelayPorts
        .split(",")
        .map((port) => Number(port.trim()))
        .filter((port) => Number.isInteger(port) && port >= 0 && port <= 65535)
    : [];
  const requestedRelayPorts =
    input?.relayPorts ?? (envRelayPorts.length > 0 ? envRelayPorts : DEFAULT_CROC_RELAY_PORTS);
  return {
    enabled: input?.enabled ?? envEnabled,
    port: Number.isFinite(requestedPort) && requestedPort >= 0 ? requestedPort : DEFAULT_LAN_HOST_PORT,
    bindHost: input?.bindHost ?? process.env.CROCFLOW_LAN_HOST_BIND ?? "0.0.0.0",
    certDir:
      input?.certDir ??
      process.env.CROCFLOW_LAN_HOST_CERT_DIR ??
      path.join(os.homedir(), ".crocflow", "lan-host"),
    controlToken: String(requestedToken).trim() || null,
    relayPorts:
      requestedRelayPorts.length > 0 ? [...requestedRelayPorts] : [...DEFAULT_CROC_RELAY_PORTS],
    relayPassword:
      String(input?.relayPassword ?? process.env.CROCFLOW_LAN_RELAY_PASSWORD ?? "").trim() ||
      PUBLIC_CROC_DEFAULT_PASS,
  };
}

/** Every non-internal IPv4 address this machine can be reached on, de-duplicated. */
export function enumerateLanAddresses(): string[] {
  const addresses: string[] = [];
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family !== "IPv4" || info.internal) continue;
      // 169.254/16 is a link-local fallback that is not a usable LAN address.
      if (info.address.startsWith("169.254.")) continue;
      if (!addresses.includes(info.address)) addresses.push(info.address);
    }
  }
  return addresses;
}

/** True for IPv4/IPv6 loopback, including IPv4-mapped IPv6 (`::ffff:127.0.0.1`). */
export function isLoopbackAddress(remoteAddress: string | null | undefined): boolean {
  const address = (remoteAddress ?? "").trim().toLowerCase();
  if (!address) return false;
  if (address === "::1" || address === "0:0:0:0:0:0:0:1") return true;
  if (address.startsWith("::ffff:")) return isLoopbackAddress(address.slice("::ffff:".length));
  return /^127\./.test(address);
}

export type LanHostControlAuthResult =
  | { ok: true }
  | { ok: false; status: number; error: string };

function constantTimeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Authorizes a LAN Host start/stop request.
 *
 * Two independent gates: the request must come from this machine (loopback) and
 * must carry the per-launch bearer token the desktop shell generated. Either
 * one alone would be too weak — any device on the LAN can reach the listener,
 * and any page on this machine can send a request without the token.
 */
export function authorizeLanHostControl(input: {
  remoteAddress?: string | null;
  authorization?: string | null;
  expectedToken?: string | null;
}): LanHostControlAuthResult {
  const expected = (input.expectedToken ?? "").trim();
  if (!expected) {
    return { ok: false, status: 404, error: "LAN Host control is not enabled on this server." };
  }
  if (!isLoopbackAddress(input.remoteAddress)) {
    return {
      ok: false,
      status: 403,
      error: "LAN Host control is only available from the machine running it.",
    };
  }
  const header = (input.authorization ?? "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) {
    return { ok: false, status: 401, error: "LAN Host control requires the per-launch token." };
  }
  if (!constantTimeEqual(match[1].trim(), expected)) {
    return { ok: false, status: 401, error: "LAN Host control token is not valid." };
  }
  return { ok: true };
}

/**
 * Turns a bind failure into a message a user can act on. The raw Node error
 * (`listen EADDRINUSE: address already in use 0.0.0.0:3443`) is accurate but
 * does not say what to do about it.
 */
export function describeLanHostStartError(error: unknown, port: number): string {
  const code = (error as { code?: unknown } | null)?.code;
  const reported = Number((error as { port?: unknown } | null)?.port);
  const portLabel = Number.isFinite(reported) && reported > 0 ? reported : port;
  if (code === "EADDRINUSE") {
    return `Port ${portLabel} is already in use. Close the program using it (another CrocFlow window or a local relay) and try again.`;
  }
  if (code === "EACCES") {
    return `Port ${portLabel} cannot be opened by this user. Choose a port above 1024 or run with the required permissions.`;
  }
  return error instanceof Error ? error.message : String(error);
}

/** True while a process with this pid exists (EPERM means it exists but is not ours). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ParentWatchOptions {
  pid: number;
  /** Poll interval. Defaults to 2 s, which is fast enough to free the port on a crash. */
  intervalMs?: number;
  isAlive?: (pid: number) => boolean;
  onExit: () => void;
}

/**
 * Calls `onExit` once the spawning process disappears. The desktop shell kills
 * the server on a clean quit; this covers a crashed or force-killed shell, so a
 * LAN Host listener is never left running without its app.
 */
export function watchParentExit(options: ParentWatchOptions): () => void {
  const isAlive = options.isAlive ?? isProcessAlive;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || isAlive(options.pid)) return;
    stopped = true;
    clearInterval(timer);
    options.onExit();
  }, options.intervalMs ?? 2000);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

function certificateFingerprint(pem: string): string {
  return createHash("sha256").update(pem).digest("hex");
}

function sameAddressSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

interface CertificateMaterial {
  key: string;
  cert: string;
  fingerprint: string;
}

/**
 * Loads the persisted certificate when it still covers the current address set,
 * otherwise mints a new one with IP SANs for every LAN address. Reusing the
 * material keeps the browser interstitial a one-time-per-device event.
 */
async function loadOrCreateCertificate(
  certDir: string,
  addresses: string[],
): Promise<CertificateMaterial> {
  const keyPath = path.join(certDir, "key.pem");
  const certPath = path.join(certDir, "cert.pem");
  const metaPath = path.join(certDir, "meta.json");

  try {
    const [key, cert, metaRaw] = await Promise.all([
      readFile(keyPath, "utf8"),
      readFile(certPath, "utf8"),
      readFile(metaPath, "utf8"),
    ]);
    const meta = JSON.parse(metaRaw) as { addresses?: unknown };
    if (Array.isArray(meta.addresses) && sameAddressSet(meta.addresses.map(String), addresses)) {
      return { key, cert, fingerprint: certificateFingerprint(cert) };
    }
  } catch {
    // Missing or unreadable material: fall through and generate a fresh pair.
  }

  const altNames = [
    { type: 2, value: "localhost" },
    { type: 7, value: "127.0.0.1" },
    { type: 7, value: "::1" },
    ...addresses.map((address) => ({ type: 7, value: address })),
  ];
  const pems = selfsigned.generate([{ name: "commonName", value: "CrocFlow LAN Host" }], {
    days: 3650,
    keySize: 2048,
    algorithm: "sha256",
    extensions: [
      { name: "basicConstraints", cA: false },
      { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames },
    ],
  });

  await mkdir(certDir, { recursive: true });
  await writeFile(keyPath, pems.private, { mode: 0o600 });
  await chmod(keyPath, 0o600).catch(() => undefined);
  await writeFile(certPath, pems.cert, { mode: 0o644 });
  await writeFile(
    metaPath,
    `${JSON.stringify({ addresses, createdAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o644 },
  );

  return { key: pems.private, cert: pems.cert, fingerprint: certificateFingerprint(pems.cert) };
}

export type LanHostUpgradeHandler = (
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
) => void;

export interface LanHostControllerConfig {
  app: RequestListener;
  onUpgrade: LanHostUpgradeHandler;
  options: ResolvedLanHostOptions;
  log?: (message: string) => void;
}

export class LanHostController {
  private readonly config: LanHostControllerConfig;
  private server: https.Server | null = null;
  private relay: CrocRelay | null = null;
  private sockets = new Set<Duplex>();
  private status: LanHostStatus = { ...EMPTY_STATUS, addresses: [] };
  private starting: Promise<LanHostStatus> | null = null;

  constructor(config: LanHostControllerConfig) {
    this.config = config;
  }

  /** Immutable snapshot safe to embed in runtime config / JSON responses. */
  statusSnapshot(): LanHostStatus {
    return { ...this.status, addresses: [...this.status.addresses] };
  }

  /** HTTPS origins this host answers on; used by the WebSocket Origin allowlist. */
  allowedOrigins(): string[] {
    const snapshot = this.status;
    if (!snapshot.running || !snapshot.port) return [];
    return snapshot.addresses.map((address) => `https://${address}:${snapshot.port}`);
  }

  /**
   * Loopback relay endpoints while the host is running. The Bridge Server uses
   * this server-owned value (never a client request) to resolve
   * `/ws?relay=0&port=<port>` to the embedded Croc relay.
   */
  embeddedRelay(): { host: string; ports: string[]; password: string } | null {
    const relay = this.status.relay;
    if (!this.status.running || !relay) return null;
    return {
      host: "127.0.0.1",
      ports: [
        String(relay.controlPort),
        ...relay.dataPorts.map((port) => String(port)),
      ],
      password: this.config.options.relayPassword,
    };
  }

  async start(): Promise<LanHostStatus> {
    if (this.server) return this.statusSnapshot();
    if (this.starting) return this.starting;
    this.starting = this.startListener();
    try {
      return await this.starting;
    } finally {
      this.starting = null;
    }
  }

  async stop(): Promise<void> {
    const server = this.server;
    const relay = this.relay;
    this.server = null;
    this.relay = null;
    this.status = { ...EMPTY_STATUS, addresses: [] };
    if (server) {
      for (const socket of this.sockets) socket.destroy();
      this.sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
      });
    }
    await relay?.stop();
  }

  private async startEmbeddedRelay(): Promise<CrocRelay> {
    const { options, log } = this.config;
    const relay = new CrocRelay({
      bindHost: "127.0.0.1",
      ports: options.relayPorts,
      password: options.relayPassword,
      log,
    });
    try {
      await relay.start();
      return relay;
    } catch (error) {
      // The official 9009-9013 range may already belong to a local `croc relay`
      // or a second CrocFlow instance. The banner carries the actual ports, so
      // falling back to ephemeral ports keeps the host usable.
      if (!options.relayPorts.some((port) => port !== 0)) throw error;
      const message = describeLanHostStartError(error, options.relayPorts[0]);
      log?.(`[lan-host] relay ports unavailable (${message}); using ephemeral ports`);
      const fallback = new CrocRelay({
        bindHost: "127.0.0.1",
        ports: options.relayPorts.map(() => 0),
        password: options.relayPassword,
        log,
      });
      await fallback.start();
      return fallback;
    }
  }

  private async startListener(): Promise<LanHostStatus> {
    const { options, app, onUpgrade, log } = this.config;
    const lanAddresses = enumerateLanAddresses();
    // A machine with no LAN interface (CI, airplane mode) still gets a usable
    // loopback join address instead of a broken host.
    const addresses = lanAddresses.length > 0 ? lanAddresses : ["127.0.0.1"];
    let relay: CrocRelay | null = null;

    try {
      relay = await this.startEmbeddedRelay();
      this.relay = relay;
      const relayStatus = relay.status()!;

      const material = await loadOrCreateCertificate(options.certDir, addresses);
      const server = https.createServer({ key: material.key, cert: material.cert }, app);
      server.on("upgrade", onUpgrade);
      // Browsers abort the TLS handshake when the user declines the interstitial;
      // that is expected, not a host failure.
      server.on("tlsClientError", () => undefined);
      server.on("connection", (socket) => {
        this.sockets.add(socket);
        socket.once("close", () => this.sockets.delete(socket));
      });

      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off("listening", onListening);
          reject(error);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(options.port, options.bindHost);
      });

      const bound = server.address();
      const port = typeof bound === "object" && bound ? bound.port : options.port;
      this.server = server;
      this.status = {
        running: true,
        joinUrl: `https://${addresses[0]}:${port}/`,
        addresses,
        port,
        host: options.bindHost,
        certFingerprint: material.fingerprint,
        relay: {
          controlPort: relayStatus.controlPort,
          dataPorts: [...relayStatus.dataPorts],
        },
      };
      log?.(`[lan-host] listening on https://${options.bindHost}:${port} (join: ${this.status.joinUrl})`);
      log?.(
        `[lan-host] embedded Croc relay on 127.0.0.1:${relayStatus.controlPort} ` +
          `(data: ${relayStatus.dataPorts.join(",")})`,
      );
      return this.statusSnapshot();
    } catch (error) {
      await relay?.stop();
      this.relay = null;
      const message = describeLanHostStartError(error, options.port);
      this.status = { ...EMPTY_STATUS, addresses: [], error: message };
      log?.(`[lan-host] failed to start: ${message}`);
      throw error;
    }
  }
}
