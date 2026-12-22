# 0007: Embedded Croc-Wire Relay for Standard Mode over the LAN Host

Status: accepted

Standard Mode is the byte-for-byte Croc v11 path. A LAN Host that only serves
Enhanced Mode is not enough for the offline classroom scenario, because two
CrocFlow peers must also be able to rendezvous without any public relay. The LAN
Host therefore runs a **Croc-wire-compatible TCP relay inside the existing Node
server** while it is active.

The relay is not a second protocol implementation. It is the server side of the
handshake CrocFlow already speaks in `src/protocol/croc/relay.ts` and the
official `croc` CLI speaks to `croc relay`:

- PAKE responder (role 1, curve `siec`, weak key `[1, 2, 3]`, no identities) via
  the existing `Pake`;
- PBKDF2-SHA256 (100 iterations, 256 bits) and AES-256-GCM via the existing
  `deriveKey` / `encryptAEAD` / `decryptAEAD`;
- Croc framing (`croc` magic + little-endian length) via the existing
  `FrameDecoder` / `encodeFrame`;
- the control listener advertises the comma-separated **data ports** as its
  banner, data listeners answer `ok`, rooms are paired 1:1, a waiting peer gets
  framed `[1]` keepalives once per second, and after pairing the connection
  becomes a raw duplex byte pipe. Admission, `bad password`, and `room full`
  responses match `croc relay` v11.6.3. Fast-admission capability tokens are
  deliberately not implemented: a relay without them is exactly what the
  CrocFlow client expects, and the CLI falls back to normal admission.

## Considered options

- **Require an external `croc relay` process on the host.** Rejected: it adds a
  second binary to ship and a second lifecycle to manage, and the ticket needs
  the relay to start and stop with the LAN Host.
- **Extend `LocalDualRelayNode` (`/ws-dual`) to speak Croc wire.** Rejected: it
  broadcasts JSON control frames and has no PAKE, admission, banner, ports or
  1:1 pairing. The two transports coexist instead.
- **Expose the relay on `0.0.0.0` so a bare `croc` CLI can join directly.**
  Deferred. The relay binds `127.0.0.1` and is reached through the existing
  `/ws` bridge, so it is not an open LAN service. A future opt-in can bind the
  data ports on the LAN for CLI peers.
- **A second crypto implementation in the relay.** Rejected; it would be the
  easiest place to silently break byte compatibility.

## Rendezvous and SSRF boundary

While the LAN Host is active the runtime config advertises **exactly one relay**,
`127.0.0.1:<controlPort>`, with the LAN relay password. Standard Mode already
always uses relay index 0 (`standardRelayTarget`), so every peer resolves to the
embedded relay without codephrase hashing. Stopping the host restores the public
pool.

The bridge never accepts a client-supplied host. `BridgeConfig.embeddedRelay` is
populated only by the running LAN Host and is consulted before the private-host
check for **index 0 and exactly the control/data ports the relay bound**. Any
other index or port keeps the public allowlist rules, so the embedded relay is
not a general loopback proxy. `parseBridgeConfig` never creates this field from
environment variables.

## Consequences

- The relay reuses the existing PAKE, key-derivation, AEAD and framing modules;
  `server/croc-relay.ts` imports no browser engine or DOM code.
- Default ports are the official `9009,9010,9011,9012,9013`; if any are already
  taken (for example by a local `croc relay`) the host falls back to ephemeral
  loopback ports. The banner always carries the ports actually bound, so peers
  follow the fallback automatically.
- Host start/stop owns the relay lifecycle. Stopping the host or closing the
  server destroys every relay socket and listener; no TCP port is left behind.
- Tests cover the wire behaviour at the highest seam: a real installed `croc`
  v11.6.3 CLI sender/receiver transfers a file through the TypeScript relay, and
  two real CrocFlow Standard Mode peers complete a transfer through `/ws` to the
  embedded relay while the LAN Host is active.
- The relay password defaults to Croc's public `pass123`, matching `croc relay`
  and the official CLI default, so a future CLI peer can join without extra
  configuration.
- Android hosting (ticket 07) cannot reuse this Node module; it remains a
  separate implementation.
