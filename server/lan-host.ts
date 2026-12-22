import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import type { IncomingMessage, RequestListener } from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import selfsigned from "selfsigned";
import type { LanHostStatus } from "../src/lib/lan-host.ts";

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
}

export interface ResolvedLanHostOptions {
  enabled: boolean;
  port: number;
  bindHost: string;
  certDir: string;
}

export const DEFAULT_LAN_HOST_PORT = 3443;

const EMPTY_STATUS: LanHostStatus = {
  running: false,
  joinUrl: null,
  addresses: [],
  port: null,
  host: null,
  certFingerprint: null,
};

/** Snapshot used while the LAN Host is off (and in runtime config before it starts). */
export function emptyLanHostStatus(): LanHostStatus {
  return { ...EMPTY_STATUS, addresses: [] };
}

export function resolveLanHostOptions(input?: LanHostServerOptions): ResolvedLanHostOptions {
  const envEnabled = /^(1|true|yes|on)$/i.test((process.env.CROCFLOW_LAN_HOST ?? "").trim());
  const envPort = Number(process.env.CROCFLOW_LAN_HOST_PORT ?? "");
  const requestedPort = input?.port ?? (Number.isFinite(envPort) && envPort > 0 ? envPort : DEFAULT_LAN_HOST_PORT);
  return {
    enabled: input?.enabled ?? envEnabled,
    port: Number.isFinite(requestedPort) && requestedPort >= 0 ? requestedPort : DEFAULT_LAN_HOST_PORT,
    bindHost: input?.bindHost ?? process.env.CROCFLOW_LAN_HOST_BIND ?? "0.0.0.0",
    certDir:
      input?.certDir ??
      process.env.CROCFLOW_LAN_HOST_CERT_DIR ??
      path.join(os.homedir(), ".crocflow", "lan-host"),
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
    this.server = null;
    this.status = { ...EMPTY_STATUS, addresses: [] };
    if (!server) return;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    });
  }

  private async startListener(): Promise<LanHostStatus> {
    const { options, app, onUpgrade, log } = this.config;
    const lanAddresses = enumerateLanAddresses();
    // A machine with no LAN interface (CI, airplane mode) still gets a usable
    // loopback join address instead of a broken host.
    const addresses = lanAddresses.length > 0 ? lanAddresses : ["127.0.0.1"];

    try {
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
      };
      log?.(`[lan-host] listening on https://${options.bindHost}:${port} (join: ${this.status.joinUrl})`);
      return this.statusSnapshot();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.status = { ...EMPTY_STATUS, addresses: [], error: message };
      log?.(`[lan-host] failed to start: ${message}`);
      throw error;
    }
  }
}
