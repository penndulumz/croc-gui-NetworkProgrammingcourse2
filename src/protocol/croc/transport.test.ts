import assert from "node:assert/strict";
import test from "node:test";
import { CrocSocket } from "./transport.ts";
import { configureNativeRelayAllowlist } from "./native-tcp.ts";

interface NativeConnection {
  host: string;
  port: number;
}

/**
 * The LAN Host advertises its embedded Croc relay as `127.0.0.1:<port>`, which
 * is only reachable from the host process itself. An Android peer must go
 * through the host's Bridge Server `/ws` instead of opening a raw TCP socket
 * that would land on the phone's own loopback.
 */

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  binaryType: BinaryType = "arraybuffer";
  readyState = FakeWebSocket.CONNECTING;

  constructor(readonly url: string) {
    super();
    queueMicrotask(() => {
      this.readyState = FakeWebSocket.OPEN;
      this.dispatchEvent(new Event("open"));
    });
  }

  send(): void {
    // CrocSocket only needs a sink; the transport choice is what this test checks.
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

function installFakeNativeBridge(connections: NativeConnection[]) {
  const bridge = {
    connect(connectionId: string, host: string, port: number) {
      connections.push({ host, port });
      setTimeout(() => {
        (
          globalThis as unknown as {
            window: { __crocDirectTcpEvent?: (eventJson: string) => void };
          }
        ).window.__crocDirectTcpEvent?.(
          JSON.stringify({ connectionId, type: "open" }),
        );
      }, 0);
    },
    send() {},
    close() {},
    configureAllowedRelays() {},
  };
  (globalThis as unknown as { window: unknown }).window = {
    CrocDirectTcp: bridge,
    location: { href: "http://localhost/" },
  };
  configureNativeRelayAllowlist([]);
}

function installFakeWebSocket(urls: string[]) {
  class RecordingWebSocket extends FakeWebSocket {
    constructor(url: string) {
      super(url);
      urls.push(url);
    }
  }
  const globals = globalThis as unknown as { WebSocket: typeof WebSocket };
  const previous = globals.WebSocket;
  globals.WebSocket = RecordingWebSocket as unknown as typeof WebSocket;
  return () => {
    globals.WebSocket = previous;
  };
}

function resetGlobals() {
  delete (globalThis as unknown as { window?: unknown }).window;
}

test("a host-embedded relay is reached through the Bridge Server, not a native loopback socket", async () => {
  const nativeConnections: NativeConnection[] = [];
  const wsUrls: string[] = [];
  installFakeNativeBridge(nativeConnections);
  const restoreWebSocket = installFakeWebSocket(wsUrls);
  try {
    await CrocSocket.connect(
      "ws://192.168.1.10:3443/ws",
      0,
      "9009",
      undefined,
      "127.0.0.1:9009",
      true,
    );

    assert.deepEqual(
      nativeConnections,
      [],
      "the embedded relay must not be dialled as a native TCP socket",
    );
    assert.deepEqual(wsUrls, ["ws://192.168.1.10:3443/ws?relay=0&port=9009"]);
  } finally {
    restoreWebSocket();
    resetGlobals();
  }
});

test("a public relay still uses the native direct TCP path on Android", async () => {
  const nativeConnections: NativeConnection[] = [];
  const wsUrls: string[] = [];
  installFakeNativeBridge(nativeConnections);
  const restoreWebSocket = installFakeWebSocket(wsUrls);
  try {
    await CrocSocket.connect(
      "ws://bridge.example/ws",
      0,
      "9009",
      undefined,
      "1.getcroc.com:9009",
      false,
    );

    assert.deepEqual(nativeConnections, [{ host: "1.getcroc.com", port: 9009 }]);
    assert.deepEqual(wsUrls, []);
  } finally {
    restoreWebSocket();
    resetGlobals();
  }
});
