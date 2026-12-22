# Standard Mode interop acceptance runbook

Reproduces both Standard Mode directions against the official `croc` CLI and a
locally run `croc relay`. Acceptance baseline: `croc version 11.6.3`.

Standard Mode rendezvouses on **one** Relay Node for both roles: the first entry of
the configured relay list (`index 0`), or the relay carried by the share link as a
Relay Hint. The codephrase is never hashed into a relay index, so a CrocFlow peer
and an unconfigured `croc` CLI peer always meet in the same room. Enhanced Mode keeps
its codephrase-hashed dual-relay pairing and is out of scope here.

## 1. Prerequisites

```bash
croc --version        # must print croc version 11.6.3
node --version        # Node 20 LTS or newer (verified on Node 24)
npm ci
```

## 2. Start a local relay

```bash
croc --pass pass123 relay --ports 9009,9010,9011,9012,9013
```

`--pass` is a global flag (default `pass123`), `--ports` defaults to
`9009,9010,9011,9012,9013`. Without `--host` the relay listens on all interfaces,
so a CLI peer on another machine can reach it; add `--host 127.0.0.1` when both
peers run on the same machine. Allow those TCP ports through the host firewall.

## 3. Point CrocFlow at the local relay

The Bridge Server only bridges allowlisted hosts, so a loopback relay must be opted
into explicitly:

```bash
CROC_RELAY_HOSTS= CROC_PRIVATE_RELAY_HOSTS=127.0.0.1 CROC_RELAY_PASSWORD=pass123 npm run dev
```

Open `http://localhost:3000`. With this configuration relay index 0 is
`127.0.0.1:9009`, which is exactly where the CLI peer must connect:

```bash
croc --relay 127.0.0.1:9009 --pass pass123 ...
```

## 4. Direction A — CrocFlow sends, CLI receives

1. In CrocFlow, choose **Standard Mode**, pick one or more files, and keep the
   displayed codephrase (for example `acorn-acid-acre`).
2. On the CLI peer:

   ```bash
   mkdir -p /tmp/croc-recv && cd /tmp/croc-recv
   croc --relay 127.0.0.1:9009 --pass pass123 acorn-acid-acre
   ```

3. Confirm the file arrives and the bytes match:

   ```bash
   sha256sum /tmp/croc-recv/<file>
   ```

Pass criteria: the CLI prints `finished receiving!`, the file size and SHA-256 match
the sender, and CrocFlow reports the transfer complete.

Repeat with a 200 KB file (multi-chunk), a multi-file selection, and a folder to
exercise chunked transfer, `fileinfo` batches, and bundling.

## 5. Direction B — CLI sends, CrocFlow receives

```bash
croc --relay 127.0.0.1:9009 --pass pass123 send --code acorn-acid-acre ./sample.bin
```

Enter `acorn-acid-acre` in CrocFlow's **Receive** view (Standard Mode) and accept the
offer. Pass criteria: identical file size and SHA-256, no protocol error in the
Protocol Inspector.

## 6. Default relay rendezvous (public path)

Without relay environment variables the Bridge Server keeps the default pool
`1.getcroc.com:9009, 2..., 3..., 4...`, so index 0 is `1.getcroc.com:9009` — the same
host as the CLI default `croc.schollz.com:9009`.

```bash
npm run dev
# CrocFlow: Standard Mode send, note the codephrase
croc <codephrase>            # no --relay flag, on another network/machine
```

Pass criteria: the transfer completes for codephrases that used to hash to relays 3
and 4 as well. Optional DNS confirmation that both names point at the same host:

```bash
nslookup 1.getcroc.com
nslookup croc.schollz.com
```

## 7. Relay Hint override

1. In the Send view pick a Relay Node (custom or local) so the share link carries a
   relay hint, then copy the link/QR.
2. Join from the Receive view using that link.

Pass criteria: both roles use the hinted relay for that session — the receiver shows
`Relay từ liên kết` / `Relay from link` with the hinted `host:port`, and the Protocol
Inspector relay line matches — even though the default public pool is still
configured.

## 8. Capability downgrade

Standard Mode advertises only `small-file-bundles-v1` and
`per-file-compression-v1`, and uses each of them only when the peer's `pake`
message lists it. Unknown peer features are ignored, so an older or newer v11 CLI
falls back to the classic `fileinfo` exchange instead of failing or hanging.

Pass criteria: a transfer still completes when the peer advertises no features
(for example a peer that sends `f: []`), and no error is reported for features
CrocFlow does not implement.

## 9. LAN Host embedded relay (offline)

Start the LAN Host (desktop toggle, or `CROCFLOW_LAN_HOST=1 npm run dev`) and open
the join address on the second device. While the host is active the runtime
config advertises exactly one relay, `127.0.0.1:<controlPort>`, so Standard Mode
index 0 resolves to the embedded Croc-wire relay on every peer. The relay binds
loopback only; the Bridge Server resolves `/ws?relay=0&port=<port>` to it for its
own control and data ports. No public relay or Internet connection is used.

Acceptance: a Standard Mode transfer completes between the host window and the
joined device with the WAN uplink disconnected. The relay password defaults to
`pass123`, so a future `croc --relay 127.0.0.1:<controlPort> --pass pass123`
peer can use the same wire protocol once the relay is exposed beyond loopback.

## Troubleshooting

- **Peers never meet (no protocol error).** They are on different relays or using
  different relay passwords. Check that the CLI was started with the same `--relay`
  address (and `--pass`) that the Bridge Server is configured to bridge.
- **`Could not establish the croc relay connection`.** The Bridge Server rejected the
  host (a private/loopback relay must be listed in `CROC_PRIVATE_RELAY_HOSTS`), the
  port is outside `CROC_ALLOWED_PORTS` (`9009–9017`), or the port is firewalled.
- **PAKE version error.** The peer is not Croc v11 PAKE v2; Standard Mode requires a
  v11 peer.
