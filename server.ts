import express, { type Request, type Response } from "express";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import {
  parseBridgeConfig,
  resolveAllowedTarget,
  type BridgeConfig,
} from "./server/bridge-allowlist.ts";
import {
  isValidLocalChannel,
  isValidRoomId,
  LocalDualRelayNode,
} from "./server/local-dual-relay.ts";
import {
  authorizeLanHostControl,
  describeLanHostStartError,
  emptyLanHostStatus,
  LanHostController,
  resolveLanHostOptions,
  watchParentExit,
  type LanHostServerOptions,
  type LanHostUpgradeHandler,
} from "./server/lan-host.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Page origins of the Capacitor Android WebView allowed to call the HTTP API cross-origin. */
export const NATIVE_SHELL_ORIGINS: ReadonlySet<string> = new Set([
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
]);

/** Loopback page origins: the Electron/desktop window and local dev servers. */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "[::1]", "localhost"]);

export interface WebSocketOriginCheck {
  originHeader?: string | string[];
  hostHeader?: string | string[];
  /** Additional origins this server answers on (LAN Host addresses). */
  extraOrigins?: Iterable<string>;
}

/**
 * WebSocket upgrades bypass CORS, so without an explicit Origin check any page a
 * LAN user visits could use the host's relay endpoints as a proxy. Upgrades are
 * allowed when they carry no Origin (CLI clients, `ws` tests, future `croc`),
 * come from the same origin, from a native shell, from a loopback page, or from
 * one of the host's own LAN origins. Everything else is rejected.
 */
export function isAllowedWebSocketOrigin(check: WebSocketOriginCheck): boolean {
  const rawOrigin = Array.isArray(check.originHeader) ? check.originHeader[0] : check.originHeader;
  const origin = (rawOrigin ?? "").trim();
  if (!origin) return true;
  if (NATIVE_SHELL_ORIGINS.has(origin)) return true;

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;

  const rawHost = Array.isArray(check.hostHeader) ? check.hostHeader[0] : check.hostHeader;
  const requestHost = (rawHost ?? "").trim().toLowerCase();
  if (requestHost && parsed.host.toLowerCase() === requestHost) return true;

  if (LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) return true;

  const normalized = origin.toLowerCase();
  for (const allowed of check.extraOrigins ?? []) {
    if (allowed.toLowerCase() === normalized) return true;
  }
  return false;
}

export interface CrocFlowServerOptions {
  port?: number;
  host?: string;
  useViteDev?: boolean;
  bridgeConfig?: BridgeConfig;
  /** LAN Host: a second HTTPS listener that serves the same app on the LAN. */
  lanHost?: LanHostServerOptions;
}

function measureTcpRtt(host: string, port: number, timeoutMs = 2500): Promise<{ ok: boolean; rttMs: number | null; error?: string }> {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = net.createConnection({ host, port });
    let settled = false;

    const finish = (result: { ok: boolean; rttMs: number | null; error?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      finish({ ok: true, rttMs: Math.round((performance.now() - started) * 10) / 10 });
    });
    socket.once("timeout", () => {
      finish({ ok: false, rttMs: null, error: "Connection timed out" });
    });
    socket.once("error", (err) => {
      finish({ ok: false, rttMs: null, error: err.message });
    });
  });
}

export async function createCrocFlowServer(options: CrocFlowServerOptions = {}) {
  const bridgeConfig = options.bridgeConfig ?? parseBridgeConfig(process.env);
  if (bridgeConfig.configError) {
    console.error(`[bridge] relay configuration error: ${bridgeConfig.configError}`);
  }
  const dualRelayNode = new LocalDualRelayNode();
  const lanHostOptions = resolveLanHostOptions(options.lanHost);
  let lanHostController: LanHostController | null = null;
  const app = express();

  app.disable("x-powered-by");

  // Narrow CORS for the HTTP API only (/healthz, /api/*), so the Capacitor
  // Android WebView (page origin http(s)://localhost or capacitor://localhost)
  // can reach a Bridge Server on the LAN. WebSocket upgrades (/ws, /ws-dual)
  // bypass Express and keep their own allowlist checks.
  app.use((req, res, next) => {
    if (req.path !== "/healthz" && !req.path.startsWith("/api/")) {
      next();
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === "string" && NATIVE_SHELL_ORIGINS.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
      if (req.headers["access-control-request-private-network"] === "true") {
        res.setHeader("Access-Control-Allow-Private-Network", "true");
      }
    }
    res.append("Vary", "Origin");
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  const lanHostSnapshot = () => lanHostController?.statusSnapshot() ?? emptyLanHostStatus();

  /** The embedded relay is server-owned; clients never contribute host or ports. */
  const effectiveBridgeConfig = (): BridgeConfig => {
    const embedded = lanHostController?.embeddedRelay() ?? null;
    if (!embedded) return bridgeConfig;
    return {
      ...bridgeConfig,
      embeddedRelay: { host: embedded.host, ports: embedded.ports },
    };
  };

  const buildRuntimeConfig = () => {
    const embedded = lanHostController?.embeddedRelay() ?? null;
    if (embedded) {
      // Exactly one relay while the LAN Host is active, so Standard Mode index 0
      // resolves to the embedded relay on every peer.
      return {
        bridgeURL: "/ws",
        localDualRelayURL: "/ws-dual",
        relayAddresses: [`${embedded.host}:${embedded.ports[0]}`],
        relayPassword: embedded.password,
        embeddedRelay: true,
        configError: null,
        lanHost: lanHostSnapshot(),
      };
    }
    const controlPort = bridgeConfig.allowedPorts[0] || "9009";
    return {
      bridgeURL: "/ws",
      localDualRelayURL: "/ws-dual",
      relayAddresses: bridgeConfig.relayHosts.map((host) => `${host}:${controlPort}`),
      relayPassword: bridgeConfig.relayPassword,
      embeddedRelay: false,
      configError: bridgeConfig.configError ?? null,
      lanHost: lanHostSnapshot(),
    };
  };

  app.get("/healthz", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.status(200).send("ok\n");
  });

  // JSON twin of /config.js for clients not served by this Bridge Server (Android APK).
  app.get("/api/runtime-config", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(buildRuntimeConfig());
  });

  // Read-only LAN Host status: joined peers need to see the join address and
  // whether the host is running. This route is deliberately public.
  app.get("/api/lan-host", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(lanHostSnapshot());
  });

  // Start/stop are owned by the desktop shell, never by a joined peer: they
  // require a loopback request AND the per-launch token main passes to this
  // process. Without a token both routes answer 404, so a plain dev server keeps
  // the old read-only behaviour.
  const lanHostControlFailure = (req: Request, res: Response): boolean => {
    const auth = authorizeLanHostControl({
      remoteAddress: req.socket.remoteAddress,
      authorization: req.headers.authorization,
      expectedToken: lanHostOptions.controlToken,
    });
    if (auth.ok) return false;
    res.setHeader("Cache-Control", "no-store");
    res.status(auth.status).json({ ...emptyLanHostStatus(), error: auth.error });
    return true;
  };

  app.post("/api/lan-host/start", async (req, res) => {
    if (lanHostControlFailure(req, res)) return;
    try {
      const status = await lanHostController!.start();
      res.setHeader("Cache-Control", "no-store");
      res.json(status);
    } catch (error) {
      const status = lanHostController!.statusSnapshot();
      const code = (error as { code?: unknown } | null)?.code;
      const httpStatus = code === "EADDRINUSE" || code === "EACCES" ? 409 : 500;
      res.setHeader("Cache-Control", "no-store");
      res.status(httpStatus).json({
        ...status,
        error: status.error ?? describeLanHostStartError(error, lanHostOptions.port),
      });
    }
  });

  app.post("/api/lan-host/stop", async (req, res) => {
    if (lanHostControlFailure(req, res)) return;
    await lanHostController!.stop();
    res.setHeader("Cache-Control", "no-store");
    res.json(lanHostController!.statusSnapshot());
  });

  app.get("/config.js", (_req, res) => {
    const runtimeConfig = buildRuntimeConfig();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).send(`window.__CROC_RUNTIME_CONFIG__ = ${JSON.stringify(runtimeConfig)};\n`);
  });

  app.get("/api/relays/status", (_req, res) => {
    const embedded = lanHostController?.embeddedRelay() ?? null;
    const controlPort = embedded?.ports[0] ?? bridgeConfig.allowedPorts[0] ?? "9009";
    const publicRelays = embedded
      ? [
          {
            index: 0,
            id: "lan-host-0",
            name: "LAN Host Relay",
            host: embedded.host,
            port: controlPort,
            address: `${embedded.host}:${controlPort}`,
            kind: "public",
          },
        ]
      : bridgeConfig.relayHosts.map((host, index) => ({
          index,
          id: `public-${index}`,
          name: `Croc Public #${index + 1}`,
          host,
          port: controlPort,
          address: `${host}:${controlPort}`,
          kind: "public",
        }));
    res.json({
      publicRelays,
      localDualRelay: dualRelayNode.getStats(),
      allowedPorts: bridgeConfig.allowedPorts,
      configError: embedded ? null : bridgeConfig.configError ?? null,
    });
  });

  app.get("/api/relays/ping", async (req, res) => {
    const target = String(req.query.target ?? "").trim();
    if (target === "alpha" || target === "beta") {
      const started = performance.now();
      await new Promise((r) => setImmediate(r));
      const rttMs = Math.max(0.4, Math.round((performance.now() - started) * 10) / 10);
      res.json({
        ok: true,
        target,
        host: target === "alpha" ? "local-relay-alpha" : "local-relay-beta",
        rttMs,
      });
      return;
    }

    if (target === "public") {
      const indexParam = String(req.query.index ?? "");
      const embedded = lanHostController?.embeddedRelay() ?? null;
      const defaultPort = embedded?.ports[0] ?? bridgeConfig.allowedPorts[0] ?? "9009";
      // A Custom Relay can live on any allowlisted port, so clients pass the port
      // explicitly; it is still validated against CROC_ALLOWED_PORTS below.
      const portParam =
        typeof req.query.port === "string" && req.query.port.trim()
          ? req.query.port.trim()
          : defaultPort;
      const resolved = resolveAllowedTarget(effectiveBridgeConfig(), indexParam, portParam);
      if (!resolved.ok) {
        res.status(resolved.statusCode).json({ ok: false, error: resolved.error });
        return;
      }
      const probe = await measureTcpRtt(resolved.host, resolved.port, 2500);
      res.json({
        ok: probe.ok,
        target: "public",
        index: resolved.relayIndex,
        host: resolved.host,
        port: resolved.port,
        rttMs: probe.rttMs,
        error: probe.error,
      });
      return;
    }

    res.status(400).json({ ok: false, error: "Unsupported ping target" });
  });

  const httpServer = http.createServer(app);
  const wssBridge = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  const wssDual = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

  const handleUpgrade: LanHostUpgradeHandler = (req, socket, head) => {
    if (
      !isAllowedWebSocketOrigin({
        originHeader: req.headers.origin,
        hostHeader: req.headers.host,
        extraOrigins: lanHostController?.allowedOrigins() ?? [],
      })
    ) {
      socket.write("HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nOrigin not allowed");
      socket.destroy();
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(req.url || "/", "http://localhost");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    if (parsed.pathname === "/ws") {
      const target = resolveAllowedTarget(
        effectiveBridgeConfig(),
        parsed.searchParams.get("relay"),
        parsed.searchParams.get("port"),
      );
      if (!target.ok) {
        const statusText = target.statusCode === 403 ? "Forbidden" : "Bad Request";
        socket.write(`HTTP/1.1 ${target.statusCode} ${statusText}\r\nContent-Type: text/plain\r\n\r\n${target.error}`);
        socket.destroy();
        return;
      }

      const upstream = net.createConnection({ host: target.host, port: target.port });
      let upgraded = false;

      upstream.setTimeout(10_000, () => {
        if (!upgraded) {
          upstream.destroy();
          socket.write("HTTP/1.1 504 Gateway Timeout\r\n\r\nRelay connection timed out");
          socket.destroy();
        }
      });

      upstream.once("error", () => {
        if (!upgraded) {
          socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\nRelay is unavailable");
          socket.destroy();
        }
      });

      upstream.once("connect", () => {
        upstream.setTimeout(0);
        upstream.setKeepAlive(true, 15_000);
        upgraded = true;
        wssBridge.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          const heartbeat = setInterval(() => {
            if (ws.readyState === ws.OPEN) {
              ws.ping();
            }
          }, 20_000);
          heartbeat.unref?.();

          ws.on("message", (data) => {
            if (!upstream.destroyed) {
              if (Buffer.isBuffer(data)) {
                upstream.write(data);
              } else if (data instanceof ArrayBuffer) {
                upstream.write(Buffer.from(data));
              } else if (Array.isArray(data)) {
                upstream.write(Buffer.concat(data));
              } else {
                upstream.write(Buffer.from(String(data)));
              }
            }
          });

          upstream.on("data", (chunk) => {
            if (ws.readyState === ws.OPEN) {
              ws.send(chunk, { binary: true });
            }
          });

          const teardown = () => {
            clearInterval(heartbeat);
            if (!upstream.destroyed) upstream.destroy();
            if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
              ws.close();
            }
          };

          ws.on("close", teardown);
          ws.on("error", teardown);
          upstream.on("close", teardown);
          upstream.on("error", teardown);
        });
      });
      return;
    }

    if (parsed.pathname === "/ws-dual") {
      const channel = parsed.searchParams.get("channel");
      const room = parsed.searchParams.get("room");
      const role = parsed.searchParams.get("role") === "sender" ? "sender" : "receiver";

      if (!isValidLocalChannel(channel) || !isValidRoomId(room)) {
        socket.write("HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\n\r\nInvalid channel or room");
        socket.destroy();
        return;
      }

      wssDual.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        dualRelayNode.join(channel, room, role, ws);
      });
      return;
    }

    socket.destroy();
  };

  httpServer.on("upgrade", handleUpgrade);

  lanHostController = new LanHostController({
    app,
    onUpgrade: handleUpgrade,
    options: lanHostOptions,
    log: (message) => console.log(message),
  });

  const useViteDev = options.useViteDev ?? process.env.NODE_ENV !== "production";
  let viteServer: { close: () => Promise<void> } | undefined;

  if (useViteDev) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      root: __dirname,
      server: { middlewareMode: true, hmr: false },
      appType: "spa",
    });
    viteServer = vite;
    app.use(vite.middlewares);
  } else {
    // CROCFLOW_DIST_DIR lets packaged hosts (Electron desktop) point at the
    // built web app explicitly; default stays `dist/` next to this file.
    const distDir = process.env.CROCFLOW_DIST_DIR
      ? path.resolve(process.env.CROCFLOW_DIST_DIR)
      : path.join(__dirname, "dist");
    app.use(express.static(distDir));
    // SPA fallback as terminal middleware rather than a wildcard GET route: a bare
    // "*" path throws under Express 5 (path-to-regexp v8), this works on 4 and 5.
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      // `root` keeps send's dotfile guard off the install path itself (e.g.
      // AppImage mounts under /tmp/.mount_*), which Express 5 would 404.
      res.sendFile("index.html", { root: distDir });
    });
  }

  return {
    app,
    httpServer,
    dualRelayNode,
    lanHostController,
    lanHostStatus: () => lanHostController?.statusSnapshot() ?? emptyLanHostStatus(),
    startLanHost: () => lanHostController!.start(),
    stopLanHost: () => lanHostController!.stop(),
    async listen(port = options.port ?? Number(process.env.PORT || 3000), host = options.host ?? "0.0.0.0") {
      await new Promise<void>((resolve) => {
        httpServer.listen(port, host, () => resolve());
      });
      const address = httpServer.address();
      const boundPort = typeof address === "object" && address ? address.port : port;
      if (lanHostOptions.enabled) {
        await lanHostController!.start();
      }
      return { port: boundPort, host, lanHost: lanHostController!.statusSnapshot() };
    },
    async close() {
      await lanHostController?.stop();
      wssBridge.close();
      wssDual.close();
      if (viteServer) await viteServer.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const port = Number(process.env.PORT || 3000);
  createCrocFlowServer({ port, host: "0.0.0.0" })
    .then((server) => server.listen(port, "0.0.0.0").then((result) => ({ server, result })))
    .then(({ server, result }) => {
      const { port: boundPort, lanHost } = result;
      console.log(`CrocFlow unified server running at http://0.0.0.0:${boundPort}`);
      if (lanHost.running && lanHost.joinUrl) {
        console.log(`CrocFlow LAN Host running at ${lanHost.joinUrl}`);
      }
      // The desktop shell spawns this process. If the shell crashes or is
      // force-killed its kill-on-quit never runs, so watch the parent and take
      // the LAN Host listener down with it instead of leaving the port bound.
      const parentPid = Number(process.env.CROCFLOW_PARENT_PID ?? "");
      if (Number.isFinite(parentPid) && parentPid > 0) {
        watchParentExit({
          pid: parentPid,
          onExit: () => {
            console.log("[lan-host] desktop shell exited, shutting down");
            // A connected peer can keep httpServer.close() pending forever; the
            // listener must not outlive the app either way.
            const forceExit = setTimeout(() => process.exit(0), 3000);
            forceExit.unref?.();
            void server.close().finally(() => process.exit(0));
          },
        });
      }
    })
    .catch((err) => {
      console.error("Failed to start CrocFlow server:", err);
      process.exit(1);
    });
}
