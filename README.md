# CrocFlow

[English](README.md) | [Tiếng Việt](README_VI.md)

CrocFlow is a cross-platform, end-to-end encrypted file, folder, and text transfer application built with React 19, TypeScript, and Node.js. It implements a wire-compatible Croc v11 client for interoperability with the official Go `croc` CLI and `getcroc.com`, alongside an Enhanced Mode featuring SPAKE2 P-256 key agreement, Dual-Relay chunk pipelining with symmetric failover, and SHA-256 IndexedDB delta resume.

## Engineering Highlights

- **Croc v11 Wire Compatibility in TypeScript**: Implements the 8-byte `"croc"` (`0x63726f63`) length-prefixed frame codec (`MAX_FRAME_SIZE = 64 MiB`), `32 KiB` chunk streaming, raw `DEFLATE` (`deflate-raw`) compression, small-file bundling, and `XXH64` verification to interoperate directly with the Go `croc` v11 CLI.
- **Client-Side SPAKE2 (NIST P-256) + AES-256-GCM**: Executes `pake/v3`-compatible SPAKE2 (`"p256"`, purpose `"peer-transfer"`) off the UI thread in Web Workers (`src/protocol/croc/engine-worker.ts`) and Web Crypto, deriving keys via RFC 5869 HKDF-SHA-256 (`derivePeerKeys` with mutual `confirmationA`/`confirmationB` tags) and encrypting every frame with AES-256-GCM and a fresh 12-byte random IV.
- **Dual-Relay Windowed Pipelining & Symmetric Failover**: `DualRelayScheduler` stripes even chunks (`0, 2, 4…`) across Relay Alpha and odd chunks (`1, 3, 5…`) across Relay Beta with bounded pipelining (`MAX_IN_FLIGHT_PER_LANE = 4`, `chunkDelayMs = 0`), capability negotiation (`dualRelayAccepted`), idempotent receiver-first PAKE retries, and symmetric `triggerAlphaFailover()` / `triggerBetaFailover()` rerouting on disconnect, `lane-down`, or stall detection.
- **SHA-256 IndexedDB Delta Resume**: `buildFolderManifest` hashes chunks (`64 KiB` default; `16 KB` / `64 KB` / `256 KB` selectable) and complete files with SHA-256, persisting verified chunks in IndexedDB (`crocflow-resume-db`) so `computeResumePlan` skips previously verified data across reconnects.
- **SSRF-Hardened WebSocket-to-TCP Bridge**: `server.ts` and `server/bridge-allowlist.ts` proxy browser WebSocket frames (`/ws`) to allowlisted Croc TCP relays by integer index only, blocking private, loopback, CGNAT, link-local, and cloud-metadata addresses while hosting an in-memory `LocalDualRelayNode` on `/ws-dual`.
- **Single-Codebase Multi-Platform Packaging**: Builds as an installable Vite PWA, an Electron desktop app (`packaging/desktop/`) with an esbuild-bundled embedded bridge server, and a Capacitor Android APK (`native/android/CrocDirectTcpBridge.java`) that opens direct native TCP sockets to public Croc relays and to Custom Relays the user saved on the device.

## Protocol Modes

| Capability | Standard Mode (Croc v11) | Enhanced Mode (CrocFlow) |
| :--- | :--- | :--- |
| Peer compatibility | Official `croc` v11 CLI and `getcroc.com` | CrocFlow-to-CrocFlow peers |
| Peer key exchange | SPAKE2 (NIST P-256) + HKDF-SHA-256 (`confirmationA` / `confirmationB`) | SPAKE2 (NIST P-256) + HKDF-SHA-256 (`confirmationA` / `confirmationB`) |
| Payload encryption | AES-256-GCM (12-byte random IV), raw `DEFLATE` | AES-256-GCM (12-byte random IV per message) |
| Chunking & integrity | `32 KiB` chunks, `XXH64` file digest, small-file bundling | `64 KiB` default (`16 KB` / `64 KB` / `256 KB`), per-chunk & file `SHA-256` |
| Folder & resume | Croc v11 bundle framing | Hierarchical `FolderManifest` + IndexedDB `ResumeCache` (`crocflow-resume-db`) |
| Relay routing | One agreed Relay Node: configured list index 0 (`1.getcroc.com:9009`, same host as the CLI default), or the Relay Hint from the share link | Single or Dual-Relay (`alphaIdx`, `(alphaIdx + 1) % N` or `/ws-dual`) + symmetric failover |
| Diagnostics | Protocol Inspector (handshake, transfer progress) | Protocol Inspector (PAKE milestones, Alpha/Beta chunk counters, measured RTT, failover state) |

## System Architecture

```text
+-----------------------------------------------------------------------------+
|                    CrocFlow Client (React 19 + TypeScript)                  |
|  Standard Mode: src/protocol/croc/* (Web Worker engine-worker.ts)           |
|  Enhanced Mode: src/protocol/enhanced/* (DualRelayScheduler, ResumeCache)   |
+-------------------+-----------------------------------+---------------------+
                    | WebSocket /ws                     | WebSocket /ws-dual
                    v                                   v
+-----------------------------------------------------------------------------+
|                    Node.js Bridge Server (server.ts)                        |
|  /ws                  Allowlisted WS-to-TCP bridge (server/bridge-allowlist)|
|  /ws-dual             In-memory LocalDualRelayNode (Alpha & Beta rooms)     |
|  /api/relays/status   Configured public relays + Alpha/Beta node counters   |
|  /api/relays/ping     TCP RTT probe (public) & loop probe (alpha/beta)      |
|  /api/runtime-config  JSON runtime configuration (+ /config.js)             |
|  /healthz             Plain-text health check                               |
+-------------------+---------------------------------------------------------+
                    | Raw TCP (ports 9009-9017)
                    ^
                    |  (Android APK bypasses /ws via CrocDirectTcpBridge.java, except for the LAN Host embedded relay)
                    v
+-----------------------------------------------------------------------------+
|            Public Croc Relays (1.getcroc.com .. 4.getcroc.com)              |
|            Wire-compatible with official Go croc CLI & getcroc.com          |
+-----------------------------------------------------------------------------+
```

- **Public Croc Relays**: Web/PWA and Electron Desktop connect through `/ws` on the Bridge Server; the Android APK uses `CrocDirectTcpBridge.java` to open raw TCP connections directly to `1.getcroc.com`–`4.getcroc.com` on ports `9009–9017`, plus any Custom Relay the user saved on that device. Standard Mode always uses the first configured relay (or the Relay Hint carried by the share link) so both peers — including an unconfigured `croc` CLI peer on `croc.schollz.com:9009` — meet in the same room. In Enhanced Mode, Dual-Relay Transfer pairs deterministic relay indices `(alphaIndex, (alphaIndex + 1) % N)` (collapsing to single-lane Alpha if fewer than two relays are configured).
- **Local Dual-Relay Lab**: Routes Enhanced Mode over `/ws-dual` into isolated in-memory `alpha` and `beta` rooms in `LocalDualRelayNode` (`server/local-dual-relay.ts`) for deterministic dual-lane and failover execution on offline or restricted networks.
- **Offline LAN Host**: One desktop instance serves the app over HTTPS on the local network with a generated self-signed certificate, publishes a QR / `https://<ip>:<port>` join address, and runs an embedded Croc-wire relay, so both Standard and Enhanced Mode transfer between nearby devices with no Internet. Android can host the bridge/relay API for Enhanced Mode (the phone is the host, other devices are the peers). See ADR 0006, 0007, and 0008.

## Security Model

- **Zero-Knowledge Relay & Peer Key Agreement**: The Codephrase never leaves the client. Both Standard and Enhanced peer handshakes derive an ephemeral shared secret via SPAKE2 on NIST P-256 (`purpose = "peer-transfer"`), bind transcript context and a 32-byte random salt via RFC 5869 HKDF-SHA-256 (`croc/spake2/channel/v2`), verify mutual HMAC-SHA-256 confirmation tags (`confirmationA`, `confirmationB`), and encrypt traffic with AES-256-GCM. Standard relay room authorization uses Croc's `siec` PAKE + `PBKDF2-SHA-256`; Enhanced Mode derives hashed room IDs (`cf-<sha256>`).
- **Bridge Server SSRF Defense (`server/bridge-allowlist.ts`)**: `/ws` and `/api/relays/ping` accept only configured integer relay indices and allowlisted ports (`9009–9017`, defaulting to `1.getcroc.com`–`4.getcroc.com`). `isPrivateOrLoopbackHost()` rejects `localhost`, `.local`, `.internal`, `127.0.0.0/8`, RFC 1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), CGNAT (`100.64.0.0/10`), link-local/cloud metadata (`169.254.0.0/16`), and IPv6 ULA/link-local (`fc00::/7`, `fe80::/10`). A private/LAN relay host is usable only when the operator explicitly opts it in through `CROC_PRIVATE_RELAY_HOSTS`; if explicit relay configuration yields no usable host the server surfaces a configuration error instead of silently falling back to the public pool. CORS on `/healthz` and `/api/*` is restricted to Capacitor WebView origins.
- **Path Traversal Defense (`src/protocol/enhanced/manifest.ts`)**: `sanitizeRelativePath()` normalizes separators and rejects `..` segments, leading `/`, Windows drive prefixes (`C:`), and ASCII control characters (CWE-22).
- **Monthly Rotating Group Passphrases (`src/lib/group-passphrase.ts`)**: `deriveMonthlyGroupCode()` uses Web Crypto HKDF-SHA-256 with UTC calendar salt `crocflow-group-v1:YYYY-MM` and info `"monthly-rotating-codephrase"` to derive deterministic 3-word EFF codephrases plus a 4-byte hex verification fingerprint.

## Cross-Platform Targets & Quick Start

Prerequisites: Node.js 20 LTS or 22 LTS and npm.

```bash
git clone https://github.com/<org>/croc-gui-networkprogrammingcourse.git
cd croc-gui-networkprogrammingcourse
npm install
npm run dev
```

`npm run dev` starts `tsx server.ts` on `0.0.0.0:3000` with Vite dev middleware (`http://localhost:3000` locally). The dev server is plain HTTP, so a browser on another device that opens `http://<lan-ip>:3000` is **not** a secure context and transfers will refuse to start (no Web Crypto). For LAN transfers, enable the HTTPS LAN Host (`CROCFLOW_LAN_HOST=1`, or the desktop toggle) and open its `https://<ip>:<port>` join address instead.

```bash
npm run lint   # TypeScript type check (tsc --noEmit)
npm test       # Unit and integration suite (tsx --test "src/**/*.test.ts" "server/**/*.test.ts")
npm run build  # Build production frontend + PWA service worker into dist/ (vite build)
npm start      # Run production server (NODE_ENV=production tsx server.ts)
```

| Target | Location / Commands | Details |
| :--- | :--- | :--- |
| **Web PWA** | `npm run build && npm start` | Vite + `vite-plugin-pwa` Workbox bundle served by `server.ts`. |
| **Desktop (Electron)** | `packaging/desktop/` (`npm run bundle:server`, `npm start`, `dist:win`, `dist:mac`, `dist:linux`) | Bundles `server.ts` into `server.mjs` via `esbuild` alongside `dist/` and runs an embedded loopback Bridge Server. |
| **Android APK (Capacitor)** | `capacitor.config.ts`, `scripts/prepare-android-native.mjs`, `native/android/CrocDirectTcpBridge.java`, `native/android/CrocLanHostServer.java` | Run `npm run build`, initialize Capacitor (`npx cap add android`), run `node scripts/prepare-android-native.mjs` to inject the direct-TCP bridge and the LAN Host server into `MainActivity.java`, then `npx cap sync android`. |
| **CI/CD** | `.github/workflows/build-releases.yml` | Runs `npm run lint`, tests, `npm run build`, Capacitor debug APK assembly, and Electron builds (Windows, macOS, Linux). |

## Project Layout & ADRs

```text
├── server.ts                  # Unified Express + WebSocket server (/ws, /ws-dual, /api/*, /healthz)
├── server/
│   ├── bridge-allowlist.ts    # SSRF guard, host/port allowlists, env config parsing
│   ├── croc-relay.ts          # Embedded Croc-wire relay used by the LAN Host
│   ├── lan-host.ts            # HTTPS LAN Host listener, certificate, join address
│   └── local-dual-relay.ts    # In-memory LocalDualRelayNode for /ws-dual
├── src/
│   ├── protocol/croc/         # Wire-compatible Croc v11 client, Web Worker, SPAKE2, XXH64, DEFLATE
│   ├── protocol/enhanced/     # Enhanced client, DualRelayScheduler, FolderManifest, IndexedDB ResumeCache
│   ├── components/            # React 19 UI views (Send, Receive, Relays, History/Group, Learn, Inspector)
│   ├── hooks/                 # PWA installation state detection
│   └── lib/                   # i18n (EN/VI), metrics, ZIP builder, HKDF group passphrases, relay manager
├── packaging/desktop/         # Electron wrapper & esbuild server bundler
├── native/android/            # Direct-TCP bridge and plain-JDK LAN Host server for Android
├── scripts/                   # Asset icon generator and Capacitor native bridge injector
├── public/                    # SVG/PNG app icons and PWA assets
├── GLOSSARY.md                # Canonical EN/VI domain vocabulary
└── docs/adr/                  # Architecture Decision Records (0001-0009)
```

Architecture Decision Records and Domain Reference:

- [Domain Glossary](GLOSSARY.md)
- [ADR 0001: Unified React + TypeScript Codebase over Fyne](docs/adr/0001-unified-react-ts-codebase-over-fyne.md)
- [ADR 0002: Separate Standard Mode from Enhanced Mode](docs/adr/0002-dual-mode-interop-and-enhanced-protocol.md)
- [ADR 0003: Unified Node.js Bridge Server and Local Dual-Relay Lab](docs/adr/0003-embedded-bridge-and-local-dual-relay.md)
- [ADR 0004: Relay-Profile-Aware Dual-Relay Transport and Handshake](docs/adr/0004-enhanced-dual-relay-transport-and-handshake.md)
- [ADR 0005: Native Android Direct Transport to Public Croc Relays](docs/adr/0005-android-direct-public-relay-transport.md)
- [ADR 0006: LAN Host over an HTTPS Listener with a Self-Signed Certificate](docs/adr/0006-lan-host-https-listener.md)
- [ADR 0007: Embedded Croc-Wire Relay for Standard Mode over the LAN Host](docs/adr/0007-embedded-croc-wire-relay.md)
- [ADR 0008: Android LAN Host with a Plain-JDK HTTPS and WebSocket Server](docs/adr/0008-android-lan-host-plain-jdk-server.md)
- [ADR 0009: SSRF and Private-Relay Policy](docs/adr/0009-ssrf-private-relay-policy.md)
- [Standard Mode interop acceptance runbook](docs/standard-mode-interop-runbook.md)
