import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { Pake } from "../src/protocol/croc/pake.ts";
import {
  decryptAEAD,
  deriveKey,
  encryptAEAD,
  importCipher,
} from "../src/protocol/croc/key.ts";
import { FrameDecoder, encodeFrame } from "../src/protocol/croc/framing.ts";
import {
  concatBytes,
  textDecoder,
  textEncoder,
} from "../src/protocol/croc/bytes.ts";
import { CrocRelay } from "./croc-relay.ts";

const WEAK_RELAY_KEY = new Uint8Array([1, 2, 3]);
const RELAY_PASSWORD = "pass123";

type Waiter<T> = {
  resolve(value: T): void;
  reject(error: Error): void;
};

/**
 * A raw Croc-wire client: framed admission first, then an unmodified byte
 * stream once two peers are paired. It mirrors `src/protocol/croc/relay.ts` but
 * speaks TCP directly so the relay is tested without the WebSocket bridge.
 */
class RelayClient {
  readonly socket: net.Socket;
  private decoder = new FrameDecoder();
  private frames: Uint8Array[] = [];
  private frameWaiter: Waiter<Uint8Array> | null = null;
  private raw = false;
  private rawChunks: Uint8Array[] = [];
  private rawWaiter: Waiter<Uint8Array> | null = null;
  private failure: Error | null = null;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.onData(new Uint8Array(chunk)));
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("Relay connection closed")));
  }

  static connect(port: number, host = "127.0.0.1") {
    return new Promise<RelayClient>((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      const client = new RelayClient(socket);
      socket.once("connect", () => resolve(client));
      socket.once("error", reject);
    });
  }

  private onData(chunk: Uint8Array) {
    if (this.failure) return;
    try {
      if (this.raw) {
        this.pushRaw(chunk);
        return;
      }
      let pending = chunk;
      for (;;) {
        const { message, remainder } = this.decoder.pushOne(pending);
        if (!message) break;
        this.frames.push(message);
        if (!remainder?.byteLength) break;
        pending = remainder;
      }
      this.drainFrames();
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    this.frameWaiter?.reject(error);
    this.frameWaiter = null;
    this.rawWaiter?.reject(error);
    this.rawWaiter = null;
  }

  private pushRaw(chunk: Uint8Array) {
    const waiter = this.rawWaiter;
    if (waiter) {
      this.rawWaiter = null;
      waiter.resolve(chunk);
      return;
    }
    this.rawChunks.push(chunk);
  }

  private drainFrames() {
    while (this.frameWaiter && this.frames.length > 0) {
      const waiter = this.frameWaiter;
      this.frameWaiter = null;
      waiter.resolve(this.frames.shift()!);
    }
  }

  writeFrame(payload: Uint8Array) {
    this.socket.write(encodeFrame(payload));
  }

  async readFrame(timeoutMs = 2000): Promise<Uint8Array> {
    if (this.frames.length > 0) return this.frames.shift()!;
    if (this.failure) throw this.failure;
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for a relay frame")),
        timeoutMs,
      );
      timer.unref?.();
      this.frameWaiter = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  }

  /** Switches to the raw duplex stream after both peers have been admitted. */
  toRaw() {
    const buffered = this.frames.filter(
      (frame) => !(frame.byteLength === 1 && frame[0] === 1),
    );
    this.frames = [];
    this.raw = true;
    const leftover = concatBytes(
      ...buffered.map((frame) => encodeFrame(frame)),
      this.decoder.takeBuffered(),
    );
    if (leftover.byteLength > 0) this.pushRaw(leftover);
  }

  writeRaw(bytes: Uint8Array) {
    this.socket.write(bytes);
  }

  readRaw(timeoutMs = 2000): Promise<Uint8Array> {
    const chunk = this.rawChunks.shift();
    if (chunk) return Promise.resolve(chunk);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for relay bytes")),
        timeoutMs,
      );
      timer.unref?.();
      this.rawWaiter = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  }

  destroy() {
    this.socket.destroy();
  }
}

interface Admission {
  banner: string;
  externalIP: string;
  key: Uint8Array;
  cipher: CryptoKey;
}

/** Completes admission up to the room acknowledgement, returning its plaintext. */
async function joinRoom(
  client: RelayClient,
  options: { room: string; password?: string },
): Promise<Admission & { confirmation: string }> {
  const pake = new Pake(WEAK_RELAY_KEY, 0, "siec");
  client.writeFrame(pake.bytes());
  const peerBytes = await client.readFrame();
  const finished = await pake.update(peerBytes);
  pake.release();

  const salt = randomBytes(8);
  const key = await deriveKey(finished.key, salt);
  const cipher = await importCipher(key);
  client.writeFrame(salt);
  client.writeFrame(
    await encryptAEAD(textEncoder.encode(options.password ?? RELAY_PASSWORD), cipher),
  );

  const admission = textDecoder.decode(
    await decryptAEAD(await client.readFrame(), cipher),
  );
  const separator = admission.indexOf("|||");
  if (separator < 0) throw new Error(`Relay rejected the connection: ${admission}`);
  const banner = admission.slice(0, separator);
  const externalIP = admission.slice(separator + 3);

  client.writeFrame(await encryptAEAD(textEncoder.encode(options.room), cipher));
  const confirmation = textDecoder.decode(
    await decryptAEAD(await client.readFrame(), cipher),
  );
  return { banner, externalIP, key, cipher, confirmation };
}

async function admit(
  client: RelayClient,
  options: { room: string; password?: string },
): Promise<Admission> {
  const { confirmation, ...admission } = await joinRoom(client, options);
  if (confirmation !== "ok") {
    throw new Error(`Relay did not open the room: ${confirmation}`);
  }
  return admission;
}

async function startRelay(
  options: { keepaliveIntervalMs?: number; maxRooms?: number } = {},
) {
  const relay = new CrocRelay({
    ports: [0, 0, 0],
    password: RELAY_PASSWORD,
    ...(options.keepaliveIntervalMs
      ? { keepaliveIntervalMs: options.keepaliveIntervalMs }
      : {}),
    ...(options.maxRooms ? { maxRooms: options.maxRooms } : {}),
  });
  const status = await relay.start();
  return { relay, ...status };
}

function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve()));
  });
}

test("the relay answers a framed ping with pong and closes the probe", async () => {
  const { relay, controlPort } = await startRelay();
  const client = await RelayClient.connect(controlPort);
  try {
    client.writeFrame(textEncoder.encode("ping"));
    assert.equal(textDecoder.decode(await client.readFrame()), "pong");
  } finally {
    client.destroy();
    await relay.stop();
  }
});

test("the control listener advertises the data ports while data listeners answer ok", async () => {
  const { relay, controlPort, dataPorts } = await startRelay();
  const control = await RelayClient.connect(controlPort);
  const data = await RelayClient.connect(dataPorts[0]);
  try {
    const controlAdmission = await admit(control, { room: "banner-room" });
    assert.equal(controlAdmission.banner, dataPorts.join(","));
    assert.match(controlAdmission.externalIP, /127\.0\.0\.1:\d+/);

    const dataAdmission = await admit(data, { room: "banner-room-0" });
    assert.equal(dataAdmission.banner, "ok");
  } finally {
    control.destroy();
    data.destroy();
    await relay.stop();
  }
});

test("the relay rejects a wrong relay password without opening a room", async () => {
  const { relay, controlPort } = await startRelay();
  const client = await RelayClient.connect(controlPort);
  try {
    const pake = new Pake(WEAK_RELAY_KEY, 0, "siec");
    client.writeFrame(pake.bytes());
    const finished = await pake.update(await client.readFrame());
    pake.release();
    const salt = randomBytes(8);
    const key = await deriveKey(finished.key, salt);
    const cipher = await importCipher(key);
    client.writeFrame(salt);
    client.writeFrame(
      await encryptAEAD(textEncoder.encode("not-the-password"), cipher),
    );
    const response = textDecoder.decode(
      await decryptAEAD(await client.readFrame(), cipher),
    );
    assert.equal(response, "bad password");
  } finally {
    client.destroy();
    await relay.stop();
  }
});

test("two peers that join the same room are paired and bytes flow both ways", async () => {
  const { relay, controlPort } = await startRelay();
  const first = await RelayClient.connect(controlPort);
  const second = await RelayClient.connect(controlPort);
  try {
    await admit(first, { room: "paired-room" });
    await admit(second, { room: "paired-room" });
    first.toRaw();
    second.toRaw();

    first.writeRaw(Uint8Array.of(1, 2, 3, 4, 5));
    assert.deepEqual(await second.readRaw(), Uint8Array.of(1, 2, 3, 4, 5));

    second.writeRaw(Uint8Array.of(9, 8, 7));
    assert.deepEqual(await first.readRaw(), Uint8Array.of(9, 8, 7));
  } finally {
    first.destroy();
    second.destroy();
    await relay.stop();
  }
});

test("a third peer is told the room is full", async () => {
  const { relay, controlPort } = await startRelay();
  const first = await RelayClient.connect(controlPort);
  const second = await RelayClient.connect(controlPort);
  const third = await RelayClient.connect(controlPort);
  try {
    await admit(first, { room: "full-room" });
    await admit(second, { room: "full-room" });

    const pake = new Pake(WEAK_RELAY_KEY, 0, "siec");
    third.writeFrame(pake.bytes());
    const finished = await pake.update(await third.readFrame());
    pake.release();
    const salt = randomBytes(8);
    const key = await deriveKey(finished.key, salt);
    const cipher = await importCipher(key);
    third.writeFrame(salt);
    third.writeFrame(await encryptAEAD(textEncoder.encode(RELAY_PASSWORD), cipher));
    await decryptAEAD(await third.readFrame(), cipher);
    third.writeFrame(await encryptAEAD(textEncoder.encode("full-room"), cipher));
    const response = textDecoder.decode(
      await decryptAEAD(await third.readFrame(), cipher),
    );
    assert.equal(response, "room full");
  } finally {
    first.destroy();
    second.destroy();
    third.destroy();
    await relay.stop();
  }
});

test("the room cap rejects a new room instead of exceeding maxRooms", async () => {
  const { relay, controlPort } = await startRelay({ maxRooms: 1 });
  const first = await RelayClient.connect(controlPort);
  const second = await RelayClient.connect(controlPort);
  const extra = await RelayClient.connect(controlPort);
  try {
    // A paired room cannot be evicted, so there is no space for another room.
    await admit(first, { room: "capped-room" });
    await admit(second, { room: "capped-room" });

    const { confirmation } = await joinRoom(extra, { room: "another-room" });
    assert.equal(confirmation, "room full");
    assert.equal(relay.status()!.rooms, 1);
  } finally {
    first.destroy();
    second.destroy();
    extra.destroy();
    await relay.stop();
  }
});

test("a waiting room is evicted synchronously so the cap is never exceeded", async () => {
  const { relay, controlPort } = await startRelay({ maxRooms: 1 });
  const waiting = await RelayClient.connect(controlPort);
  const joining = await RelayClient.connect(controlPort);
  try {
    const waitingAdmission = await admit(waiting, { room: "old-waiting-room" });
    assert.equal(relay.status()!.rooms, 1);

    const { confirmation } = await joinRoom(joining, { room: "new-room" });
    assert.equal(confirmation, "ok");
    assert.equal(relay.status()!.rooms, 1);

    // The evicted waiter is told why instead of being left hanging.
    let rejection = "";
    for (let attempt = 0; attempt < 5 && rejection !== "room full"; attempt += 1) {
      const frame = await waiting.readFrame(1_000);
      if (frame.byteLength === 1 && frame[0] === 1) continue;
      rejection = textDecoder.decode(await decryptAEAD(frame, waitingAdmission.cipher));
    }
    assert.equal(rejection, "room full");
  } finally {
    waiting.destroy();
    joining.destroy();
    await relay.stop();
  }
});

test("two peers that join at the same time still pair cleanly", async () => {
  const { relay, controlPort } = await startRelay();
  const first = await RelayClient.connect(controlPort);
  const second = await RelayClient.connect(controlPort);
  try {
    const admissions = await Promise.all([
      joinRoom(first, { room: "racing-room" }),
      joinRoom(second, { room: "racing-room" }),
    ]);
    assert.deepEqual(
      admissions.map((admission) => admission.confirmation),
      ["ok", "ok"],
    );
    first.toRaw();
    second.toRaw();

    first.writeRaw(Uint8Array.of(4, 2));
    assert.deepEqual(await second.readRaw(), Uint8Array.of(4, 2));
    second.writeRaw(Uint8Array.of(7));
    assert.deepEqual(await first.readRaw(), Uint8Array.of(7));
  } finally {
    first.destroy();
    second.destroy();
    await relay.stop();
  }
});

test("a peer waiting alone receives framed keepalive bytes", async () => {
  const { relay, controlPort } = await startRelay({ keepaliveIntervalMs: 25 });
  const client = await RelayClient.connect(controlPort);
  try {
    await admit(client, { room: "waiting-room" });
    let keepalive = false;
    for (let attempt = 0; attempt < 5 && !keepalive; attempt += 1) {
      const frame = await client.readFrame(500);
      keepalive = frame.byteLength === 1 && frame[0] === 1;
    }
    assert.equal(keepalive, true, "the waiting peer must receive [1] keepalives");
  } finally {
    client.destroy();
    await relay.stop();
  }
});

test("stopping the relay closes waiting peers and frees every listening port", async () => {
  const { relay, controlPort, dataPorts } = await startRelay();
  const client = await RelayClient.connect(controlPort);
  await admit(client, { room: "stop-room" });

  const closed = new Promise<void>((resolve) => client.socket.once("close", () => resolve()));
  await relay.stop();
  await closed;

  await assertPortFree(controlPort);
  for (const port of dataPorts) await assertPortFree(port);
});

function crocVersion(): string | null {
  const result = spawnSync("croc", ["--version"], { encoding: "utf8" });
  if (result.status !== 0) return null;
  return (result.stdout || result.stderr).trim();
}

const installedCroc = crocVersion();

function runCroc(args: string[], cwd: string, timeoutMs = 25_000) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (resolve, reject) => {
      // Keep stdin closed: croc treats an open, non-TTY stdin as a piped
      // payload and waits for EOF instead of starting the transfer.
      const child = spawn("croc", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`croc timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
      }, timeoutMs);
      timer.unref?.();
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    },
  );
}

test(
  "the installed croc CLI transfers a file through the TypeScript relay",
  { skip: !installedCroc || !/11\.6\.3/.test(installedCroc) },
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "crocflow-relay-cli-"));
    const sendDir = path.join(root, "send");
    const recvDir = path.join(root, "recv");
    await import("node:fs/promises").then((fs) => fs.mkdir(sendDir));
    await import("node:fs/promises").then((fs) => fs.mkdir(recvDir));
    const fileBytes = randomBytes(64 * 1024);
    const fileName = "relay-cli-sample.bin";
    const filePath = path.join(sendDir, fileName);
    await writeFile(filePath, fileBytes);
    const code = `lan-relay-${Date.now().toString(36)}`;
    const { relay, controlPort } = await startRelay();

    try {
      const receiver = runCroc(
        [
          "--relay",
          `127.0.0.1:${controlPort}`,
          "--pass",
          RELAY_PASSWORD,
          "--yes",
          "--ignore-stdin",
          "--overwrite",
          "--out",
          recvDir,
          code,
        ],
        recvDir,
      );
      await new Promise((resolve) => setTimeout(resolve, 700));
      const sender = runCroc(
        [
          "--relay",
          `127.0.0.1:${controlPort}`,
          "--pass",
          RELAY_PASSWORD,
          "--yes",
          "--ignore-stdin",
          "send",
          "--no-local",
          "--code",
          code,
          filePath,
        ],
        sendDir,
      );

      const [receiverResult, senderResult] = await Promise.all([receiver, sender]);
      assert.equal(
        senderResult.code,
        0,
        `croc send failed\nstdout:\n${senderResult.stdout}\nstderr:\n${senderResult.stderr}`,
      );
      assert.equal(
        receiverResult.code,
        0,
        `croc receive failed\nstdout:\n${receiverResult.stdout}\nstderr:\n${receiverResult.stderr}`,
      );
      assert.deepEqual(await readFile(path.join(recvDir, fileName)), fileBytes);
    } finally {
      await relay.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
);
