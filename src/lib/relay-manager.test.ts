import test from "node:test";
import assert from "node:assert/strict";
import {
  CUSTOM_RELAYS_KEY,
  customRelayAddress,
  customRelayNotAllowedMessage,
  deleteCustomRelay,
  findFastestRelay,
  loadCustomRelays,
  loadRelayProfile,
  pingRelayNode,
  relayHintFromSelection,
  relayHintRejectionMessage,
  resolveCustomRelayIndex,
  saveCustomRelays,
  saveRelayProfile,
  getRelayProfileEndpoints,
  isLocalLabProfile,
  rankRelaysByLatency,
  resolveRelaySelection,
  resolveStreamPairRtts,
  upsertCustomRelay,
  RELAY_PROFILE_KEY,
  type CustomRelayConfig,
  type RelayNodeEntry,
  type StorageLike,
} from "./relay-manager.ts";
import { relayIndex } from "../protocol/croc/codephrase.ts";
import { configureNativeRelayAllowlist } from "../protocol/croc/native-tcp.ts";

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (key: string) => (key in data ? data[key] : null),
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  };
}

test("loadRelayProfile returns 'public' by default when storage is empty", () => {
  const storage = createMemoryStorage();
  const profile = loadRelayProfile(storage);
  assert.equal(profile, "public");
});

test("loadRelayProfile returns 'public' when storage contains unexpected value", () => {
  const storage = createMemoryStorage({ [RELAY_PROFILE_KEY]: "invalid-profile" });
  const profile = loadRelayProfile(storage);
  assert.equal(profile, "public");
});

test("saveRelayProfile persists 'local-dual' and loadRelayProfile retrieves it", () => {
  const storage = createMemoryStorage();
  saveRelayProfile("local-dual", storage);
  assert.equal(storage.data[RELAY_PROFILE_KEY], "local-dual");
  assert.equal(loadRelayProfile(storage), "local-dual");
});

test("saveRelayProfile persists 'local-lab' and loadRelayProfile retrieves it", () => {
  const storage = createMemoryStorage();
  saveRelayProfile("local-lab", storage);
  assert.equal(storage.data[RELAY_PROFILE_KEY], "local-lab");
  assert.equal(loadRelayProfile(storage), "local-lab");
});

test("isLocalLabProfile recognizes both 'local-lab' and 'local-dual'", () => {
  assert.equal(isLocalLabProfile("local-lab"), true);
  assert.equal(isLocalLabProfile("local-dual"), true);
  assert.equal(isLocalLabProfile("public"), false);
  assert.equal(isLocalLabProfile(undefined), false);
  assert.equal(isLocalLabProfile(null), false);
});

test("saveRelayProfile persists 'lan-host' and loadRelayProfile retrieves it", () => {
  const storage = createMemoryStorage();
  saveRelayProfile("lan-host", storage);
  assert.equal(storage.data[RELAY_PROFILE_KEY], "lan-host");
  assert.equal(loadRelayProfile(storage), "lan-host");
});

test("isLocalLabProfile treats the 'lan-host' profile as a local (offline) profile", () => {
  assert.equal(isLocalLabProfile("lan-host"), true);
});

test("getRelayProfileEndpoints labels the 'lan-host' profile and keeps it on the local dual relay", () => {
  const endpoints = getRelayProfileEndpoints("lan-host", "https:", "192.168.1.10:3443");
  assert.equal(endpoints.profile, "lan-host");
  assert.equal(endpoints.isLocalLab, true);
  assert.equal(endpoints.label, "LAN Host");
  assert.equal(endpoints.badgeText, "LAN Host (Offline LAN)");
  assert.equal(endpoints.standardBridgeURL, "wss://192.168.1.10:3443/ws");
  assert.equal(endpoints.enhancedDualURL, "wss://192.168.1.10:3443/ws-dual");
});

test("saveRelayProfile and loadRelayProfile handle null storage gracefully", () => {
  assert.doesNotThrow(() => saveRelayProfile("public", null));
  assert.equal(loadRelayProfile(null), "public");
});

test("getRelayProfileEndpoints derives correct endpoints for 'public' profile", () => {
  const endpoints = getRelayProfileEndpoints("public", "http:", "localhost:3000");
  assert.equal(endpoints.profile, "public");
  assert.equal(endpoints.isLocalLab, false);
  assert.equal(endpoints.label, "Public Relays");
  assert.equal(endpoints.badgeText, "Public Croc Relays");
  assert.equal(endpoints.standardBridgeURL, "ws://localhost:3000/ws");
  assert.equal(endpoints.enhancedDualURL, "ws://localhost:3000/ws-dual");
});

test("getRelayProfileEndpoints derives correct endpoints for 'local-dual' profile", () => {
  const endpoints = getRelayProfileEndpoints("local-dual", "https:", "crocflow.campus.edu");
  assert.equal(endpoints.profile, "local-dual");
  assert.equal(endpoints.isLocalLab, true);
  assert.equal(endpoints.label, "Local Lab");
  assert.equal(endpoints.badgeText, "Local Dual-Relay Lab (Offline/LAN)");
  assert.equal(endpoints.standardBridgeURL, "wss://crocflow.campus.edu/ws");
  assert.equal(endpoints.enhancedDualURL, "wss://crocflow.campus.edu/ws-dual");
});

test("getRelayProfileEndpoints derives correct endpoints for 'local-lab' profile", () => {
  const endpoints = getRelayProfileEndpoints("local-lab", "https:", "crocflow.campus.edu");
  assert.equal(endpoints.profile, "local-lab");
  assert.equal(endpoints.isLocalLab, true);
  assert.equal(endpoints.label, "Local Lab");
  assert.equal(endpoints.badgeText, "Local Dual-Relay Lab (Offline/LAN)");
  assert.equal(endpoints.standardBridgeURL, "wss://crocflow.campus.edu/ws");
  assert.equal(endpoints.enhancedDualURL, "wss://crocflow.campus.edu/ws-dual");
});

test("getRelayProfileEndpoints handles trailing slashes in host", () => {
  const endpoints = getRelayProfileEndpoints("local-dual", "http:", "192.168.1.50:3000///");
  assert.equal(endpoints.standardBridgeURL, "ws://192.168.1.50:3000/ws");
  assert.equal(endpoints.enhancedDualURL, "ws://192.168.1.50:3000/ws-dual");
});

test("rankRelaysByLatency sorts online nodes by RTT and offline nodes at the end", () => {
  const nodes: RelayNodeEntry[] = [
    {
      id: "node-1",
      name: "Public Relay 1",
      host: "1.getcroc.com",
      port: "9009",
      address: "1.getcroc.com:9009",
      kind: "public",
      rttMs: 120,
      status: "online",
    },
    {
      id: "node-2",
      name: "Public Relay 2",
      host: "2.getcroc.com",
      port: "9009",
      address: "2.getcroc.com:9009",
      kind: "public",
      rttMs: 25,
      status: "online",
    },
    {
      id: "node-3",
      name: "Public Relay 3",
      host: "3.getcroc.com",
      port: "9009",
      address: "3.getcroc.com:9009",
      kind: "public",
      rttMs: null,
      status: "offline",
    },
    {
      id: "node-alpha",
      name: "Local Relay Alpha",
      host: "localhost",
      port: "3000",
      address: "localhost:3000",
      kind: "local-alpha",
      rttMs: 2,
      status: "online",
    },
  ];

  const ranked = rankRelaysByLatency(nodes);
  assert.equal(ranked[0].id, "node-alpha"); // 2ms
  assert.equal(ranked[1].id, "node-2");     // 25ms
  assert.equal(ranked[2].id, "node-1");     // 120ms
  assert.equal(ranked[3].id, "node-3");     // offline
});

test("findFastestRelay identifies lowest latency relay by address, host, or index", () => {
  const addresses = [
    "1.getcroc.com:9009",
    "2.getcroc.com:9009",
    "3.getcroc.com:9009",
    "4.getcroc.com:9009",
  ];

  // Address keyed
  const latenciesAddr: Record<string, number | null> = {
    "1.getcroc.com:9009": 140,
    "2.getcroc.com:9009": 25,
    "3.getcroc.com:9009": 85,
    "4.getcroc.com:9009": null,
  };
  const fastest1 = findFastestRelay(latenciesAddr, addresses);
  assert.notEqual(fastest1, null);
  assert.equal(fastest1?.index, 1);
  assert.equal(fastest1?.host, "2.getcroc.com");
  assert.equal(fastest1?.rttMs, 25);

  // Host keyed
  const latenciesHost: Record<string, number | null> = {
    "1.getcroc.com": 15,
    "2.getcroc.com": 45,
  };
  const fastest2 = findFastestRelay(latenciesHost, addresses);
  assert.notEqual(fastest2, null);
  assert.equal(fastest2?.index, 0);
  assert.equal(fastest2?.host, "1.getcroc.com");
  assert.equal(fastest2?.rttMs, 15);

  // Index keyed
  const latenciesIdx: Record<string, number | null> = {
    "2": 10,
    "3": 50,
  };
  const fastest3 = findFastestRelay(latenciesIdx, addresses);
  assert.notEqual(fastest3, null);
  assert.equal(fastest3?.index, 2);
  assert.equal(fastest3?.host, "3.getcroc.com");
  assert.equal(fastest3?.rttMs, 10);

  // Returns null when no valid latencies or empty addresses
  assert.equal(findFastestRelay({}, addresses), null);
  assert.equal(findFastestRelay({ "1.getcroc.com": null }, addresses), null);
  assert.equal(findFastestRelay(latenciesAddr, []), null);
});

test("resolveRelaySelection without a hint keeps the public pool untouched", () => {
  const relayAddresses = ["1.getcroc.com:9009", "2.getcroc.com:9009", "3.getcroc.com:9009"];
  const selection = resolveRelaySelection({
    relayHint: null,
    relayAddresses,
    relayPassword: "pass123",
  });
  assert.deepEqual(selection.relayAddresses, relayAddresses);
  assert.equal(selection.relayPassword, "pass123");
  assert.equal(selection.relayHintApplied, false);
});

test("resolveRelaySelection with a hint targets only the hinted relay and password", () => {
  const selection = resolveRelaySelection({
    relayHint: { host: "relay.campus.edu", port: "9010", password: "lab-secret" },
    relayAddresses: ["1.getcroc.com:9009", "2.getcroc.com:9009"],
    relayPassword: "pass123",
  });
  assert.deepEqual(selection.relayAddresses, ["relay.campus.edu:9010"]);
  assert.equal(selection.relayPassword, "lab-secret");
  assert.equal(selection.relayHintApplied, true);
});

test("a hinted relay without a password falls back to the local relay password", () => {
  const selection = resolveRelaySelection({
    relayHint: { host: "relay.campus.edu", port: "9009", password: "  " },
    relayAddresses: ["1.getcroc.com:9009"],
    relayPassword: "pass123",
  });
  assert.equal(selection.relayPassword, "pass123");
});

test("both peers derive the same relay index for the hinted relay", async () => {
  const codephrase = "4281-apple-orange";
  const hint = { host: "relay.campus.edu", port: "9010", password: "lab-secret" };
  const sender = resolveRelaySelection({
    relayHint: hint,
    relayAddresses: ["1.getcroc.com:9009", "2.getcroc.com:9009", "3.getcroc.com:9009"],
    relayPassword: "pass123",
  });
  const receiver = resolveRelaySelection({
    relayHint: hint,
    relayAddresses: ["4.getcroc.com:9009"],
    relayPassword: "pass123",
  });

  assert.deepEqual(sender.relayAddresses, receiver.relayAddresses);
  assert.equal(
    await relayIndex(codephrase, sender.relayAddresses.length),
    await relayIndex(codephrase, receiver.relayAddresses.length),
  );
});

test("without a hint the codephrase still selects from the whole public pool", async () => {
  const codephrase = "4281-apple-orange";
  const relayAddresses = ["1.getcroc.com:9009", "2.getcroc.com:9009", "3.getcroc.com:9009"];
  const selection = resolveRelaySelection({ relayHint: null, relayAddresses, relayPassword: "pass123" });
  assert.equal(
    await relayIndex(codephrase, selection.relayAddresses.length),
    await relayIndex(codephrase, relayAddresses.length),
  );
});

test("saved custom relays survive a storage round trip under the custom relay key", () => {
  const storage = createMemoryStorage();
  const relays: CustomRelayConfig[] = [
    { id: "c1", name: "Campus Relay", host: "relay.campus.edu", port: "9010", password: "lab-secret" },
    { id: "c2", name: "LAN Relay", host: "192.168.1.50", port: "9009", password: "" },
  ];
  saveCustomRelays(relays, storage);
  assert.ok(storage.data[CUSTOM_RELAYS_KEY]);
  assert.deepEqual(loadCustomRelays(storage), relays);
});

test("loadCustomRelays tolerates corrupt storage and drops malformed entries", () => {
  assert.deepEqual(loadCustomRelays(createMemoryStorage({ [CUSTOM_RELAYS_KEY]: "{not-json" })), []);
  const storage = createMemoryStorage({
    [CUSTOM_RELAYS_KEY]: JSON.stringify([
      { id: "ok", name: "Good", host: "relay.campus.edu", port: "9009", password: "p" },
      { id: "bad-port", name: "Bad", host: "relay.campus.edu", port: "abc", password: "p" },
      { name: "Missing id", host: "relay.campus.edu", port: "9009", password: "p" },
      null,
    ]),
  });
  const loaded = loadCustomRelays(storage);
  assert.deepEqual(loaded, [
    { id: "ok", name: "Good", host: "relay.campus.edu", port: "9009", password: "p" },
  ]);
});

test("upsertCustomRelay adds a new relay and edits an existing one in place", () => {
  const created = upsertCustomRelay([], {
    name: "  Lab Relay ",
    host: " relay.campus.edu ",
    port: " 9010 ",
    password: " secret ",
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].name, "Lab Relay");
  assert.equal(created[0].host, "relay.campus.edu");
  assert.equal(created[0].port, "9010");
  assert.equal(created[0].password, "secret");
  assert.ok(created[0].id.length > 0);

  const edited = upsertCustomRelay(created, {
    id: created[0].id,
    name: "Renamed Relay",
    host: "192.168.1.50",
    port: "9009",
    password: "",
  });
  assert.equal(edited.length, 1);
  assert.equal(edited[0].id, created[0].id);
  assert.equal(edited[0].name, "Renamed Relay");
  assert.equal(edited[0].host, "192.168.1.50");
  assert.equal(edited[0].password, "");
});

test("upsertCustomRelay rejects invalid hosts and ports", () => {
  const invalidInputs = [
    { name: "Scheme", host: "http://relay.campus.edu", port: "9009", password: "" },
    { name: "Path", host: "relay.campus.edu/x", port: "9009", password: "" },
    { name: "Bad port", host: "relay.campus.edu", port: "abc", password: "" },
    { name: "Out of range", host: "relay.campus.edu", port: "70000", password: "" },
    { name: "Empty host", host: "   ", port: "9009", password: "" },
  ];
  for (const input of invalidInputs) {
    assert.deepEqual(upsertCustomRelay([], input), [], input.name);
  }
});

test("deleteCustomRelay removes only the matching relay", () => {
  const relays: CustomRelayConfig[] = [
    { id: "a", name: "A", host: "a.example.org", port: "9009", password: "" },
    { id: "b", name: "B", host: "b.example.org", port: "9009", password: "" },
  ];
  assert.deepEqual(
    deleteCustomRelay(relays, "a").map((r) => r.id),
    ["b"],
  );
  assert.deepEqual(
    deleteCustomRelay(relays, "missing").map((r) => r.id),
    ["a", "b"],
  );
});

test("resolveCustomRelayIndex maps an allowlisted custom relay to its server index", () => {
  const relayAddresses = ["1.getcroc.com:9009", "relay.campus.edu:9010"];
  const resolved = resolveCustomRelayIndex({
    relay: { host: "relay.campus.edu", port: "9010" },
    relayAddresses,
  });
  assert.deepEqual(resolved, { ok: true, index: 1, address: "relay.campus.edu:9010" });

  const caseInsensitive = resolveCustomRelayIndex({
    relay: { host: "RELAY.Campus.EDU", port: "9010" },
    relayAddresses,
  });
  assert.deepEqual(caseInsensitive, { ok: true, index: 1, address: "relay.campus.edu:9010" });
});

test("resolveCustomRelayIndex reports a relay the Bridge Server does not allow", () => {
  const resolved = resolveCustomRelayIndex({
    relay: { host: "192.168.1.50", port: "9009" },
    relayAddresses: ["1.getcroc.com:9009", "2.getcroc.com:9009"],
  });
  assert.deepEqual(resolved, { ok: false, reason: "not-allowlisted" });

  const message = customRelayNotAllowedMessage("en", "192.168.1.50:9009");
  assert.match(message, /CROC_PRIVATE_RELAY_HOSTS/);
  assert.match(message, /CROC_RELAY_HOSTS/);
  assert.match(customRelayNotAllowedMessage("vi", "192.168.1.50:9009"), /192\.168\.1\.50:9009/);
});

test("resolveCustomRelayIndex rejects a host match on a port that was never configured", () => {
  const relayAddresses = ["1.getcroc.com:9009", "relay.campus.edu:9010"];
  const resolved = resolveCustomRelayIndex({
    relay: { host: "relay.campus.edu", port: "9011" },
    relayAddresses,
  });
  assert.deepEqual(resolved, {
    ok: false,
    reason: "port-mismatch",
    configuredPorts: ["9010"],
  });

  const message = relayHintRejectionMessage("en", "relay.campus.edu:9011", {
    reason: "port-mismatch",
    configuredPorts: ["9010"],
  });
  assert.match(message, /9010/);
  assert.match(message, /port/i);
});

test("a custom relay selected for a session resolves to its server allowlist index", () => {
  const selection = resolveRelaySelection({
    relayHint: { host: "relay.campus.edu", port: "9010", password: "lab-secret" },
    relayAddresses: ["1.getcroc.com:9009", "relay.campus.edu:9010"],
    relayPassword: "pass123",
  });
  assert.deepEqual(selection.relayAddresses, ["relay.campus.edu:9010"]);
  assert.equal(selection.relayHintApplied, true);
  assert.equal(selection.relayHintAllowed, true);
  assert.equal(selection.relayHintIndex, 1);
  assert.deepEqual(selection.relayIndexes, [1]);
  assert.equal(selection.relayPassword, "lab-secret");
});

test("a custom relay outside the server allowlist is flagged instead of silently dialling a public relay", () => {
  const selection = resolveRelaySelection({
    relayHint: { host: "192.168.1.50", port: "9009", password: "" },
    relayAddresses: ["1.getcroc.com:9009", "2.getcroc.com:9009"],
    relayPassword: "pass123",
  });
  assert.equal(selection.relayHintApplied, true);
  assert.equal(selection.relayHintAllowed, false);
  assert.equal(selection.relayHintIndex, null);
  assert.deepEqual(selection.relayIndexes, []);
  assert.equal(selection.relayPassword, "pass123");
});

test("the native direct-TCP transport may dial a custom relay saved on the device", () => {
  configureNativeRelayAllowlist([{ host: "192.168.1.50", port: "9009" }]);
  const selection = resolveRelaySelection({
    relayHint: { host: "192.168.1.50", port: "9009", password: "lan-pass" },
    relayAddresses: ["1.getcroc.com:9009"],
    relayPassword: "pass123",
    directTcp: true,
  });
  assert.equal(selection.relayHintAllowed, true);
  assert.deepEqual(selection.relayIndexes, []);
  assert.deepEqual(selection.relayAddresses, ["192.168.1.50:9009"]);
  assert.equal(selection.relayPassword, "lan-pass");
});

test("the native direct-TCP transport rejects a hinted relay this device has not saved", () => {
  configureNativeRelayAllowlist([]);
  const selection = resolveRelaySelection({
    relayHint: { host: "192.168.1.50", port: "9009", password: "lan-pass" },
    relayAddresses: ["1.getcroc.com:9009"],
    relayPassword: "pass123",
    directTcp: true,
  });
  assert.equal(selection.relayHintApplied, true);
  assert.equal(selection.relayHintAllowed, false);
  assert.deepEqual(selection.relayHintRejection, { reason: "not-saved" });

  const message = relayHintRejectionMessage("en", "192.168.1.50:9009", {
    reason: "not-saved",
  });
  assert.match(message, /save/i);
  assert.match(message, /192\.168\.1\.50:9009/);
});


test("a custom relay probe asks the server for its allowlisted index, never the raw host", async () => {
  const requested: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    requested.push(String(input));
    return new Response(JSON.stringify({ ok: true, rttMs: 12.5 }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    const node: RelayNodeEntry = {
      id: "custom-c1",
      name: "Campus Relay",
      host: "relay.campus.edu",
      port: "9010",
      address: "relay.campus.edu:9010",
      kind: "custom",
      rttMs: null,
      status: "idle",
    };
    const result = await pingRelayNode(node, {
      relayAddresses: ["1.getcroc.com:9009", "relay.campus.edu:9010"],
    });
    assert.deepEqual(result, { ok: true, rttMs: 12.5, error: undefined });
    assert.equal(requested.length, 1);
    assert.match(requested[0], /target=public/);
    assert.match(requested[0], /index=1/);
    assert.match(requested[0], /port=9010/);
    assert.doesNotMatch(requested[0], /relay\.campus\.edu/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a custom relay probe explains the server opt-in when the relay is not allowlisted", async () => {
  let fetchCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  try {
    const result = await pingRelayNode(
      {
        id: "custom-c2",
        name: "LAN Relay",
        host: "192.168.1.50",
        port: "9009",
        address: "192.168.1.50:9009",
        kind: "custom",
        rttMs: null,
        status: "idle",
      },
      { relayAddresses: ["1.getcroc.com:9009"], locale: "en" },
    );
    assert.equal(result.ok, false);
    assert.equal(result.rttMs, null);
    assert.match(result.error ?? "", /CROC_PRIVATE_RELAY_HOSTS/);
    assert.equal(fetchCalls, 0, "the server must never receive an arbitrary client-supplied host");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("the session relay hint takes its password from the selected custom relay", () => {
  const customRelays: CustomRelayConfig[] = [
    { id: "c1", name: "Campus Relay", host: "relay.campus.edu", port: "9010", password: "lab-secret" },
  ];
  assert.deepEqual(
    relayHintFromSelection({
      address: "relay.campus.edu:9010",
      customRelays,
      relayPassword: "pass123",
    }),
    { host: "relay.campus.edu", port: "9010", password: "lab-secret" },
  );
  assert.deepEqual(
    relayHintFromSelection({
      address: "2.getcroc.com:9009",
      customRelays,
      relayPassword: "pass123",
    }),
    { host: "2.getcroc.com", port: "9009", password: "pass123" },
  );
  assert.equal(
    relayHintFromSelection({ address: "", customRelays, relayPassword: "pass123" }),
    null,
  );
});

test("customRelayAddress joins host and port without duplicating the port", () => {
  assert.equal(customRelayAddress({ host: "relay.campus.edu", port: "9010" }), "relay.campus.edu:9010");
});

test("resolveStreamPairRtts returns real measured latencies without fabricated offsets", () => {
  const addresses = [
    "1.getcroc.com:9009",
    "2.getcroc.com:9009",
    "3.getcroc.com:9009",
    "4.getcroc.com:9009",
  ];
  const publicRtts = resolveStreamPairRtts({
    relayProfile: "public",
    latencies: { "1.getcroc.com:9009": 42, "3.getcroc.com:9009": 95 },
    relayAddresses: addresses,
    alphaIndex: 0,
    betaIndex: 2,
  });
  assert.deepEqual(publicRtts, { alphaRttMs: 42, betaRttMs: 95 });

  const missingBeta = resolveStreamPairRtts({
    relayProfile: "public",
    latencies: { "1.getcroc.com": 33 },
    relayAddresses: addresses,
    alphaIndex: 0,
    betaIndex: 1,
  });
  assert.deepEqual(missingBeta, { alphaRttMs: 33, betaRttMs: null });

  const localRtts = resolveStreamPairRtts({
    relayProfile: "local-lab",
    latencies: { "local-alpha": 1.2, "local-beta": 1.5 },
  });
  assert.deepEqual(localRtts, { alphaRttMs: 1.2, betaRttMs: 1.5 });

  const localUnmeasured = resolveStreamPairRtts({
    relayProfile: "local-lab",
    latencies: {},
  });
  assert.deepEqual(localUnmeasured, { alphaRttMs: null, betaRttMs: null });
});
