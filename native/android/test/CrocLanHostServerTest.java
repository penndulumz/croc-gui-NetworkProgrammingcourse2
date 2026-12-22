package app.crocflow.mobile;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.security.cert.X509Certificate;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * JVM harness for the Android LAN Host server core.
 *
 * <p>Plain `main`-style checks over the real HTTPS listener: no Android SDK, no
 * JUnit, no extra dependency. Run from the Node test
 * `server/lan-host-android.test.ts`, which compiles the sources with `javac`
 * and asserts the `PASS <scenario>` lines below.
 */
public final class CrocLanHostServerTest {
    private static final String WS_KEY = "dGhlIHNhbXBsZSBub25jZQ==";
    // RFC 6455 section 1.3 worked example for the key above.
    private static final String WS_ACCEPT = "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=";

    private static int failures = 0;

    public static void main(String[] args) throws Exception {
        File root = new File(System.getProperty("java.io.tmpdir"), "crocflow-lan-host-jvm-" + System.nanoTime());
        if (!root.mkdirs()) throw new IOException("Cannot create test directory " + root);

        // One state directory for every scenario: the certificate (and its RSA
        // key pair) is generated once and reused, which keeps the harness fast
        // enough to run inside the JS suite.
        run("https-status", root, new Check() { public void run(File dir) throws Exception { httpsStatus(dir); } });
        run("websocket-upgrade", root, new Check() { public void run(File dir) throws Exception { websocketUpgrade(dir); } });
        run("peer-pairing", root, new Check() { public void run(File dir) throws Exception { peerPairing(dir); } });
        run("ping-pong", root, new Check() { public void run(File dir) throws Exception { pingPong(dir); } });
        run("cert-reuse", root, new Check() { public void run(File dir) throws Exception { certReuse(dir); } });
        run("socket-cleanup", root, new Check() { public void run(File dir) throws Exception { socketCleanup(dir); } });

        if (failures > 0) {
            System.out.println("FAILED " + failures);
            System.exit(1);
        }
        deleteRecursively(root);
        System.out.println("ALL PASS");
    }

    private static void deleteRecursively(File file) {
        File[] children = file.listFiles();
        if (children != null) {
            for (File child : children) deleteRecursively(child);
        }
        // Best effort: the OS may still hold a handle on Windows.
        if (!file.delete()) file.deleteOnExit();
    }

    private interface Check {
        void run(File dir) throws Exception;
    }

    private static void run(String name, File dir, Check check) {
        try {
            dir.mkdirs();
            check.run(dir);
            System.out.println("PASS " + name);
        } catch (Throwable error) {
            failures++;
            System.out.println("FAIL " + name + ": " + error);
            error.printStackTrace(System.out);
        }
    }

    // ------------------------------------------------------------- scenarios

    private static void httpsStatus(File dir) throws Exception {
        CrocLanHostServer server = startServer(dir);
        try {
            int port = server.getPort();
            HttpResponse health = httpGet(port, "/healthz", null);
            assertEquals(200, health.status, "healthz status");
            assertEquals("ok\n", health.body, "healthz body");

            HttpResponse status = httpGet(port, "/api/lan-host", null);
            assertEquals(200, status.status, "lan-host status code");
            assertContains(status.body, "\"running\":true", "status running");
            String joinUrl = extractString(status.body, "joinUrl");
            assertTrue(joinUrl.startsWith("https://"), "joinUrl is HTTPS: " + joinUrl);
            assertTrue(joinUrl.endsWith(":" + port + "/"), "joinUrl carries the bound port: " + joinUrl);
            assertContains(status.body, "\"port\":" + port, "status port");
            assertContains(status.body, "\"host\":\"127.0.0.1\"", "status bind host");
            assertContains(status.body, "\"addresses\":[\"", "status lists reachable addresses");
            assertContains(status.body, "\"relay\":null", "status relay is null on Android");
            assertContains(status.body, "\"certFingerprint\":\"", "status fingerprint");
            assertTrue(status.headers.get("content-type").startsWith("application/json"), "status content type");
            assertEquals("no-store", status.headers.get("cache-control"), "status cache control");

            // A plain GET on the WebSocket path is not an upgrade.
            HttpResponse notUpgrade = httpGet(port, "/ws-dual?channel=alpha&room=room-aaaa", null);
            assertEquals(400, notUpgrade.status, "non-upgrade GET is rejected");

            // The joined client's relay panel reads the same counters as desktop.
            HttpResponse relays = httpGet(port, "/api/relays/status", null);
            assertEquals(200, relays.status, "relay status code");
            assertContains(relays.body, "\"localDualRelay\":{\"alpha\":", "relay status alpha");
            assertContains(relays.body, "\"beta\":", "relay status beta");
            assertContains(relays.body, "\"online\":true", "relay status online");

            // Native-shell pages get a CORS grant; arbitrary LAN origins do not.
            Map<String, String> androidOrigin = new LinkedHashMap<String, String>();
            androidOrigin.put("Origin", "http://localhost");
            HttpResponse cors = httpGet(port, "/api/lan-host", androidOrigin);
            assertEquals("http://localhost", cors.headers.get("access-control-allow-origin"), "native CORS grant");
            Map<String, String> webOrigin = new LinkedHashMap<String, String>();
            webOrigin.put("Origin", "http://192.168.1.20");
            HttpResponse noCors = httpGet(port, "/api/lan-host", webOrigin);
            assertTrue(noCors.headers.get("access-control-allow-origin") == null, "no CORS for web origins");
        } finally {
            server.stop();
        }
        assertTrue(!server.isRunning(), "server stopped");
        assertContains(server.statusJson(), "\"running\":false", "stopped status");
    }

    private static void websocketUpgrade(File dir) throws Exception {
        CrocLanHostServer server = startServer(dir);
        try {
            int port = server.getPort();

            // A page from another origin must not use the host as a relay proxy.
            String rejected = rawUpgrade(port, "https://evil.example.com");
            assertContains(rejected, "HTTP/1.1 403", "cross-origin upgrade rejected");

            // No Origin (native app / test client) and same-origin are accepted.
            WsClient client = WsClient.connect(port, "/ws-dual?channel=alpha&room=room-aaaa&role=sender", null);
            assertEquals("websocket", client.responseHeaders.get("upgrade"), "upgrade header");
            assertEquals(WS_ACCEPT, client.responseHeaders.get("sec-websocket-accept"), "RFC 6455 accept key");

            WsMessage first = client.readMessage(2_000);
            assertTrue(first != null && first.opcode == 0x1, "first frame is text peer_count");
            String text = new String(first.payload, StandardCharsets.UTF_8);
            assertEquals(
                "{\"type\":\"peer_count\",\"channel\":\"alpha\",\"roomId\":\"room-aaaa\",\"count\":1}",
                text,
                "peer_count on join");
            client.close();

            // Same-origin page served by the host itself is allowed too.
            Map<String, String> sameOrigin = new LinkedHashMap<String, String>();
            sameOrigin.put("Origin", "https://127.0.0.1:" + port);
            WsClient same = WsClient.connect(port, "/ws-dual?channel=beta&room=room-bbbb", sameOrigin);
            assertTrue(same.accepted, "same-origin upgrade accepted");
            same.close();

            // Invalid channel / room are rejected before the upgrade.
            String badRoom = rawUpgrade(port, null, "/ws-dual?channel=alpha&room=no");
            assertContains(badRoom, "HTTP/1.1 400", "short room id rejected");
            String badChannel = rawUpgrade(port, null, "/ws-dual?channel=gamma&room=room-aaaa");
            assertContains(badChannel, "HTTP/1.1 400", "unknown channel rejected");
        } finally {
            server.stop();
        }
    }

    private static void peerPairing(File dir) throws Exception {
        CrocLanHostServer server = startServer(dir);
        try {
            int port = server.getPort();
            WsClient a = WsClient.connect(port, "/ws-dual?channel=alpha&room=room-pair&role=sender", null);
            assertContains(text(a.readMessage(2_000)), "\"count\":1", "A sees 1 peer");

            WsClient b = WsClient.connect(port, "/ws-dual?channel=alpha&room=room-pair&role=receiver", null);
            assertContains(text(a.readMessage(2_000)), "\"count\":2", "A sees 2 peers");
            assertContains(text(b.readMessage(2_000)), "\"count\":2", "B sees 2 peers");

            // Text frames are forwarded to the other peer only.
            a.sendText("{\"type\":\"pake-init\",\"nonce\":\"abc\"}");
            WsMessage relayed = b.readMessage(2_000);
            assertTrue(relayed != null && relayed.opcode == 0x1, "B receives a text frame");
            assertEquals("{\"type\":\"pake-init\",\"nonce\":\"abc\"}", text(relayed), "text forwarded verbatim");
            assertTrue(a.readMessage(250) == null, "sender does not get its own frame back");

            // Binary frames keep their opcode and bytes.
            byte[] payload = new byte[]{0, 1, 2, (byte) 0xff, 127, (byte) 0x80, 42};
            a.sendBinary(payload);
            WsMessage binary = b.readMessage(2_000);
            assertTrue(binary != null && binary.opcode == 0x2, "B receives a binary frame");
            assertTrue(Arrays.equals(payload, binary.payload), "binary forwarded verbatim");

            // The beta channel is isolated from alpha even with the same room id.
            WsClient beta = WsClient.connect(port, "/ws-dual?channel=beta&room=room-pair&role=sender", null);
            String betaCount = text(beta.readMessage(2_000));
            assertContains(betaCount, "\"channel\":\"beta\"", "beta peer_count channel");
            assertContains(betaCount, "\"count\":1", "beta is its own room table");
            a.sendText("alpha-only");
            assertEquals("alpha-only", text(b.readMessage(2_000)), "B gets alpha traffic");
            assertTrue(beta.readMessage(250) == null, "beta never sees alpha traffic");

            // A peer leaving updates the remaining peer's count.
            b.close();
            assertContains(text(a.readMessage(2_000)), "\"count\":1", "A sees B leave");
            beta.close();
            a.close();
        } finally {
            server.stop();
        }
    }

    private static void pingPong(File dir) throws Exception {
        CrocLanHostServer server = startServer(dir);
        try {
            int port = server.getPort();
            WsClient a = WsClient.connect(port, "/ws-dual?channel=alpha&room=room-ping&role=sender", null);
            WsClient b = WsClient.connect(port, "/ws-dual?channel=alpha&room=room-ping&role=receiver", null);
            a.readMessage(2_000);
            a.readMessage(2_000);
            b.readMessage(2_000);

            a.sendText("__ping__");
            WsMessage pong = a.readMessage(2_000);
            assertTrue(pong != null && pong.opcode == 0x1, "pong is a text frame");
            assertEquals("__pong__", text(pong), "ping answered with pong");
            assertTrue(b.readMessage(250) == null, "ping is not broadcast to the peer");

            // A protocol-level ping control frame is answered with pong too.
            a.sendFrame(0x9, new byte[]{1, 2, 3});
            WsMessage controlPong = a.readMessage(2_000);
            assertTrue(controlPong != null && controlPong.opcode == 0xA, "control pong opcode");
            assertTrue(Arrays.equals(new byte[]{1, 2, 3}, controlPong.payload), "control pong echoes payload");

            a.close();
            b.close();
        } finally {
            server.stop();
        }
    }

    private static void certReuse(File dir) throws Exception {
        CrocLanHostServer first = startServer(dir);
        String firstFingerprint;
        byte[] firstCertificate;
        try {
            firstFingerprint = extractString(first.statusJson(), "certFingerprint");
            firstCertificate = servedCertificate(first.getPort()).getEncoded();
            X509Certificate parsed = servedCertificate(first.getPort());
            List<String> sans = new ArrayList<String>();
            for (List<?> entry : parsed.getSubjectAlternativeNames()) {
                sans.add(String.valueOf(entry.get(0)) + ":" + String.valueOf(entry.get(1)));
            }
            assertTrue(sans.contains("2:localhost"), "cert SAN includes localhost: " + sans);
            assertTrue(sans.contains("7:127.0.0.1"), "cert SAN includes 127.0.0.1: " + sans);
            parsed.checkValidity();
        } finally {
            first.stop();
        }

        CrocLanHostServer second = startServer(dir);
        try {
            String secondFingerprint = extractString(second.statusJson(), "certFingerprint");
            byte[] secondCertificate = servedCertificate(second.getPort()).getEncoded();
            assertEquals(firstFingerprint, secondFingerprint, "fingerprint reused across restarts");
            assertTrue(Arrays.equals(firstCertificate, secondCertificate), "persisted certificate is served again");
            assertTrue(new File(dir, "lan-host.p12").isFile(), "keystore is persisted on disk");
        } finally {
            second.stop();
        }
    }

    private static void socketCleanup(File dir) throws Exception {
        CrocLanHostServer server = startServer(dir);
        int port = server.getPort();
        WsClient a = WsClient.connect(port, "/ws-dual?channel=alpha&room=room-stop&role=sender", null);
        WsClient b = WsClient.connect(port, "/ws-dual?channel=alpha&room=room-stop&role=receiver", null);
        a.readMessage(2_000);
        b.readMessage(2_000);

        server.stop();
        assertTrue(!server.isRunning(), "server reports stopped");
        assertTrue(a.awaitClosed(3_000), "peer A socket closed on stop");
        assertTrue(b.awaitClosed(3_000), "peer B socket closed on stop");

        // The listening port is really free again: re-bind it immediately.
        ServerSocket probe = new ServerSocket();
        probe.setReuseAddress(true);
        try {
            probe.bind(new java.net.InetSocketAddress(InetAddress.getByName("127.0.0.1"), port), 1);
        } finally {
            probe.close();
        }

        // A stopped host can be started again on the same state directory.
        server.start(0);
        try {
            assertTrue(server.isRunning(), "restart works after stop");
            assertEquals(200, httpGet(server.getPort(), "/healthz", null).status, "healthz after restart");
        } finally {
            server.stop();
        }
    }

    // -------------------------------------------------------------- fixtures

    private static CrocLanHostServer startServer(File dir) throws Exception {
        CrocLanHostServer server = new CrocLanHostServer(dir);
        // Loopback keeps the harness hermetic (no OS firewall prompt) and does
        // not change the server behaviour under test.
        server.setBindHost("127.0.0.1");
        server.start(0);
        assertTrue(server.isRunning(), "server is running");
        return server;
    }

    private static SSLContext trustAll() throws Exception {
        SSLContext context = SSLContext.getInstance("TLS");
        context.init(null, new TrustManager[]{new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType) {
            }

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType) {
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
            }
        }}, null);
        return context;
    }

    private static X509Certificate servedCertificate(int port) throws Exception {
        SSLSocket socket = (SSLSocket) trustAll().getSocketFactory().createSocket("127.0.0.1", port);
        try {
            socket.startHandshake();
            Certificate[] chain = socket.getSession().getPeerCertificates();
            return (X509Certificate) chain[0];
        } finally {
            socket.close();
        }
    }

    private static final class HttpResponse {
        int status;
        String body;
        final Map<String, String> headers = new LinkedHashMap<String, String>();
    }

    private static HttpResponse httpGet(int port, String path, Map<String, String> extraHeaders) throws Exception {
        SSLSocket socket = (SSLSocket) trustAll().getSocketFactory().createSocket("127.0.0.1", port);
        try {
            socket.setSoTimeout(5_000);
            OutputStream out = socket.getOutputStream();
            StringBuilder request = new StringBuilder();
            request.append("GET ").append(path).append(" HTTP/1.1\r\n");
            request.append("Host: 127.0.0.1:").append(port).append("\r\n");
            if (extraHeaders != null) {
                for (Map.Entry<String, String> entry : extraHeaders.entrySet()) {
                    request.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
                }
            }
            request.append("\r\n");
            out.write(request.toString().getBytes(StandardCharsets.US_ASCII));
            out.flush();

            InputStream in = socket.getInputStream();
            String head = readHead(in);
            String[] lines = head.split("\r\n");
            HttpResponse response = new HttpResponse();
            response.status = Integer.parseInt(lines[0].split(" ")[1]);
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon <= 0) continue;
                response.headers.put(
                    lines[i].substring(0, colon).trim().toLowerCase(),
                    lines[i].substring(colon + 1).trim());
            }
            int length = Integer.parseInt(response.headers.containsKey("content-length")
                ? response.headers.get("content-length") : "0");
            response.body = new String(readFully(in, length), StandardCharsets.UTF_8);
            return response;
        } finally {
            socket.close();
        }
    }

    /** Opens a raw upgrade request and returns the response head (no WebSocket loop). */
    private static String rawUpgrade(int port, String origin) throws Exception {
        return rawUpgrade(port, origin, "/ws-dual?channel=alpha&room=room-aaaa");
    }

    private static String rawUpgrade(int port, String origin, String path) throws Exception {
        SSLSocket socket = (SSLSocket) trustAll().getSocketFactory().createSocket("127.0.0.1", port);
        try {
            socket.setSoTimeout(5_000);
            OutputStream out = socket.getOutputStream();
            out.write(upgradeRequest(port, path, origin).getBytes(StandardCharsets.US_ASCII));
            out.flush();
            return readHead(socket.getInputStream());
        } finally {
            socket.close();
        }
    }

    private static String upgradeRequest(int port, String path, String origin) {
        StringBuilder request = new StringBuilder();
        request.append("GET ").append(path).append(" HTTP/1.1\r\n");
        request.append("Host: 127.0.0.1:").append(port).append("\r\n");
        request.append("Upgrade: websocket\r\n");
        request.append("Connection: Upgrade\r\n");
        request.append("Sec-WebSocket-Key: ").append(WS_KEY).append("\r\n");
        request.append("Sec-WebSocket-Version: 13\r\n");
        if (origin != null) request.append("Origin: ").append(origin).append("\r\n");
        request.append("\r\n");
        return request.toString();
    }

    private static String readHead(InputStream in) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        int state = 0;
        while (state < 4) {
            int value = in.read();
            if (value < 0) break;
            out.write(value);
            if ((state == 0 || state == 2) && value == '\r') state++;
            else if ((state == 1 || state == 3) && value == '\n') state++;
            else state = value == '\r' ? 1 : 0;
        }
        return new String(out.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    private static byte[] readFully(InputStream in, int length) throws IOException {
        byte[] buffer = new byte[length];
        int offset = 0;
        while (offset < length) {
            int count = in.read(buffer, offset, length - offset);
            if (count < 0) throw new IOException("Unexpected end of stream");
            offset += count;
        }
        return buffer;
    }

    private static final class WsMessage {
        final int opcode;
        final byte[] payload;

        WsMessage(int opcode, byte[] payload) {
            this.opcode = opcode;
            this.payload = payload;
        }
    }

    /** Minimal WebSocket client: masked frames out, unmasked frames in. */
    private static final class WsClient {
        final SSLSocket socket;
        final InputStream input;
        final OutputStream output;
        final Map<String, String> responseHeaders = new LinkedHashMap<String, String>();
        boolean accepted;

        private WsClient(SSLSocket socket) throws IOException {
            this.socket = socket;
            this.input = socket.getInputStream();
            this.output = socket.getOutputStream();
        }

        static WsClient connect(int port, String path, Map<String, String> extraHeaders) throws Exception {
            SSLSocket socket = (SSLSocket) trustAll().getSocketFactory().createSocket("127.0.0.1", port);
            socket.setSoTimeout(5_000);
            WsClient client = new WsClient(socket);
            StringBuilder request = new StringBuilder();
            request.append("GET ").append(path).append(" HTTP/1.1\r\n");
            request.append("Host: 127.0.0.1:").append(port).append("\r\n");
            request.append("Upgrade: websocket\r\n");
            request.append("Connection: Upgrade\r\n");
            request.append("Sec-WebSocket-Key: ").append(WS_KEY).append("\r\n");
            request.append("Sec-WebSocket-Version: 13\r\n");
            if (extraHeaders != null) {
                for (Map.Entry<String, String> entry : extraHeaders.entrySet()) {
                    request.append(entry.getKey()).append(": ").append(entry.getValue()).append("\r\n");
                }
            }
            request.append("\r\n");
            client.output.write(request.toString().getBytes(StandardCharsets.US_ASCII));
            client.output.flush();
            String head = readHead(client.input);
            String[] lines = head.split("\r\n");
            client.accepted = lines[0].contains(" 101 ");
            for (int i = 1; i < lines.length; i++) {
                int colon = lines[i].indexOf(':');
                if (colon <= 0) continue;
                client.responseHeaders.put(
                    lines[i].substring(0, colon).trim().toLowerCase(),
                    lines[i].substring(colon + 1).trim());
            }
            return client;
        }

        void sendText(String text) throws IOException {
            sendFrame(0x1, text.getBytes(StandardCharsets.UTF_8));
        }

        void sendBinary(byte[] payload) throws IOException {
            sendFrame(0x2, payload);
        }

        void sendFrame(int opcode, byte[] payload) throws IOException {
            ByteArrayOutputStream frame = new ByteArrayOutputStream();
            frame.write(0x80 | (opcode & 0x0f));
            int length = payload.length;
            if (length < 126) {
                frame.write(0x80 | length);
            } else if (length < 65536) {
                frame.write(0x80 | 126);
                frame.write((length >> 8) & 0xff);
                frame.write(length & 0xff);
            } else {
                frame.write(0x80 | 127);
                long longLength = length;
                for (int shift = 56; shift >= 0; shift -= 8) {
                    frame.write((int) ((longLength >> shift) & 0xff));
                }
            }
            byte[] mask = new byte[]{0x12, 0x34, 0x56, 0x78};
            frame.write(mask);
            for (int i = 0; i < length; i++) frame.write(payload[i] ^ mask[i & 3]);
            output.write(frame.toByteArray());
            output.flush();
        }

        /** Returns the next data/control message, or null when none arrives in time. */
        WsMessage readMessage(int timeoutMs) throws IOException {
            socket.setSoTimeout(timeoutMs);
            try {
                int first = input.read();
                if (first < 0) return null;
                int opcode = first & 0x0f;
                int second = input.read();
                if (second < 0) return null;
                boolean masked = (second & 0x80) != 0;
                long length = second & 0x7f;
                if (length == 126) {
                    length = ((long) input.read() << 8) | input.read();
                } else if (length == 127) {
                    length = 0;
                    for (int i = 0; i < 8; i++) length = (length << 8) | input.read();
                }
                byte[] mask = masked ? readFully(input, 4) : null;
                byte[] payload = readFully(input, (int) length);
                if (mask != null) {
                    for (int i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
                }
                return new WsMessage(opcode, payload);
            } catch (SocketTimeoutException timeout) {
                return null;
            } catch (IOException error) {
                // A closed socket reads as EOF/exception; callers treat both as "no message".
                return null;
            }
        }

        boolean awaitClosed(int timeoutMs) {
            try {
                socket.setSoTimeout(timeoutMs);
            } catch (IOException closed) {
                return true;
            }
            long deadline = System.currentTimeMillis() + timeoutMs;
            try {
                while (System.currentTimeMillis() < deadline) {
                    int value = input.read();
                    if (value < 0) return true;
                }
                return false;
            } catch (SocketTimeoutException timeout) {
                return false;
            } catch (IOException closed) {
                return true;
            }
        }

        void close() {
            try {
                socket.close();
            } catch (IOException ignored) {
            }
        }
    }

    // ------------------------------------------------------------- assertions

    private static String text(WsMessage message) {
        assertTrue(message != null, "expected a WebSocket message");
        return new String(message.payload, StandardCharsets.UTF_8);
    }

    private static String extractString(String json, String field) {
        String needle = "\"" + field + "\":\"";
        int start = json.indexOf(needle);
        assertTrue(start >= 0, "missing field " + field + " in " + json);
        int from = start + needle.length();
        int end = json.indexOf('"', from);
        return json.substring(from, end);
    }

    private static void assertContains(String haystack, String needle, String label) {
        assertTrue(haystack != null && haystack.contains(needle),
            label + ": expected to find [" + needle + "] in [" + haystack + "]");
    }

    private static void assertEquals(Object expected, Object actual, String label) {
        if (expected == null ? actual != null : !expected.equals(actual)) {
            throw new AssertionError(label + ": expected [" + expected + "] but was [" + actual + "]");
        }
    }

    private static void assertTrue(boolean condition, String label) {
        if (!condition) throw new AssertionError(label);
    }
}
