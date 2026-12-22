package app.crocflow.mobile;

import android.content.ContentValues;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.widget.Toast;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Native Android TCP transport used only by the Capacitor APK. */
public final class CrocDirectTcpBridge {
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    private static final int MAX_IN_FLIGHT_BYTES = 2 * 1024 * 1024;
    private static final int MAX_CONFIGURED_RELAYS = 64;
    /** Keep in sync with src/protocol/croc/relay-allowlist.ts. */
    private static final int CROC_RELAY_MIN_PORT = 9009;
    private static final int CROC_RELAY_MAX_PORT = 9017;
    private static final String RELAY_NOT_ALLOWED_MESSAGE = "Relay host or port is not allowed";
    private static final Set<String> ALLOWED_HOSTS = new HashSet<>(Arrays.asList(
        "1.getcroc.com",
        "2.getcroc.com",
        "3.getcroc.com",
        "4.getcroc.com"
    ));

    private final WebView webView;
    private final Map<String, Connection> connections = new ConcurrentHashMap<>();
    private final Map<String, SaveStream> saveStreams = new ConcurrentHashMap<>();
    /** Custom Relay `host:port` targets the user explicitly configured on this device. */
    private final Set<String> configuredTargets = ConcurrentHashMap.newKeySet();

    public CrocDirectTcpBridge(WebView webView) {
        this.webView = webView;
    }

    /**
     * Replaces the Custom Relay allowlist with the user's saved configuration.
     * The public relay hosts stay allowed without configuration; every other
     * destination must arrive here first, so the WebView can never dial an
     * arbitrary host or port through the native interface.
     */
    @JavascriptInterface
    public void configureAllowedRelays(String relaysJson) {
        configuredTargets.clear();
        if (relaysJson == null || relaysJson.isEmpty()) return;
        try {
            JSONArray relays = new JSONArray(relaysJson);
            int limit = Math.min(relays.length(), MAX_CONFIGURED_RELAYS);
            for (int index = 0; index < limit; index++) {
                JSONObject relay = relays.optJSONObject(index);
                if (relay == null) continue;
                String host = normalizeHost(relay.optString("host", ""));
                int port = relay.optInt("port", -1);
                if (!isCrocRelayPort(port) || !isValidHostSyntax(host)) continue;
                configuredTargets.add(host + ":" + port);
            }
        } catch (JSONException ignored) {
            // A malformed allowlist leaves only the public relays reachable.
        }
    }

    @JavascriptInterface
    public void connect(String connectionId, String host, int port) {
        if (connectionId == null || connectionId.isEmpty()) return;
        String target = normalizeHost(host);
        if (!isAllowedTarget(target, port)) {
            emit(connectionId, "error", null, RELAY_NOT_ALLOWED_MESSAGE);
            return;
        }

        close(connectionId);
        Connection connection = new Connection(connectionId);
        connections.put(connectionId, connection);
        new Thread(() -> open(connection, host, port), "croc-tcp-connect").start();
    }

    private boolean isAllowedTarget(String host, int port) {
        if (!isValidHostSyntax(host) || !isCrocRelayPort(port)) return false;
        if (ALLOWED_HOSTS.contains(host)) return true;
        return configuredTargets.contains(host + ":" + port);
    }

    private static boolean isCrocRelayPort(int port) {
        return port >= CROC_RELAY_MIN_PORT && port <= CROC_RELAY_MAX_PORT;
    }

    /** Bare hostname or IP address only: no scheme, path, credentials, or whitespace. */
    private static boolean isValidHostSyntax(String host) {
        return !host.isEmpty() && host.length() <= 255 && host.matches("[a-z0-9.:\\[\\]-]+");
    }

    private static String normalizeHost(String host) {
        if (host == null) return "";
        String normalized = host.trim().toLowerCase(Locale.ROOT);
        if (normalized.startsWith("[")) normalized = normalized.substring(1);
        if (normalized.endsWith("]")) normalized = normalized.substring(0, normalized.length() - 1);
        if (normalized.endsWith(".")) normalized = normalized.substring(0, normalized.length() - 1);
        return normalized;
    }

    @JavascriptInterface
    public void enableFlowControl(String connectionId) {
        Connection connection = connections.get(connectionId);
        if (connection != null) connection.flowControlEnabled = true;
    }

    @JavascriptInterface
    public void ackData(String connectionId, int byteCount) {
        Connection connection = connections.get(connectionId);
        if (connection == null || byteCount <= 0) return;
        synchronized (connection.flowLock) {
            connection.inFlightBytes = Math.max(0, connection.inFlightBytes - byteCount);
            connection.flowLock.notifyAll();
        }
    }

    @JavascriptInterface
    public void send(String connectionId, String base64Data) {
        Connection connection = connections.get(connectionId);
        if (connection == null || connection.socket == null || base64Data == null) {
            emit(connectionId, "error", null, "Relay connection is not open");
            return;
        }
        connection.writer.execute(() -> {
            try {
                byte[] data = Base64.decode(base64Data, Base64.DEFAULT);
                synchronized (connection.writeLock) {
                    OutputStream output = connection.socket.getOutputStream();
                    output.write(data);
                    output.flush();
                }
                emit(connection.id, "sent", null, null);
            } catch (Exception error) {
                fail(connection, error.getMessage());
            }
        });
    }

    @JavascriptInterface
    public void close(String connectionId) {
        if (connectionId == null) return;
        Connection connection = connections.remove(connectionId);
        if (connection != null) {
            connection.closed = true;
            synchronized (connection.flowLock) {
                connection.flowLock.notifyAll();
            }
            closeSocket(connection);
            connection.writer.shutdownNow();
        }
    }

    @JavascriptInterface
    public boolean supportsStreamingSave() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q;
    }

    @JavascriptInterface
    public String saveFile(String filename, String mimeType, String base64Data) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return unsupportedSaveResult("Lưu tệp trực tiếp cần Android 10 trở lên.");
        }
        if (base64Data == null) return saveResult(false, "Không có dữ liệu tệp để lưu.");

        String safeName = sanitizeFilename(filename);
        Uri fileUri = null;
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
            values.put(MediaStore.MediaColumns.MIME_TYPE,
                mimeType == null || mimeType.isEmpty() ? "application/octet-stream" : mimeType);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);

            android.content.ContentResolver resolver = webView.getContext().getContentResolver();
            fileUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (fileUri == null) throw new IOException("Android không tạo được tệp trong Downloads.");

            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            try (OutputStream output = resolver.openOutputStream(fileUri, "w")) {
                if (output == null) throw new IOException("Android không mở được tệp để ghi.");
                output.write(bytes);
                output.flush();
            }

            ContentValues published = new ContentValues();
            published.put(MediaStore.MediaColumns.IS_PENDING, 0);
            if (resolver.update(fileUri, published, null, null) == 0) {
                throw new IOException("Android không thể hoàn tất tệp trong Downloads.");
            }
            webView.post(() -> Toast.makeText(
                webView.getContext().getApplicationContext(),
                "Đã lưu vào Downloads",
                Toast.LENGTH_SHORT
            ).show());
            return saveResult(true, "Downloads/" + safeName);
        } catch (Exception error) {
            if (fileUri != null) {
                try {
                    webView.getContext().getContentResolver().delete(fileUri, null, null);
                } catch (Exception ignored) {
                    // Best effort cleanup after a failed write.
                }
            }
            return saveResult(false, error.getMessage() == null ? "Không thể ghi tệp vào Downloads." : error.getMessage());
        }
    }

    @JavascriptInterface
    public String beginSaveStream(String streamId, String filename, String mimeType) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return unsupportedSaveResult("Lưu tệp trực tiếp cần Android 10 trở lên.");
        }
        if (streamId == null || streamId.isEmpty()) return saveResult(false, "Mã luồng lưu tệp không hợp lệ.");
        File file = null;
        try {
            File directory = new File(webView.getContext().getCacheDir(), "crocflow-downloads");
            if (!directory.exists() && !directory.mkdirs()) throw new IOException("Không thể tạo vùng lưu tạm.");
            file = File.createTempFile("receive-", ".part", directory);
            SaveStream stream = new SaveStream(file, sanitizeFilename(filename), mimeType);
            SaveStream previous = saveStreams.putIfAbsent(streamId, stream);
            if (previous != null) {
                synchronized (stream) { stream.close(); }
                file.delete();
                throw new IOException("Mã luồng lưu tệp đã được sử dụng.");
            }
            return saveResult(true, streamId);
        } catch (Exception error) {
            if (file != null) file.delete();
            return saveResult(false, error.getMessage() == null ? "Không thể bắt đầu lưu tệp." : error.getMessage());
        }
    }

    @JavascriptInterface
    public String writeSaveStream(String streamId, long offset, String base64Data) {
        SaveStream stream = saveStreams.get(streamId);
        if (stream == null || base64Data == null || offset < 0) return saveResult(false, "Luồng lưu tệp không còn tồn tại.");
        try {
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            synchronized (stream) {
                stream.output.seek(offset);
                stream.output.write(bytes);
            }
            return saveResult(true, "chunk-written");
        } catch (Exception error) {
            return saveResult(false, error.getMessage() == null ? "Không thể ghi phần dữ liệu vào tệp tạm." : error.getMessage());
        }
    }

    @JavascriptInterface
    public String readSaveStream(String streamId, long offset, int length) {
        SaveStream stream = saveStreams.get(streamId);
        if (stream == null || offset < 0 || length < 0 || length > 64 * 1024) {
            return saveResult(false, "Luồng đọc tệp tạm không hợp lệ.");
        }
        try {
            byte[] bytes = new byte[length];
            synchronized (stream) {
                try (RandomAccessFile input = new RandomAccessFile(stream.file, "r")) {
                    input.seek(offset);
                    input.readFully(bytes);
                }
            }
            JSONObject result = new JSONObject();
            result.put("saved", true);
            result.put("dataB64", Base64.encodeToString(bytes, Base64.NO_WRAP));
            return result.toString();
        } catch (Exception error) {
            return saveResult(false, error.getMessage() == null ? "Không thể đọc chunk từ tệp tạm." : error.getMessage());
        }
    }

    @JavascriptInterface
    public String finishSaveStream(String streamId, String expectedSha256) {
        SaveStream stream = saveStreams.remove(streamId);
        if (stream == null) return saveResult(false, "Luồng lưu tệp không còn tồn tại.");
        Uri fileUri = null;
        try {
            synchronized (stream) { stream.close(); }
            String actualSha256 = sha256(stream.file);
            if (expectedSha256 != null && !expectedSha256.isEmpty() && !actualSha256.equalsIgnoreCase(expectedSha256)) {
                throw new IOException("Tệp nhận được không khớp SHA-256; đã hủy lưu để tránh giữ video lỗi.");
            }

            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, stream.filename);
            values.put(MediaStore.MediaColumns.MIME_TYPE,
                stream.mimeType == null || stream.mimeType.isEmpty() ? "application/octet-stream" : stream.mimeType);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);

            android.content.ContentResolver resolver = webView.getContext().getContentResolver();
            fileUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (fileUri == null) throw new IOException("Android không tạo được tệp trong Downloads.");
            try (InputStream input = new FileInputStream(stream.file);
                 OutputStream output = resolver.openOutputStream(fileUri, "w")) {
                if (output == null) throw new IOException("Android không mở được tệp để ghi.");
                byte[] buffer = new byte[64 * 1024];
                int count;
                while ((count = input.read(buffer)) != -1) output.write(buffer, 0, count);
                output.flush();
            }
            ContentValues published = new ContentValues();
            published.put(MediaStore.MediaColumns.IS_PENDING, 0);
            if (resolver.update(fileUri, published, null, null) == 0) {
                throw new IOException("Android không thể hoàn tất tệp trong Downloads.");
            }
            stream.file.delete();
            return saveResult(true, "Downloads/" + stream.filename);
        } catch (Exception error) {
            if (fileUri != null) {
                try { webView.getContext().getContentResolver().delete(fileUri, null, null); }
                catch (Exception ignored) { }
            }
            stream.file.delete();
            return saveResult(false, error.getMessage() == null ? "Không thể hoàn tất lưu tệp trong Downloads." : error.getMessage());
        }
    }

    @JavascriptInterface
    public void abortSaveStream(String streamId) {
        SaveStream stream = saveStreams.remove(streamId);
        if (stream != null) {
            synchronized (stream) { stream.close(); }
            stream.file.delete();
        }
    }

    private static String sha256(File file) throws IOException, NoSuchAlgorithmException {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            int count;
            while ((count = input.read(buffer)) != -1) digest.update(buffer, 0, count);
        }
        StringBuilder result = new StringBuilder(64);
        for (byte value : digest.digest()) result.append(String.format(Locale.ROOT, "%02x", value & 0xff));
        return result.toString();
    }

    private static final class SaveStream {
        final File file;
        final String filename;
        final String mimeType;
        final RandomAccessFile output;

        SaveStream(File file, String filename, String mimeType) throws IOException {
            this.file = file;
            this.filename = filename;
            this.mimeType = mimeType;
            this.output = new RandomAccessFile(file, "rw");
        }

        void close() {
            try { output.close(); }
            catch (IOException ignored) { }
        }
    }

    private static String sanitizeFilename(String filename) {
        String name = filename == null ? "crocflow-file" : filename;
        name = name.replace('\\', '/');
        int separator = name.lastIndexOf('/');
        if (separator >= 0) name = name.substring(separator + 1);
        name = name.replaceAll("[\\p{Cntrl}]", "_").trim();
        if (name.isEmpty() || name.equals(".") || name.equals("..")) return "crocflow-file";
        return name;
    }

    private static String saveResult(boolean saved, String message) {
        try {
            JSONObject result = new JSONObject();
            result.put("saved", saved);
            if (saved) result.put("path", message);
            else result.put("error", message);
            return result.toString();
        } catch (JSONException ignored) {
            return "{\"saved\":false,\"error\":\"Android save result error\"}";
        }
    }

    private static String unsupportedSaveResult(String message) {
        try {
            JSONObject result = new JSONObject();
            result.put("saved", false);
            result.put("supported", false);
            result.put("error", message);
            return result.toString();
        } catch (JSONException ignored) {
            return "{\"saved\":false,\"supported\":false}";
        }
    }

    private void open(Connection connection, String host, int port) {
        try {
            Socket socket = new Socket();
            connection.socket = socket;
            socket.setKeepAlive(true);
            socket.connect(new InetSocketAddress(host, port), CONNECT_TIMEOUT_MS);
            if (connection.closed) {
                closeSocket(connection);
                return;
            }
            emit(connection.id, "open", null, null);

            InputStream input = socket.getInputStream();
            byte[] buffer = new byte[48 * 1024];
            int count;
            while (!connection.closed && (count = input.read(buffer)) != -1) {
                if (count == 0) continue;
                if (connection.flowControlEnabled) {
                    synchronized (connection.flowLock) {
                        while (!connection.closed && connection.inFlightBytes >= MAX_IN_FLIGHT_BYTES) {
                            connection.flowLock.wait(250);
                        }
                        if (connection.closed) break;
                        connection.inFlightBytes += count;
                    }
                }
                byte[] data = Arrays.copyOf(buffer, count);
                emit(connection.id, "data", Base64.encodeToString(data, Base64.NO_WRAP), null, count);
            }
            closeSocket(connection);
            connections.remove(connection.id, connection);
            connection.writer.shutdownNow();
            emit(connection.id, "close", null, "Relay closed the TCP stream (EOF)");
        } catch (Exception error) {
            connections.remove(connection.id, connection);
            closeSocket(connection);
            connection.writer.shutdownNow();
            if (!connection.closed) {
                emit(connection.id, "error", null, error.getMessage());
                emit(connection.id, "close", null, error.getMessage());
            }
        }
    }

    private void fail(Connection connection, String message) {
        if (connection.closed) return;
        connection.closed = true;
        synchronized (connection.flowLock) {
            connection.flowLock.notifyAll();
        }
        connections.remove(connection.id, connection);
        closeSocket(connection);
        connection.writer.shutdownNow();
        emit(connection.id, "error", null, message == null ? "Relay connection failed" : message);
        emit(connection.id, "close", null, message == null ? "Relay TCP write failed" : message);
    }

    private void closeSocket(Connection connection) {
        try {
            if (connection.socket != null) connection.socket.close();
        } catch (Exception ignored) {
            // The socket is already closed.
        }
    }

    private void emit(String connectionId, String type, String data, String error) {
        emit(connectionId, type, data, error, 0);
    }

    private void emit(String connectionId, String type, String data, String error, int byteCount) {
        try {
            JSONObject event = new JSONObject();
            event.put("connectionId", connectionId);
            event.put("type", type);
            if (data != null) event.put("data", data);
            if (error != null) event.put("error", error);
            if (byteCount > 0) event.put("byteCount", byteCount);
            String quoted = JSONObject.quote(event.toString());
            webView.post(() -> webView.evaluateJavascript(
                "window.__crocDirectTcpEvent && window.__crocDirectTcpEvent(" + quoted + ");",
                null
            ));
        } catch (JSONException ignored) {
            // All event fields are JSON-compatible strings.
        }
    }

    private static final class Connection {
        final String id;
        final Object writeLock = new Object();
        final Object flowLock = new Object();
        final ExecutorService writer = Executors.newSingleThreadExecutor();
        volatile Socket socket;
        volatile boolean closed;
        volatile boolean flowControlEnabled;
        int inFlightBytes;

        Connection(String id) {
            this.id = id;
        }
    }
}
