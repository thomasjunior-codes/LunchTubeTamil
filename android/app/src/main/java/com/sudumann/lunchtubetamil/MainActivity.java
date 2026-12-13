package com.sudumann.lunchtubetamil;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * Lunch Tube Tamil by SUDUMANN. The app is a small web page (assets/app) shown in a
 * WebView and served from https://appassets.androidplatform.net/app/ so storage and
 * fetch() behave like in Chrome. Picking a video hands it to the YouTube app.
 */
public class MainActivity extends Activity {
    private static final String HOST = "appassets.androidplatform.net";
    private static final String START = "https://" + HOST + "/app/index.html";
    private static final String PRIVACY_URL = "https://sudumann.github.io/Downloads/privacy/lunchtubetamil.html";
    private static final Pattern VIDEO_ID = Pattern.compile("^[A-Za-z0-9_-]{11}$");

    private WebView web;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = buildWebView();
        setContentView(web);
        // keep the page clear of the status bar and gesture bar on Android 15+
        if (Build.VERSION.SDK_INT >= 35) {
            web.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets bars = insets.getInsets(WindowInsets.Type.systemBars());
                v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        web.loadUrl(START);
    }

    private WebView buildWebView() {
        WebView v = new WebView(this);
        v.setBackgroundColor(Color.rgb(11, 11, 14));
        v.setOverScrollMode(View.OVER_SCROLL_NEVER);

        WebSettings s = v.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        // everything travels over HTTPS: no mixed content, no plain http
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        v.addJavascriptInterface(new Bridge(), "LunchTube");
        v.setWebChromeClient(new WebChromeClient());
        v.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                return serve(req.getUrl());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                // the page never navigates away; videos open through the bridge
                return !HOST.equals(req.getUrl().getHost());
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                ViewGroup parent = (ViewGroup) view.getParent();
                if (parent != null) parent.removeView(view);
                view.destroy();
                if (view == web) web = null;
                recreate();
                return true;
            }
        });
        return v;
    }

    // ---- the app's files, straight from the APK ---------------------------------

    private WebResourceResponse serve(Uri url) {
        if ("http".equalsIgnoreCase(url.getScheme())) return forbidden(); // never load anything over plain http
        if (!HOST.equals(url.getHost())) return null;
        String path = url.getPath();
        if (path == null || !path.startsWith("/app/") || path.contains("..")) return notFound();
        String asset = path.substring(1);
        if (asset.endsWith("/")) asset += "index.html";
        try {
            InputStream in = getAssets().open(asset);
            String mime = mimeOf(asset);
            boolean text = mime.startsWith("text/") || mime.endsWith("json") || mime.endsWith("svg+xml");
            WebResourceResponse r = new WebResourceResponse(mime, text ? "utf-8" : null, in);
            Map<String, String> h = new HashMap<>();
            h.put("Cache-Control", "no-cache");
            h.put("Access-Control-Allow-Origin", "*");
            r.setResponseHeaders(h);
            return r;
        } catch (IOException e) {
            return notFound();
        }
    }

    private static WebResourceResponse forbidden() {
        return new WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", new HashMap<>(), new ByteArrayInputStream(new byte[0]));
    }

    private static WebResourceResponse notFound() {
        Map<String, String> h = new HashMap<>();
        h.put("Cache-Control", "no-cache");
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", h, new ByteArrayInputStream(new byte[0]));
    }

    private static String mimeOf(String name) {
        String n = name.toLowerCase(Locale.ROOT);
        int dot = n.lastIndexOf('.');
        String ext = dot < 0 ? "" : n.substring(dot + 1);
        switch (ext) {
            case "html": case "htm": return "text/html";
            case "js": case "mjs": return "text/javascript";
            case "css": return "text/css";
            case "json": return "application/json";
            case "svg": return "image/svg+xml";
            case "png": return "image/png";
            case "jpg": case "jpeg": return "image/jpeg";
            case "webp": return "image/webp";
            default: return "application/octet-stream";
        }
    }

    // ---- what the page can ask of the phone ------------------------------------

    private final class Bridge {
        @JavascriptInterface
        public void openVideo(String id) {
            // only a plain 11-character video id is accepted, never a free-form address
            if (id == null || !VIDEO_ID.matcher(id).matches()) return;
            open("https://www.youtube.com/watch?v=" + id);
        }

        @JavascriptInterface
        public void openPrivacyPolicy() {
            open(PRIVACY_URL);
        }

        private void open(String url) {
            runOnUiThread(() -> {
                try {
                    Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                    i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(i); // YouTube app if installed, else the browser
                } catch (ActivityNotFoundException ignored) {
                    // nothing on the device can open it
                }
            });
        }
    }

    // ---- back button and lifecycle ----------------------------------------------

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web == null) {
            super.onBackPressed();
            return;
        }
        // the page decides (thumbnail screen -> home); on the home screen we step aside
        web.evaluateJavascript("(window.__androidBack && window.__androidBack()) ? 1 : 0", r -> {
            if (!"1".equals(r)) moveTaskToBack(true);
        });
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (web != null) web.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (web != null) web.onResume();
    }

    @Override
    protected void onDestroy() {
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
