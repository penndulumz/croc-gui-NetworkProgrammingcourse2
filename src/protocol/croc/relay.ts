import { checkProtocolCapabilities } from "./compression";
import { decodeMessage, encodeMessage } from "./codec";
import {
  bytesEqual,
  errorMessage,
  randomBytes,
  textDecoder,
  textEncoder,
} from "./bytes";
import { CrocSocket } from "./transport";
import type { CrocMessage, TransferSettings } from "./types";
import { protocolEngine } from "./engine";
import { hasNativeDirectTcp } from "./native-tcp";

const CONTROL_PORT = "9009";
const RELAY_PING = textEncoder.encode("ping");
const RELAY_PONG = textEncoder.encode("pong");
const WEAK_RELAY_KEY = new Uint8Array([1, 2, 3]);

export type RelayConnection = {
  socket: CrocSocket;
  banner: string;
  externalIP: string;
};

export function controlPort(address: string) {
  try {
    const parsed = new URL(
      address.includes("://") ? address : `tcp://${address}`,
    );
    return parsed.port || CONTROL_PORT;
  } catch {
    return CONTROL_PORT;
  }
}

export function relayAddress(settings: TransferSettings, relayIndex: number) {
  const address = settings.relayAddresses[relayIndex];
  if (!address) throw new Error(`Relay index ${relayIndex} is not configured`);
  return address;
}

/**
 * Relay Node index every Standard Mode Transfer Session rendezvouses on.
 *
 * Standard Mode must agree on one relay without any out-of-band negotiation:
 * the official `croc` CLI connects to a single relay (`croc.schollz.com:9009`,
 * the same host as the default pool's `1.getcroc.com:9009`) and never follows a
 * codephrase hash. Hashing the codephrase across the pool therefore only splits
 * peers onto different relays. Enhanced Mode keeps its codephrase-hashed
 * dual-relay pairing in `resolvePublicDualRelayPlan`.
 *
 * An explicit Relay Hint travels in the share link as a single-entry relay list,
 * so index 0 is the hinted relay and it still wins for that session.
 */
export const STANDARD_RELAY_INDEX = 0;

export interface StandardRelayTarget {
  /** Index within the session's `relayAddresses` list. */
  relayIndex: number;
  /** Index the Bridge Server must resolve (`/ws?relay=<idx>`); native TCP ignores it. */
  bridgeRelayIndex: number;
  address: string;
  port: string;
}

/** Resolves the Relay Node a Standard Mode session connects to. */
export function standardRelayTarget(
  settings: TransferSettings,
): StandardRelayTarget {
  const address = relayAddress(settings, STANDARD_RELAY_INDEX);
  return {
    relayIndex: STANDARD_RELAY_INDEX,
    bridgeRelayIndex: bridgeRelayIndexFor(settings, STANDARD_RELAY_INDEX),
    address,
    port: controlPort(address),
  };
}

/**
 * Maps a session relay index to the Bridge Server allowlist index. Sessions that
 * carry an explicit Custom Relay have a single-entry list whose server index was
 * resolved by `resolveRelaySelection`; everything else dials the same index.
 */
export function bridgeRelayIndexFor(settings: TransferSettings, relayIndex: number): number {
  return settings.relayIndexes?.[relayIndex] ?? relayIndex;
}

export class RelayConnectionError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "RelayConnectionError";
  }
}

export function isRelayConnectionError(error: unknown) {
  return error instanceof RelayConnectionError;
}

export async function connectRelay(
  settings: TransferSettings,
  room: string,
  port: string,
  relayIndex: number,
  signal?: AbortSignal,
) {
  checkProtocolCapabilities();
  const engine = protocolEngine();
  let socket: CrocSocket | undefined;
  let pakeHandle: number | undefined;
  try {
    socket = await CrocSocket.connect(
      settings.bridgeURL,
      bridgeRelayIndexFor(settings, relayIndex),
      port,
      signal,
      relayAddress(settings, relayIndex),
      settings.hostEmbeddedRelay === true,
    );
    const pake = await engine.pakeInit(WEAK_RELAY_KEY, 0, "siec", signal);
    pakeHandle = pake.handle;
    await socket.send(pake.bytes);
    const peer = await socket.receive();
    const finished = await engine.pakeUpdate(pake.handle, peer);
    const salt = randomBytes(8);
    const key = await engine.deriveKey(finished.key, salt);
    await socket.send(salt);
    await socket.send(
      await engine.encrypt(textEncoder.encode(settings.relayPassword), key),
    );
    const response = textDecoder.decode(
      await engine.decrypt(await socket.receive(), key),
    );
    const separator = response.indexOf("|||");
    if (separator < 0) {
      throw new Error(`Relay rejected the connection: ${response}`);
    }
    const banner = response.slice(0, separator);
    const externalIP = response.slice(separator + 3);
    await socket.send(await engine.encrypt(textEncoder.encode(room), key));
    const confirmation = textDecoder.decode(
      await engine.decrypt(await socket.receive(), key),
    );
    if (confirmation !== "ok") {
      throw new Error(`Relay could not open the room: ${confirmation}`);
    }
    return { socket, banner, externalIP } satisfies RelayConnection;
  } catch (error) {
    socket?.close();
    if (signal?.aborted) throw error;
    if (error instanceof RelayConnectionError) throw error;
    throw new RelayConnectionError(
      hasNativeDirectTcp()
        ? `Could not connect directly to the Croc Relay: ${errorMessage(error)}. Check that this network allows outbound TCP ports 9009–9017.`
        : `Could not establish the croc relay connection: ${errorMessage(error)}`,
      error,
    );
  } finally {
    if (pakeHandle !== undefined)
      await engine.pakeRelease(pakeHandle).catch(() => undefined);
  }
}

export async function measureRelayLatency(
  settings: TransferSettings,
  relayIndex: number,
  timeoutMs = 1_000,
  signal?: AbortSignal,
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  const timer = window.setTimeout(abort, timeoutMs);
  const started = performance.now();
  let socket: CrocSocket | undefined;
  try {
    const address = relayAddress(settings, relayIndex);
    socket = await CrocSocket.connect(
      settings.bridgeURL,
      bridgeRelayIndexFor(settings, relayIndex),
      controlPort(address),
      controller.signal,
      address,
      settings.hostEmbeddedRelay === true,
    );
    await socket.send(RELAY_PING);
    const response = await socket.receive();
    if (!bytesEqual(response, RELAY_PONG)) {
      throw new Error("Relay did not return pong");
    }
    return performance.now() - started;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    socket?.close();
  }
}

export async function sendControl(
  socket: CrocSocket,
  message: CrocMessage,
  key?: Uint8Array,
) {
  await socket.send(await encodeMessage(protocolEngine(), message, key));
}

export async function receiveControl(
  socket: CrocSocket,
  key?: Uint8Array,
  maxSize?: number,
) {
  return decodeMessage(protocolEngine(), await socket.receive(), key, maxSize);
}
