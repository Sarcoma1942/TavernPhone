package app.tavernphone;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.PowerManager;
import android.util.Base64;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.webkit.JavascriptInterface;
import android.webkit.JsResult;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Two web pages stacked on top of each other: SillyTavern itself underneath, and the simple phone
 * screen (assets/) on top. This class passes messages between them and does the phone's side of things.
 */
public final class MainActivity extends Activity implements Sound.Listener {
    private static final String HOME = "https://tavernphone.invalid/";
    private static final int PICK = 7;
    private static MainActivity current;

    private final ExecutorService web = Executors.newFixedThreadPool(10);
    private FrameLayout frame;
    private Page ui;
    private ValueCallback<Uri[]> picked;     // waiting for a file to be chosen
    private Page tavern;
    private Button back;
    private Sound sound;
    private PowerManager.WakeLock ear;
    private String engineScript;
    private String user = "";
    private String pass = "";
    private String address = "";
    private boolean pageFailed;
    private int authTries;
    private static boolean onCall;

    /** Android tells web pages to doze when the screen is off. During a call they have to stay awake. */
    private static final class Page extends WebView {
        private int real = VISIBLE;

        Page(Context context) {
            super(context);
        }

        @Override
        protected void onWindowVisibilityChanged(int visibility) {
            real = visibility;
            super.onWindowVisibilityChanged(onCall ? VISIBLE : visibility);
        }

        void callChanged() {
            super.onWindowVisibilityChanged(onCall ? VISIBLE : real);
        }
    }

    static MainActivity onScreen() {
        return current;
    }

    static void hangUp() {
        if (current != null) current.event("hangup");
    }

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        current = this;
        setVolumeControlStream(android.media.AudioManager.STREAM_MUSIC);
        sound = new Sound(this, this);
        PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
        if (power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
            ear = power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "TavernPhone:ear");
            ear.setReferenceCounted(false);
        }
        engineScript = new String(asset("engine.js"), java.nio.charset.StandardCharsets.UTF_8);
        frame = new FrameLayout(this);
        frame.setBackgroundColor(0xff17131c);
        frame.setFitsSystemWindows(true);
        setContentView(frame);
        makeTavern();
        makeUi();
        back = new Button(this);
        back.setText("Back to phone");
        back.setVisibility(View.GONE);
        back.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                showTavern(false);
            }
        });
        frame.addView(back, new FrameLayout.LayoutParams(FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.CENTER_HORIZONTAL));
    }

    @SuppressLint("SetJavaScriptEnabled")
    private Page page() {
        Page p = new Page(this);
        WebSettings s = p.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setTextZoom(100);
        p.setBackgroundColor(0xff17131c);
        p.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        return p;
    }

    // ---- the phone screen ---------------------------------------------------------

    private void makeUi() {
        ui = page();
        ui.setOverScrollMode(View.OVER_SCROLL_NEVER);
        ui.addJavascriptInterface(new Phone(), "Native");
        ui.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> answer, FileChooserParams params) {
                if (picked != null) picked.onReceiveValue(null);
                picked = answer;
                Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                        .putExtra(Intent.EXTRA_MIME_TYPES, new String[] {"audio/*", "video/*"});
                try {
                    startActivityForResult(pick, PICK);
                } catch (ActivityNotFoundException e) {
                    picked = null;
                    return false;
                }
                return true;
            }
        });
        ui.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                String url = request.getUrl().toString();
                if (!url.startsWith(HOME)) return null;
                String name = request.getUrl().getLastPathSegment();
                if (name == null) name = "index.html";
                String type = name.endsWith(".js") ? "text/javascript" : name.endsWith(".css") ? "text/css" : "text/html";
                byte[] data = asset(name);
                if (data.length == 0) return new WebResourceResponse("text/plain", "utf-8", 404, "Not found", null, new ByteArrayInputStream(data));
                return new WebResourceResponse(type, "utf-8", new ByteArrayInputStream(data));
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !request.getUrl().toString().startsWith(HOME);
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                recreate();   // both pages share one process, so start both afresh
                return true;
            }
        });
        frame.addView(ui, new FrameLayout.LayoutParams(-1, -1));
        ui.loadUrl(HOME);
    }

    private byte[] asset(String name) {
        try {
            InputStream in = getAssets().open(name);
            ByteArrayOutputStream all = new ByteArrayOutputStream();
            byte[] part = new byte[8192];
            int n;
            while ((n = in.read(part)) > 0) all.write(part, 0, n);
            in.close();
            return all.toByteArray();
        } catch (IOException e) {
            return new byte[0];
        }
    }

    private void toUi(final String script) {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                if (ui != null) ui.evaluateJavascript(script, null);
            }
        });
    }

    @Override
    public void say(JSONObject message) {
        toUi("window.TP&&TP.on(" + message + ")");
    }

    private void event(String name) {
        toUi("window.TP&&TP.on({ev:'" + name + "'})");
    }

    private void engineEvent(String name, String text) {
        JSONObject m = new JSONObject();
        try {
            m.put("ev", name).put("text", text);
        } catch (JSONException e) {
            return;
        }
        toUi("window.TP&&TP.engine(" + m + ")");
    }

    // ---- SillyTavern --------------------------------------------------------------

    private void makeTavern() {
        tavern = page();
        tavern.getSettings().setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        tavern.getSettings().setMediaPlaybackRequiresUserGesture(true);   // its own sounds stay quiet
        CookieManager.getInstance().setAcceptCookie(true);
        tavern.addJavascriptInterface(new FromTavern(), "TPHost");
        tavern.setFocusable(false);
        tavern.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        tavern.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsBeforeUnload(WebView view, String url, String message, JsResult result) {
                result.confirm();
                return true;
            }
        });
        tavern.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
                pageFailed = false;
                engineEvent("loading", "");
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (!pageFailed && url.startsWith("http")) view.evaluateJavascript(engineScript, null);
            }

            private void failed(String why) {
                pageFailed = true;
                engineEvent("pageerror", why);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                if (!request.isForMainFrame()) return;
                int code = error.getErrorCode();
                failed(code == ERROR_HOST_LOOKUP ? "address not found. Is Tailscale on?"
                        : code == ERROR_TIMEOUT ? "no answer. Is the PC awake, and is Tailscale on?"
                        : code == ERROR_CONNECT ? "nothing is running at that address."
                        : String.valueOf(error.getDescription()));
            }

            @Override
            public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                if (!request.isForMainFrame() || response.getStatusCode() < 400) return;
                int code = response.getStatusCode();
                failed(code == 401 ? "it wants a username and password. Add them in Settings."
                        : code == 403 ? "it refused this phone. Its address may need adding to SillyTavern's whitelist."
                        : "it answered with error " + code + ".");
            }

            @Override
            public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
                handler.cancel();
                failed("its security certificate isn't valid. Use the full Tailscale address.");
            }

            @Override
            public void onReceivedHttpAuthRequest(WebView view, HttpAuthHandler handler, String host, String realm) {
                String ours = Uri.parse(address).getHost();
                if (authTries++ < 3 && !user.isEmpty() && host.equalsIgnoreCase(ours)) handler.proceed(user, pass);
                else handler.cancel();
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String ours = Uri.parse(address).getHost();
                if (!request.isForMainFrame() || ours == null || ours.equalsIgnoreCase(request.getUrl().getHost())) return false;
                String scheme = request.getUrl().getScheme();
                if ("http".equals(scheme) || "https".equals(scheme)) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, request.getUrl()));   // outside links go to the browser
                    } catch (RuntimeException e) {
                        // no browser
                    }
                }
                return true;
            }

            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                return true;   // the phone screen's page handles it
            }
        });
        frame.addView(tavern, new FrameLayout.LayoutParams(-1, -1));
    }

    private void showTavern(boolean yes) {
        boolean was = back.getVisibility() == View.VISIBLE;
        ui.setVisibility(yes ? View.GONE : View.VISIBLE);
        back.setVisibility(yes ? View.VISIBLE : View.GONE);
        tavern.setFocusable(yes);
        tavern.setFocusableInTouchMode(yes);
        tavern.setImportantForAccessibility(yes ? View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                : View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        (yes ? tavern : ui).requestFocus();
        if (was && !yes) event("tavernhidden");
    }

    private final class FromTavern {
        @JavascriptInterface
        public void post(String json) {
            try {
                toUi("window.TP&&TP.engine(" + new JSONObject(json) + ")");
            } catch (JSONException e) {
                // not one of ours
            }
        }
    }

    // ---- what the phone screen can ask Android to do ----------------------------------

    private final class Phone {
        @JavascriptInterface
        public void http(final int id, final String method, final String url, final String type, final String body) {
            web.execute(new Runnable() {
                @Override
                public void run() {
                    Net.Answer a = Net.send(method, url, type, body.isEmpty() ? null : Base64.decode(body, Base64.DEFAULT));
                    JSONObject m = new JSONObject();
                    try {
                        m.put("ev", "http").put("id", id).put("status", a.status);
                        if (a.error != null) m.put("error", a.error);
                        else m.put("body", Base64.encodeToString(a.body, Base64.NO_WRAP));
                    } catch (JSONException e) {
                        return;
                    }
                    say(m);
                }
            });
        }

        @JavascriptInterface
        public void engine(final String json) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    tavern.evaluateJavascript("window.__tavernPhone&&__tavernPhone.ask(" + json + ")", null);
                }
            });
        }

        @JavascriptInterface
        public void load(final String url, final String name, final String word) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    address = url;
                    user = name;
                    pass = word;
                    authTries = 0;
                    tavern.loadUrl(url);
                }
            });
        }

        @JavascriptInterface
        public void showTavern(final boolean yes) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    MainActivity.this.showTavern(yes);
                }
            });
        }

        @JavascriptInterface
        public void askMic() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    askForMic();
                }
            });
        }

        @JavascriptInterface
        public void startAudio(final String name) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    if (!name.isEmpty()) setCall(true, name);
                    sound.start(!name.isEmpty());
                }
            });
        }

        @JavascriptInterface
        public void stopAudio() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    sound.stop();
                    setCall(false, "");
                }
            });
        }

        @JavascriptInterface
        public void setRoute(final int id) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    sound.pickRoute(id);
                }
            });
        }

        @JavascriptInterface
        public void play(final int id, final String pcm) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    sound.play(id, pcm);
                }
            });
        }

        @JavascriptInterface
        public void pause() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    sound.pause(true);
                }
            });
        }

        @JavascriptInterface
        public void resume() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    sound.pause(false);
                }
            });
        }

        @JavascriptInterface
        public void flush() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    sound.flush();
                }
            });
        }

        @JavascriptInterface
        public void duck(final boolean yes) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    sound.duck(yes);
                }
            });
        }

        /** The version installed now and where newer ones are published. */
        @JavascriptInterface
        public String about() {
            try {
                return new JSONObject().put("repo", Updater.REPO)
                        .put("version", getPackageManager().getPackageInfo(getPackageName(), 0).versionName).toString();
            } catch (PackageManager.NameNotFoundException | JSONException e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void update(final String url) {
            web.execute(new Runnable() {
                @Override
                public void run() {
                    Updater.install(MainActivity.this, url);
                }
            });
        }

        @JavascriptInterface
        public void leave() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    moveTaskToBack(true);
                }
            });
        }

        @JavascriptInterface
        public void uiReady() {
        }
    }

    private void setCall(boolean on, String name) {
        if (on == onCall) return;
        onCall = on;
        Intent service = new Intent(this, CallService.class).putExtra("name", name);
        if (on) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            setVolumeControlStream(android.media.AudioManager.STREAM_VOICE_CALL);
            try {
                startService(service);   // the app is on screen, so this is allowed
            } catch (RuntimeException e) {
                // The call still works while the app is on screen.
            }
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            setVolumeControlStream(android.media.AudioManager.STREAM_MUSIC);
            stopService(service);
        }
        ui.callChanged();
        tavern.callChanged();
    }

    @SuppressLint("WakelockTimeout")
    @Override
    public void atEar(boolean yes) {
        if (ear == null) return;
        if (yes && !ear.isHeld()) ear.acquire();
        else if (!yes && ear.isHeld()) ear.release();
    }

    // ---- permission ---------------------------------------------------------------------

    private boolean micAllowed() {
        return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    private void askForMic() {
        if (micAllowed()) {
            micAnswer();
            return;
        }
        List<String> wanted = new ArrayList<>();
        wanted.add(Manifest.permission.RECORD_AUDIO);
        if (Build.VERSION.SDK_INT >= 33) wanted.add("android.permission.POST_NOTIFICATIONS");
        requestPermissions(wanted.toArray(new String[0]), 1);
    }

    private void micAnswer() {
        JSONObject m = new JSONObject();
        try {
            m.put("ev", "micallowed").put("ok", micAllowed());
        } catch (JSONException e) {
            return;
        }
        say(m);
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] names, int[] results) {
        micAnswer();
    }

    /** A sound clip was chosen, or not. */
    @Override
    protected void onActivityResult(int code, int result, Intent data) {
        if (code != PICK || picked == null) return;
        picked.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
        picked = null;
    }

    // ---- coming and going ------------------------------------------------------------------

    @Override
    public void onBackPressed() {
        if (back.getVisibility() == View.VISIBLE) showTavern(false);
        else event("back");
    }

    @Override
    protected void onStart() {
        super.onStart();
        event("here");
    }

    @Override
    protected void onStop() {
        super.onStop();
        CookieManager.getInstance().flush();
        event("away");
    }

    @Override
    protected void onDestroy() {
        sound.stop();
        if (onCall) {
            onCall = false;
            stopService(new Intent(this, CallService.class));
        }
        if (current == this) current = null;
        web.shutdown();
        frame.removeAllViews();
        ui.destroy();
        ui = null;
        tavern.destroy();
        super.onDestroy();
    }
}
