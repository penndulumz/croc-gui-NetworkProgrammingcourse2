import net from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { PUBLIC_CROC_DEFAULT_PASS } from "./bridge-allowlist.ts";
import {
  bytesEqual,
  concatBytes,
  errorMessage,
  textDecoder,
  textEncoder,
} from "../src/protocol/croc/bytes.ts";
import { FrameDecoder, encodeFrame } from "../src/protocol/croc/framing.ts";
import {
  decryptAEAD,
  deriveKey,
  encryptAEAD,
  importCipher,
} from "../src/protocol/croc/key.ts";
import { Pake } from "../src/protocol/croc/pake.ts";

/**
 * Croc-wire-compatible TCP relay.
 *
 * This is the server side of the handshake the CrocFlow client already speaks
 * in `src/protocol/croc/relay.ts`, and the same protocol the official `croc`
 * CLI speaks to `croc relay`. It reuses the existing PAKE, PBKDF2 and framing
 * primitives rather than reimplementing the wire format:
 *
 *   client                                   relay
 *     | -- frame(pake role 0) -------------> |  Pake(weakKey, role 1, "siec")
 *     | <------------- frame(pake role 1) -- |
 *     | -- frame(salt) ---------------------> |  deriveKey(sharedKey, salt)
 *     | -- frame(AES-GCM(relay password)) --> |  trimmed password check
 *     | <----- frame(AES-GCM(banner|||ip)) -- |
 *     | -- frame(AES-GCM(room)) ------------> |
 *     | <------------- frame(AES-GCM(ok)) --- |
 *     | <--- framed [1] keepalives (1 s) ----> |
 *     | <=========== raw duplex pipe ========> |
 *
 * The control listener advertises the data ports as its banner; data listeners
 * answer `ok`, exactly like `croc relay --ports 9009,9010,...`.
 */

const WEAK_RELAY_KEY = new Uint8Array([1, 2, 3]);
const PING = textEncoder.encode("ping");
const PONG = textEncoder.encode("pong");
const KEEPALIVE = Uint8Array.of(1);

/** Official `croc relay --ports` default: one control listener and four data listeners. */
export const DEFAULT_CROC_RELAY_PORTS = [9009, 9010, 9011, 9012, 9013];

const MAX_FIRST_FRAME = 64 * 1024;
const MAX_SALT = 64;
const MAX_ROOM = 1024;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const DEFAULT_KEEPALIVE_INTERVAL_MS = 1000;
const DEFAULT_ROOM_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_ROOMS = 128;
const DEFAULT_MAX_PENDING_HANDSHAKES = 128;

export interface CrocRelayOptions {
  /** Interface to bind. Loopback keeps the relay reachable only by the embedded bridge. */
  bindHost?: string;
  /** Control port first, data ports after. `0` asks the OS for an ephemeral port. */
  ports?: number[];
  /** Relay admission password. Defaults to Croc's public `pass123`. */
  password?: string;
  /** Maximum concurrently open rooms. */
  maxRooms?: number;
  /** Waiting rooms older than this are discarded. */
  roomTtlMs?: number;
  /** Interval between framed `[1]` keepalives for a peer waiting alone. */
  keepaliveIntervalMs?: number;
  /** Timeout for every admission frame. */
  handshakeTimeoutMs?: number;
  /** Cap on simultaneous admissions (not yet in a room). */
  maxPendingHandshakes?: number;
  log?: (message: string) => void;
}

export interface CrocRelayStatus {
  controlPort: number;
  dataPorts: number[];
  password: string;
  rooms: number;
  sockets: number;
}

interface RelayPeer {
  socket: Socket;
  reader: FrameReader;
  cipher: CryptoKey;
  room: RelayRoom | null;
}

interface RelayRoom {
  name: string;
  first: RelayPeer;
  second: RelayPeer | null;
  createdAt: number;
  keepalive: NodeJS.Timeout | null;
  /**
   * Resolves once the waiting peer has received its `ok` acknowledgement. A
   * simultaneous second join waits on it, so the room never becomes pairable
   * before that frame has been written.
   */
  ready: Promise<void>;
  resolveReady: () => void;
  /** Set when the room was removed (evicted, timed out, or stopped). */
  closed: boolean;
}

type FrameWaiter = {
  maxBytes: number;
  resolve(frame: Uint8Array): void;
  reject(error: Error): void;
};

/**
 * Incremental framed reader for the admission phase. Once two peers are paired
 * the reader is detached and every byte after the last control frame is handed
 * to the raw pipe, so a peer that pipelined data is never truncated.
 */
class FrameReader {
  private decoder = new FrameDecoder();
  private frames: Uint8Array[] = [];
  private waiter: FrameWaiter | null = null;
  private failure: Error | null = null;
  private detached = false;
  private readonly onData = (chunk: Buffer) => this.push(new Uint8Array(chunk));
  private readonly onFailure = (error: Error) => this.fail(error);
  private readonly onClose = () => this.fail(new Error("Relay connection closed"));

  constructor(private readonly socket: Socket) {
    socket.on("data", this.onData);
    socket.on("error", this.onFailure);
    socket.on("close", this.onClose);
  }

  next(maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
    const frame = this.frames.shift();
    if (frame) {
      if (frame.byteLength > maxBytes) {
        return Promise.reject(new Error(`Relay frame is too large (${frame.byteLength} bytes)`));
      }
      return Promise.resolve(frame);
    }
    if (this.failure) return Promise.reject(this.failure);
    if (this.detached) return Promise.reject(new Error("Relay reader is detached"));

    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error("Relay admission timed out"));
      }, timeoutMs);
      timer.unref?.();
      this.waiter = {
        maxBytes,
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

  takeRemainder(): Uint8Array {
    const pending = this.frames.splice(0);
    return concatBytes(
      ...pending.map((frame) => encodeFrame(frame)),
      this.decoder.takeBuffered(),
    );
  }

  detach() {
    if (this.detached) return;
    this.detached = true;
    this.socket.pause();
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onFailure);
    this.socket.off("close", this.onClose);
  }

  private push(chunk: Uint8Array) {
    if (this.failure || this.detached) return;
    try {
      let pending = chunk;
      for (;;) {
        const { message, remainder } = this.decoder.pushOne(pending);
        if (!message) break;
        this.frames.push(message);
        if (!remainder?.byteLength) break;
        pending = remainder;
      }
      this.drain();
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private drain() {
    while (this.waiter && this.frames.length > 0) {
      const waiter = this.waiter;
      this.waiter = null;
      const frame = this.frames.shift()!;
      if (frame.byteLength > waiter.maxBytes) {
        const error = new Error(`Relay frame is too large (${frame.byteLength} bytes)`);
        waiter.reject(error);
        this.fail(error);
        return;
      }
      waiter.resolve(frame);
    }
  }

  private fail(error: Error) {
    if (this.detached || this.failure) return;
    this.failure = error;
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.reject(error);
  }
}

function listen(server: net.Server, port: number, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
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
    server.listen(port, host);
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise<void>((resolve) => server.close(() => resolve()));
}

export class CrocRelay {
  private readonly bindHost: string;
  private readonly ports: number[];
  private readonly password: string;
  private readonly maxRooms: number;
  private readonly roomTtlMs: number;
  private readonly keepaliveIntervalMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly maxPendingHandshakes: number;
  private readonly log?: (message: string) => void;

  private servers: net.Server[] = [];
  private rooms = new Map<string, RelayRoom>();
  private sockets = new Set<Socket>();
  private pendingHandshakes = 0;
  private housekeeping: NodeJS.Timeout | null = null;
  private started = false;
  private stopping = false;
  private controlPort = 0;
  private dataPorts: number[] = [];

  constructor(options: CrocRelayOptions = {}) {
    this.bindHost = options.bindHost ?? "127.0.0.1";
    this.ports = options.ports?.length ? [...options.ports] : [...DEFAULT_CROC_RELAY_PORTS];
    this.password = (options.password ?? PUBLIC_CROC_DEFAULT_PASS).trim() || PUBLIC_CROC_DEFAULT_PASS;
    this.maxRooms = Math.max(1, options.maxRooms ?? DEFAULT_MAX_ROOMS);
    this.roomTtlMs = Math.max(1, options.roomTtlMs ?? DEFAULT_ROOM_TTL_MS);
    this.keepaliveIntervalMs = Math.max(1, options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS);
    this.handshakeTimeoutMs = Math.max(1, options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS);
    this.maxPendingHandshakes = Math.max(1, options.maxPendingHandshakes ?? DEFAULT_MAX_PENDING_HANDSHAKES);
    this.log = options.log;
  }

  get running() {
    return this.started;
  }

  status(): CrocRelayStatus | null {
    if (!this.started) return null;
    return {
      controlPort: this.controlPort,
      dataPorts: [...this.dataPorts],
      password: this.password,
      rooms: this.rooms.size,
      sockets: this.sockets.size,
    };
  }

  async start(): Promise<CrocRelayStatus> {
    if (this.started) return this.status()!;
    this.stopping = false;

    const servers: net.Server[] = [];
    try {
      for (let index = 0; index < this.ports.length; index += 1) {
        const server = net.createServer((socket) => {
          void this.handleConnection(socket, index);
        });
        server.on("error", (error) => {
          this.log?.(`[croc-relay] listener error: ${error.message}`);
        });
        await listen(server, this.ports[index], this.bindHost);
        servers.push(server);
      }
    } catch (error) {
      await Promise.all(servers.map(closeServer));
      throw error;
    }

    const boundPorts = servers.map((server) => (server.address() as AddressInfo).port);
    this.servers = servers;
    this.controlPort = boundPorts[0];
    this.dataPorts = boundPorts.slice(1);
    this.started = true;
    this.housekeeping = setInterval(
      () => this.sweepRooms(),
      Math.max(25, Math.min(30_000, Math.floor(this.roomTtlMs / 2))),
    );
    this.housekeeping.unref?.();
    this.log?.(
      `[croc-relay] listening on ${this.bindHost}:${this.controlPort} ` +
        `(data: ${this.dataPorts.join(",") || "none"})`,
    );
    return this.status()!;
  }

  async stop(): Promise<void> {
    if (!this.started && this.servers.length === 0) return;
    this.stopping = true;
    this.started = false;
    if (this.housekeeping) {
      clearInterval(this.housekeeping);
      this.housekeeping = null;
    }
    for (const room of [...this.rooms.values()]) this.closeRoom(room);
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();

    const servers = this.servers;
    this.servers = [];
    this.controlPort = 0;
    this.dataPorts = [];
    await Promise.all(servers.map(closeServer));
    this.stopping = false;
    this.log?.("[croc-relay] stopped");
  }

  private async handleConnection(socket: Socket, listenerIndex: number) {
    if (this.stopping || !this.started) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));

    if (this.pendingHandshakes >= this.maxPendingHandshakes) {
      socket.destroy();
      return;
    }
    this.pendingHandshakes += 1;
    const banner = listenerIndex === 0 ? this.dataPorts.join(",") : "ok";
    try {
      await this.admit(socket, banner);
    } catch (error) {
      this.log?.(`[croc-relay] admission failed: ${errorMessage(error)}`);
      socket.destroy();
    } finally {
      this.pendingHandshakes -= 1;
    }
  }

  private async admit(socket: Socket, banner: string) {
    const reader = new FrameReader(socket);
    let peer: RelayPeer | null = null;
    try {
      const first = await reader.next(MAX_FIRST_FRAME, this.handshakeTimeoutMs);
      if (bytesEqual(first, PING)) {
        socket.write(encodeFrame(PONG));
        socket.end();
        reader.detach();
        return;
      }

      const pake = new Pake(WEAK_RELAY_KEY, 1, "siec");
      let finished: { bytes: Uint8Array; key: Uint8Array };
      try {
        finished = await pake.update(first);
      } finally {
        pake.release();
      }
      socket.write(encodeFrame(finished.bytes));

      const salt = await reader.next(MAX_SALT, this.handshakeTimeoutMs);
      if (salt.byteLength === 0) throw new Error("Relay salt is empty");
      const cipher = await importCipher(await deriveKey(finished.key, salt));

      const expectedPassword = textEncoder.encode(this.password);
      const passwordFrame = await reader.next(
        Math.max(4096, expectedPassword.byteLength + 28),
        this.handshakeTimeoutMs,
      );
      let passwordPlain: Uint8Array | null = null;
      try {
        passwordPlain = await decryptAEAD(passwordFrame, cipher);
      } catch {
        passwordPlain = null;
      }
      if (
        !passwordPlain ||
        textDecoder.decode(passwordPlain).trim() !== this.password
      ) {
        socket.write(
          encodeFrame(await encryptAEAD(textEncoder.encode("bad password"), cipher)),
        );
        socket.end();
        reader.detach();
        return;
      }

      const remoteAddress = `${socket.remoteAddress ?? "unknown"}:${socket.remotePort ?? 0}`;
      socket.write(
        encodeFrame(
          await encryptAEAD(textEncoder.encode(`${banner}|||${remoteAddress}`), cipher),
        ),
      );

      const roomFrame = await reader.next(MAX_ROOM, this.handshakeTimeoutMs);
      const roomName = textDecoder.decode(await decryptAEAD(roomFrame, cipher));
      if (!roomName) throw new Error("Relay room name is empty");

      peer = { socket, reader, cipher, room: null };
      this.attachPeerLifecycle(peer);
      await this.joinRoom(peer, roomName);
    } catch (error) {
      reader.detach();
      if (peer?.room) this.closeRoom(peer.room);
      else socket.destroy();
      throw error;
    }
  }

  private attachPeerLifecycle(peer: RelayPeer) {
    const onClose = () => {
      if (peer.room) this.closeRoom(peer.room);
      else peer.socket.destroy();
    };
    peer.socket.once("close", onClose);
    peer.socket.once("error", onClose);
  }

  private async joinRoom(peer: RelayPeer, roomName: string) {
    if (peer.socket.destroyed) return;
    const existing = this.rooms.get(roomName);

    if (!existing) {
      // The cap is enforced before the room enters the map, so a full relay
      // rejects the peer instead of momentarily exceeding `maxRooms`.
      if (!this.makeRoomSpace()) {
        await this.sendText(peer, "room full");
        peer.socket.end();
        return;
      }
      let resolveReady!: () => void;
      const ready = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
      const room: RelayRoom = {
        name: roomName,
        first: peer,
        second: null,
        createdAt: Date.now(),
        keepalive: null,
        ready,
        resolveReady,
        closed: false,
      };
      this.rooms.set(roomName, room);
      peer.room = room;
      // Acknowledge the waiting peer before the room becomes pairable. A
      // simultaneous second join waits on `ready`, so it cannot be piped a
      // transfer before this `ok` frame lands.
      await this.sendText(peer, "ok");
      if (peer.socket.destroyed || room.closed) {
        this.closeRoom(room);
        return;
      }
      room.resolveReady();
      room.keepalive = setInterval(() => {
        if (peer.socket.destroyed) return;
        peer.socket.write(encodeFrame(KEEPALIVE));
      }, this.keepaliveIntervalMs);
      room.keepalive.unref?.();
      return;
    }

    // Wait for the first peer's acknowledgement before pairing; otherwise the
    // late `ok` would be delivered inside the raw stream as transfer data.
    await existing.ready;
    if (existing.closed || this.rooms.get(roomName) !== existing) {
      await this.sendText(peer, "room full");
      peer.socket.end();
      return;
    }

    if (existing.second) {
      await this.sendText(peer, "room full");
      peer.socket.end();
      return;
    }

    existing.second = peer;
    peer.room = existing;
    if (existing.keepalive) {
      clearInterval(existing.keepalive);
      existing.keepalive = null;
    }
    // The waiting peer already received `ok` when it created the room; only the
    // joining peer needs a confirmation now. Sending a second `ok` to the first
    // peer would be read as the first control message of the transfer.
    await this.sendText(peer, "ok");
    if (existing.first.socket.destroyed || peer.socket.destroyed) {
      this.closeRoom(existing);
      return;
    }
    this.pair(existing);
  }

  private pair(room: RelayRoom) {
    const first = room.first;
    const second = room.second;
    if (!second) return;

    const firstRemainder = first.reader.takeRemainder();
    const secondRemainder = second.reader.takeRemainder();
    first.reader.detach();
    second.reader.detach();

    if (secondRemainder.byteLength > 0 && !first.socket.destroyed) {
      first.socket.write(secondRemainder);
    }
    if (firstRemainder.byteLength > 0 && !second.socket.destroyed) {
      second.socket.write(firstRemainder);
    }
    first.socket.pipe(second.socket);
    second.socket.pipe(first.socket);
  }

  private async sendText(peer: RelayPeer, text: string) {
    if (peer.socket.destroyed) return;
    const payload = await encryptAEAD(textEncoder.encode(text), peer.cipher);
    if (!peer.socket.destroyed) peer.socket.write(encodeFrame(payload));
  }

  /** Evicts the oldest waiting room, if any, and reports whether space exists now. */
  private makeRoomSpace(): boolean {
    if (this.rooms.size < this.maxRooms) return true;
    let oldest: RelayRoom | null = null;
    for (const room of this.rooms.values()) {
      if (room.second) continue;
      if (!oldest || room.createdAt < oldest.createdAt) oldest = room;
    }
    if (!oldest) return false;
    this.rejectRoom(oldest, "room full");
    // `rejectRoom` removes the room synchronously, so this is now under the cap.
    return this.rooms.size < this.maxRooms;
  }

  private rejectRoom(room: RelayRoom, message: string) {
    if (!this.removeRoom(room)) return;
    void this.sendText(room.first, message)
      .catch(() => undefined)
      .finally(() => this.destroyRoomPeers(room));
  }

  private sweepRooms() {
    const cutoff = Date.now() - this.roomTtlMs;
    for (const room of [...this.rooms.values()]) {
      if (room.second || room.createdAt > cutoff) continue;
      this.rejectRoom(room, "room full");
    }
  }

  /** Removes the room from the map synchronously and wakes any pairing waiter. */
  private removeRoom(room: RelayRoom): boolean {
    if (this.rooms.get(room.name) !== room) return false;
    this.rooms.delete(room.name);
    if (room.keepalive) {
      clearInterval(room.keepalive);
      room.keepalive = null;
    }
    room.closed = true;
    room.resolveReady();
    return true;
  }

  private closeRoom(room: RelayRoom) {
    if (!this.removeRoom(room)) return;
    this.destroyRoomPeers(room);
  }

  private destroyRoomPeers(room: RelayRoom) {
    for (const peer of [room.first, room.second]) {
      if (!peer) continue;
      peer.room = null;
      peer.reader.detach();
      peer.socket.destroy();
    }
  }
}
