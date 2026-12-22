import type { AndroidNativeBridge } from "../../lib/android-native-bridge";
import {
  parseNativeRelayTarget,
  validateNativeRelayAllowlist,
  type NativeRelayAllowlistEntry,
  type NativeRelayAllowlistResult,
  type NativeRelayTarget,
} from "./relay-allowlist";

interface NativeTcpEvent {
  connectionId: string;
  type: "open" | "data" | "sent" | "error" | "close";
  data?: string;
  error?: string;
  byteCount?: number;
}

declare global {
  interface Window {
    CrocDirectTcp?: AndroidNativeBridge;
    __crocDirectTcpEvent?: (eventJson: string) => void;
  }
}

const sockets = new Map<string, NativeTcpWebSocket>();
let connectionSequence = 0;
/**
 * Custom Relay targets the user configured on this device. Mirrors the native
 * allowlist so a rejected host fails fast with the same message the Java bridge
 * would return.
 */
let allowedCustomTargets: NativeRelayTarget[] = [];

/**
 * Tells the native bridge which Custom Relays the user saved. Called at startup
 * from saved configuration and again whenever the saved list changes. The public
 * pool stays allowed without configuration; everything else must be listed here.
 */
export function configureNativeRelayAllowlist(
  relays: ReadonlyArray<NativeRelayAllowlistEntry>,
): NativeRelayAllowlistResult {
  const result = validateNativeRelayAllowlist(relays);
  allowedCustomTargets = result.allowed;
  if (typeof window !== "undefined") {
    window.CrocDirectTcp?.configureAllowedRelays?.(JSON.stringify(result.allowed));
  }
  return result;
}

/** Parses the destination against the public pool plus the configured Custom Relays. */
function parseRelayTarget(
  address: string,
  portOverride?: string | number,
): { host: string; port: number } {
  return parseNativeRelayTarget(address, portOverride, allowedCustomTargets);
}

/**
 * True when the native direct-TCP path would accept this destination right now:
 * a public relay, or a Custom Relay the user saved on this device on exactly its
 * configured port. The relay manager uses it so Android reports the same
 * rejection the native bridge would, before a transfer starts.
 */
export function isNativeRelayTargetAllowed(
  address: string,
  portOverride?: string | number,
): boolean {
  try {
    parseRelayTarget(address, portOverride);
    return true;
  } catch {
    return false;
  }
}

function installNativeEventHandler(): boolean {
  if (typeof window === "undefined" || !window.CrocDirectTcp) return false;
  window.__crocDirectTcpEvent = (eventJson) => {
    let event: NativeTcpEvent;
    try {
      event = JSON.parse(eventJson) as NativeTcpEvent;
    } catch {
      return;
    }
    sockets.get(event.connectionId)?.handleNativeEvent(event);
  };
  return true;
}

export function hasNativeDirectTcp(): boolean {
  return installNativeEventHandler();
}

function toBase64(data: ArrayBuffer | ArrayBufferView): string {
  const bytes = data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  let binary = "";
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += stride) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + stride, bytes.length)));
  }
  return btoa(binary);
}

function fromBase64(value: string): ArrayBuffer {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

/** WebSocket-shaped adapter so CrocSocket can keep its stream framing unchanged. */
class NativeTcpWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly id: string;
  readonly host: string;
  readonly port: number;
  binaryType: BinaryType = "arraybuffer";
  extensions = "";
  protocol = "";
  url: string;
  readyState = NativeTcpWebSocket.CONNECTING;
  private closeEmitted = false;
  private pendingSendBytes = 0;
  private pendingSendSizes: number[] = [];
  private flowControlActive = false;

  get bufferedAmount(): number {
    return this.pendingSendBytes;
  }

  constructor(host: string, port: number) {
    super();
    this.host = host;
    this.port = port;
    this.id = `croc-${Date.now()}-${++connectionSequence}`;
    this.url = `tcp://${host}:${port}`;
    sockets.set(this.id, this);
  }

  open(): void {
    const bridge = window.CrocDirectTcp;
    if (!bridge || !installNativeEventHandler()) {
      this.fail("Android direct TCP bridge is unavailable");
      return;
    }
    try {
      bridge.connect(this.id, this.host, this.port);
      if (bridge.enableFlowControl && bridge.ackData) {
        bridge.enableFlowControl(this.id);
        this.flowControlActive = true;
      }
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error));
    }
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState !== NativeTcpWebSocket.OPEN) {
      throw new Error("Relay connection is not open");
    }
    if (typeof data === "string" || data instanceof Blob) {
      throw new Error("Croc Relay transport accepts binary data only");
    }
    const byteLength = data instanceof ArrayBuffer
      ? data.byteLength
      : ArrayBuffer.isView(data)
        ? data.byteLength
        : 0;
    this.pendingSendSizes.push(byteLength);
    this.pendingSendBytes += byteLength;
    try {
      window.CrocDirectTcp?.send(this.id, toBase64(data as ArrayBuffer | ArrayBufferView));
    } catch (error) {
      this.pendingSendSizes.pop();
      this.pendingSendBytes = Math.max(0, this.pendingSendBytes - byteLength);
      throw error;
    }
  }

  close(): void {
    if (this.readyState === NativeTcpWebSocket.CLOSED || this.closeEmitted) return;
    this.readyState = NativeTcpWebSocket.CLOSING;
    window.CrocDirectTcp?.close(this.id);
    this.finishClose();
  }

  handleNativeEvent(event: NativeTcpEvent): void {
    if (event.type === "open") {
      if (this.readyState !== NativeTcpWebSocket.CONNECTING) return;
      this.readyState = NativeTcpWebSocket.OPEN;
      this.dispatchEvent(new Event("open"));
      return;
    }
    if (event.type === "data") {
      if (this.readyState === NativeTcpWebSocket.OPEN && event.data) {
        const data = fromBase64(event.data);
        try {
          this.dispatchEvent(new MessageEvent("message", { data }));
        } finally {
          if (this.flowControlActive && this.readyState === NativeTcpWebSocket.OPEN) {
            window.CrocDirectTcp?.ackData?.(this.id, event.byteCount ?? data.byteLength);
          }
        }
      }
      return;
    }
    if (event.type === "sent") {
      const completedBytes = this.pendingSendSizes.shift() ?? 0;
      this.pendingSendBytes = Math.max(0, this.pendingSendBytes - completedBytes);
      return;
    }
    if (event.type === "error") {
      this.pendingSendSizes = [];
      this.pendingSendBytes = 0;
      this.dispatchEvent(new ErrorEvent("error", { message: event.error ?? "Relay connection failed" }));
      return;
    }
    this.pendingSendSizes = [];
    this.pendingSendBytes = 0;
    if (event.error) {
      this.dispatchEvent(new ErrorEvent("error", { message: event.error }));
    }
    this.finishClose(event.error ?? "");
  }

  private fail(message: string): void {
    this.dispatchEvent(new ErrorEvent("error", { message }));
    this.finishClose();
  }

  private finishClose(reason = ""): void {
    if (this.closeEmitted) return;
    this.closeEmitted = true;
    this.readyState = NativeTcpWebSocket.CLOSED;
    this.pendingSendSizes = [];
    this.pendingSendBytes = 0;
    sockets.delete(this.id);
    this.dispatchEvent(new CloseEvent("close", { reason }));
  }
}

export function connectNativeRelaySocket(address: string, port: string): WebSocket {
  if (!installNativeEventHandler()) throw new Error("Android direct TCP bridge is unavailable");
  const target = parseRelayTarget(address, port);
  const socket = new NativeTcpWebSocket(target.host, target.port);
  queueMicrotask(() => socket.open());
  return socket as unknown as WebSocket;
}

export async function probeNativeRelay(address: string, timeoutMs = 3_000): Promise<number> {
  if (!installNativeEventHandler()) throw new Error("Android direct TCP bridge is unavailable");
  const target = parseRelayTarget(address);
  const started = performance.now();
  const socket = new NativeTcpWebSocket(target.host, target.port);
  queueMicrotask(() => socket.open());
  let timeout = 0;
  let onOpen: EventListener | undefined;
  let onError: EventListener | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = window.setTimeout(() => reject(new Error("Relay connection timed out")), timeoutMs);
      onOpen = () => resolve();
      onError = () => reject(new Error("Could not connect to the Croc Relay"));
      socket.addEventListener("open", onOpen, { once: true });
      socket.addEventListener("error", onError, { once: true });
    });
    return performance.now() - started;
  } finally {
    window.clearTimeout(timeout);
    if (onOpen) socket.removeEventListener("open", onOpen);
    if (onError) socket.removeEventListener("error", onError);
    socket.close();
  }
}
