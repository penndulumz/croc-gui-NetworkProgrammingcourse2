package app.crocflow.mobile;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.UnsupportedEncodingException;
import java.math.BigInteger;
import java.net.BindException;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import java.text.SimpleDateFormat;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Date;
import java.util.Deque;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadFactory;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;

/**
 * Android LAN Host server core.
 *
 * <p>The phone cannot run the Node Bridge Server, so this class hosts the
 * offline LAN endpoint itself using plain JDK APIs only: an HTTPS listener with
 * a generated, persisted self-signed certificate ({@link KeyPairGenerator} +
 * PKCS12 {@link KeyStore}), the read-only status routes ({@code /healthz},
 * {@code /api/lan-host}) and a {@code /ws-dual}-compatible WebSocket endpoint
 * for Enhanced Mode.
 *
 * <p>Scope note: this serves the relay/bridge API, not the full app bundle.
 * Joining devices use their already-installed CrocFlow app pointed at this
 * host's HTTPS origin. Standard Mode hosting (which would need the Croc-wire
 * relay in {@code server/croc-relay.ts}) is out of scope on Android, so
 * {@code relay} is always {@code null} in the status snapshot.
 *
 * <p>Why not {@code com.sun.net.httpserver}? A WebSocket needs a full-duplex
 * stream after the {@code 101} response, and the JDK HTTP server forces
 * {@code contentLen = -1} on a 1xx response and closes the exchange, so no
 * bytes can be written after the handshake. The HTTP/1.1 request parser below
 * is therefore hand-written over an {@link SSLServerSocket} and handles both
 * the status routes and the upgrade on one port (one origin).
 *
 * <p>This file must stay free of {@code android.*} and {@code org.json.*} so it
 * can be compiled and exercised by the JVM harness in
 * {@code native/android/test/CrocLanHostServerTest.java}.
 */
public final class CrocLanHostServer {
    public static final int DEFAULT_PORT = 3443;

    /** Keep in sync with the WebSocket Origin allowlist in server.ts. */
    private static final Set<String> NATIVE_SHELL_ORIGINS = new LinkedHashSet<String>(Arrays.asList(
        "https://localhost",
        "http://localhost",
        "capacitor://localhost"
    ));
    private static final Set<String> LOOPBACK_HOSTNAMES = new LinkedHashSet<String>(Arrays.asList(
        "127.0.0.1",
        "::1",
        "[::1]",
        "localhost"
    ));
    private static final String WEBSOCKET_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

    private static final String KEYSTORE_FILE = "lan-host.p12";
    private static final String ADDRESSES_FILE = "lan-host-addresses.txt";
    private static final String KEYSTORE_ALIAS = "crocflow-lan-host";
    private static final char[] KEYSTORE_PASSWORD = "crocflow-lan-host".toCharArray();
    private static final String CERT_COMMON_NAME = "CrocFlow LAN Host";

    private static final int MAX_HEADER_BYTES = 16 * 1024;
    private static final int MAX_WEBSOCKET_MESSAGE_BYTES = 16 * 1024 * 1024;
    private static final int HANDSHAKE_TIMEOUT_MS = 15_000;
    private static final int ACCEPT_TIMEOUT_MS = 1_000;
    private static final int MAX_ROOM_ID_LENGTH = 128;
    private static final int MIN_ROOM_ID_LENGTH = 4;

    private final File stateDir;
    private final DualRelayRooms rooms = new DualRelayRooms();
    private final Set<Socket> clients = Collections.newSetFromMap(new ConcurrentHashMap<Socket, Boolean>());
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicInteger peerSequence = new AtomicInteger(0);

    private volatile String bindHost = "0.0.0.0";
    private volatile SSLServerSocket serverSocket;
    private volatile ExecutorService workers;
    private volatile Thread acceptThread;
    private volatile String statusJson = stoppedJson(null);
    private volatile int port;
    private volatile String joinUrl;
    private volatile String fingerprint;
    private volatile List<String> addresses = Collections.emptyList();

    public CrocLanHostServer(File stateDir) {
        if (stateDir == null) throw new IllegalArgumentException("stateDir is required");
        this.stateDir = stateDir;
    }

    /** Interface to bind. Defaults to 0.0.0.0 so peers on the LAN can reach it. */
    public void setBindHost(String host) {
        if (host != null && !host.isEmpty()) this.bindHost = host;
    }

    public boolean isRunning() {
        return running.get();
    }

    public int getPort() {
        return port;
    }

    /** Immutable JSON snapshot compatible with the desktop `GET /api/lan-host`. */
    public String statusJson() {
        return statusJson;
    }

    /**
     * Starts the HTTPS listener. Port 0 asks the OS for an ephemeral port.
     * A bind failure is reported as {@code error} in the status snapshot and
     * rethrown, so the caller can show a reason instead of a silent no-op.
     */
    public synchronized void start(int requestedPort) throws IOException {
        if (running.get()) return;
        List<String> lanAddresses = enumerateLanAddresses();
        SslMaterial material;
        try {
            material = loadOrCreateKeyMaterial(stateDir, lanAddresses);
        } catch (IOException error) {
            statusJson = stoppedJson(error.getMessage() == null ? "Could not create the LAN Host certificate" : error.getMessage());
            throw error;
        } catch (Exception error) {
            String message = "Could not create the LAN Host certificate: " + error.getMessage();
            statusJson = stoppedJson(message);
            throw new IOException(message, error);
        }

        SSLServerSocket listener = null;
        try {
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(material.keyManagers.getKeyManagers(), null, null);
            listener = (SSLServerSocket) context.getServerSocketFactory().createServerSocket();
            listener.setReuseAddress(true);
            listener.bind(new InetSocketAddress(bindHost, requestedPort), 64);
            listener.setSoTimeout(ACCEPT_TIMEOUT_MS);
        } catch (Exception error) {
            closeQuietly(listener);
            String message = describeStartError(error, requestedPort);
            statusJson = stoppedJson(message);
            if (error instanceof IOException) throw (IOException) error;
            throw new IOException(message, error);
        }

        this.serverSocket = listener;
        this.port = listener.getLocalPort();
        this.addresses = lanAddresses;
        this.fingerprint = material.fingerprint;
        this.joinUrl = "https://" + lanAddresses.get(0) + ":" + this.port + "/";
        this.rooms.reset();
        this.peerSequence.set(0);
        this.workers = Executors.newCachedThreadPool(new DaemonThreadFactory("crocflow-lan-host-worker"));
        this.statusJson = runningJson();
        this.running.set(true);

        Thread thread = new Thread(new Runnable() {
            @Override
            public void run() {
                acceptLoop();
            }
        }, "crocflow-lan-host-accept");
        thread.setDaemon(true);
        this.acceptThread = thread;
        thread.start();
    }

    /**
     * Stops the listener and closes every peer socket, so no listening port or
     * WebSocket connection is left behind. Safe to call when already stopped.
     */
    public synchronized void stop() {
        running.set(false);
        SSLServerSocket listener = serverSocket;
        serverSocket = null;
        closeQuietly(listener);
        Thread thread = acceptThread;
        acceptThread = null;
        if (thread != null && thread != Thread.currentThread()) {
            try {
                thread.join(2_000);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
            }
        }
        for (Socket socket : new ArrayList<Socket>(clients)) {
            closeQuietly(socket);
        }
        clients.clear();
        ExecutorService pool = workers;
        workers = null;
        if (pool != null) pool.shutdownNow();
        rooms.reset();
        port = 0;
        joinUrl = null;
        fingerprint = null;
        addresses = Collections.emptyList();
        statusJson = stoppedJson(null);
    }

    // ---------------------------------------------------------------- accept

    private void acceptLoop() {
        while (running.get()) {
            SSLServerSocket listener = serverSocket;
            if (listener == null) break;
            final Socket socket;
            try {
                socket = listener.accept();
            } catch (SocketTimeoutException idle) {
                continue;
            } catch (IOException error) {
                if (running.get()) continue;
                break;
            }
            clients.add(socket);
            ExecutorService pool = workers;
            if (pool == null || pool.isShutdown()) {
                closeQuietly(socket);
                clients.remove(socket);
                continue;
            }
            try {
                pool.execute(new Runnable() {
                    @Override
                    public void run() {
                        handleConnection(socket);
                    }
                });
            } catch (RuntimeException rejected) {
                closeQuietly(socket);
                clients.remove(socket);
            }
        }
    }

    private void handleConnection(Socket socket) {
        boolean upgraded = false;
        try {
            socket.setSoTimeout(HANDSHAKE_TIMEOUT_MS);
            InputStream input = socket.getInputStream();
            OutputStream output = socket.getOutputStream();
            HttpRequest request = readRequest(input);
            if (request == null) return;

            if ("OPTIONS".equalsIgnoreCase(request.method)) {
                sendResponse(output, 204, "No Content", corsHeaders(request), null);
                return;
            }
            if ("/healthz".equals(request.path)) {
                Map<String, String> headers = corsHeaders(request);
                headers.put("Content-Type", "text/plain; charset=utf-8");
                sendResponse(output, 200, "OK", headers, "ok\n".getBytes(StandardCharsets.UTF_8));
                return;
            }
            if ("/api/lan-host".equals(request.path)) {
                Map<String, String> headers = corsHeaders(request);
                headers.put("Content-Type", "application/json; charset=utf-8");
                headers.put("Cache-Control", "no-store");
                sendResponse(output, 200, "OK", headers, statusJson().getBytes(StandardCharsets.UTF_8));
                return;
            }
            if ("/api/relays/status".equals(request.path)) {
                // Same shape as the desktop Bridge Server so a joined client's
                // relay panel keeps working; there are no public relays here.
                Map<String, String> headers = corsHeaders(request);
                headers.put("Content-Type", "application/json; charset=utf-8");
                headers.put("Cache-Control", "no-store");
                String body = "{\"publicRelays\":[],\"localDualRelay\":" + rooms.statsJson()
                    + ",\"allowedPorts\":[],\"configError\":null}";
                sendResponse(output, 200, "OK", headers, body.getBytes(StandardCharsets.UTF_8));
                return;
            }
            if ("/ws-dual".equals(request.path)) {
                upgraded = serveWebSocket(socket, request, input, output);
                return;
            }
            if ("/".equals(request.path)) {
                Map<String, String> headers = corsHeaders(request);
                headers.put("Content-Type", "text/html; charset=utf-8");
                headers.put("Cache-Control", "no-store");
                sendResponse(output, 200, "OK", headers, landingPage().getBytes(StandardCharsets.UTF_8));
                return;
            }
            Map<String, String> headers = corsHeaders(request);
            headers.put("Content-Type", "text/plain; charset=utf-8");
            sendResponse(output, 404, "Not Found", headers, "Not found\n".getBytes(StandardCharsets.UTF_8));
        } catch (IOException ignored) {
            // A client that disconnects mid-request or declines the self-signed
            // certificate is expected; the listener stays up.
        } finally {
            if (!upgraded) {
                clients.remove(socket);
                closeQuietly(socket);
            }
        }
    }

    // ------------------------------------------------------------- websocket

    private boolean serveWebSocket(Socket socket, HttpRequest request, InputStream input, OutputStream output)
            throws IOException {
        String upgrade = request.header("upgrade");
        String connection = request.header("connection");
        String key = request.header("sec-websocket-key");
        boolean isUpgrade = upgrade != null
            && upgrade.equalsIgnoreCase("websocket")
            && connection != null
            && connection.toLowerCase(Locale.ROOT).contains("upgrade")
            && key != null
            && !key.isEmpty();
        if (!isUpgrade) {
            sendPlain(output, request, 400, "Bad Request", "Expected a WebSocket upgrade request\n");
            return false;
        }
        if (!isAllowedWebSocketOrigin(request.header("origin"), request.header("host"), joinUrl)) {
            sendPlain(output, request, 403, "Forbidden", "WebSocket origin is not allowed\n");
            return false;
        }
        String version = request.header("sec-websocket-version");
        if (version != null && !"13".equals(version.trim())) {
            Map<String, String> headers = corsHeaders(request);
            headers.put("Sec-WebSocket-Version", "13");
            headers.put("Content-Type", "text/plain; charset=utf-8");
            sendResponse(output, 426, "Upgrade Required", headers, "Unsupported WebSocket version\n".getBytes(StandardCharsets.UTF_8));
            return false;
        }

        Map<String, String> query = parseQuery(request.query);
        String channel = query.get("channel");
        String room = query.get("room");
        if (!isValidChannel(channel) || !isValidRoomId(room)) {
            sendPlain(output, request, 400, "Bad Request", "Invalid channel or room\n");
            return false;
        }

        String accept = base64(sha1((key.trim() + WEBSOCKET_GUID).getBytes(StandardCharsets.US_ASCII)));
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 101 Switching Protocols\r\n");
        head.append("Upgrade: websocket\r\n");
        head.append("Connection: Upgrade\r\n");
        head.append("Sec-WebSocket-Accept: ").append(accept).append("\r\n");
        head.append("\r\n");
        output.write(head.toString().getBytes(StandardCharsets.US_ASCII));
        output.flush();

        // Paired sockets stay open while idle, so drop the handshake timeout.
        socket.setSoTimeout(0);
        WsPeer peer = new WsPeer("peer-" + peerSequence.incrementAndGet(), output);
        WsFrameReader reader = new WsFrameReader(input);
        rooms.join(channel, room, peer);
        try {
            while (running.get() && !socket.isClosed()) {
                WsMessage message = reader.read();
                if (message == null) break;
                if (message.opcode == WsFrameReader.OPCODE_CLOSE) {
                    try {
                        peer.sendFrame(WsFrameReader.OPCODE_CLOSE, closePayload(message.payload));
                    } catch (IOException ignored) {
                        // Peer is already gone.
                    }
                    break;
                }
                if (message.opcode == WsFrameReader.OPCODE_PING) {
                    peer.sendFrame(WsFrameReader.OPCODE_PONG, message.payload);
                    continue;
                }
                if (message.opcode == WsFrameReader.OPCODE_PONG) continue;
                if (message.opcode == WsFrameReader.OPCODE_TEXT) {
                    String text = new String(message.payload, StandardCharsets.UTF_8);
                    // RTT probe used by the Enhanced Mode relay context; answered
                    // on the sender's socket only, never relayed or counted.
                    if ("__ping__".equals(text)) {
                        peer.sendText("__pong__");
                        continue;
                    }
                    rooms.broadcast(peer, true, message.payload);
                } else if (message.opcode == WsFrameReader.OPCODE_BINARY) {
                    rooms.broadcast(peer, false, message.payload);
                }
            }
        } catch (IOException ignored) {
            // Client vanished or the host is stopping.
        } finally {
            rooms.leave(peer);
            clients.remove(socket);
            closeQuietly(socket);
        }
        return true;
    }

    private static byte[] closePayload(byte[] incoming) {
        // Echo the status code when the client sent one (RFC 6455 5.5.1).
        if (incoming != null && incoming.length >= 2) return new byte[]{incoming[0], incoming[1]};
        return new byte[0];
    }

    /**
     * Mirrors `isAllowedWebSocketOrigin` in server.ts: WebSocket upgrades bypass
     * CORS, so an upgrade is allowed only when it carries no Origin (native
     * clients, tests), comes from a native shell page, from a loopback page, or
     * from the host's own LAN origin.
     */
    static boolean isAllowedWebSocketOrigin(String originHeader, String hostHeader, String hostJoinUrl) {
        String origin = originHeader == null ? "" : originHeader.trim();
        if (origin.isEmpty()) return true;
        if (NATIVE_SHELL_ORIGINS.contains(origin)) return true;

        String lower = origin.toLowerCase(Locale.ROOT);
        String scheme;
        String rest;
        if (lower.startsWith("https://")) {
            scheme = "https";
            rest = origin.substring("https://".length());
        } else if (lower.startsWith("http://")) {
            scheme = "http";
            rest = origin.substring("http://".length());
        } else {
            return false;
        }
        int slash = rest.indexOf('/');
        if (slash >= 0) rest = rest.substring(0, slash);
        if (rest.isEmpty()) return false;
        String originHost = rest.toLowerCase(Locale.ROOT);

        String requestHost = hostHeader == null ? "" : hostHeader.trim().toLowerCase(Locale.ROOT);
        if (!requestHost.isEmpty() && originHost.equals(requestHost)) return true;

        String hostname = originHost;
        int colon = hostname.lastIndexOf(':');
        if (colon > 0 && hostname.indexOf(']') < colon) hostname = hostname.substring(0, colon);
        if (LOOPBACK_HOSTNAMES.contains(hostname)) return true;

        if (hostJoinUrl != null && !hostJoinUrl.isEmpty()) {
            String originText = scheme + "://" + rest;
            String hostLower = hostJoinUrl.toLowerCase(Locale.ROOT);
            if (hostLower.startsWith(originText.toLowerCase(Locale.ROOT))) {
                // Same host:port as the join URL (ignoring the trailing slash).
                String remainder = hostLower.substring(originText.length());
                if (remainder.isEmpty() || remainder.equals("/")) return true;
            }
        }
        return false;
    }

    static boolean isValidChannel(String channel) {
        return "alpha".equals(channel) || "beta".equals(channel);
    }

    /** Keep in sync with `isValidRoomId` in server/local-dual-relay.ts. */
    static boolean isValidRoomId(String room) {
        if (room == null) return false;
        int length = room.length();
        if (length < MIN_ROOM_ID_LENGTH || length > MAX_ROOM_ID_LENGTH) return false;
        for (int i = 0; i < length; i++) {
            char c = room.charAt(i);
            boolean ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
                || c == '_' || c == '-';
            if (!ok) return false;
        }
        return true;
    }

    // -------------------------------------------------------- dual relay rooms

    /**
     * Port of `LocalDualRelayNode` (server/local-dual-relay.ts): two isolated
     * channel tables keyed by room, broadcast to every other peer in the room,
     * and a `peer_count` JSON control frame on every join/leave.
     */
    static final class DualRelayRooms {
        private final Map<String, Map<String, Set<WsPeer>>> channels = new LinkedHashMap<String, Map<String, Set<WsPeer>>>();
        private final Map<String, long[]> metrics = new LinkedHashMap<String, long[]>();

        DualRelayRooms() {
            reset();
        }

        synchronized void reset() {
            channels.clear();
            metrics.clear();
            for (String channel : new String[]{"alpha", "beta"}) {
                channels.put(channel, new LinkedHashMap<String, Set<WsPeer>>());
                metrics.put(channel, new long[]{0L, 0L});
            }
        }

        void join(String channel, String room, WsPeer peer) {
            List<WsPeer> targets;
            String message;
            synchronized (this) {
                peer.channel = channel;
                peer.room = room;
                Map<String, Set<WsPeer>> byRoom = channels.get(channel);
                if (byRoom == null) return;
                Set<WsPeer> peers = byRoom.get(room);
                if (peers == null) {
                    peers = new LinkedHashSet<WsPeer>();
                    byRoom.put(room, peers);
                }
                peers.add(peer);
                targets = new ArrayList<WsPeer>(peers);
                message = peerCountMessage(channel, room, peers.size());
            }
            sendTextToAll(targets, message);
        }

        void leave(WsPeer peer) {
            String channel = peer.channel;
            String room = peer.room;
            if (channel == null || room == null) return;
            List<WsPeer> targets = null;
            String message = null;
            synchronized (this) {
                Map<String, Set<WsPeer>> byRoom = channels.get(channel);
                if (byRoom == null) return;
                Set<WsPeer> peers = byRoom.get(room);
                if (peers != null) {
                    peers.remove(peer);
                    if (peers.isEmpty()) {
                        byRoom.remove(room);
                    } else {
                        targets = new ArrayList<WsPeer>(peers);
                        message = peerCountMessage(channel, room, peers.size());
                    }
                }
                peer.channel = null;
                peer.room = null;
            }
            if (targets != null && message != null) sendTextToAll(targets, message);
        }

        void broadcast(WsPeer sender, boolean text, byte[] payload) {
            String channel = sender.channel;
            String room = sender.room;
            if (channel == null || room == null) return;
            List<WsPeer> targets = new ArrayList<WsPeer>();
            synchronized (this) {
                Map<String, Set<WsPeer>> byRoom = channels.get(channel);
                if (byRoom == null) return;
                Set<WsPeer> peers = byRoom.get(room);
                if (peers == null) return;
                for (WsPeer candidate : peers) {
                    if (candidate != sender) targets.add(candidate);
                }
                long[] counters = metrics.get(channel);
                if (counters != null) {
                    counters[0] += (long) payload.length * targets.size();
                    counters[1] += targets.size();
                }
            }
            int opcode = text ? WsFrameReader.OPCODE_TEXT : WsFrameReader.OPCODE_BINARY;
            for (WsPeer target : targets) {
                try {
                    target.sendFrame(opcode, payload);
                } catch (IOException ignored) {
                    // Stale socket; its own reader thread will clean it up.
                }
            }
        }

        synchronized String statsJson() {
            StringBuilder out = new StringBuilder("{\"alpha\":");
            appendChannelStats(out, "alpha");
            out.append(",\"beta\":");
            appendChannelStats(out, "beta");
            return out.append('}').toString();
        }

        private void appendChannelStats(StringBuilder out, String channel) {
            Map<String, Set<WsPeer>> byRoom = channels.get(channel);
            int connections = 0;
            for (Set<WsPeer> peers : byRoom.values()) connections += peers.size();
            long[] counters = metrics.get(channel);
            out.append("{\"online\":true,\"activeRooms\":").append(byRoom.size())
                .append(",\"activeConnections\":").append(connections)
                .append(",\"bytesRelayed\":").append(counters == null ? 0L : counters[0])
                .append(",\"chunksRelayed\":").append(counters == null ? 0L : counters[1])
                .append('}');
        }

        private static String peerCountMessage(String channel, String room, int count) {
            return "{\"type\":\"peer_count\",\"channel\":" + jsonString(channel)
                + ",\"roomId\":" + jsonString(room) + ",\"count\":" + count + "}";
        }

        private static void sendTextToAll(List<WsPeer> targets, String message) {
            for (WsPeer target : targets) {
                try {
                    target.sendText(message);
                } catch (IOException ignored) {
                    // Stale socket; its own reader thread will clean it up.
                }
            }
        }
    }

    /** One WebSocket peer. Frames are written under a lock so broadcasts never interleave. */
    static final class WsPeer {
        final String id;
        private final OutputStream output;
        private final Object writeLock = new Object();
        volatile String channel;
        volatile String room;

        WsPeer(String id, OutputStream output) {
            this.id = id;
            this.output = output;
        }

        void sendText(String text) throws IOException {
            sendFrame(WsFrameReader.OPCODE_TEXT, text.getBytes(StandardCharsets.UTF_8));
        }

        void sendFrame(int opcode, byte[] payload) throws IOException {
            synchronized (writeLock) {
                ByteArrayOutputStream frame = new ByteArrayOutputStream(payload.length + 10);
                frame.write(0x80 | (opcode & 0x0f));
                int length = payload.length;
                if (length < 126) {
                    frame.write(length);
                } else if (length < 65536) {
                    frame.write(126);
                    frame.write((length >> 8) & 0xff);
                    frame.write(length & 0xff);
                } else {
                    frame.write(127);
                    long longLength = length;
                    for (int shift = 56; shift >= 0; shift -= 8) {
                        frame.write((int) ((longLength >> shift) & 0xff));
                    }
                }
                frame.write(payload);
                output.write(frame.toByteArray());
                output.flush();
            }
        }
    }

    static final class WsMessage {
        final int opcode;
        final byte[] payload;

        WsMessage(int opcode, byte[] payload) {
            this.opcode = opcode;
            this.payload = payload;
        }
    }

    /**
     * RFC 6455 frame reader: server side, so client frames must be masked.
     * Reassembles fragmented data messages and returns control frames as-is.
     */
    static final class WsFrameReader {
        static final int OPCODE_CONTINUATION = 0x0;
        static final int OPCODE_TEXT = 0x1;
        static final int OPCODE_BINARY = 0x2;
        static final int OPCODE_CLOSE = 0x8;
        static final int OPCODE_PING = 0x9;
        static final int OPCODE_PONG = 0xA;

        private final InputStream input;

        WsFrameReader(InputStream input) {
            this.input = input;
        }

        WsMessage read() throws IOException {
            ByteArrayOutputStream assembled = null;
            int messageOpcode = -1;
            while (true) {
                int first = input.read();
                if (first < 0) return null;
                boolean fin = (first & 0x80) != 0;
                int opcode = first & 0x0f;
                int second = readByte();
                boolean masked = (second & 0x80) != 0;
                long length = second & 0x7f;
                if (length == 126) {
                    length = ((long) readByte() << 8) | readByte();
                } else if (length == 127) {
                    length = 0;
                    for (int i = 0; i < 8; i++) length = (length << 8) | readByte();
                }
                if (length < 0 || length > MAX_WEBSOCKET_MESSAGE_BYTES) {
                    throw new IOException("WebSocket frame is too large");
                }
                byte[] mask = null;
                if (masked) {
                    mask = readFully(4);
                }
                byte[] payload = readFully((int) length);
                if (mask != null) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                }

                if (opcode == OPCODE_CLOSE || opcode == OPCODE_PING || opcode == OPCODE_PONG) {
                    return new WsMessage(opcode, payload);
                }
                if (opcode == OPCODE_CONTINUATION) {
                    if (assembled == null) throw new IOException("Unexpected WebSocket continuation frame");
                    assembled.write(payload);
                } else if (opcode == OPCODE_TEXT || opcode == OPCODE_BINARY) {
                    if (assembled != null) throw new IOException("Interleaved WebSocket data frame");
                    messageOpcode = opcode;
                    assembled = new ByteArrayOutputStream();
                    assembled.write(payload);
                } else {
                    throw new IOException("Unsupported WebSocket opcode");
                }
                if (assembled.size() > MAX_WEBSOCKET_MESSAGE_BYTES) {
                    throw new IOException("WebSocket message is too large");
                }
                if (fin) return new WsMessage(messageOpcode, assembled.toByteArray());
            }
        }

        private int readByte() throws IOException {
            int value = input.read();
            if (value < 0) throw new IOException("Unexpected end of WebSocket stream");
            return value;
        }

        private byte[] readFully(int length) throws IOException {
            byte[] buffer = new byte[length];
            int offset = 0;
            while (offset < length) {
                int count = input.read(buffer, offset, length - offset);
                if (count < 0) throw new IOException("Unexpected end of WebSocket stream");
                offset += count;
            }
            return buffer;
        }
    }

    // ------------------------------------------------------------ http plumbing

    static final class HttpRequest {
        String method;
        String path;
        String query = "";
        final Map<String, String> headers = new LinkedHashMap<String, String>();

        String header(String name) {
            return headers.get(name);
        }
    }

    static HttpRequest readRequest(InputStream input) throws IOException {
        ByteArrayOutputStream head = new ByteArrayOutputStream();
        int state = 0;
        while (state < 4) {
            int value = input.read();
            if (value < 0) {
                if (head.size() == 0) return null;
                throw new IOException("Unexpected end of HTTP request");
            }
            head.write(value);
            if (head.size() > MAX_HEADER_BYTES) throw new IOException("HTTP headers are too large");
            if ((state == 0 || state == 2) && value == '\r') {
                state++;
            } else if ((state == 1 || state == 3) && value == '\n') {
                state++;
            } else {
                state = value == '\r' ? 1 : 0;
            }
        }
        String text = new String(head.toByteArray(), StandardCharsets.ISO_8859_1);
        String[] lines = text.split("\r\n");
        if (lines.length == 0) return null;
        String[] requestLine = lines[0].split(" ");
        if (requestLine.length < 2) throw new IOException("Malformed HTTP request line");
        HttpRequest request = new HttpRequest();
        request.method = requestLine[0];
        String target = requestLine[1];
        int queryStart = target.indexOf('?');
        if (queryStart >= 0) {
            request.path = target.substring(0, queryStart);
            request.query = target.substring(queryStart + 1);
        } else {
            request.path = target;
        }
        for (int i = 1; i < lines.length; i++) {
            int colon = lines[i].indexOf(':');
            if (colon <= 0) continue;
            String name = lines[i].substring(0, colon).trim().toLowerCase(Locale.ROOT);
            String value = lines[i].substring(colon + 1).trim();
            String existing = request.headers.get(name);
            request.headers.put(name, existing == null ? value : existing + ", " + value);
        }
        return request;
    }

    static Map<String, String> parseQuery(String query) {
        Map<String, String> result = new LinkedHashMap<String, String>();
        if (query == null || query.isEmpty()) return result;
        String[] pairs = query.split("&");
        for (String pair : pairs) {
            if (pair.isEmpty()) continue;
            int equals = pair.indexOf('=');
            String rawName = equals >= 0 ? pair.substring(0, equals) : pair;
            String rawValue = equals >= 0 ? pair.substring(equals + 1) : "";
            result.put(decodeQueryPart(rawName), decodeQueryPart(rawValue));
        }
        return result;
    }

    private static String decodeQueryPart(String value) {
        try {
            return URLDecoder.decode(value, "UTF-8");
        } catch (UnsupportedEncodingException impossible) {
            return value;
        } catch (IllegalArgumentException malformed) {
            return "";
        }
    }

    /** Narrow CORS mirror of server.ts: only native-shell origins are granted. */
    private static Map<String, String> corsHeaders(HttpRequest request) {
        Map<String, String> headers = new LinkedHashMap<String, String>();
        String origin = request.header("origin");
        if (origin != null && NATIVE_SHELL_ORIGINS.contains(origin)) {
            headers.put("Access-Control-Allow-Origin", origin);
            headers.put("Access-Control-Allow-Methods", "GET, OPTIONS");
            headers.put("Access-Control-Max-Age", "600");
            if ("true".equals(request.header("access-control-request-private-network"))) {
                headers.put("Access-Control-Allow-Private-Network", "true");
            }
        }
        headers.put("Vary", "Origin");
        return headers;
    }

    private static void sendPlain(OutputStream output, HttpRequest request, int status, String reason, String body)
            throws IOException {
        Map<String, String> headers = corsHeaders(request);
        headers.put("Content-Type", "text/plain; charset=utf-8");
        sendResponse(output, status, reason, headers, body.getBytes(StandardCharsets.UTF_8));
    }

    static void sendResponse(OutputStream output, int status, String reason, Map<String, String> headers, byte[] body)
            throws IOException {
        StringBuilder head = new StringBuilder();
        head.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n");
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            head.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
        }
        int length = body == null ? 0 : body.length;
        head.append("Content-Length: ").append(length).append("\r\n");
        head.append("Connection: close\r\n\r\n");
        output.write(head.toString().getBytes(StandardCharsets.ISO_8859_1));
        if (body != null && body.length > 0) output.write(body);
        output.flush();
    }

    private String landingPage() {
        // Reduced-scope host: the app bundle is not served on Android, so a
        // browser opening the join URL gets a short explanation instead of a
        // blank 404. The QR/join address is what peers enter in CrocFlow.
        StringBuilder html = new StringBuilder();
        html.append("<!doctype html><html lang=\"vi\"><head><meta charset=\"utf-8\">");
        html.append("<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">");
        html.append("<title>CrocFlow LAN Host</title>");
        html.append("<style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:2rem auto;padding:0 1rem;line-height:1.5}code{background:#eee;padding:.15rem .35rem;border-radius:.25rem}</style>");
        html.append("</head><body><h1>CrocFlow LAN Host (Android)</h1>");
        html.append("<p>Điện thoại này đang phát relay LAN cho Chế độ Nâng cao. Ứng dụng CrocFlow đã cài trên thiết bị của bạn có thể trỏ tới địa chỉ HTTPS bên dưới.</p>");
        html.append("<p>This phone is hosting the LAN relay for Enhanced Mode. Use your installed CrocFlow app pointed at the HTTPS address below.</p>");
        html.append("<p><code>").append(htmlEscape(joinUrl == null ? "" : joinUrl)).append("</code></p>");
        html.append("</body></html>");
        return html.toString();
    }

    private static String htmlEscape(String value) {
        return value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("\"", "&quot;");
    }

    // --------------------------------------------------------------- status

    private String runningJson() {
        StringBuilder out = new StringBuilder();
        out.append("{\"running\":true,\"joinUrl\":").append(jsonString(joinUrl));
        out.append(",\"addresses\":[");
        List<String> list = addresses;
        for (int i = 0; i < list.size(); i++) {
            if (i > 0) out.append(',');
            out.append(jsonString(list.get(i)));
        }
        out.append("],\"port\":").append(port);
        out.append(",\"host\":").append(jsonString(bindHost));
        out.append(",\"certFingerprint\":").append(jsonString(fingerprint));
        // Standard Mode hosting needs the Croc-wire relay, which Android does
        // not implement; the status shape stays identical with relay = null.
        out.append(",\"relay\":null}");
        return out.toString();
    }

    private static String stoppedJson(String error) {
        StringBuilder out = new StringBuilder();
        out.append("{\"running\":false,\"joinUrl\":null,\"addresses\":[],\"port\":null,");
        out.append("\"host\":null,\"certFingerprint\":null,\"relay\":null");
        if (error != null && !error.isEmpty()) out.append(",\"error\":").append(jsonString(error));
        out.append('}');
        return out.toString();
    }

    /** Status snapshot before the host has ever started (same shape as a stop). */
    public static String stoppedStatusJson() {
        return stoppedJson(null);
    }

    static String jsonString(String value) {
        if (value == null) return "null";
        StringBuilder out = new StringBuilder("\"");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"': out.append("\\\""); break;
                case '\\': out.append("\\\\"); break;
                case '\n': out.append("\\n"); break;
                case '\r': out.append("\\r"); break;
                case '\t': out.append("\\t"); break;
                default:
                    if (c < 0x20) out.append(String.format(Locale.ROOT, "\\u%04x", (int) c));
                    else out.append(c);
            }
        }
        return out.append('"').toString();
    }

    private static String describeStartError(Throwable error, int requestedPort) {
        if (error instanceof BindException) {
            return "Port " + requestedPort + " is already in use. Close the app using it and try again.";
        }
        String message = error.getMessage();
        return message == null || message.isEmpty() ? "LAN Host could not start" : message;
    }

    /** Every non-internal IPv4 address this device can be reached on. */
    static List<String> enumerateLanAddresses() {
        Set<String> found = new LinkedHashSet<String>();
        try {
            Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
            while (interfaces != null && interfaces.hasMoreElements()) {
                NetworkInterface networkInterface = interfaces.nextElement();
                if (!networkInterface.isUp() || networkInterface.isLoopback()) continue;
                Enumeration<InetAddress> inetAddresses = networkInterface.getInetAddresses();
                while (inetAddresses.hasMoreElements()) {
                    InetAddress address = inetAddresses.nextElement();
                    if (!(address instanceof Inet4Address)) continue;
                    if (address.isLoopbackAddress() || address.isLinkLocalAddress()) continue;
                    found.add(address.getHostAddress());
                }
            }
        } catch (Exception ignored) {
            // Fall back to loopback below.
        }
        if (found.isEmpty()) found.add("127.0.0.1");
        return new ArrayList<String>(found);
    }

    // ------------------------------------------------------------ certificate

    static final class SslMaterial {
        final KeyManagerFactory keyManagers;
        final String fingerprint;

        SslMaterial(KeyManagerFactory keyManagers, String fingerprint) {
            this.keyManagers = keyManagers;
            this.fingerprint = fingerprint;
        }
    }

    /**
     * Loads the persisted certificate when it still covers the current address
     * set, otherwise mints a new one with IP SANs for every LAN address. Reusing
     * the material keeps the browser certificate interstitial a
     * one-time-per-device event, exactly like the desktop LAN Host.
     */
    static SslMaterial loadOrCreateKeyMaterial(File dir, List<String> addresses) throws Exception {
        File keyStoreFile = new File(dir, KEYSTORE_FILE);
        File addressesFile = new File(dir, ADDRESSES_FILE);
        if (keyStoreFile.isFile() && addressesFile.isFile()) {
            try {
                String stored = new String(readAllBytes(addressesFile), StandardCharsets.UTF_8);
                List<String> storedAddresses = new ArrayList<String>();
                for (String line : stored.split("\n")) {
                    String trimmed = line.trim();
                    if (!trimmed.isEmpty()) storedAddresses.add(trimmed);
                }
                if (sameAddressSet(storedAddresses, addresses)) {
                    KeyStore existing = KeyStore.getInstance("PKCS12");
                    FileInputStream input = new FileInputStream(keyStoreFile);
                    try {
                        existing.load(input, KEYSTORE_PASSWORD);
                    } finally {
                        input.close();
                    }
                    Certificate certificate = existing.getCertificate(KEYSTORE_ALIAS);
                    if (certificate != null) {
                        KeyManagerFactory keyManagers =
                            KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
                        keyManagers.init(existing, KEYSTORE_PASSWORD);
                        return new SslMaterial(keyManagers, sha256Hex(certificate.getEncoded()));
                    }
                }
            } catch (Exception ignored) {
                // Missing, unreadable, or address-mismatched material: regenerate.
            }
        }

        KeyPairGenerator generator = KeyPairGenerator.getInstance("RSA");
        generator.initialize(2048);
        KeyPair keyPair = generator.generateKeyPair();
        byte[] certificateDer = buildCertificateDer(keyPair, CERT_COMMON_NAME, addresses);
        X509Certificate certificate = (X509Certificate) CertificateFactory.getInstance("X.509")
            .generateCertificate(new ByteArrayInputStream(certificateDer));

        KeyStore keyStore = KeyStore.getInstance("PKCS12");
        keyStore.load(null, null);
        keyStore.setKeyEntry(KEYSTORE_ALIAS, keyPair.getPrivate(), KEYSTORE_PASSWORD, new Certificate[]{certificate});

        if (!dir.isDirectory() && !dir.mkdirs()) {
            throw new IOException("Cannot create the LAN Host certificate directory");
        }
        ByteArrayOutputStream keyStoreBytes = new ByteArrayOutputStream();
        keyStore.store(keyStoreBytes, KEYSTORE_PASSWORD);
        writeAllBytes(keyStoreFile, keyStoreBytes.toByteArray());

        StringBuilder addressList = new StringBuilder();
        for (String address : addresses) addressList.append(address).append('\n');
        writeAllBytes(addressesFile, addressList.toString().getBytes(StandardCharsets.UTF_8));

        KeyManagerFactory keyManagers =
            KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
        keyManagers.init(keyStore, KEYSTORE_PASSWORD);
        return new SslMaterial(keyManagers, sha256Hex(certificateDer));
    }

    private static boolean sameAddressSet(List<String> left, List<String> right) {
        if (left.size() != right.size()) return false;
        List<String> a = new ArrayList<String>(left);
        List<String> b = new ArrayList<String>(right);
        Collections.sort(a);
        Collections.sort(b);
        return a.equals(b);
    }

    /**
     * Builds a minimal self-signed X.509 v3 certificate with DER directly: the
     * JDK exposes no public certificate builder and the Android APK must not
     * pull in a new dependency for this. SAN carries localhost plus every LAN
     * IP so browsers accept it after the one-time interstitial.
     */
    static byte[] buildCertificateDer(KeyPair keyPair, String commonName, List<String> ipAddresses) throws Exception {
        byte[] signatureAlgorithm = derAlgorithm("1.2.840.113549.1.1.11"); // sha256WithRSAEncryption
        byte[] name = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8(commonName))));
        Date now = new Date();
        Date notAfter = new Date(now.getTime() + 3650L * 24L * 3600L * 1000L);
        byte[] validity = derSeq(derUtcTime(now), derUtcTime(notAfter));
        byte[] subjectPublicKeyInfo = keyPair.getPublic().getEncoded();

        List<byte[]> extensions = new ArrayList<byte[]>();
        // basicConstraints: critical, CA=false
        extensions.add(derSeq(derOid("2.5.29.19"), derBoolean(true), derOctetString(derSeq())));
        // keyUsage: critical, digitalSignature + keyEncipherment
        extensions.add(derSeq(derOid("2.5.29.15"), derBoolean(true),
            derOctetString(derBitString(new byte[]{(byte) 0xa0}, 5))));
        // extKeyUsage: serverAuth
        extensions.add(derSeq(derOid("2.5.29.37"), derOctetString(derSeq(derOid("1.3.6.1.5.5.7.3.1")))));
        // subjectAltName: DNS localhost + every IP (loopback and LAN)
        List<byte[]> generalNames = new ArrayList<byte[]>();
        generalNames.add(derContext(2, false, "localhost".getBytes(StandardCharsets.US_ASCII)));
        List<String> ips = new ArrayList<String>();
        ips.add("127.0.0.1");
        ips.add("::1");
        for (String address : ipAddresses) {
            if (!ips.contains(address)) ips.add(address);
        }
        for (String ip : ips) {
            if (!looksLikeIpLiteral(ip)) continue;
            generalNames.add(derContext(7, false, InetAddress.getByName(ip).getAddress()));
        }
        extensions.add(derSeq(derOid("2.5.29.17"),
            derOctetString(derSeq(generalNames.toArray(new byte[generalNames.size()][])))));
        byte[] extensionBlock = derContext(3, true, derSeq(extensions.toArray(new byte[extensions.size()][])));

        byte[] tbsCertificate = derSeq(
            derContext(0, true, derInteger(BigInteger.valueOf(2))), // v3
            derInteger(new BigInteger(63, new SecureRandom()).setBit(62)),
            signatureAlgorithm,
            name,
            validity,
            name,
            subjectPublicKeyInfo,
            extensionBlock);

        Signature signer = Signature.getInstance("SHA256withRSA");
        signer.initSign(keyPair.getPrivate());
        signer.update(tbsCertificate);
        byte[] signature = signer.sign();
        return derSeq(tbsCertificate, signatureAlgorithm, derBitString(signature, 0));
    }

    private static boolean looksLikeIpLiteral(String value) {
        if (value == null || value.isEmpty()) return false;
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            boolean allowed = (c >= '0' && c <= '9') || c == '.' || c == ':' || (c >= 'a' && c <= 'f')
                || (c >= 'A' && c <= 'F');
            if (!allowed) return false;
        }
        return true;
    }

    // --- tiny DER writer (definite lengths only, as X.509 needs) ---

    private static byte[] derConcat(byte[]... parts) {
        int length = 0;
        for (byte[] part : parts) length += part.length;
        byte[] out = new byte[length];
        int offset = 0;
        for (byte[] part : parts) {
            System.arraycopy(part, 0, out, offset, part.length);
            offset += part.length;
        }
        return out;
    }

    private static byte[] derTlv(int tag, byte[] content) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(tag);
        int length = content.length;
        if (length < 0x80) {
            out.write(length);
        } else if (length < 0x100) {
            out.write(0x81);
            out.write(length);
        } else if (length < 0x10000) {
            out.write(0x82);
            out.write((length >> 8) & 0xff);
            out.write(length & 0xff);
        } else {
            out.write(0x83);
            out.write((length >> 16) & 0xff);
            out.write((length >> 8) & 0xff);
            out.write(length & 0xff);
        }
        out.write(content, 0, content.length);
        return out.toByteArray();
    }

    private static byte[] derSeq(byte[]... parts) {
        return derTlv(0x30, derConcat(parts));
    }

    private static byte[] derSet(byte[]... parts) {
        return derTlv(0x31, derConcat(parts));
    }

    private static byte[] derInteger(BigInteger value) {
        return derTlv(0x02, value.toByteArray());
    }

    private static byte[] derOid(String dotted) {
        String[] parts = dotted.split("\\.");
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        out.write(Integer.parseInt(parts[0]) * 40 + Integer.parseInt(parts[1]));
        for (int i = 2; i < parts.length; i++) {
            long value = Long.parseLong(parts[i]);
            Deque<Integer> stack = new ArrayDeque<Integer>();
            stack.push((int) (value & 0x7f));
            value >>= 7;
            while (value > 0) {
                stack.push((int) ((value & 0x7f) | 0x80));
                value >>= 7;
            }
            for (Integer octet : stack) out.write(octet.intValue());
        }
        return derTlv(0x06, out.toByteArray());
    }

    private static byte[] derUtf8(String value) {
        return derTlv(0x0c, value.getBytes(StandardCharsets.UTF_8));
    }

    private static byte[] derUtcTime(Date date) {
        SimpleDateFormat format = new SimpleDateFormat("yyMMddHHmmss'Z'", Locale.ROOT);
        format.setTimeZone(TimeZone.getTimeZone("UTC"));
        return derTlv(0x17, format.format(date).getBytes(StandardCharsets.US_ASCII));
    }

    private static byte[] derBitString(byte[] content, int unusedBits) {
        return derTlv(0x03, derConcat(new byte[]{(byte) unusedBits}, content));
    }

    private static byte[] derOctetString(byte[] content) {
        return derTlv(0x04, content);
    }

    private static byte[] derBoolean(boolean value) {
        return derTlv(0x01, new byte[]{(byte) (value ? 0xff : 0x00)});
    }

    private static byte[] derContext(int number, boolean constructed, byte[] content) {
        return derTlv((constructed ? 0xa0 : 0x80) | number, content);
    }

    private static byte[] derAlgorithm(String oid) {
        return derSeq(derOid(oid), derTlv(0x05, new byte[0]));
    }

    // --------------------------------------------------------------- helpers

    private static byte[] sha1(byte[] input) throws IOException {
        try {
            return MessageDigest.getInstance("SHA-1").digest(input);
        } catch (Exception error) {
            throw new IOException("SHA-1 is unavailable", error);
        }
    }

    private static String sha256Hex(byte[] input) throws IOException {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(input);
            StringBuilder out = new StringBuilder(digest.length * 2);
            for (byte value : digest) {
                out.append(Character.forDigit((value >> 4) & 0x0f, 16));
                out.append(Character.forDigit(value & 0x0f, 16));
            }
            return out.toString();
        } catch (Exception error) {
            throw new IOException("SHA-256 is unavailable", error);
        }
    }

    /** Minimal base64 encoder so the core stays on Java 8 / Android API level APIs. */
    static String base64(byte[] data) {
        final String alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        StringBuilder out = new StringBuilder(((data.length + 2) / 3) * 4);
        int i = 0;
        while (i + 2 < data.length) {
            int chunk = ((data[i] & 0xff) << 16) | ((data[i + 1] & 0xff) << 8) | (data[i + 2] & 0xff);
            out.append(alphabet.charAt((chunk >> 18) & 63));
            out.append(alphabet.charAt((chunk >> 12) & 63));
            out.append(alphabet.charAt((chunk >> 6) & 63));
            out.append(alphabet.charAt(chunk & 63));
            i += 3;
        }
        int remaining = data.length - i;
        if (remaining == 1) {
            int chunk = (data[i] & 0xff) << 16;
            out.append(alphabet.charAt((chunk >> 18) & 63));
            out.append(alphabet.charAt((chunk >> 12) & 63));
            out.append("==");
        } else if (remaining == 2) {
            int chunk = ((data[i] & 0xff) << 16) | ((data[i + 1] & 0xff) << 8);
            out.append(alphabet.charAt((chunk >> 18) & 63));
            out.append(alphabet.charAt((chunk >> 12) & 63));
            out.append(alphabet.charAt((chunk >> 6) & 63));
            out.append('=');
        }
        return out.toString();
    }

    private static byte[] readAllBytes(File file) throws IOException {
        FileInputStream input = new FileInputStream(file);
        try {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            int count;
            while ((count = input.read(buffer)) != -1) out.write(buffer, 0, count);
            return out.toByteArray();
        } finally {
            input.close();
        }
    }

    private static void writeAllBytes(File file, byte[] bytes) throws IOException {
        FileOutputStream output = new FileOutputStream(file);
        try {
            output.write(bytes);
            output.flush();
        } finally {
            output.close();
        }
    }

    private static void closeQuietly(SSLServerSocket socket) {
        if (socket == null) return;
        try {
            socket.close();
        } catch (IOException ignored) {
            // Already closed.
        }
    }

    private static void closeQuietly(Socket socket) {
        if (socket == null) return;
        try {
            socket.close();
        } catch (IOException ignored) {
            // Already closed.
        }
    }

    private static final class DaemonThreadFactory implements ThreadFactory {
        private final String prefix;

        DaemonThreadFactory(String prefix) {
            this.prefix = prefix;
        }

        @Override
        public Thread newThread(Runnable runnable) {
            Thread thread = new Thread(runnable, prefix);
            thread.setDaemon(true);
            return thread;
        }
    }
}
