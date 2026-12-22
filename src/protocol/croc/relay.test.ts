import assert from "node:assert/strict";
import test from "node:test";
import { relayIndex } from "./codephrase";
import { standardRelayTarget } from "./relay";
import {
  DEFAULT_PUBLIC_RELAY_ADDRESSES,
  type BridgePublicConfig,
} from "../../lib/bridge-client";
import { resolveRelaySelection } from "../../lib/relay-manager";
import type { TransferSettings } from "./types";

function settings(config: BridgePublicConfig & { relayIndexes?: number[] }): TransferSettings {
  return {
    bridgeURL: "ws://localhost/ws",
    relayAddresses: config.relayAddresses,
    relayPassword: config.relayPassword,
    storeAPI: "",
    relayIndexes: config.relayIndexes,
  };
}

const publicPool: BridgePublicConfig = {
  relayAddresses: DEFAULT_PUBLIC_RELAY_ADDRESSES,
  relayPassword: "pass123",
};

test("Standard Mode sender and receiver rendezvous on the same Relay Node for any codephrase", async () => {
  // These codephrases spread across every public relay under the old hash-based
  // rendezvous, which is exactly how sender and receiver used to miss each other.
  const codephrases = [
    "acid-acorn-acre",
    "4281-mango-solar-river",
    "7-bravo-koala",
    "zebra-zenith-zephyr",
  ];
  const hashedSlots = new Set(
    await Promise.all(
      codephrases.map((codephrase) =>
        relayIndex(codephrase, publicPool.relayAddresses.length),
      ),
    ),
  );
  assert.ok(
    hashedSlots.size > 1,
    "fixture codephrases must hash to different relays to prove the regression",
  );

  for (const _codephrase of codephrases) {
    const sender = standardRelayTarget(settings(publicPool));
    const receiver = standardRelayTarget(settings(publicPool));
    assert.equal(sender.address, receiver.address);
    assert.equal(sender.port, receiver.port);
    assert.equal(sender.address, publicPool.relayAddresses[0]);
  }
});

test("the default public pool keeps the CLI default relay as its first entry", () => {
  // 1.getcroc.com and the CLI default croc.schollz.com resolve to the same host,
  // so Standard Mode meets an unconfigured `croc` peer on index 0.
  assert.equal(DEFAULT_PUBLIC_RELAY_ADDRESSES[0], "1.getcroc.com:9009");
  const target = standardRelayTarget(settings(publicPool));
  assert.equal(target.relayIndex, 0);
  assert.equal(target.address, "1.getcroc.com:9009");
  assert.equal(target.port, "9009");
});

test("a Relay Hint from the share link overrides the default Relay Node for the session", () => {
  const selection = resolveRelaySelection({
    relayHint: {
      host: "relay.campus.edu",
      port: "9010",
      password: "lab-secret",
    },
    relayAddresses: publicPool.relayAddresses,
    relayPassword: publicPool.relayPassword,
  });
  const target = standardRelayTarget(settings(selection));
  assert.equal(target.address, "relay.campus.edu:9010");
  assert.equal(target.port, "9010");
  assert.equal(target.relayIndex, 0);
});

test("a custom relay session dials its Bridge Server allowlist index, not public index 0", () => {
  const selection = resolveRelaySelection({
    relayHint: { host: "relay.campus.edu", port: "9010", password: "lab-secret" },
    relayAddresses: ["1.getcroc.com:9009", "relay.campus.edu:9010", "3.getcroc.com:9009"],
    relayPassword: "pass123",
  });
  const target = standardRelayTarget(settings(selection));
  assert.equal(target.address, "relay.campus.edu:9010");
  assert.equal(target.port, "9010");
  // `relayIndex` addresses the session's single-entry list; the bridge dials the allowlisted index.
  assert.equal(target.relayIndex, 0);
  assert.equal(target.bridgeRelayIndex, 1);
});

test("without a Relay Hint the bridge index equals the public relay index", () => {
  const selection = resolveRelaySelection({
    relayHint: null,
    relayAddresses: publicPool.relayAddresses,
    relayPassword: publicPool.relayPassword,
  });
  const target = standardRelayTarget(settings(selection));
  assert.equal(target.bridgeRelayIndex, 0);
});
