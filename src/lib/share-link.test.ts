import test from "node:test";
import assert from "node:assert/strict";
import { buildShareLink, parseShareLink } from "./share-link.ts";
import {
  customRelayAddress,
  resolveRelaySelection,
  upsertCustomRelay,
  type RelayHint,
} from "./relay-manager.ts";

const origin = "https://crocflow.campus.edu";

test("buildShareLink without a relay hint keeps today's link shape", () => {
  const link = buildShareLink({
    origin,
    codephrase: "4281-apple-orange",
    mode: "standard",
  });
  assert.equal(link, `${origin}/?code=4281-apple-orange&mode=standard`);
});

test("buildShareLink without a relay hint encodes the codephrase", () => {
  const link = buildShareLink({
    origin,
    codephrase: "4281 apple orange",
    mode: "enhanced",
  });
  assert.equal(link, `${origin}/?code=4281%20apple%20orange&mode=enhanced`);
});

test("parseShareLink reads codephrase and mode from a link without a relay hint", () => {
  const payload = parseShareLink(`${origin}/?code=4281-apple-orange&mode=standard`);
  assert.deepEqual(payload, {
    codephrase: "4281-apple-orange",
    mode: "standard",
    relay: null,
  });
});

test("buildShareLink carries the selected relay and parseShareLink returns it", () => {
  const relay: RelayHint = {
    host: "relay.campus.edu",
    port: "9009",
    password: "lab-secret",
  };
  const link = buildShareLink({
    origin,
    codephrase: "4281-apple-orange",
    mode: "standard",
    relay,
  });
  assert.deepEqual(parseShareLink(link), {
    codephrase: "4281-apple-orange",
    mode: "standard",
    relay,
  });
});

test("relay passwords with URL-special characters survive the round trip", () => {
  const relay: RelayHint = { host: "192.168.1.20", port: "9010", password: "p@ss w/ord&?" };
  const link = buildShareLink({
    origin,
    codephrase: "4281-apple-orange",
    mode: "enhanced",
    relay,
  });
  assert.deepEqual(parseShareLink(link)?.relay, relay);
});

test("parseShareLink ignores an incomplete or unsafe relay hint but keeps the codephrase", () => {
  const missingPort = parseShareLink(`${origin}/?code=4281-apple-orange&relayHost=relay.campus.edu`);
  assert.equal(missingPort?.codephrase, "4281-apple-orange");
  assert.equal(missingPort?.relay, null);

  const badPort = parseShareLink(
    `${origin}/?code=4281-apple-orange&relayHost=relay.campus.edu&relayPort=not-a-port`,
  );
  assert.equal(badPort?.relay, null);

  const unsafeHost = parseShareLink(
    `${origin}/?code=4281-apple-orange&relayHost=http://evil.example/&relayPort=9009`,
  );
  assert.equal(unsafeHost?.relay, null);
});

test("a custom relay saved by the sender travels in the share link and both peers rendezvous on it", () => {
  const saved = upsertCustomRelay([], {
    name: "Campus Relay",
    host: "relay.campus.edu",
    port: "9010",
    password: "lab-secret",
  })[0];
  const hint: RelayHint = { host: saved.host, port: saved.port, password: saved.password };
  const link = buildShareLink({
    origin,
    codephrase: "4281-apple-orange",
    mode: "standard",
    relay: hint,
  });

  const parsed = parseShareLink(link);
  assert.equal(parsed?.relay && customRelayAddress(parsed.relay), "relay.campus.edu:9010");

  // The two peers' Bridge Servers list relays in different orders; the hint still
  // resolves to the same relay address and to the right local allowlist index.
  const sender = resolveRelaySelection({
    relayHint: parsed?.relay,
    relayAddresses: ["1.getcroc.com:9009", "relay.campus.edu:9010"],
    relayPassword: "pass123",
  });
  const receiver = resolveRelaySelection({
    relayHint: parsed?.relay,
    relayAddresses: ["relay.campus.edu:9010", "1.getcroc.com:9009"],
    relayPassword: "pass123",
  });

  assert.deepEqual(sender.relayAddresses, receiver.relayAddresses);
  assert.equal(sender.relayHintIndex, 1);
  assert.equal(receiver.relayHintIndex, 0);
  assert.equal(sender.relayPassword, "lab-secret");
  assert.equal(receiver.relayPassword, "lab-secret");
});

test("parseShareLink still accepts legacy fragment links and plain codephrases", () => {
  const legacy = parseShareLink(`${origin}/#/receive?code=4281-apple-orange&mode=enhanced`);
  assert.deepEqual(legacy, {
    codephrase: "4281-apple-orange",
    mode: "enhanced",
    relay: null,
  });

  assert.deepEqual(parseShareLink("croc send 4281-apple-orange"), {
    codephrase: "4281-apple-orange",
    mode: undefined,
    relay: null,
  });
});
