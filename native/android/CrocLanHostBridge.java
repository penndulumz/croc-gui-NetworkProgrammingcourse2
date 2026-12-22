package app.crocflow.mobile;

import android.webkit.JavascriptInterface;
import android.webkit.WebView;

import java.io.File;

/**
 * Native LAN Host control for the Capacitor APK.
 *
 * <p>Android cannot run the Node Bridge Server, so the phone hosts the LAN
 * endpoint itself through {@link CrocLanHostServer}. This class is the thin
 * {@code @JavascriptInterface} glue the WebView calls (registered as
 * {@code window.CrocLanHost}); it owns one server instance and keeps the
 * certificate under the app's private files directory so it is reused across
 * restarts.
 *
 * <p>Every method returns the same status JSON the desktop LAN Host serves from
 * {@code GET /api/lan-host}, so the renderer's LAN Host panel needs no platform
 * branch. Standard Mode hosting is out of scope on Android: the snapshot
 * reports {@code relay: null}.
 */
public final class CrocLanHostBridge {
    private final WebView webView;
    private CrocLanHostServer server;

    public CrocLanHostBridge(WebView webView) {
        this.webView = webView;
    }

    private CrocLanHostServer server() {
        if (server == null) {
            File stateDir = new File(webView.getContext().getFilesDir(), "lan-host");
            server = new CrocLanHostServer(stateDir);
        }
        return server;
    }

    /** Older APKs do not expose this interface; the app checks before rendering the toggle. */
    @JavascriptInterface
    public boolean isSupported() {
        return true;
    }

    @JavascriptInterface
    public synchronized String start() {
        CrocLanHostServer host = server();
        if (host.isRunning()) return host.statusJson();
        try {
            host.start(CrocLanHostServer.DEFAULT_PORT);
        } catch (Exception bindFailed) {
            // 3443 may belong to another app; the join address carries the
            // port that actually bound, so an ephemeral port keeps the host usable.
            try {
                host.start(0);
            } catch (Exception fallbackFailed) {
                // statusJson() already carries the reason for the failure.
            }
        }
        return host.statusJson();
    }

    @JavascriptInterface
    public synchronized String stop() {
        CrocLanHostServer host = server;
        if (host == null) return CrocLanHostServer.stoppedStatusJson();
        host.stop();
        return host.statusJson();
    }

    @JavascriptInterface
    public synchronized String status() {
        CrocLanHostServer host = server;
        return host == null ? CrocLanHostServer.stoppedStatusJson() : host.statusJson();
    }

    /** Closes the listener when the activity goes away. Not exposed to JavaScript. */
    public synchronized void shutdown() {
        if (server != null) server.stop();
    }
}
