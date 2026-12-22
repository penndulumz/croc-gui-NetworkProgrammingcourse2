import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { createCrocFlowServer } from "../server.ts";
import {
  receiveEnhancedTransfer,
  sendEnhancedTransfer,
  type ChunkCacheAdapter,
  type WebSocketLike,
} from "../src/protocol/enhanced/enhanced-client.ts";
import { makeChunkCacheKey, type ManifestInputFile } from "../src/protocol/enhanced/manifest.ts";

interface HttpResponse {
  status: number;
  body: string;
}

function httpsRequest(method: "GET" | "POST", url: string): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      { method, rejectUnauthorized: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.once("error", reject);
    req.end();
  });
}

/** Accepts the LAN Host's self-signed certificate, as a joining browser would after the interstitial. */
function lanWsFactory(origin: string) {
  return (url: string): WebSocketLike =>
    new WebSocket(url, {
      rejectUnauthorized: false,
      origin,
    }) as unknown as WebSocketLike;
}

function createMemoryCache(): ChunkCacheAdapter {
  const store = new Map<string, Uint8Array>();
  return {
    loadMap: async () => new Map(store),
    save: async (params) => {
      const key = makeChunkCacheKey(params.filePath, params.chunkIndexInFile, params.sha256);
      store.set(key, new Uint8Array(params.data));
    },
  };
}

function makeTestFiles(): ManifestInputFile[] {
  const fill = (seed: number, len: number) => {
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) buf[i] = (i * 31 + seed * 13) & 0xff;
    return buf;
  };
  return [
    { relativePath: "lan/doc-a.bin", name: "doc-a.bin", size: 48 * 1024, bytes: fill(1, 48 * 1024) },
    { relativePath: "lan/doc-b.bin", name: "doc-b.bin", size: 32 * 1024, bytes: fill(2, 32 * 1024) },
  ];
}

function nextJsonMessage(ws: WebSocket, timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for a relay message")), timeoutMs);
    ws.once("message", (data) => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(String(data)) as Record<string, unknown>);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

test("LAN Host serves the app over HTTPS, reports a join address, and reuses its certificate", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-cert-"));
  const server = await createCrocFlowServer({
    useViteDev: false,
    port: 0,
    host: "127.0.0.1",
    lanHost: { enabled: true, port: 0, certDir, relayPorts: [0, 0, 0, 0, 0] },
  });

  try {
    await server.listen(0, "127.0.0.1");
    const status = server.lanHostStatus();

    assert.equal(status.running, true);
    assert.ok(typeof status.port === "number" && status.port > 0, "LAN Host must report its bound port");
    assert.ok(status.addresses.length > 0, "LAN Host must report at least one reachable address");
    assert.match(status.joinUrl ?? "", /^https:\/\/[^/]+:\d+\/$/);
    assert.ok(status.joinUrl?.includes(`:${status.port}/`), "join URL must carry the bound port");
    assert.equal(typeof status.certFingerprint, "string");

    const health = await httpsRequest("GET", `${status.joinUrl}healthz`);
    assert.equal(health.status, 200);
    assert.equal(health.body.trim(), "ok");

    const lanHost = JSON.parse((await httpsRequest("GET", `${status.joinUrl}api/lan-host`)).body) as {
      running: boolean;
      joinUrl: string | null;
      port: number | null;
    };
    assert.equal(lanHost.running, true);
    assert.equal(lanHost.joinUrl, status.joinUrl);
    assert.equal(lanHost.port, status.port);

    const runtime = JSON.parse(
      (await httpsRequest("GET", `${status.joinUrl}api/runtime-config`)).body,
    ) as { lanHost?: { running: boolean; joinUrl: string | null } };
    assert.equal(runtime.lanHost?.running, true);
    assert.equal(runtime.lanHost?.joinUrl, status.joinUrl);

    // Joined clients may read the status but cannot stop or start the host over HTTP.
    assert.equal((await httpsRequest("POST", `${status.joinUrl}api/lan-host/stop`)).status, 404);
    assert.equal((await httpsRequest("POST", `${status.joinUrl}api/lan-host/start`)).status, 404);

    const certOnDisk = await readFile(path.join(certDir, "cert.pem"), "utf8");
    assert.match(certOnDisk, /BEGIN CERTIFICATE/);
    assert.match(await readFile(path.join(certDir, "key.pem"), "utf8"), /BEGIN (RSA )?PRIVATE KEY/);

    // Restarting the host must reuse the persisted certificate, not mint a new one.
    await server.stopLanHost();
    assert.equal(server.lanHostStatus().running, false);
    await server.startLanHost();
    const restarted = server.lanHostStatus();
    assert.equal(restarted.running, true);
    assert.equal(restarted.certFingerprint, status.certFingerprint);
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("Two clients join the LAN Host over HTTPS and complete an Enhanced transfer", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-cert-"));
  const server = await createCrocFlowServer({
    useViteDev: false,
    port: 0,
    host: "127.0.0.1",
    lanHost: { enabled: true, port: 0, certDir, relayPorts: [0, 0, 0, 0, 0] },
  });
  const ac = new AbortController();

  try {
    await server.listen(0, "127.0.0.1");
    const status = server.lanHostStatus();
    assert.ok(status.port);
    // Both peers load the app from the host, so their page origin is the host's own origin.
    const pageOrigin = `https://127.0.0.1:${status.port}`;
    const baseWsUrl = `wss://127.0.0.1:${status.port}/ws-dual`;
    const wsFactory = lanWsFactory(pageOrigin);
    const files = makeTestFiles();
    const cache = createMemoryCache();

    const sendPromise = sendEnhancedTransfer({
      files,
      codephrase: "crocflow-lan-host-enhanced-06",
      dualRelay: true,
      relayProfile: "lan-host",
      chunkSize: 16 * 1024,
      baseWsUrl,
      wsFactory,
      emitInspector: false,
      signal: ac.signal,
    });

    await new Promise((r) => setTimeout(r, 40));

    const recvPromise = receiveEnhancedTransfer({
      codephrase: "crocflow-lan-host-enhanced-06",
      dualRelay: true,
      relayProfile: "lan-host",
      baseWsUrl,
      wsFactory,
      cache,
      emitInspector: false,
      signal: ac.signal,
    });

    const [sendRes, recvRes] = await Promise.race([
      Promise.all([sendPromise, recvPromise]),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("LAN Host Enhanced transfer timed out")), 5000),
      ),
    ]);

    assert.equal(recvRes.files.length, files.length);
    assert.deepEqual(recvRes.files[0].bytes, files[0].bytes);
    assert.deepEqual(recvRes.files[1].bytes, files[1].bytes);
    assert.ok(sendRes.alphaDelivered > 0);
  } finally {
    ac.abort();
    (server.httpServer as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("A client that was not served by the LAN Host joins through the reported origin", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-cert-"));
  const server = await createCrocFlowServer({
    useViteDev: false,
    port: 0,
    host: "127.0.0.1",
    lanHost: { enabled: true, port: 0, certDir, relayPorts: [0, 0, 0, 0, 0] },
  });

  try {
    await server.listen(0, "127.0.0.1");
    const status = server.lanHostStatus();
    assert.ok(status.port);

    // An Android APK (native shell page, not served by this host) saves the LAN
    // Host as its Bridge Server origin. It must be able to read the runtime
    // config cross-origin and dial the host itself.
    const nativeOrigin = "https://localhost";
    const configResponse = await new Promise<{ status: number; allowOrigin: string | null; body: string }>(
      (resolve, reject) => {
        const req = https.request(
          `${status.joinUrl}api/runtime-config`,
          { method: "GET", rejectUnauthorized: false, headers: { Origin: nativeOrigin } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                allowOrigin: (res.headers["access-control-allow-origin"] as string | undefined) ?? null,
                body: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.once("error", reject);
        req.end();
      },
    );
    assert.equal(configResponse.status, 200);
    assert.equal(configResponse.allowOrigin, nativeOrigin);

    const runtime = JSON.parse(configResponse.body) as {
      localDualRelayURL: string;
      lanHost: { running: boolean; joinUrl: string | null };
    };
    assert.equal(runtime.lanHost.running, true);
    assert.equal(runtime.lanHost.joinUrl, status.joinUrl);

    const wsUrl = `wss://127.0.0.1:${status.port}${runtime.localDualRelayURL}?channel=alpha&room=cf-saved-origin-join&role=receiver`;
    const ws = new WebSocket(wsUrl, { rejectUnauthorized: false, origin: nativeOrigin });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
        ws.once("unexpected-response", (_req, res) =>
          reject(new Error(`LAN Host refused the join with HTTP ${res.statusCode}`)),
        );
      });
      const first = await nextJsonMessage(ws);
      assert.equal(first.type, "peer_count");
      assert.equal(first.channel, "alpha");
    } finally {
      ws.close();
    }
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("LAN Host rejects a WebSocket upgrade from a foreign web origin", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-cert-"));
  const server = await createCrocFlowServer({
    useViteDev: false,
    port: 0,
    host: "127.0.0.1",
    lanHost: { enabled: true, port: 0, certDir, relayPorts: [0, 0, 0, 0, 0] },
  });

  try {
    await server.listen(0, "127.0.0.1");
    const status = server.lanHostStatus();
    assert.ok(status.port);

    const rejected = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(
        `wss://127.0.0.1:${status.port}/ws-dual?channel=alpha&room=cf-foreign-origin&role=receiver`,
        { rejectUnauthorized: false, origin: "https://evil.example.com" },
      );
      ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
      ws.once("open", () => {
        ws.close();
        reject(new Error("A foreign origin must never open a LAN Host socket"));
      });
      ws.once("error", () => {
        // Expected right after unexpected-response
      });
    });
    assert.equal(rejected, 403);
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});
