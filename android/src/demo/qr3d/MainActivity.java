package demo.qr3d;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.net.URI;

public class MainActivity extends Activity {
    private static final int SCAN = 1;
    private WebView web;
    private boolean scanning;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        setContentView(web);
        web.getSettings().setJavaScriptEnabled(true);
        web.getSettings().setAllowFileAccess(false);
        web.getSettings().setAllowContentAccess(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !ourOrigin(request.getUrl().toString());
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !ourOrigin(url);
            }
        });
        web.addJavascriptInterface(new Scanner(), "AndroidScanner");
        if (state == null || web.restoreState(state) == null) {
            web.loadUrl(BuildConfig.ORIGIN + BuildConfig.PREFIX + "/mobile");
        }
    }

    static boolean ourOrigin(String value) {
        try {
            URI uri = URI.create(value);
            return uri.getRawUserInfo() == null
                    && BuildConfig.ORIGIN.equals(uri.getScheme() + "://" + uri.getRawAuthority());
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        web.saveState(state);
        super.onSaveInstanceState(state);
    }

    @Override
    protected void onPause() {
        CookieManager.getInstance().flush();
        web.onPause();
        super.onPause();
    }

    @Override
    protected void onResume() {
        super.onResume();
        web.onResume();
    }

    @Override
    protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request != SCAN) return;
        scanning = false;
        if (result == RESULT_OK && data != null) {
            String url = data.getStringExtra("url");
            if (ScanActivity.isLoginUrl(url)) web.loadUrl(url);
        }
    }

    private final class Scanner {
        @JavascriptInterface
        public void open() {
            runOnUiThread(() -> {
                if (scanning || !(BuildConfig.ORIGIN + BuildConfig.PREFIX + "/mobile").equals(web.getUrl())) return;
                scanning = true;
                startActivityForResult(new Intent(MainActivity.this, ScanActivity.class), SCAN);
            });
        }
    }
}
