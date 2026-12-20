// =============================================================================
// server.ts — Máy chủ hợp nhất CrocFlow (HTTP API + WebSocket Bridge + Web tĩnh)
// =============================================================================
// File này khởi tạo một Express server đóng nhiều vai trò trong cùng một tiến trình:
//   1. Phục vụ ứng dụng web (Vite dev ở chế độ phát triển, hoặc thư mục `dist/`).
//   2. Cung cấp HTTP API nội bộ: /healthz, /api/runtime-config, /config.js,
//      /api/relays/status, /api/relays/ping.
//   3. Cung cấp hai endpoint WebSocket nâng cấp từ HTTP (`upgrade`):
//      - `/ws`     : cầu nối WebSocket <-> TCP tới Public Croc Relay (qua allowlist).
//      - `/ws-dual`: Local Dual-Relay Lab trong bộ nhớ (kênh alpha/beta).
// Mọi kiểm tra bảo mật (allowlist host/cổng, chống SSRF) được ủy quyền cho
// `server/bridge-allowlist.ts`; logic phòng lab nằm ở `server/local-dual-relay.ts`.
// =============================================================================

import express from "express";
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

// Thư mục chứa chính file server.ts (dùng làm root cho Vite và thư mục `dist/` mặc định).
const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Danh sách origin (nguồn gốc trang) của WebView Capacitor Android được phép gọi
 * HTTP API khác origin (CORS). Chỉ các origin này mới nhận header
 * `Access-Control-Allow-Origin`; origin lạ bị bỏ qua (không cấp CORS).
 */
export const NATIVE_SHELL_ORIGINS: ReadonlySet<string> = new Set([
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
]);

/** Tùy chọn khởi tạo máy chủ CrocFlow (tất cả đều có giá trị mặc định). */
export interface CrocFlowServerOptions {
  /** Cổng lắng nghe mặc định (nếu không truyền sẽ đọc PORT hoặc 3000). */
  port?: number;
  /** Địa chỉ host để bind mặc định (nếu không truyền sẽ dùng "0.0.0.0"). */
  host?: string;
  /** Bật Vite middleware mode hay phục vụ bản build tĩnh. Mặc định theo NODE_ENV. */
  useViteDev?: boolean;
  /** Cấu hình allowlist của bridge (mặc định đọc từ biến môi trường). */
  bridgeConfig?: BridgeConfig;
}

/**
 * Đo RTT (thời gian khứ hồi kết nối TCP) tới một host:port bằng cách mở một kết
 * nối TCP thô và tính thời gian từ lúc bắt đầu tới sự kiện `connect`.
 *
 * Đầu vào : host, port, timeoutMs (mặc định 2500ms).
 * Đầu ra  : { ok, rttMs, error? } — rttMs làm tròn 0.1ms; null khi thất bại.
 * Mục đích: cung cấp cho endpoint /api/relays/ping con số RTT thật (không giả lập)
 *           để client xếp hạng và chọn relay nhanh nhất.
 * Lưu ý    : `finish` đảm bảo Promise chỉ resolve đúng một lần (settled guard)
 *            và luôn hủy socket để không rò rỉ kết nối.
 */
function measureTcpRtt(host: string, port: number, timeoutMs = 2500): Promise<{ ok: boolean; rttMs: number | null; error?: string }> {
  return new Promise((resolve) => {
    // Ghi lại mốc thời gian bắt đầu để tính RTT sau khi kết nối thành công.
    const started = performance.now();
    const socket = net.createConnection({ host, port });
    let settled = false;

    // Hàm kết thúc dùng chung: chặn gọi lặp, hủy socket, resolve kết quả.
    const finish = (result: { ok: boolean; rttMs: number | null; error?: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };

    // Bước 1: áp timeout; nếu quá hạn sẽ phát sự kiện "timeout".
    socket.setTimeout(timeoutMs);
    // Bước 2: kết nối thành công -> tính RTT (ms) và làm tròn tới 0.1ms.
    socket.once("connect", () => {
      finish({ ok: true, rttMs: Math.round((performance.now() - started) * 10) / 10 });
    });
    // Bước 3: timeout -> trả lỗi "Connection timed out".
    socket.once("timeout", () => {
      finish({ ok: false, rttMs: null, error: "Connection timed out" });
    });
    // Bước 4: lỗi mạng/DNS -> trả thông điệp lỗi gốc từ hệ điều hành.
    socket.once("error", (err) => {
      finish({ ok: false, rttMs: null, error: err.message });
    });
  });
}

/**
 * Tạo một instance máy chủ CrocFlow (chưa lắng nghe cho tới khi gọi `listen`).
 *
 * Luồng tổng quát:
 *   1. Nạp cấu hình bridge (allowlist) + khởi tạo node dual-relay trong bộ nhớ.
 *   2. Dựng Express app: CORS hẹp cho native shell, các route HTTP API.
 *   3. Tạo http.Server và 2 WebSocketServer (noServer) cho /ws và /ws-dual.
 *   4. Gắn handler `upgrade` để tự xử lý bắt tay WebSocket và forward TCP.
 *   5. Gắn middleware phục vụ frontend (Vite dev hoặc file tĩnh dist/).
 *   6. Trả về các handle điều khiển (listen/close) cho nơi gọi và cho test.
 */
export async function createCrocFlowServer(options: CrocFlowServerOptions = {}) {
  // Bước 1: nạp cấu hình allowlist (từ options hoặc biến môi trường) và tạo node lab.
  const bridgeConfig = options.bridgeConfig ?? parseBridgeConfig(process.env);
  const dualRelayNode = new LocalDualRelayNode();
  const app = express();

  // Ẩn header "X-Powered-By: Express" để giảm lộ thông tin công nghệ.
  app.disable("x-powered-by");

  // Narrow CORS for the HTTP API only (/healthz, /api/*), so the Capacitor
  // Android WebView (page origin http(s)://localhost or capacitor://localhost)
  // can reach a Bridge Server on the LAN. WebSocket upgrades (/ws, /ws-dual)
  // bypass Express and keep their own allowlist checks.
  // Middleware CORS: chỉ áp dụng cho /healthz và /api/* (không áp cho tài nguyên tĩnh).
  app.use((req, res, next) => {
    // Đường dẫn không thuộc API -> bỏ qua middleware này.
    if (req.path !== "/healthz" && !req.path.startsWith("/api/")) {
      next();
      return;
    }
    const origin = req.headers.origin;
    // Chỉ cấp CORS khi Origin thuộc đúng các shell native đã biết.
    if (typeof origin === "string" && NATIVE_SHELL_ORIGINS.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
      res.setHeader("Access-Control-Max-Age", "600");
      // Hỗ trợ preflight Private Network Access (Chromium) khi APK gọi sang LAN.
      if (req.headers["access-control-request-private-network"] === "true") {
        res.setHeader("Access-Control-Allow-Private-Network", "true");
      }
    }
    // Báo cho cache rằng phản hồi thay đổi theo header Origin.
    res.append("Vary", "Origin");
    // Preflight OPTIONS luôn trả 204 (kể cả origin không được phép — trình duyệt sẽ chặn).
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  // Hàm dựng cấu hình runtime dùng chung cho /api/runtime-config và /config.js.
  // Lấy cổng điều khiển mặc định là cổng Croc đầu tiên trong allowlist (hoặc 9009).
  const buildRuntimeConfig = () => {
    const controlPort = bridgeConfig.allowedPorts[0] || "9009";
    return {
      bridgeURL: "/ws",
      localDualRelayURL: "/ws-dual",
      relayAddresses: bridgeConfig.relayHosts.map((host) => `${host}:${controlPort}`),
      relayPassword: bridgeConfig.relayPassword,
    };
  };

  // Endpoint kiểm tra sức khỏe đơn giản; client coi "ok" là server sống.
  app.get("/healthz", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.status(200).send("ok\n");
  });

  // JSON twin of /config.js for clients not served by this Bridge Server (Android APK).
  // Bản JSON tương đương /config.js cho client không được phục vụ bởi server này (APK Android).
  app.get("/api/runtime-config", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.json(buildRuntimeConfig());
  });

  // Trả về JS gán cấu hình runtime vào biến toàn cục window.__CROC_RUNTIME_CONFIG__.
  app.get("/config.js", (_req, res) => {
    const runtimeConfig = buildRuntimeConfig();
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/javascript; charset=utf-8");
    // Chặn trình duyệt đoán MIME type (bảo mật phía client).
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200).send(`window.__CROC_RUNTIME_CONFIG__ = ${JSON.stringify(runtimeConfig)};\n`);
  });

  // Trả về trạng thái relay công cộng trong allowlist, thống kê node lab và các cổng được phép.
  app.get("/api/relays/status", (_req, res) => {
    const controlPort = bridgeConfig.allowedPorts[0] || "9009";
    res.json({
      publicRelays: bridgeConfig.relayHosts.map((host, index) => ({
        index,
        id: `public-${index}`,
        name: `Croc Public #${index + 1}`,
        host,
        port: controlPort,
        address: `${host}:${controlPort}`,
        kind: "public",
      })),
      localDualRelay: dualRelayNode.getStats(),
      allowedPorts: bridgeConfig.allowedPorts,
    });
  });

  // Đo RTT tới relay được chọn: "alpha"/"beta" (lab cục bộ, giả lập siêu nhẹ)
  // hoặc "public" (đo TCP thật tới relay trong allowlist, chặn SSRF bằng resolveAllowedTarget).
  app.get("/api/relays/ping", async (req, res) => {
    const target = String(req.query.target ?? "").trim();
    // Nhánh 1: relay lab Alpha/Beta — chỉ nhường event loop một nhịp rồi trả RTT rất nhỏ.
    if (target === "alpha" || target === "beta") {
      const started = performance.now();
      // Nhường một lượt cho event loop để đo có ý nghĩa tối thiểu.
      await new Promise((r) => setImmediate(r));
      // Kẹp RTT tối thiểu 0.4ms để tránh giá trị 0 trên đồng hồ độ phân giải thấp.
      const rttMs = Math.max(0.4, Math.round((performance.now() - started) * 10) / 10);
      res.json({
        ok: true,
        target,
        host: target === "alpha" ? "local-relay-alpha" : "local-relay-beta",
        rttMs,
      });
      return;
    }

    // Nhánh 2: relay công cộng — phải resolve qua allowlist trước khi mở TCP.
    if (target === "public") {
      const indexParam = String(req.query.index ?? "");
      const defaultPort = bridgeConfig.allowedPorts[0] || "9009";
      // Bước 1: xác thực index/cổng theo allowlist; lỗi trả đúng mã 400/403.
      const resolved = resolveAllowedTarget(bridgeConfig, indexParam, defaultPort);
      if (!resolved.ok) {
        res.status(resolved.statusCode).json({ ok: false, error: resolved.error });
        return;
      }
      // Bước 2: đo RTT TCP thật tới host:port đã được allowlist, timeout 2.5s.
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

    // Target không hợp lệ.
    res.status(400).json({ ok: false, error: "Unsupported ping target" });
  });

  // Tạo HTTP server bọc Express và hai WebSocketServer thủ công (noServer: true)
  // để dùng chung cổng HTTP và có toàn quyền kiểm tra allowlist khi nâng cấp.
  const httpServer = http.createServer(app);
  // Giới hạn payload 64MB cho cả hai endpoint nhằm chống lạm dụng bộ nhớ.
  const wssBridge = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  const wssDual = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

  // ===========================================================================
  // Xử lý HTTP Upgrade: định tuyến WebSocket theo pathname (/ws hoặc /ws-dual)
  // ===========================================================================
  httpServer.on("upgrade", (req, socket, head) => {
    // Bước 1: parse URL; URL hỏng -> trả 400 và đóng socket.
    let parsed: URL;
    try {
      parsed = new URL(req.url || "/", "http://localhost");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    // -------------------------------------------------------------------------
    // NHÁNH A — `/ws`: Bridge WebSocket <-> TCP tới Public Croc Relay
    // Luồng mạng: Client (WebView) --WS--> Bridge (file này) --TCP--> Relay:9009
    // WebSocket mang luồng byte nhị phân của Croc; server chỉ pipe byte hai chiều.
    // -------------------------------------------------------------------------
    if (parsed.pathname === "/ws") {
      // Bước 2: xác thực tham số ?relay=<index>&port=<port> theo allowlist.
      const target = resolveAllowedTarget(
        bridgeConfig,
        parsed.searchParams.get("relay"),
        parsed.searchParams.get("port"),
      );
      if (!target.ok) {
        // Trả lỗi HTTP thô trước khi nâng cấp WebSocket để client nhận mã rõ ràng.
        const statusText = target.statusCode === 403 ? "Forbidden" : "Bad Request";
        socket.write(`HTTP/1.1 ${target.statusCode} ${statusText}\r\nContent-Type: text/plain\r\n\r\n${target.error}`);
        socket.destroy();
        return;
      }

      // Bước 3: mở kết nối TCP tới relay đã được allowlist.
      const upstream = net.createConnection({ host: target.host, port: target.port });
      let upgraded = false;

      // Bước 4a: timeout 10s cho pha kết nối TCP; nếu chưa nâng cấp -> 504.
      upstream.setTimeout(10_000, () => {
        if (!upgraded) {
          upstream.destroy();
          socket.write("HTTP/1.1 504 Gateway Timeout\r\n\r\nRelay connection timed out");
          socket.destroy();
        }
      });

      // Bước 4b: lỗi TCP trước khi nâng cấp -> 502 Bad Gateway.
      upstream.once("error", () => {
        if (!upgraded) {
          socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\nRelay is unavailable");
          socket.destroy();
        }
      });

      // Bước 5: TCP đã kết nối -> bật keepalive và nâng cấp WebSocket cho client.
      upstream.once("connect", () => {
        upstream.setTimeout(0);
        // Giữ kết nối TCP sống qua NAT/firewall bằng keepalive 15s.
        upstream.setKeepAlive(true, 15_000);
        upgraded = true;
        wssBridge.handleUpgrade(req, socket, head, (ws: WebSocket) => {
          // Bước 5a: heartbeat ping mỗi 20s để phát hiện client chết.
          const heartbeat = setInterval(() => {
            if (ws.readyState === ws.OPEN) {
              ws.ping();
            }
          }, 20_000);
          // Không giữ tiến trình Node sống chỉ vì timer heartbeat.
          heartbeat.unref?.();

          // Bước 5b: WS -> TCP. Chuẩn hóa mọi kiểu dữ liệu ws có thể trả về thành Buffer.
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

          // Bước 5c: TCP -> WS. Relay trả chunk nhị phân, gửi nguyên trạng dạng binary.
          upstream.on("data", (chunk) => {
            if (ws.readyState === ws.OPEN) {
              ws.send(chunk, { binary: true });
            }
          });

          // Bước 5d: dọn dẹp chung — đóng cả hai đầu khi một bên đóng/lỗi.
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

    // -------------------------------------------------------------------------
    // NHÁNH B — `/ws-dual`: Local Dual-Relay Lab (kênh alpha/beta, ghép phòng)
    // -------------------------------------------------------------------------
    if (parsed.pathname === "/ws-dual") {
      const channel = parsed.searchParams.get("channel");
      const room = parsed.searchParams.get("room");
      // Role mặc định là receiver nếu không phải sender.
      const role = parsed.searchParams.get("role") === "sender" ? "sender" : "receiver";

      // Bước 2: kiểm tra channel (alpha|beta) và room id an toàn trước khi nâng cấp.
      if (!isValidLocalChannel(channel) || !isValidRoomId(room)) {
        socket.write("HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\n\r\nInvalid channel or room");
        socket.destroy();
        return;
      }

      // Bước 3: nâng cấp WebSocket và đăng ký peer vào node lab.
      wssDual.handleUpgrade(req, socket, head, (ws: WebSocket) => {
        dualRelayNode.join(channel, room, role, ws);
      });
      return;
    }

    // Path WebSocket không được hỗ trợ -> đóng kết nối ngay.
    socket.destroy();
  });

  // ===========================================================================
  // Phục vụ frontend: Vite dev server (chế độ phát triển) hoặc bản build tĩnh dist/
  // ===========================================================================
  const useViteDev = options.useViteDev ?? process.env.NODE_ENV !== "production";
  let viteServer: { close: () => Promise<void> } | undefined;

  if (useViteDev) {
    // Bước 1: chế độ dev — nạp Vite động, chạy middleware mode (không mở cổng riêng).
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
    // Bước 2: chế độ production — xác định thư mục build tĩnh (mặc định `dist/`).
    const distDir = process.env.CROCFLOW_DIST_DIR
      ? path.resolve(process.env.CROCFLOW_DIST_DIR)
      : path.join(__dirname, "dist");
    app.use(express.static(distDir));
    // SPA fallback as terminal middleware rather than a wildcard GET route: a bare
    // "*" path throws under Express 5 (path-to-regexp v8), this works on 4 and 5.
    // Mọi GET/HEAD còn lại trả index.html để router phía client tự xử lý đường dẫn.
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

  // Trả về bộ điều khiển server cho caller (entrypoint, test, Electron...).
  return {
    app,
    httpServer,
    dualRelayNode,
    /**
     * Bắt đầu lắng nghe HTTP + WebSocket trên port/host chỉ định.
     * Trả về cổng thực tế đã bind (hữu ích khi truyền port=0 để hệ điều hành chọn).
     */
    async listen(port = options.port ?? Number(process.env.PORT || 3000), host = options.host ?? "0.0.0.0") {
      await new Promise<void>((resolve) => {
        httpServer.listen(port, host, () => resolve());
      });
      const address = httpServer.address();
      const boundPort = typeof address === "object" && address ? address.port : port;
      return { port: boundPort, host };
    },
    /** Đóng mọi WebSocketServer, Vite (nếu có) và HTTP server một cách tuần tự. */
    async close() {
      wssBridge.close();
      wssDual.close();
      if (viteServer) await viteServer.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

// Kiểm tra xem file này có được chạy trực tiếp như entrypoint (`node server.ts`)
// hay chỉ được import (ví dụ từ test hoặc Electron main).
const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

// Chỉ khởi động server khi chạy trực tiếp; đọc PORT từ môi trường (mặc định 3000).
if (isEntrypoint) {
  const port = Number(process.env.PORT || 3000);
  createCrocFlowServer({ port, host: "0.0.0.0" })
    .then((server) => server.listen(port, "0.0.0.0"))
    .then(({ port: boundPort }) => {
      console.log(`CrocFlow unified server running at http://0.0.0.0:${boundPort}`);
    })
    .catch((err) => {
      console.error("Failed to start CrocFlow server:", err);
      process.exit(1);
    });
}
