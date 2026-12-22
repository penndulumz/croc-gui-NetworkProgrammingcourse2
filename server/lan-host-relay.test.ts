import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { createCrocFlowServer } from "../server.ts";
import { parseBridgeConfig } from "./bridge-allowlist.ts";
import { FrameDecoder, encodeFrame } from "../src/protocol/croc/framing.ts";
import { textDecoder, textEncoder } from "../src/protocol/croc/bytes.ts";
import { ProtocolOperations } from "../src/protocol/croc/operations.ts";
import { XXH64 } from "../src/protocol/croc/xxh64.ts";
import {
  prepareFiles,
  receiveFiles,
  sendFiles,
} from "../src/protocol/croc/client.ts";
import type {
  ReceiveSink,
  TransferSettings,
} from "../src/protocol/croc/types.ts";

/**
 * The protocol engine normally runs in a browser Worker. Node tests get the
 * same `ProtocolOperations` implementation in-process, so the real Standard
 * Mode client code (PAKE, HKDF, AES-GCM, chunking) runs unmodified.
 */
class InProcessProtocolWorker {
  private readonly operations = new ProtocolOperations();
  private readonly listeners = new Map<string, Set<(event: { data: unknown }) => void>>();
  private tail = Promise.resolve();

  addEventListener(type: string, listener: (event: { data: unknown }) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: (event: { data: unknown }) => void) {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(message: { id: number; method: string; args: unknown[] }) {
    this.tail = this.tail.then(async () => {
      try {
        const operation = (this.operations as unknown as Record<string, unknown>)[
          message.method
        ];
        if (typeof operation !== "function") throw new Error("Unknown protocol method");
        const result = await (operation as (...args: unknown[]) => unknown).apply(
          this.operations,
          message.args,
        );
        this.emit({ data: { id: message.id, result } });
      } catch (error) {
        this.emit({
          data: {
            id: message.id,
            error: error instanceof Error ? error.message : String(error),
          },
        });
      }
    });
  }

  terminate() {
    this.listeners.clear();
  }

  private emit(event: { data: unknown }) {
    for (const listener of this.listeners.get("message") ?? []) listener(event);
  }
}

(globalThis as unknown as { Worker: unknown }).Worker = InProcessProtocolWorker;

class MemorySink implements ReceiveSink {
  readonly bytes: Uint8Array;

  constructor(size: number) {
    this.bytes = new Uint8Array(size);
  }

  async writeAt(position: number, bytes: Uint8Array) {
    this.bytes.set(bytes, position);
  }

  async finalize() {}

  async hash(algorithm: "xxhash" | "sha256" = "xxhash") {
    if (algorithm !== "xxhash") throw new Error("test sink only supports xxhash");
    const hash = new XXH64();
    hash.update(this.bytes);
    return hash.digest();
  }

  async abort() {}

  async commit() {}
}

function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}

async function createLanHostServer() {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-relay-"));
  const server = await createCrocFlowServer({
    useViteDev: false,
    port: 0,
    host: "127.0.0.1",
    bridgeConfig: parseBridgeConfig({}),
    lanHost: {
      enabled: true,
      port: 0,
      certDir,
      relayPorts: [0, 0, 0],
    },
  });
  const { port } = await server.listen(0, "127.0.0.1");
  return { server, baseUrl: `http://127.0.0.1:${port}`, certDir };
}

function openWebSocket(url: string, origin?: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, origin ? { origin, rejectUnauthorized: false } : undefined);
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_req, response) =>
      reject(new Error(`WebSocket refused with HTTP ${response.statusCode}`)),
    );
    ws.once("error", reject);
  });
}

function nextFramedMessage(ws: WebSocket, timeoutMs = 3000): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const decoder = new FrameDecoder();
    const timer = setTimeout(
      () => reject(new Error("Timed out waiting for a relay frame over WebSocket")),
      timeoutMs,
    );
    const onMessage = (data: WebSocket.RawData) => {
      const bytes = Array.isArray(data)
        ? new Uint8Array(Buffer.concat(data))
        : typeof data === "string"
          ? textEncoder.encode(data)
          : new Uint8Array(data);
      const frames = decoder.push(bytes);
      if (frames.length === 0) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      resolve(frames[0]);
    };
    ws.on("message", onMessage);
    ws.once("close", () => reject(new Error("WebSocket closed before a relay frame")));
  });
}

test("a running LAN Host advertises exactly its embedded Croc relay", async () => {
  const { server, baseUrl, certDir } = await createLanHostServer();
  try {
    const status = server.lanHostStatus();
    assert.equal(status.running, true);
    assert.ok(status.relay, "the LAN Host must report its embedded relay");
    const { controlPort, dataPorts } = status.relay;

    const runtime = (await (await fetch(`${baseUrl}/api/runtime-config`)).json()) as {
      relayAddresses: string[];
      relayPassword: string;
      lanHost: { running: boolean; relay: unknown };
    };
    assert.deepEqual(runtime.relayAddresses, [`127.0.0.1:${controlPort}`]);
    assert.equal(runtime.relayAddresses.length, 1);
    assert.equal(runtime.relayPassword, "pass123");
    assert.equal(runtime.lanHost.running, true);
    assert.deepEqual(runtime.lanHost.relay, { controlPort, dataPorts });

    const relays = (await (await fetch(`${baseUrl}/api/relays/status`)).json()) as {
      publicRelays: Array<{ host: string; port: string }>;
    };
    assert.deepEqual(relays.publicRelays.map((relay) => `${relay.host}:${relay.port}`), [
      `127.0.0.1:${controlPort}`,
    ]);

    await server.stopLanHost();
    const restored = (await (await fetch(`${baseUrl}/api/runtime-config`)).json()) as {
      relayAddresses: string[];
      lanHost: { running: boolean };
    };
    assert.equal(restored.lanHost.running, false);
    assert.ok(restored.relayAddresses.length > 1);
    assert.equal(restored.relayAddresses[0], "1.getcroc.com:9009");
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("the bridge resolves only the embedded relay's own ports for relay index 0", async () => {
  const { server, baseUrl, certDir } = await createLanHostServer();
  const relay = server.lanHostStatus().relay!;
  const serverPort = Number(new URL(baseUrl).port);
  try {
    for (const port of [relay.controlPort, relay.dataPorts[0]]) {
      const ws = await openWebSocket(
        `ws://127.0.0.1:${serverPort}/ws?relay=0&port=${port}`,
      );
      try {
        ws.send(encodeFrame(textEncoder.encode("ping")));
        assert.equal(textDecoder.decode(await nextFramedMessage(ws)), "pong");
      } finally {
        ws.close();
      }
    }

    for (const query of [
      `relay=1&port=${relay.controlPort}`,
      "relay=0&port=22",
      "relay=0&port=99999",
    ]) {
      await assert.rejects(
        openWebSocket(`ws://127.0.0.1:${serverPort}/ws?${query}`),
        /refused with HTTP 403/,
        query,
      );
    }
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("the LAN HTTPS listener routes /ws to the embedded relay", async () => {
  const { server, certDir } = await createLanHostServer();
  const status = server.lanHostStatus();
  const origin = `https://127.0.0.1:${status.port}`;
  try {
    const ws = await openWebSocket(
      `wss://127.0.0.1:${status.port}/ws?relay=0&port=${status.relay!.controlPort}`,
      origin,
    );
    try {
      ws.send(encodeFrame(textEncoder.encode("ping")));
      assert.equal(textDecoder.decode(await nextFramedMessage(ws)), "pong");
    } finally {
      ws.close();
    }
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("two Standard Mode peers complete a transfer through the embedded relay", async () => {
  const { server, baseUrl, certDir } = await createLanHostServer();
  const relay = server.lanHostStatus().relay!;
  const serverPort = Number(new URL(baseUrl).port);
  const settings: TransferSettings = {
    bridgeURL: `ws://127.0.0.1:${serverPort}/ws`,
    relayAddresses: [`127.0.0.1:${relay.controlPort}`],
    relayPassword: "pass123",
    storeAPI: "",
  };
  const secret = "lan-host-standard-transfer";
  const bytes = new Uint8Array(48 * 1024);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = (index * 37 + 11) & 0xff;
  }
  const sinks = new Map<string, MemorySink>();
  const controller = new AbortController();

  try {
    const prepared = await prepareFiles([
      new File([bytes], "lan-standard.bin", { lastModified: Date.now() }),
    ]);
    const receiver = receiveFiles({
      secret,
      settings,
      signal: controller.signal,
      callbacks: {
        onOffer: async () => ({
          createEmptyFolder: async () => undefined,
          openFile: async (file) => {
            const sink = new MemorySink(file.size);
            sinks.set(file.name, sink);
            return sink;
          },
        }),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const sender = sendFiles({
      files: prepared,
      secret,
      settings,
      signal: controller.signal,
    });

    const timeout = setTimeout(
      () => controller.abort(new Error("Standard Mode LAN transfer timed out")),
      10_000,
    );
    timeout.unref?.();
    try {
      await Promise.race([Promise.all([sender, receiver]), new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(controller.signal.reason ?? new Error("Transfer aborted")),
          { once: true },
        );
      })]);
    } finally {
      clearTimeout(timeout);
    }

    const received = sinks.get("lan-standard.bin");
    assert.ok(received, "the receiver must create the offered file");
    assert.deepEqual(received.bytes, bytes);
  } finally {
    controller.abort();
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("the embedded relay falls back to ephemeral ports when its preferred port is taken", async () => {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
  const busyPort = (blocker.address() as net.AddressInfo).port;
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-relay-"));
  const server = await createCrocFlowServer({
    useViteDev: false,
    port: 0,
    host: "127.0.0.1",
    bridgeConfig: parseBridgeConfig({}),
    lanHost: { enabled: true, port: 0, certDir, relayPorts: [busyPort, 0, 0] },
  });
  try {
    await server.listen(0, "127.0.0.1");
    const relay = server.lanHostStatus().relay;
    assert.ok(relay);
    assert.notEqual(relay.controlPort, busyPort);
    assert.equal(relay.dataPorts.length, 2);
  } finally {
    await server.close();
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await rm(certDir, { recursive: true, force: true });
  }
});

test("stopping the host and closing the server leave no relay socket behind", async () => {
  const { server, certDir } = await createLanHostServer();
  const first = server.lanHostStatus().relay!;

  await server.stopLanHost();
  await assertPortFree(first.controlPort);
  for (const port of first.dataPorts) await assertPortFree(port);

  const restarted = await server.startLanHost();
  assert.ok(restarted.relay);
  await server.close();
  await assertPortFree(restarted.relay!.controlPort);
  for (const port of restarted.relay!.dataPorts) await assertPortFree(port);
  await rm(certDir, { recursive: true, force: true });
});
