# 0008: Android LAN Host with a Plain-JDK HTTPS and WebSocket Server

Status: accepted

The LAN Host from ADR 0006 runs inside the Node Bridge Server, and ADR 0006 already noted that
Android cannot reuse it: there is no Node runtime in the APK, the Capacitor page is served from
`http://localhost` by the WebView asset loader (an origin no other device can reach), and an Android
WebView cannot click through the self-signed certificate interstitial that a browser shows. An
Android device therefore gets its own LAN Host implementation, written in Java and shipped inside the
APK.

**Scope is deliberately narrower than the desktop host.** The phone serves the *bridge/relay API*,
not the app bundle: `/healthz`, the read-only `GET /api/lan-host`, and a `/ws-dual`-compatible
WebSocket endpoint that lets already-installed CrocFlow clients (the APK on another phone, the
desktop app, a cached PWA pointed at the host origin) complete an **Enhanced Mode** transfer with no
Internet. Standard Mode hosting is out of scope because it needs the Croc-wire relay from ADR 0007,
which is a Node module; the status snapshot reports `relay: null` instead of pretending otherwise.
A peer that opens the join address in a plain browser gets a short landing page explaining that the
CrocFlow app is what connects, rather than a blank page.

The listener is HTTPS with a self-signed certificate, for the same functional reason as the desktop
host: `crypto.subtle` only exists in a secure context, and every PAKE/PBKDF2/AES-GCM step of an
Enhanced transfer needs it. The key pair comes from `KeyPairGenerator`, the X.509 v3 certificate is
encoded directly as DER (the JDK has no public certificate builder and a new Gradle dependency was
not worth it), and both are stored as a PKCS12 `KeyStore` under the app's private files directory
with a sidecar file listing the address set. The certificate is reused across restarts and
regenerated only when the address set changes, so the interstitial stays a one-time-per-device event.
Its SANs cover `localhost`, `127.0.0.1`, `::1` and every LAN IPv4 address the device currently has.

`/ws-dual` reproduces `LocalDualRelayNode` (`server/local-dual-relay.ts`) exactly: two isolated
channel tables (`alpha`, `beta`) keyed by room id, broadcast to every other peer in the room, a
`peer_count` JSON frame on every join and leave, `__ping__` answered with `__pong__` on the sender's
socket only, and room ids validated with the same `^[a-zA-Z0-9_-]{4,128}$` rule. WebSocket upgrades
apply the same Origin policy as `server.ts` (no Origin, native-shell origin, loopback page, or the
host's own origin; anything else is `403`), and HTTP CORS grants only the native-shell origins.

## Considered options

- **Reuse the Node server through a JS runtime on Android** (Node-for-Android, or bundling a second
  runtime): rejected. It ships a second interpreter, a second lifecycle and a much larger APK to
  serve a few hundred lines of HTTP and room bookkeeping.
- **Serve plain HTTP and add a pure-JS crypto fallback** (`@noble/ciphers`): rejected for the same
  reasons as in ADR 0006 — it touches the byte-exact Standard Mode crypto path — and it would still
  leave the host unusable for the desktop/APK clients that need a secure context.
- **`com.sun.net.httpserver` for HTTPS and the status routes**: rejected after trying it. The JDK
  forces `contentLen = -1` on a `101` response and closes the exchange, so no byte can be written
  after the handshake; a WebSocket cannot be layered on it. Serving the upgrade on a second port
  would split the origin (the join URL, the status API and `wss://` must share one port). The server
  core is therefore a hand-written HTTP/1.1 parser and RFC 6455 frame codec over an
  `SSLServerSocket`, which is still plain JDK and works on Android's `javax.net.ssl`.
- **A new Gradle dependency for certificates or WebSockets** (BouncyCastle, NanoHTTPD, a Java
  WebSocket library): rejected. The DER writer is ~120 lines, the frame codec ~90, and no new
  dependency has to be justified or kept in sync with the generated project.
- **Let the phone also be a transfer peer through its own host**: rejected. The APK page is served
  from `http://localhost`, so it would have to open `wss://<lan-ip>:<port>` cross-origin to its own
  self-signed listener, which its WebView does not trust. The phone is the host; other devices are
  the peers. The `lan-host` Relay Profile is therefore not auto-selected on Android.

## Consequences

- `native/android/CrocLanHostServer.java` is plain JDK (no `android.*`, no `org.json.*`) and
  `native/android/test/CrocLanHostServerTest.java` exercises it on a JVM: HTTPS status and CORS,
  WebSocket upgrade (including the RFC 6455 accept-key vector and the `403` origin case), two-client
  pairing with text/binary forwarding and channel isolation, `__ping__`/`__pong__`, certificate
  reuse across restarts, and socket cleanup after `stop()` (the port can be re-bound immediately).
  `server/lan-host-android.test.ts` compiles and runs that harness and skips when no JDK is present.
- `native/android/CrocLanHostBridge.java` is the `@JavascriptInterface` glue registered as
  `window.CrocLanHost` (`start`, `stop`, `status`, `isSupported`). It owns one server instance, keeps
  the certificate under `filesDir/lan-host`, and returns exactly the `LanHostStatus` JSON the desktop
  host serves, so `src/lib/lan-host.ts` can expose it through the same `LanHostControl` contract.
  If the default port `3443` is taken the bridge falls back to an ephemeral port; the join address
  always carries the port that actually bound.
- `scripts/prepare-android-native.mjs` copies both Java files into the generated (uncommitted)
  Capacitor project and registers the interface next to `CrocDirectTcp`, so the direct-TCP contract
  from ADR 0005 is untouched.
- Lifecycle: the host starts and stops from the LAN Host panel. `stop()` closes the listening socket
  and every peer socket and joins the accept thread, so no port or WebSocket connection is left
  behind; Android reclaims any remaining sockets when the app process dies. Backgrounding the app
  intentionally keeps the host running so a transfer is not killed by a screen lock.
- The join address is shown as a typeable `https://<ip>:<port>` and as a QR code, in Vietnamese and
  English. The Android panel states that the phone only hosts and that Standard Mode needs a
  computer as the host.
- Joining a phone host still requires the peer to trust the phone's self-signed certificate. A browser
  accepts that once through the interstitial (and then sees the landing page, not the app), while a
  native shell's `wss://` connection has no interstitial, so it fails certificate validation until the
  certificate is trusted on that device. Closing that gap needs either the app bundle served by the
  phone or an explicit certificate-trust step on the joining client; both are follow-up work.
- Android serving the app bundle itself (so a plain browser can join without a pre-installed client)
  remains open work; it would need the built `dist/` extracted from the APK assets and the same
  Origin/CORS policy extended deliberately.
