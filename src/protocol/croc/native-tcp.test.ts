import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  CROC_RELAY_MAX_PORT,
  CROC_RELAY_MIN_PORT,
  NATIVE_RELAY_ALLOWLIST_LIMIT,
  PUBLIC_CROC_RELAY_HOSTS,
  RELAY_TARGET_NOT_ALLOWED,
  isValidRelayHostSyntax,
  parseNativeRelayTarget,
  validateNativeRelayAllowlist,
} from "./relay-allowlist";
import {
  configureNativeRelayAllowlist,
  connectNativeRelaySocket,
  probeNativeRelay,
} from "./native-tcp";

/** Minimal ErrorEvent so the WebSocket-shaped adapter can run under node:test. */
class TestErrorEvent extends Event {
  readonly message: string;
  constructor(type: string, init?: { message?: string }) {
    super(type);
    this.message = init?.message ?? "";
  }
}

interface RecordedConnection {
  connectionId: string;
  host: string;
  port: number;
}

function installFakeNativeBridge() {
  const connections: RecordedConnection[] = [];
  const allowlists: Array<Array<{ host: string; port: number }>> = [];
  const bridge = {
    connect(connectionId: string, host: string, port: number) {
      connections.push({ connectionId, host, port });
      setTimeout(() => {
        window.__crocDirectTcpEvent?.(
          JSON.stringify({ connectionId, type: "open" }),
        );
      }, 0);
    },
    send() {},
    close() {},
    configureAllowedRelays(relaysJson: string) {
      allowlists.push(JSON.parse(relaysJson) as Array<{ host: string; port: number }>);
    },
  };
  const fakeWindow = {
    CrocDirectTcp: bridge,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  (globalThis as unknown as { window: typeof fakeWindow }).window = fakeWindow;
  (globalThis as unknown as { ErrorEvent: unknown }).ErrorEvent = TestErrorEvent;
  return { connections, allowlists };
}

const CAMPUS_RELAY = { host: "relay.campus.edu", port: "9010" };

test.beforeEach(() => {
  installFakeNativeBridge();
  configureNativeRelayAllowlist([]);
});

test("the public Croc relays stay reachable on every Croc port", () => {
  assert.deepEqual(parseNativeRelayTarget("2.getcroc.com", "9009"), {
    host: "2.getcroc.com",
    port: 9009,
  });
  assert.deepEqual(parseNativeRelayTarget("2.getcroc.com:9010"), {
    host: "2.getcroc.com",
    port: 9010,
  });
  assert.deepEqual(parseNativeRelayTarget(" 4.GETCROC.COM ", String(CROC_RELAY_MAX_PORT)), {
    host: "4.getcroc.com",
    port: CROC_RELAY_MAX_PORT,
  });
});

test("a configured custom relay is dialled on its own host and port", async () => {
  const { connections } = installFakeNativeBridge();
  configureNativeRelayAllowlist([CAMPUS_RELAY]);

  connectNativeRelaySocket("relay.campus.edu:9010", "9010");
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(
    connections.map(({ host, port }) => ({ host, port })),
    [{ host: "relay.campus.edu", port: 9010 }],
  );
});

test("an unlisted custom relay host is rejected", () => {
  configureNativeRelayAllowlist([CAMPUS_RELAY]);
  assert.throws(
    () => connectNativeRelaySocket("relay.elsewhere.edu", "9010"),
    new RegExp(RELAY_TARGET_NOT_ALLOWED),
  );
});

test("a configured custom relay is only reachable on its configured port", () => {
  configureNativeRelayAllowlist([CAMPUS_RELAY]);
  assert.throws(
    () => connectNativeRelaySocket("relay.campus.edu", "9009"),
    new RegExp(RELAY_TARGET_NOT_ALLOWED),
  );
});

test("a configured IPv6 custom relay is reachable on its bracketed address", async () => {
  const { connections } = installFakeNativeBridge();
  configureNativeRelayAllowlist([{ host: "[fe80::1]", port: "9010" }]);

  connectNativeRelaySocket("[fe80::1]:9010", "9010");
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(
    connections.map(({ host, port }) => ({ host, port })),
    [{ host: "fe80::1", port: 9010 }],
  );
});

test("removing a custom relay revokes its native access", () => {
  configureNativeRelayAllowlist([CAMPUS_RELAY]);
  configureNativeRelayAllowlist([]);
  assert.throws(
    () => connectNativeRelaySocket("relay.campus.edu", "9010"),
    new RegExp(RELAY_TARGET_NOT_ALLOWED),
  );
});

test("ports outside the Croc relay range are rejected even for an allowed host", () => {
  configureNativeRelayAllowlist([{ host: "relay.campus.edu", port: "7000" }]);
  assert.throws(
    () => parseNativeRelayTarget("2.getcroc.com:80"),
    /Croc Relay port must be between 9009 and 9017/,
  );
  // A saved Custom Relay outside the Croc port range is never handed to native,
  // so it stays unreachable even though the user configured it.
  assert.throws(
    () => parseNativeRelayTarget("relay.campus.edu:7000"),
    /Croc Relay port must be between 9009 and 9017/,
  );
});

test("the allowlist keeps valid entries and reports rejected ones", () => {
  const result = validateNativeRelayAllowlist([
    CAMPUS_RELAY,
    CAMPUS_RELAY,
    { host: "relay.campus.edu", port: "9011" },
    { host: "http://relay.campus.edu", port: "9009" },
    { host: "relay.campus.edu", port: "80" },
    { host: "1.getcroc.com", port: "9009" },
  ]);

  assert.deepEqual(result.allowed, [
    { host: "relay.campus.edu", port: 9010 },
    { host: "relay.campus.edu", port: 9011 },
    { host: "1.getcroc.com", port: 9009 },
  ]);
  assert.deepEqual(
    result.rejected.map((entry) => entry.reason),
    ["host", "port"],
  );
});

test("the allowlist stops growing at the limit the native bridge accepts", () => {
  const entries = Array.from({ length: NATIVE_RELAY_ALLOWLIST_LIMIT + 1 }, (_, index) => ({
    host: `relay-${index}.campus.edu`,
    port: "9009",
  }));
  const result = validateNativeRelayAllowlist(entries);
  assert.equal(result.allowed.length, NATIVE_RELAY_ALLOWLIST_LIMIT);
  assert.deepEqual(
    result.rejected.map((entry) => entry.reason),
    ["limit"],
  );
});

test("the configured allowlist is handed to the native bridge", () => {
  const { allowlists } = installFakeNativeBridge();
  configureNativeRelayAllowlist([CAMPUS_RELAY, { host: "bad host", port: "9009" }]);
  assert.deepEqual(allowlists, [[{ host: "relay.campus.edu", port: 9010 }]]);
});

test("probing a configured custom relay uses the native direct path", async () => {
  const { connections } = installFakeNativeBridge();
  configureNativeRelayAllowlist([CAMPUS_RELAY]);

  const rttMs = await probeNativeRelay("relay.campus.edu:9010", 1_000);

  assert.equal(typeof rttMs, "number");
  assert.deepEqual(
    connections.map(({ host, port }) => ({ host, port })),
    [{ host: "relay.campus.edu", port: 9010 }],
  );
});

test("probing an unlisted custom relay fails before opening a native socket", async () => {
  const { connections } = installFakeNativeBridge();
  configureNativeRelayAllowlist([]);

  await assert.rejects(
    probeNativeRelay("relay.campus.edu:9010", 1_000),
    new RegExp(RELAY_TARGET_NOT_ALLOWED),
  );
  assert.equal(connections.length, 0);
});

test("custom relay host syntax accepts bare hosts and IPv4 addresses only", () => {
  assert.equal(isValidRelayHostSyntax("relay.campus.edu"), true);
  assert.equal(isValidRelayHostSyntax("192.168.1.10"), true);
  assert.equal(isValidRelayHostSyntax("http://relay.campus.edu"), false);
  assert.equal(isValidRelayHostSyntax("relay.campus.edu/path"), false);
  assert.equal(isValidRelayHostSyntax(""), false);
});

test("the native bridge enforces the same public hosts and port range as the JS mirror", () => {
  const java = readFileSync(
    new URL("../../../native/android/CrocDirectTcpBridge.java", import.meta.url),
    "utf8",
  );

  const hostsBlock = /ALLOWED_HOSTS = new HashSet<>\(Arrays\.asList\(([\s\S]*?)\)\);/.exec(java);
  assert.ok(hostsBlock, "native bridge must declare its public relay hosts");
  const javaHosts = [...hostsBlock[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(javaHosts, [...PUBLIC_CROC_RELAY_HOSTS]);

  assert.equal(
    Number(/CROC_RELAY_MIN_PORT = (\d+);/.exec(java)?.[1]),
    CROC_RELAY_MIN_PORT,
  );
  assert.equal(
    Number(/CROC_RELAY_MAX_PORT = (\d+);/.exec(java)?.[1]),
    CROC_RELAY_MAX_PORT,
  );
  assert.equal(
    /RELAY_NOT_ALLOWED_MESSAGE = "([^"]+)";/.exec(java)?.[1],
    RELAY_TARGET_NOT_ALLOWED,
  );
  assert.equal(
    Number(/MAX_CONFIGURED_RELAYS = (\d+);/.exec(java)?.[1]),
    NATIVE_RELAY_ALLOWLIST_LIMIT,
  );
  assert.match(java, /@JavascriptInterface\s+public void configureAllowedRelays\(String /);
});
