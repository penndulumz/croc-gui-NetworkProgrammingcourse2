import test from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCrocFlowServer } from "../server.ts";
import { authorizeLanHostControl, watchParentExit } from "./lan-host.ts";
import type { LanHostStatus } from "../src/lib/lan-host.ts";

const CONTROL_TOKEN = "test-lan-host-control-token";

interface JsonResponse {
  status: number;
  body: LanHostStatus & { error?: string };
}

/** Drives the control route exactly like the desktop shell: loopback HTTP + bearer token. */
async function controlRequest(
  method: "GET" | "POST",
  url: string,
  token?: string,
): Promise<JsonResponse> {
  const response = await fetch(url, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  });
  return {
    status: response.status,
    body: (await response.json()) as LanHostStatus & { error?: string },
  };
}

function getJoinHealth(joinUrl: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = https.request(`${joinUrl}healthz`, { rejectUnauthorized: false }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.once("error", reject);
    req.end();
  });
}

/** Resolves when a TCP server can bind the port, i.e. nothing is listening there any more. */
function assertPortFree(port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(port, "0.0.0.0", () => probe.close(() => resolve()));
  });
}

async function createServer(options: {
  port?: number;
  controlToken?: string;
  certDir: string;
}) {
  const server = await createCrocFlowServer({
    useViteDev: false,
    port: 0,
    host: "127.0.0.1",
    lanHost: {
      enabled: false,
      port: options.port ?? 0,
      certDir: options.certDir,
      relayPorts: [0, 0, 0, 0, 0],
      ...(options.controlToken ? { controlToken: options.controlToken } : {}),
    },
  });
  const { port } = await server.listen(0, "127.0.0.1");
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("LAN Host control stays disabled unless a per-launch token is configured", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-control-"));
  const { server, baseUrl } = await createServer({ certDir });

  try {
    const start = await controlRequest("POST", `${baseUrl}/api/lan-host/start`);
    assert.equal(start.status, 404);
    const stop = await controlRequest("POST", `${baseUrl}/api/lan-host/stop`);
    assert.equal(stop.status, 404);

    // The read-only snapshot is still public.
    const status = await controlRequest("GET", `${baseUrl}/api/lan-host`);
    assert.equal(status.status, 200);
    assert.equal(status.body.running, false);
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("The desktop shell starts and stops the LAN Host with the per-launch token", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-control-"));
  const { server, baseUrl } = await createServer({ certDir, controlToken: CONTROL_TOKEN });

  try {
    const start = await controlRequest("POST", `${baseUrl}/api/lan-host/start`, CONTROL_TOKEN);
    assert.equal(start.status, 200);
    assert.equal(start.body.running, true);
    assert.match(start.body.joinUrl ?? "", /^https:\/\/[^/]+:\d+\/$/);
    assert.ok((start.body.addresses ?? []).length > 0);
    assert.ok(typeof start.body.port === "number" && start.body.port > 0);

    // A joined peer reads the same snapshot the host just reported.
    const status = await controlRequest("GET", `${baseUrl}/api/lan-host`);
    assert.equal(status.body.running, true);
    assert.equal(status.body.joinUrl, start.body.joinUrl);
    assert.equal(await getJoinHealth(start.body.joinUrl!), 200);

    const stop = await controlRequest("POST", `${baseUrl}/api/lan-host/stop`, CONTROL_TOKEN);
    assert.equal(stop.status, 200);
    assert.equal(stop.body.running, false);
    assert.equal(stop.body.joinUrl, null);
    assert.deepEqual(stop.body.addresses, []);

    const stopped = await controlRequest("GET", `${baseUrl}/api/lan-host`);
    assert.equal(stopped.body.running, false);
    assert.equal(stopped.body.joinUrl, null);

    // The join address must stop answering the moment the host is stopped.
    await assert.rejects(getJoinHealth(start.body.joinUrl!));
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("LAN Host control rejects a missing or wrong token", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-control-"));
  const { server, baseUrl } = await createServer({ certDir, controlToken: CONTROL_TOKEN });

  try {
    assert.equal((await controlRequest("POST", `${baseUrl}/api/lan-host/start`)).status, 401);
    assert.equal(
      (await controlRequest("POST", `${baseUrl}/api/lan-host/start`, "not-the-token")).status,
      401,
    );

    // Nothing was started by the rejected requests.
    const status = await controlRequest("GET", `${baseUrl}/api/lan-host`);
    assert.equal(status.body.running, false);
    assert.equal(status.body.joinUrl, null);

    // A rejected stop must not be able to take down a running host either.
    const start = await controlRequest("POST", `${baseUrl}/api/lan-host/start`, CONTROL_TOKEN);
    assert.equal(start.body.running, true);
    assert.equal((await controlRequest("POST", `${baseUrl}/api/lan-host/stop`)).status, 401);
    const stillRunning = await controlRequest("GET", `${baseUrl}/api/lan-host`);
    assert.equal(stillRunning.body.running, true);
  } finally {
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("Only this machine may control the LAN Host, even with the right token", () => {
  const token = CONTROL_TOKEN;
  const fromThisMachine = [
    "127.0.0.1",
    "127.5.5.5",
    "::1",
    "::ffff:127.0.0.1",
  ];
  for (const remoteAddress of fromThisMachine) {
    assert.deepEqual(
      authorizeLanHostControl({
        remoteAddress,
        authorization: `Bearer ${token}`,
        expectedToken: token,
      }),
      { ok: true },
      `${remoteAddress} is loopback and must be allowed`,
    );
  }

  const otherLanDevices = ["192.168.1.50", "10.0.0.7", "::ffff:192.168.1.50", "8.8.8.8"];
  for (const remoteAddress of otherLanDevices) {
    const result = authorizeLanHostControl({
      remoteAddress,
      authorization: `Bearer ${token}`,
      expectedToken: token,
    });
    assert.equal(result.ok, false, `${remoteAddress} must not control the host`);
    assert.equal(result.ok === false && result.status, 403);
  }

  const wrongToken = authorizeLanHostControl({
    remoteAddress: "127.0.0.1",
    authorization: "Bearer wrong",
    expectedToken: token,
  });
  assert.equal(wrongToken.ok === false && wrongToken.status, 401);

  const noTokenConfigured = authorizeLanHostControl({
    remoteAddress: "127.0.0.1",
    authorization: `Bearer ${token}`,
    expectedToken: null,
  });
  assert.equal(noTokenConfigured.ok === false && noTokenConfigured.status, 404);
});

test("A port conflict is reported clearly instead of failing silently", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-control-"));
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, "0.0.0.0", () => resolve()));
  const address = blocker.address();
  const busyPort = typeof address === "object" && address ? address.port : 0;

  const { server, baseUrl } = await createServer({
    certDir,
    controlToken: CONTROL_TOKEN,
    port: busyPort,
  });

  try {
    const start = await controlRequest("POST", `${baseUrl}/api/lan-host/start`, CONTROL_TOKEN);
    assert.equal(start.status, 409);
    assert.equal(start.body.running, false);
    assert.match(start.body.error ?? "", /already in use/i);
    assert.ok(
      (start.body.error ?? "").includes(String(busyPort)),
      "the error must name the port that is taken",
    );

    // The failure is visible to the UI through the public status route too.
    const status = await controlRequest("GET", `${baseUrl}/api/lan-host`);
    assert.equal(status.body.running, false);
    assert.match(status.body.error ?? "", /already in use/i);

    // Once the port is free the same control route succeeds.
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    const retry = await controlRequest("POST", `${baseUrl}/api/lan-host/start`, CONTROL_TOKEN);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.running, true);
    assert.equal(retry.body.port, busyPort);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
    await server.close();
    await rm(certDir, { recursive: true, force: true });
  }
});

test("The embedded server notices when the desktop shell it belongs to is gone", async () => {
  let shellAlive = true;
  let shutdowns = 0;
  const stopWatching = watchParentExit({
    pid: 4242,
    intervalMs: 5,
    isAlive: () => shellAlive,
    onExit: () => {
      shutdowns += 1;
    },
  });

  try {
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(shutdowns, 0, "a running shell must not trigger a shutdown");

    shellAlive = false;
    const firedAt = Date.now();
    while (shutdowns === 0 && Date.now() - firedAt < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(shutdowns, 1, "a crashed shell must take the LAN Host listener down");

    // The watchdog reports once and then stops polling.
    shellAlive = true;
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(shutdowns, 1);
  } finally {
    stopWatching();
  }
});

test("Stopping the host, and closing the server, leave no listening socket behind", async () => {
  const certDir = await mkdtemp(path.join(os.tmpdir(), "crocflow-lan-control-"));
  const { server, baseUrl } = await createServer({ certDir, controlToken: CONTROL_TOKEN });

  try {
    const first = await controlRequest("POST", `${baseUrl}/api/lan-host/start`, CONTROL_TOKEN);
    const firstPort = first.body.port!;
    assert.equal(first.body.running, true);

    await controlRequest("POST", `${baseUrl}/api/lan-host/stop`, CONTROL_TOKEN);
    await assertPortFree(firstPort);

    const second = await controlRequest("POST", `${baseUrl}/api/lan-host/start`, CONTROL_TOKEN);
    const secondPort = second.body.port!;
    assert.equal(second.body.running, true);

    await server.close();
    await assertPortFree(secondPort);
  } finally {
    await rm(certDir, { recursive: true, force: true });
  }
});
