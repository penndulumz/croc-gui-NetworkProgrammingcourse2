/**
 * Kiểm thử server hợp nhất CrocFlow (server.ts): phục vụ HTTP API, cấu hình runtime,
 * WebSocket bridge có allowlist, SPA fallback ở chế độ production và CORS hẹp cho vỏ app native.
 *
 * Hệ thống dưới kiểm thử:
 * - /healthz, /config.js, /api/runtime-config, /api/relays/status, /api/relays/ping.
 * - /ws từ chối cổng/index relay không hợp lệ ngay ở bước nâng cấp WebSocket (403/400).
 * - Fallback SPA trả index.html cho route client nhưng không che các route API, không trả
 *   SPA cho request không phải GET, và hoạt động cả khi thư mục dist có tiền tố dấu chấm
 *   (giống mount AppImage trong /tmp).
 * - CORS chỉ cấp cho các origin vỏ native (https://localhost, http://localhost,
 *   capacitor://localhost), không cấp cho origin lạ/LAN/cổng khác, và không áp cho route
 *   không phải API.
 *
 * Tổ chức: mỗi test dựng server thật trên cổng 0 (loopback), thực hiện request, rồi đóng
 * server trong finally để tránh rò rỉ tài nguyên. Ngoài ra có một test đọc mã nguồn để
 * chống hồi quy cú pháp route "*" không hợp lệ với Express 5 / path-to-regexp v8.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createCrocFlowServer } from "../server.ts";
import { LocalDualRelayNode } from "./local-dual-relay.ts";

// Kịch bản: gọi các endpoint phục vụ và thử nâng cấp WebSocket với tham số xấu.
// Kỳ vọng: endpoint trả 200 đúng nội dung; WS cổng 22 bị từ chối 403; index "evil"
// bị từ chối 400. Đây là biện pháp bảo vệ chống lạm dụng bridge làm proxy tới host nội bộ.
test("Unified server serves /healthz, /config.js, /api/relays/status, and rejects disallowed /ws targets", async () => {
  // Chuẩn bị: khởi động server ở chế độ không dùng Vite dev, cổng động.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Kiểm tra 1: /healthz trả "ok" để probe/healthcheck nhận diện dịch vụ sống.
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.text()).trim(), "ok");

    // Kiểm tra 2: /config.js nhúng cấu hình runtime gồm bridgeURL và relay công khai.
    const configJs = await fetch(`${baseUrl}/config.js`);
    assert.equal(configJs.status, 200);
    const configBody = await configJs.text();
    assert.match(configBody, /window\.__CROC_RUNTIME_CONFIG__/);
    assert.match(configBody, /"bridgeURL":"\/ws"/);
    assert.match(configBody, /1\.getcroc\.com:9009/);

    // Kiểm tra 3: node dual-relay cục bộ tồn tại trong server.
    assert.ok(server.dualRelayNode instanceof LocalDualRelayNode);

    // Kiểm tra 4: /api/relays/status trả 4 relay công khai và trạng thái alpha/beta online.
    const relayStatus = await fetch(`${baseUrl}/api/relays/status`);
    assert.equal(relayStatus.status, 200);
    const statusJson = (await relayStatus.json()) as {
      publicRelays: Array<{ host: string }>;
      localDualRelay: {
        alpha: { online: boolean; chunksRelayed: number };
        beta: { online: boolean; chunksRelayed: number };
      };
    };
    assert.equal(statusJson.publicRelays.length, 4);
    assert.equal(statusJson.localDualRelay.alpha.online, true);
    assert.equal(statusJson.localDualRelay.beta.online, true);
    assert.equal(typeof statusJson.localDualRelay.alpha.chunksRelayed, "number");
    assert.equal(typeof statusJson.localDualRelay.beta.chunksRelayed, "number");

    // Disallowed port must be rejected with 403 on WebSocket upgrade
    // Bước 5: thử nâng cấp tới cổng 22 (SSH) -> server phải từ chối trước khi mở WS.
    const rejectedStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?relay=0&port=22`);
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("Disallowed port should never open"));
      });
      ws.once("error", () => {
        // Expected right after unexpected-response
      });
    });
    assert.equal(rejectedStatus, 403);

    // Invalid relay index must be rejected with 400
    // Bước 6: relay=evil không phải số -> lỗi định dạng 400, WS không bao giờ mở.
    const badIndexStatus = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?relay=evil&port=9009`);
      ws.once("unexpected-response", (_req, res) => {
        resolve(res.statusCode ?? 0);
      });
      ws.once("open", () => {
        ws.close();
        reject(new Error("Invalid relay index should never open"));
      });
      ws.once("error", () => {});
    });
    assert.equal(badIndexStatus, 400);
  } finally {
    // Dọn dẹp: đóng server.
    await server.close();
  }
});

// Kịch bản: đặt CROCFLOW_DIST_DIR tới thư mục tạm có tiền tố "." chứa index.html và asset.
// Kỳ vọng: route SPA trả index.html (text/html), asset được phục vụ, /healthz và API vẫn hoạt
// động bình thường, còn POST tới route SPA phải trả 404 thay vì trả shell HTML.
test("Production SPA fallback serves index.html for unknown client routes without shadowing API routes", async () => {
  // Dot-prefixed dir mimics installs like AppImage /tmp/.mount_* (send dotfile guard).
  // Chuẩn bị: tạo thư mục dist giả, ghi index.html + app.js và trỏ env vào đó.
  const distDir = await mkdtemp(path.join(os.tmpdir(), ".crocflow-dist-"));
  const indexHtml = "<!doctype html><title>CrocFlow SPA</title><div id=root></div>";
  await writeFile(path.join(distDir, "index.html"), indexHtml);
  await writeFile(path.join(distDir, "app.js"), "console.log('asset');");

  const previousDistDir = process.env.CROCFLOW_DIST_DIR;
  process.env.CROCFLOW_DIST_DIR = distDir;
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Bước 1: mọi route client (kể cả "/") trả về đúng nội dung index.html với content-type HTML.
    for (const spaPath of ["/relays", "/some/spa/path", "/"]) {
      const res = await fetch(`${baseUrl}${spaPath}`);
      assert.equal(res.status, 200, `GET ${spaPath}`);
      assert.match(res.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(await res.text(), indexHtml);
    }

    // Bước 2: file tĩnh thật (app.js) được phục vụ nguyên văn, không bị fallback ghi đè.
    const asset = await fetch(`${baseUrl}/app.js`);
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), "console.log('asset');");

    // Bước 3: route hạ tầng /healthz không bị SPA fallback che.
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    assert.equal((await health.text()).trim(), "ok");

    // Bước 4: route API trả JSON, không bị trả index.html.
    const relayStatus = await fetch(`${baseUrl}/api/relays/status`);
    assert.equal(relayStatus.status, 200);
    assert.match(relayStatus.headers.get("content-type") ?? "", /application\/json/);
    const statusJson = (await relayStatus.json()) as { publicRelays: unknown[] };
    assert.ok(Array.isArray(statusJson.publicRelays));

    // Non-GET requests must not be answered with the SPA shell.
    // Bước 5: POST không được trả SPA shell (tránh che lỗi route/method).
    const post = await fetch(`${baseUrl}/relays`, { method: "POST" });
    assert.equal(post.status, 404);
    await post.text();
  } finally {
    // Khôi phục biến môi trường và xoá thư mục tạm để không ảnh hưởng test khác.
    await server.close();
    if (previousDistDir === undefined) delete process.env.CROCFLOW_DIST_DIR;
    else process.env.CROCFLOW_DIST_DIR = previousDistDir;
    await rm(distDir, { recursive: true, force: true });
  }
});

// Kịch bản: đọc mã nguồn server.ts và tìm route wildcard dạng "*" trần.
// Kỳ vọng: không tồn tại, vì Express 5 dùng path-to-regexp v8 sẽ ném lỗi khi khởi động
// nếu gặp route "*"; test này chống hồi quy cú pháp.
test("server.ts registers no bare \"*\" route (throws under Express 5 / path-to-regexp v8)", async () => {
  // Chuẩn bị: đọc toàn bộ nội dung server.ts.
  const serverSource = await readFile(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.ts"),
    "utf8",
  );
  assert.doesNotMatch(serverSource, /\.(get|use|all|post|put|delete|head|route)\(\s*["'`]\*["'`]/);
});

// Kịch bản: kiểm tra /api/runtime-config, CORS cho origin vỏ native, preflight (kể cả
// Private-Network), origin không được phép và route không phải API.
// Kỳ vọng: cấu hình đồng nhất với /config.js và có cache-control no-store; chỉ các origin
// native đúng danh sách được cấp Access-Control-Allow-Origin; origin khác nhận null (không cấp).
test("Bridge Server exposes /api/runtime-config and narrow CORS for native-shell origins", async () => {
  // Chuẩn bị: dựng server trên loopback cổng động.
  const server = await createCrocFlowServer({ useViteDev: false, port: 0, host: "127.0.0.1" });
  const { port } = await server.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Bước 1: /api/runtime-config trả 200, không cache và khớp hoàn toàn với /config.js.
    const runtime = await fetch(`${baseUrl}/api/runtime-config`);
    assert.equal(runtime.status, 200);
    assert.equal(runtime.headers.get("cache-control"), "no-store");
    const runtimeJson = (await runtime.json()) as {
      bridgeURL: string;
      localDualRelayURL: string;
      relayAddresses: string[];
      relayPassword: string;
    };
    // Same object as /config.js
    const configBody = await (await fetch(`${baseUrl}/config.js`)).text();
    const configJson = JSON.parse(
      configBody.replace(/^window\.__CROC_RUNTIME_CONFIG__ = /, "").replace(/;\s*$/, ""),
    );
    assert.deepEqual(runtimeJson, configJson);
    assert.equal(runtimeJson.bridgeURL, "/ws");
    assert.equal(runtimeJson.localDualRelayURL, "/ws-dual");
    assert.ok(runtimeJson.relayAddresses.includes("1.getcroc.com:9009"));

    // Bước 2: ba origin vỏ native được cấp CORS đúng origin và có Vary: Origin cho mọi API.
    for (const origin of ["https://localhost", "http://localhost", "capacitor://localhost"]) {
      for (const path of ["/healthz", "/api/relays/status", "/api/runtime-config"]) {
        const res = await fetch(`${baseUrl}${path}`, { headers: { Origin: origin } });
        assert.equal(res.status, 200, `${path} from ${origin}`);
        assert.equal(res.headers.get("access-control-allow-origin"), origin, `${path} from ${origin}`);
        assert.match(res.headers.get("vary") ?? "", /Origin/);
        await res.arrayBuffer();
      }
    }

    // Preflight from an allowed origin
    // Bước 3: preflight OPTIONS từ origin hợp lệ phải trả 204 kèm phương thức và cho phép
    // private network (cần thiết khi vỏ app truy cập bridge trong mạng LAN).
    const preflight = await fetch(`${baseUrl}/api/relays/ping?target=alpha`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://localhost",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Private-Network": "true",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://localhost");
    assert.match(preflight.headers.get("access-control-allow-methods") ?? "", /GET/);
    assert.equal(preflight.headers.get("access-control-allow-private-network"), "true");

    // Other origins (localhost with a port, LAN or public sites) get no CORS grant
    // Bước 4: origin không nằm trong allowlist (khác cổng, LAN, trang lạ) không nhận header CORS,
    // ngăn website độc hại đọc API của bridge.
    for (const origin of ["https://evil.example.com", "http://localhost:5173", "http://192.168.1.20"]) {
      const res = await fetch(`${baseUrl}/api/relays/status`, { headers: { Origin: origin } });
      assert.equal(res.headers.get("access-control-allow-origin"), null, origin);
      await res.arrayBuffer();
    }

    // Non-API routes never carry CORS headers
    // Bước 5: route không phải API (như /config.js) không bao giờ gắn header CORS.
    const configJs = await fetch(`${baseUrl}/config.js`, { headers: { Origin: "https://localhost" } });
    assert.equal(configJs.headers.get("access-control-allow-origin"), null);
    await configJs.arrayBuffer();
  } finally {
    await server.close();
  }
});
