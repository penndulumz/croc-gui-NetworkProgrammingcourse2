# 0009: SSRF and Private-Relay Policy

Status: accepted

The Bridge Server turns browser WebSocket frames into raw TCP connections to Croc relays. A bridge that dialled a host supplied by the client would be an SSRF proxy: any page could scan the operator's LAN, reach loopback daemons, or read cloud metadata endpoints. CrocFlow therefore never accepts a relay host from a request. Clients send an integer index and a port, and the server resolves both against configuration it owns.

## Decision

- **No client-supplied hosts.** `/ws`, `/ws-dual`, and `/api/relays/ping` resolve a relay index into the server's configured relay list. The raw host never travels from the browser to the server.
- **Private/LAN hosts are opt-in only.** `CROC_RELAY_HOSTS` is filtered to public/trusted hosts. A private or loopback address becomes reachable only when the operator lists it explicitly in `CROC_PRIVATE_RELAY_HOSTS`; this is the supported way to use a relay on the same LAN.
- **No silent public fallback.** If explicit configuration produces no usable host, the server keeps an empty list and reports `configError` instead of quietly dialling the public pool. A rejected relay is surfaced to the user with an actionable message.
- **Ports are part of the allowlist.** A relay target must be on a port from `CROC_ALLOWED_PORTS`. A host match on any other port is rejected; a client-supplied port never replaces the operator's configured port.
- **The embedded LAN Host relay is server-owned.** While the LAN Host runs, its loopback Croc relay resolves only for relay index 0 and only on the control/data ports the relay actually bound. It is never populated from a request or from environment variables, and its loopback address is reachable through the host's Bridge Server, not by peers opening it directly.
- **Android mirrors the same rule.** The native TCP bridge accepts the official public relay pool plus `host:port` pairs the user saved on that device through `configureAllowedRelays`. A relay that arrives only in a share link is rejected until it is saved locally, so the native interface cannot become a network scanner.

## Considered Options

- **Forward arbitrary client hosts with a private-IP blocklist**: Rejected. Blocklists are incomplete (DNS rebinding, IPv6 forms, metadata aliases) and turn the bridge into an attack surface.
- **Always fall back to public relays when configuration is filtered**: Rejected. It hides an operator misconfiguration and can silently move a private transfer onto the public Internet.
- **Treat loopback as the signal for the embedded relay**: Rejected. A user may legitimately configure a loopback Custom Relay; the embedded relay needs an explicit server-owned marker instead.
- **Let Android dial any relay from a share link**: Rejected. It would give a compromised WebView arbitrary TCP reachability.

## Consequences

- Using a relay on the LAN requires an explicit operator action (`CROC_PRIVATE_RELAY_HOSTS`) or saving it on the Android device first. That friction is the security boundary, and the UI explains it rather than failing obscurely.
- Offline LAN transfers still work: the host's own Bridge Server reaches the embedded relay, and peers reach it through `/ws`.
- The official `croc relay` self-hosting path remains the recommended way for a student to run a relay; it is added to server configuration like any other trusted relay.
- The policy lives in `server/bridge-allowlist.ts` (server) and `src/protocol/croc/relay-allowlist.ts` (Android native mirror); the two allowlists are tested for drift.
