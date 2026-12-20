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

import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Native Android TCP transport used only by the Capacitor APK.
 */
/*
 * =============================================================================
 * CrocDirectTcpBridge.java — Cầu nối TCP trực tiếp từ WebView sang Croc Relay
 * =============================================================================
 * Vai trò: trong APK Capacitor, WebView không thể tự mở socket TCP thô tới relay
 * Croc (cổng 9009-9017). Lớp Java này được gắn vào WebView qua addJavascriptInterface
 * với tên "CrocDirectTcp", cho phép JS gọi connect/send/close/saveFile.
 * Kiến trúc:
 *   - `connections`: bảng ánh xạ connectionId -> Connection (thread-safe).
 *   - Mỗi Connection có Socket TCP, khóa ghi (writeLock) và executor đơn luồng
 *     cho việc ghi để đảm bảo các frame không đan xen nhau.
 *   - Luồng đọc chạy riêng, đẩy sự kiện về JS qua `emit(...)` (open/data/error/close).
 *   - Mọi sự kiện được đẩy lại UI thread của WebView bằng `webView.post`.
 *   - Allowlist cứng: chỉ 4 host chính thức getcroc.com và cổng 9009..9017
 *     (chống lạm dụng làm proxy TCP tùy ý).
 * Dữ liệu JS -> Java: chuỗi Base64 (vì cầu JS không truyền mảng byte tốt).
 * Dữ liệu Java -> JS: sự kiện JSON, `data` cũng được mã hóa Base64 không xuống dòng.
 * =============================================================================
 */
public final class CrocDirectTcpBridge {
    /** Thời gian chờ tối đa khi thiết lập kết nối TCP (15 giây). */
    private static final int CONNECT_TIMEOUT_MS = 15_000;
    /** Danh sách hostname relay công cộng Croc được phép kết nối từ APK. */
    private static final Set<String> ALLOWED_HOSTS = new HashSet<>(Arrays.asList(
        "1.getcroc.com",
        "2.getcroc.com",
        "3.getcroc.com",
        "4.getcroc.com"
    ));

    /** WebView đích để đẩy sự kiện JS và dùng Context cho MediaStore/Toast. */
    private final WebView webView;
    /** Bảng các kết nối đang sống; ConcurrentHashMap để an toàn đa luồng. */
    private final Map<String, Connection> connections = new ConcurrentHashMap<>();

    /** Khởi tạo cầu nối gắn với WebView của ứng dụng. */
    public CrocDirectTcpBridge(WebView webView) {
        this.webView = webView;
    }

    /**
     * Mở một kết nối TCP mới tới relay.
     * Đầu vào: connectionId (do JS sinh), host, port.
     * Bước 1: kiểm tra connectionId không rỗng.
     * Bước 2: kiểm tra host thuộc allowlist (so sánh không phân biệt hoa thường)
     *         và port nằm trong dải Croc 9009..9017; nếu sai phát sự kiện "error".
     * Bước 3: đóng kết nối cũ trùng id (nếu có), tạo Connection mới và lưu vào bảng.
     * Bước 4: mở luồng nền mới để connect không chặn UI/JS thread.
     */
    @JavascriptInterface
    public void connect(String connectionId, String host, int port) {
        if (connectionId == null || connectionId.isEmpty()) return;
        if (host == null || !ALLOWED_HOSTS.contains(host.toLowerCase(Locale.ROOT)) || port < 9009 || port > 9017) {
            emit(connectionId, "error", null, "Relay host or port is not allowed");
            return;
        }

        close(connectionId);
        Connection connection = new Connection(connectionId);
        connections.put(connectionId, connection);
        new Thread(() -> open(connection, host, port), "croc-tcp-connect").start();
    }

    /**
     * Gửi dữ liệu nhị phân (đã mã hóa Base64) tới relay qua kết nối đang mở.
     * Đầu vào: connectionId, base64Data.
     * Bước 1: tra cứu Connection; nếu chưa có/chưa có socket/dữ liệu null -> báo lỗi.
     * Bước 2: xếp tác vụ ghi vào executor đơn luồng của kết nối để giữ thứ tự frame.
     * Bước 3: giải mã Base64 và ghi toàn bộ byte dưới khóa writeLock, flush ngay.
     * Bước 4: nếu lỗi -> đóng kết nối và phát sự kiện error/close qua `fail`.
     */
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
                // Khóa ghi bảo đảm các lần ghi frame không chồng chéo lên nhau.
                synchronized (connection.writeLock) {
                    OutputStream output = connection.socket.getOutputStream();
                    output.write(data);
                    output.flush();
                }
            } catch (Exception error) {
                fail(connection, error.getMessage());
            }
        });
    }

    /**
     * Đóng và hủy một kết nối theo connectionId.
     * Bước 1: bỏ kết nối khỏi bảng (nếu không có thì bỏ qua).
     * Bước 2: đánh dấu closed để luồng đọc dừng vòng lặp.
     * Bước 3: đóng socket và tắt executor ghi (shutdownNow) để giải phóng luồng.
     */
    @JavascriptInterface
    public void close(String connectionId) {
        if (connectionId == null) return;
        Connection connection = connections.remove(connectionId);
        if (connection != null) {
            connection.closed = true;
            closeSocket(connection);
            connection.writer.shutdownNow();
        }
    }

    /**
     * Lưu một tệp hoàn chỉnh vào thư mục Downloads công khai của Android qua MediaStore.
     * Chỉ hỗ trợ Android 10 (API 29) trở lên vì cần MediaStore.Downloads + IS_PENDING.
     * Đầu vào: filename, mimeType, base64Data. Đầu ra: chuỗi JSON {saved, path|error}
     * hoặc {saved:false, supported:false, error} khi phiên bản Android quá cũ.
     *
     * Luồng các bước (theo chuẩn scoped storage của Android):
     *   Bước 1: kiểm tra phiên bản Android và dữ liệu null.
     *   Bước 2: làm sạch tên tệp để chặn path traversal/ký tự điều khiển.
     *   Bước 3: tạo bản ghi MediaStore trước với IS_PENDING=1 (tệp tạm, ẩn với ứng dụng khác).
     *   Bước 4: giải mã Base64 và ghi toàn bộ nội dung vào OutputStream của Uri.
     *   Bước 5: cập nhật IS_PENDING=0 để "công bố" tệp; hiện Toast và trả kết quả thành công.
     *   Bước 6: nếu có bất kỳ lỗi nào -> xóa bản ghi tạm (best effort) và trả JSON lỗi.
     */
    @JavascriptInterface
    public String saveFile(String filename, String mimeType, String base64Data) {
        // Bước 1: kiểm tra khả năng hỗ trợ và dữ liệu đầu vào.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return unsupportedSaveResult("Lưu tệp trực tiếp cần Android 10 trở lên.");
        }
        if (base64Data == null) return saveResult(false, "Không có dữ liệu tệp để lưu.");

        // Bước 2: chuẩn hóa tên tệp an toàn.
        String safeName = sanitizeFilename(filename);
        Uri fileUri = null;
        try {
            // Bước 3: khởi tạo ContentValues cho MediaStore (tên, MIME, thư mục Downloads, đang chờ ghi).
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, safeName);
            values.put(MediaStore.MediaColumns.MIME_TYPE,
                mimeType == null || mimeType.isEmpty() ? "application/octet-stream" : mimeType);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);

            android.content.ContentResolver resolver = webView.getContext().getContentResolver();
            fileUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (fileUri == null) throw new IOException("Android không tạo được tệp trong Downloads.");

            // Bước 4: giải mã Base64 và ghi nội dung tệp.
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            try (OutputStream output = resolver.openOutputStream(fileUri, "w")) {
                if (output == null) throw new IOException("Android không mở được tệp để ghi.");
                output.write(bytes);
                output.flush();
            }

            // Bước 5: hoàn tất tệp (IS_PENDING=0) để hiển thị trong Downloads; báo Toast trên UI thread.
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
            // Bước 6: dọn bản ghi MediaStore tạm nếu ghi thất bại, rồi trả JSON lỗi.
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

    /**
     * Chuẩn hóa tên tệp trước khi ghi vào MediaStore:
     * - null -> "crocflow-file".
     * - Đổi '\' thành '/' và chỉ lấy phần sau dấu '/' cuối (chặn path traversal kiểu ../../).
     * - Thay ký tự điều khiển (\p{Cntrl}) bằng '_' và cắt khoảng trắng hai đầu.
     * - Rỗng hoặc "." / ".." -> quay về tên mặc định "crocflow-file".
     */
    private static String sanitizeFilename(String filename) {
        String name = filename == null ? "crocflow-file" : filename;
        name = name.replace('\\', '/');
        int separator = name.lastIndexOf('/');
        if (separator >= 0) name = name.substring(separator + 1);
        name = name.replaceAll("[\\p{Cntrl}]", "_").trim();
        if (name.isEmpty() || name.equals(".") || name.equals("..")) return "crocflow-file";
        return name;
    }

    /**
     * Tạo chuỗi JSON kết quả lưu tệp: {saved:true, path} hoặc {saved:false, error}.
     * Dùng JSONObject để đảm bảo escape an toàn; lỗi hiếm khi JSONException -> JSON dự phòng.
     */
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

    /**
     * Tạo chuỗi JSON báo không hỗ trợ lưu tệp (Android < 10):
     * {saved:false, supported:false, error}. JS dùng cờ `supported` để phân biệt
     * "không hỗ trợ" với lỗi ghi thực sự.
     */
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

    /**
     * Thiết lập kết nối TCP thực sự và chạy vòng lặp đọc dữ liệu từ relay.
     * Chạy trên luồng nền "croc-tcp-connect" do `connect` tạo.
     * Đầu vào: đối tượng Connection đã lưu trong bảng, host, port đã allowlist.
     *
     * Luồng thực thi:
     *   Bước 1: tạo Socket, bật keepalive, connect với timeout 15s.
     *   Bước 2: nếu client đã đóng trong lúc đang kết nối -> đóng socket và thoát.
     *   Bước 3: phát sự kiện "open" về JS.
     *   Bước 4: vòng lặp đọc từ InputStream (đệm 48KB), mã hóa Base64 từng chunk
     *           và phát sự kiện "data". `read` trả về 0 thì bỏ qua; -1 là kết thúc dòng.
     *   Bước 5: dọn dẹp (đóng socket, gỡ khỏi bảng, tắt writer) và phát "close".
     *   Bước 6: nếu có lỗi -> dọn dẹp tương tự; nếu chưa bị client chủ động đóng
     *           thì phát thêm "error" rồi "close".
     */
    private void open(Connection connection, String host, int port) {
        try {
            // Bước 1: khởi tạo và kết nối TCP tới relay.
            Socket socket = new Socket();
            connection.socket = socket;
            socket.setKeepAlive(true);
            socket.connect(new InetSocketAddress(host, port), CONNECT_TIMEOUT_MS);
            // Bước 2: đối tác JS có thể đã gọi close() trong lúc chờ connect.
            if (connection.closed) {
                closeSocket(connection);
                return;
            }
            // Bước 3: báo kết nối thành công cho phía JS.
            emit(connection.id, "open", null, null);

            // Bước 4: vòng lặp đọc chunk từ relay và đẩy về WebView dưới dạng Base64.
            InputStream input = socket.getInputStream();
            byte[] buffer = new byte[48 * 1024];
            int count;
            while (!connection.closed && (count = input.read(buffer)) != -1) {
                if (count == 0) continue;
                byte[] data = Arrays.copyOf(buffer, count);
                emit(connection.id, "data", Base64.encodeToString(data, Base64.NO_WRAP), null);
            }
            // Bước 5: đầu đọc kết thúc bình thường hoặc socket bị đóng -> dọn dẹp và báo close.
            closeSocket(connection);
            connections.remove(connection.id, connection);
            connection.writer.shutdownNow();
            emit(connection.id, "close", null, null);
        } catch (Exception error) {
            // Bước 6: lỗi kết nối/đọc -> dọn dẹp; chỉ phát error nếu không phải client chủ động đóng.
            connections.remove(connection.id, connection);
            closeSocket(connection);
            connection.writer.shutdownNow();
            if (!connection.closed) {
                emit(connection.id, "error", null, error.getMessage());
                emit(connection.id, "close", null, null);
            }
        }
    }

    /**
     * Xử lý thất bại khi ghi dữ liệu (ví dụ socket đã chết):
     * tránh xử lý lặp nếu đã đóng, đánh dấu closed, gỡ khỏi bảng, đóng socket,
     * dừng writer và phát "error" + "close" cho JS.
     */
    private void fail(Connection connection, String message) {
        if (connection.closed) return;
        connection.closed = true;
        connections.remove(connection.id, connection);
        closeSocket(connection);
        connection.writer.shutdownNow();
        emit(connection.id, "error", null, message == null ? "Relay connection failed" : message);
        emit(connection.id, "close", null, null);
    }

    /** Đóng socket an toàn; bỏ qua mọi ngoại lệ vì socket có thể đã đóng sẵn. */
    private void closeSocket(Connection connection) {
        try {
            if (connection.socket != null) connection.socket.close();
        } catch (Exception ignored) {
            // The socket is already closed.
        }
    }

    /**
     * Phát một sự kiện JSON về phía JavaScript trong WebView.
     * Đầu vào: connectionId, type ("open"|"data"|"error"|"close"), data (Base64 hoặc null), error.
     * Cách làm:
     *   - Dựng JSONObject {connectionId, type, data?, error?}.
     *   - Bọc chuỗi JSON bằng JSONObject.quote để nhúng an toàn vào lời gọi JS.
     *   - Đăng lên UI thread qua webView.post rồi evaluateJavascript gọi
     *     window.__crocDirectTcpEvent(<json>) nếu callback đã được JS cài đặt.
     */
    private void emit(String connectionId, String type, String data, String error) {
        try {
            JSONObject event = new JSONObject();
            event.put("connectionId", connectionId);
            event.put("type", type);
            if (data != null) event.put("data", data);
            if (error != null) event.put("error", error);
            // Bọc chuỗi JSON thành literal JS an toàn (escape dấu nháy, xuống dòng...).
            String quoted = JSONObject.quote(event.toString());
            webView.post(() -> webView.evaluateJavascript(
                "window.__crocDirectTcpEvent && window.__crocDirectTcpEvent(" + quoted + ");",
                null
            ));
        } catch (JSONException ignored) {
            // All event fields are JSON-compatible strings.
        }
    }

    /**
     * Trạng thái một kết nối TCP:
     * - id: định danh do JS cấp.
     * - writeLock: khóa đồng bộ cho việc ghi frame.
     * - writer: executor 1 luồng để tuần tự hóa các lệnh ghi.
     * - socket/closed: volatile để luồng đọc và luồng JS thấy cập nhật mới nhất.
     */
    private static final class Connection {
        final String id;
        final Object writeLock = new Object();
        final ExecutorService writer = Executors.newSingleThreadExecutor();
        volatile Socket socket;
        volatile boolean closed;

        Connection(String id) {
            this.id = id;
        }
    }
}
