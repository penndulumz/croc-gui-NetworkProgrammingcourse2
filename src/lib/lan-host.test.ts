import test from "node:test";
import assert from "node:assert/strict";
import {
  INVALID_LAN_HOST_STATUS_MESSAGE,
  lanHostJoinOrigin,
  lanHostQrPayload,
  normalizeLanHostStatus,
  readAndroidLanHostStatus,
  resolveAndroidLanHostControl,
  type LanHostStatus,
} from "./lan-host.ts";

function status(overrides: Partial<LanHostStatus> = {}): LanHostStatus {
  return {
    running: true,
    joinUrl: "https://192.168.1.10:3443/",
    addresses: ["192.168.1.10"],
    port: 3443,
    host: "0.0.0.0",
    certFingerprint: "AA:BB",
    relay: null,
    ...overrides,
  };
}

test("lanHostQrPayload scans straight to the host's join URL", () => {
  assert.equal(lanHostQrPayload(status()), "https://192.168.1.10:3443/");
  assert.equal(lanHostQrPayload(status({ running: false, joinUrl: null })), null);
  assert.equal(lanHostQrPayload(null), null);
});

test("lanHostJoinOrigin is a typeable Bridge Server origin that keeps the HTTPS scheme", () => {
  // The scheme matters: the origin field would otherwise default to http:// and the
  // browser would refuse the self-signed HTTPS listener as a secure context.
  assert.equal(lanHostJoinOrigin(status()), "https://192.168.1.10:3443");
  assert.equal(lanHostJoinOrigin(status({ running: false, joinUrl: null })), null);
  assert.equal(lanHostJoinOrigin(null), null);
});

test("normalizeLanHostStatus ignores malformed payloads and defaults the optional fields", () => {
  assert.equal(normalizeLanHostStatus(null), null);
  assert.equal(normalizeLanHostStatus("nope"), null);
  assert.equal(normalizeLanHostStatus({}), null);

  const parsed = normalizeLanHostStatus({
    running: true,
    joinUrl: "https://192.168.1.10:3443/",
    addresses: ["192.168.1.10", 42],
  });
  assert.deepEqual(parsed, {
    running: true,
    joinUrl: "https://192.168.1.10:3443/",
    addresses: ["192.168.1.10"],
    port: null,
    host: null,
    certFingerprint: null,
    relay: null,
  });

  assert.deepEqual(normalizeLanHostStatus({ running: false }), {
    running: false,
    joinUrl: null,
    addresses: [],
    port: null,
    host: null,
    certFingerprint: null,
    relay: null,
  });
});

test("normalizeLanHostStatus keeps the embedded relay ports Standard Mode needs", () => {
  const parsed = normalizeLanHostStatus({
    running: true,
    joinUrl: "https://192.168.1.10:3443/",
    relay: { controlPort: 9009, dataPorts: [9010, 9011, "nope"] },
  });
  assert.deepEqual(parsed?.relay, { controlPort: 9009, dataPorts: [9010, 9011] });

  assert.equal(
    normalizeLanHostStatus({ running: true, relay: { controlPort: 0 } })?.relay,
    null,
  );
  assert.equal(normalizeLanHostStatus({ running: false, relay: { controlPort: 9009 } })?.relay, null);
});

/** The Android APK hosts from the phone, so the native bridge owns start/stop there. */
function androidBridge(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const bridge = {
    isSupported: () => true,
    start() {
      calls.push("start");
      return JSON.stringify({
        running: true,
        joinUrl: "https://192.168.1.23:3443/",
        addresses: ["192.168.1.23"],
        port: 3443,
        host: "0.0.0.0",
        certFingerprint: "abc123",
        relay: null,
      });
    },
    stop() {
      calls.push("stop");
      return JSON.stringify({ running: false, addresses: [] });
    },
    status() {
      calls.push("status");
      return JSON.stringify({ running: false, addresses: [] });
    },
    ...overrides,
  };
  return { bridge, calls };
}

test("the Android LAN Host control is offered only by the APK native bridge", () => {
  assert.equal(resolveAndroidLanHostControl({}), null);
  assert.equal(resolveAndroidLanHostControl({ CrocLanHost: {} }), null);
  assert.equal(
    resolveAndroidLanHostControl({
      CrocLanHost: { start: () => "", stop: () => "", status: () => "" },
    })?.constructor.name,
    "Object",
  );
  // An older APK without the LAN Host interface must not render a dead toggle.
  const { bridge } = androidBridge({ isSupported: () => false });
  assert.equal(resolveAndroidLanHostControl({ CrocLanHost: bridge }), null);
});

test("the Android LAN Host control normalizes the native status payloads", async () => {
  const { bridge, calls } = androidBridge();
  const control = resolveAndroidLanHostControl({ CrocLanHost: bridge });
  assert.ok(control);

  const started = await control.start();
  assert.deepEqual(started, {
    running: true,
    joinUrl: "https://192.168.1.23:3443/",
    addresses: ["192.168.1.23"],
    port: 3443,
    host: "0.0.0.0",
    certFingerprint: "abc123",
    relay: null,
  });
  assert.equal((await control.stop()).running, false);
  assert.equal((await control.status()).running, false);
  assert.deepEqual(calls, ["start", "stop", "status"]);
});

test("a malformed native LAN Host payload is rejected instead of half-applied", async () => {
  const { bridge } = androidBridge({ start: () => "not json" });
  const control = resolveAndroidLanHostControl({ CrocLanHost: bridge });
  assert.ok(control);
  await assert.rejects(() => control.start(), new RegExp(INVALID_LAN_HOST_STATUS_MESSAGE));
});

test("the Android LAN Host status is readable synchronously for the first render", () => {
  const { bridge } = androidBridge({
    status: () =>
      JSON.stringify({
        running: true,
        joinUrl: "https://192.168.1.23:3443/",
        addresses: ["192.168.1.23"],
        port: 3443,
        host: "0.0.0.0",
        certFingerprint: "abc123",
        relay: null,
        error: "Port 3443 is already in use.",
      }),
  });
  const status = readAndroidLanHostStatus({ CrocLanHost: bridge });
  assert.equal(status?.running, true);
  assert.equal(status?.joinUrl, "https://192.168.1.23:3443/");
  assert.equal(status?.error, "Port 3443 is already in use.");
  assert.equal(readAndroidLanHostStatus({}), null);
});
