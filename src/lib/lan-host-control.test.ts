import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveDesktopLanHostControl,
  type DesktopLanHostBridge,
} from "./lan-host.ts";

function fakeDesktop(lanHost?: Partial<DesktopLanHostBridge>) {
  return { crocflowDesktop: { platform: "win32", isDesktopApp: true, lanHost } };
}

const runningStatus = {
  running: true,
  joinUrl: "https://192.168.1.10:3443/",
  addresses: ["192.168.1.10"],
  port: 3443,
  host: "0.0.0.0",
  certFingerprint: "AA:BB",
  relay: null,
};

test("The LAN Host control only appears when the desktop shell exposes it", () => {
  assert.equal(resolveDesktopLanHostControl({}), null);
  assert.equal(resolveDesktopLanHostControl(null), null);
  assert.equal(resolveDesktopLanHostControl("window"), null);

  // A browser page (or a joined LAN peer) has the desktop flag but no control surface.
  assert.equal(resolveDesktopLanHostControl(fakeDesktop()), null);
  assert.equal(
    resolveDesktopLanHostControl(fakeDesktop({ start: async () => runningStatus })),
    null,
    "a partial bridge must not be usable",
  );
});

test("Desktop LAN Host control normalizes the snapshot the main process returns", async () => {
  const calls: string[] = [];
  const control = resolveDesktopLanHostControl(
    fakeDesktop({
      start: async () => {
        calls.push("start");
        return runningStatus;
      },
      stop: async () => {
        calls.push("stop");
        return { running: false, joinUrl: null, addresses: [], port: null, host: null, certFingerprint: null };
      },
      status: async () => {
        calls.push("status");
        return runningStatus;
      },
    }),
  );
  assert.ok(control);

  // The renderer-facing surface is exactly start/stop/status: the per-launch
  // control token lives in the main process and is never exposed here.
  assert.deepEqual(Object.keys(control).sort(), ["start", "status", "stop"]);

  assert.deepEqual(await control.start(), runningStatus);
  assert.equal((await control.stop()).running, false);
  assert.equal((await control.status()).joinUrl, runningStatus.joinUrl);
  assert.deepEqual(calls, ["start", "stop", "status"]);
});

test("Desktop LAN Host control turns an unusable payload into a readable error", async () => {
  const control = resolveDesktopLanHostControl(
    fakeDesktop({
      start: async () => ({}),
      stop: async () => ({ running: "maybe" }),
      status: async () => undefined,
    }),
  );
  assert.ok(control);

  await assert.rejects(control.start(), /invalid LAN Host status/i);
  await assert.rejects(control.stop(), /invalid LAN Host status/i);
  await assert.rejects(control.status(), /invalid LAN Host status/i);
});
