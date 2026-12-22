# 0006: LAN Host over an HTTPS Listener with a Self-Signed Certificate

Status: accepted

A device on the same Wi-Fi must be able to transfer files with CrocFlow when the venue has no
Internet or blocks outbound TCP. The chosen topology is **LAN Host**: one desktop (or, later,
Android) instance serves the existing web app from an embedded HTTPS listener on the local
network, and every other device joins it as an ordinary web client. The listener reuses the same
express app and WebSocket upgrade handler as the loopback/desktop listener (`/healthz`, `/api/*`,
`/config.js`, `/ws`, `/ws-dual`), so there is one application, not a second server fork.

The listener is **HTTPS with a generated self-signed certificate**, and that is a functional
requirement rather than a cosmetic one. Browsers expose `crypto.subtle` only in a secure context,
so `http://192.168.x.x:<port>` has no Web Crypto: PAKE, PBKDF2, HKDF, AES-GCM and the room hash all
fail and every transfer path aborts with the app's own "requires Web Crypto" error. `localhost` is
secure, a LAN IP is not. The certificate is generated on first start with IP SANs for the host's
current LAN addresses, persisted under the user's config directory, and reused across restarts; it
is regenerated only when the address set changes. It is never committed or shipped.

## Considered Options

- **Plain HTTP on the LAN plus a pure-JS crypto fallback** (`@noble/ciphers` for AES-GCM, noble
  hashes everywhere): avoids the browser interstitial and would also work in an Android WebView.
  Rejected for this ticket because it touches the byte-exact Standard Mode crypto path and needs
  proof of identical output plus a slower per-chunk AES-GCM. Kept as a follow-up option.
- **WebRTC or another serverless peer-to-peer transport**: rejected in the spec; browsers cannot
  accept inbound TCP, and a LAN Host reuses the existing bridge/relay architecture.
- **Automatic LAN discovery (mDNS/UDP broadcast)**: deferred. QR plus typeable `ip:port` is the
  first cut.
- **HTTP start/stop endpoints for the LAN Host**: kept, but gated. A joined browser must be able to read
  the join address yet must never be able to stop or hijack the host. `GET /api/lan-host` and the `lanHost`
  field in runtime config are read-only and public; `POST /api/lan-host/start` and `POST /api/lan-host/stop`
  require **both** a loopback peer and the per-launch bearer token the desktop shell generates and passes to
  the server (`CROCFLOW_LAN_HOST_TOKEN`). Without that token both routes answer 404, so a plain
  `npm run dev` server keeps the earlier read-only behaviour. The token never leaves the main process: the
  renderer asks through IPC and the sandboxed preload exposes only `start`/`stop`/`status`.

## Consequences

- A peer joins by opening the QR/`https://<ip>:<port>` address, accepting the certificate warning
  once per device, and — if it is an already-installed client — entering that exact HTTPS origin in
  the existing Bridge Server origin field. Joining works both same-origin (app served by the host)
  and through the saved-origin path for native shells (the Android APK page origin is already in the
  HTTP CORS and WebSocket Origin allowlists). The desktop window's loopback origin is allowed for
  WebSocket upgrades but the HTTP API keeps its existing narrow CORS policy, so a browser page
  served from a different origin still joins by opening the host's address rather than by pointing
  at it cross-origin.
- Enhanced Mode transfers run over the unchanged in-memory `LocalDualRelayNode` at `/ws-dual`, so
  no new relay protocol is introduced here. The `lan-host` Relay Profile routes Enhanced Mode to
  that embedded relay instead of public Croc relays; pages served by a running LAN Host select it
  automatically when the profile is still the default `public`.
- Standard Mode over the LAN Host runs through the embedded Croc-wire relay described in ADR 0007;
  while the host is active it is the only advertised relay, so the public-relay warning no longer
  applies to the LAN Host profile.
- WebSocket upgrades now require an explicit Origin check (same-origin, native-shell, loopback, the
  host's own LAN origins, or no Origin at all for CLI/test clients). Before this, any web page a
  LAN user visited could use the bridge as a proxy.
- The host's window and the joined pages have different origins, so `localStorage` history, device
  aliases and saved origins are not shared between them. This is acceptable and documented.
- Trade-offs of the self-signed certificate: one interstitial per device, no service-worker/PWA
  install while the certificate is untrusted, an OS firewall prompt for the new port, and Android
  WebView cannot click through the interstitial. Android hosting (ticket 07) therefore cannot reuse
  this Node listener and is a genuine re-implementation with its own certificate handling.
- The LAN Host binds `0.0.0.0` on a configurable port and reports every reachable IPv4 address;
  machines without a LAN interface fall back to a loopback join address instead of failing.
- The desktop shell owns the listener lifecycle. It spawns the server child with a per-launch control
  token and a parent pid; quitting kills the child, and the child also watches the parent pid so a
  crashed or force-killed shell takes the LAN Host listener (and its port) down with it. A start that
  cannot bind its port is reported as a conflict naming the port, not as a silent no-op, and the
  failure is visible in `GET /api/lan-host` as `error`.
