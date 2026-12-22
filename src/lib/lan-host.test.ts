import test from "node:test";
import assert from "node:assert/strict";
import {
  lanHostJoinOrigin,
  lanHostQrPayload,
  normalizeLanHostStatus,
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
  });

  assert.deepEqual(normalizeLanHostStatus({ running: false }), {
    running: false,
    joinUrl: null,
    addresses: [],
    port: null,
    host: null,
    certFingerprint: null,
  });
});
