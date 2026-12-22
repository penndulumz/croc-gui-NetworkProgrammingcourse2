import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * Android LAN Host: the phone hosts from a plain-JDK server core
 * (`native/android/CrocLanHostServer.java`) because Android has no Node
 * runtime. This test is the seam for that core: it compiles the Java sources
 * with the installed JDK and runs the JVM harness, which exercises the real
 * HTTPS listener, the WebSocket upgrade, room pairing and socket cleanup.
 *
 * It skips (instead of failing) on machines without a JDK, so the JS suite
 * stays runnable everywhere.
 */
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const javaDir = path.join(root, "native", "android");
const serverSource = path.join(javaDir, "CrocLanHostServer.java");
const harnessSource = path.join(javaDir, "test", "CrocLanHostServerTest.java");
const bridgeSource = path.join(javaDir, "CrocLanHostBridge.java");
const prepareScript = path.join(root, "scripts", "prepare-android-native.mjs");

function hasJdk(): boolean {
  const javac = spawnSync("javac", ["-version"], { encoding: "utf8" });
  const java = spawnSync("java", ["-version"], { encoding: "utf8" });
  return javac.status === 0 && java.status === 0;
}

test("the Android LAN Host server core passes its JVM harness", { timeout: 180_000 }, (t) => {
  if (!hasJdk()) {
    t.skip("javac/java are not available on this machine");
    return;
  }

  const classes = mkdtempSync(path.join(tmpdir(), "crocflow-lan-host-"));
  try {
    const compile = spawnSync("javac", ["-d", classes, serverSource, harnessSource], {
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(
      compile.status,
      0,
      `javac failed:\n${compile.stdout ?? ""}\n${compile.stderr ?? ""}`,
    );

    const run = spawnSync("java", ["-cp", classes, "app.crocflow.mobile.CrocLanHostServerTest"], {
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(run.status, 0, `JVM harness failed:\n${run.stdout ?? ""}\n${run.stderr ?? ""}`);

    for (const scenario of [
      "https-status",
      "websocket-upgrade",
      "peer-pairing",
      "ping-pong",
      "cert-reuse",
      "socket-cleanup",
    ]) {
      assert.match(run.stdout, new RegExp(`^PASS ${scenario}$`, "m"), run.stdout);
    }
  } finally {
    rmSync(classes, { recursive: true, force: true });
  }
});

test("the Android LAN Host bridge exposes the interface the app calls", () => {
  const bridge = readFileSync(bridgeSource, "utf8");

  for (const method of ["start", "stop", "status", "isSupported"]) {
    assert.match(
      bridge,
      new RegExp(`@JavascriptInterface\\s+public\\s+[\\w\\s<>\\[\\]]*\\b${method}\\s*\\(`),
      `CrocLanHostBridge must expose ${method}() to JavaScript`,
    );
  }
  // The APK registers it under the name the TypeScript wrapper reads.
  const prepare = readFileSync(prepareScript, "utf8");
  assert.match(prepare, /CrocLanHostBridge\.java/);
  assert.match(prepare, /"CrocLanHost"/);
});

test("the Android LAN Host server core stays plain JDK (no Android-only imports)", () => {
  const server = readFileSync(serverSource, "utf8");
  // `com.sun.net.httpserver` cannot stream a WebSocket: the JDK forces
  // contentLen = -1 on a 101 response and closes the exchange. The core is a
  // hand-written HTTP/1.1 + WebSocket implementation over an SSLServerSocket.
  assert.doesNotMatch(server, /^import\s+android\./m);
  assert.doesNotMatch(server, /^import\s+org\.json\./m);
  assert.match(server, /^import\s+javax\.net\.ssl\./m);
  // Status JSON must keep the desktop LAN Host contract.
  for (const field of ["running", "joinUrl", "addresses", "port", "host", "certFingerprint", "relay"]) {
    assert.ok(
      server.includes(`\\"${field}\\"`),
      `status JSON must carry ${field}`,
    );
  }
});
