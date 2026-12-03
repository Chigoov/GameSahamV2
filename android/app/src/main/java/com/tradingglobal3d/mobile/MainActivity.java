package com.tradingglobal3d.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.graphics.Color;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebChromeClient;
import android.webkit.ConsoleMessage;
import android.webkit.JsResult;
import android.webkit.JsPromptResult;
import android.webkit.WebResourceRequest;
import android.widget.TextView;
import android.widget.Toast;
import com.tradingglobal3d.core.facade.TradingFacade;

public class MainActivity extends Activity {
    private WebView webView;
    private TradingFacade facade;
    private TradingWebBridge bridge;
    private GameRuntime runtime;
    private android.widget.FrameLayout content;
    private android.widget.LinearLayout nativeCalendarLayer;
    private NativeCalendarView nativeCalendar;
    private android.view.View calendarReportOpener;
    private boolean calendarComparison, calendarReading, resumed;
    private String calendarSignature;
    private final android.os.Handler calendarUi = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable calendarTick = new Runnable() { @Override public void run() {
        NativeCalendarView target = nativeCalendar;
        if (!calendarShowing() || !resumed) return;
        bridge.beginClockSync(true);
        if (!calendarReading) {
            calendarReading = true;
            bridge.loadCalendarAgenda(json -> {
                org.json.JSONObject data = null;
                String failure = null, signature = null;
                try {
                    data = new org.json.JSONObject(json);
                    if (!data.optBoolean("success")) throw new IllegalStateException(data.optString("message"));
                    signature = data.getString("runId") + data.getString("today") + data.getJSONArray("events");
                } catch (Exception error) { failure = error.getMessage(); }
                org.json.JSONObject received = data;
                String receivedSignature = signature, receivedFailure = failure;
                runOnUiThread(() -> {
                    if (nativeCalendar != target) return;
                    calendarReading = false;
                    if (!resumed) return;
                    if (receivedFailure != null) { calendarSignature = null; target.showError(receivedFailure); }
                    else if (!receivedSignature.equals(calendarSignature)) {
                        calendarSignature = receivedSignature; target.setSnapshot(received);
                    }
                });
            });
        }
        calendarUi.postDelayed(this, 1000);
    }};
    private final java.util.concurrent.atomic.AtomicBoolean notificationDestination = new java.util.concurrent.atomic.AtomicBoolean();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        try {
            android.content.pm.ApplicationInfo info = getPackageManager().getApplicationInfo(getPackageName(), android.content.pm.PackageManager.GET_META_DATA);
            calendarComparison = info.metaData != null && info.metaData.getBoolean("calendar_native_comparison", false);
            if ((info.flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0 && "web".equals(getIntent().getStringExtra("qa_calendar_renderer")))
                calendarComparison = false;
        } catch (android.content.pm.PackageManager.NameNotFoundException impossible) { throw new IllegalStateException(impossible); }

        GameRuntime.foreground = true;
        notificationDestination.set(getIntent().getBooleanExtra("open_notification_inbox", false));
        try {
            runtime = GameRuntime.get(this);
            facade = runtime.facade;
            bridge = runtime.bridge;
            bridge.attachActivity(this);
        } catch (Exception e) {
            TextView error = new TextView(this);
            error.setText("Data game gagal dimuat. Tutup lalu buka kembali aplikasi. Progres tersimpan tidak diubah.");
            error.setPadding(32, 48, 32, 32);
            setContentView(error);
            facade = null;
            return;
        }

        // Startup/load runs on the same clock worker as resume, never on the UI thread.
        bridge.beginClockSync(true);
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            Thread diagnostic = new Thread(() -> {
                try { Thread.sleep(10000); } catch (InterruptedException e) { Thread.currentThread().interrupt(); return; }
                if (bridge.isClockSyncPending()) {
                    for (java.util.Map.Entry<Thread, StackTraceElement[]> entry : Thread.getAllStackTraces().entrySet()) {
                        String name = entry.getKey().getName();
                        if (name.equals("world-clock-reconciliation") || name.contains("JavaBridge") || name.equals("main")) {
                            android.util.Log.d("GameClockDiag", name + " " + entry.getKey().getState() + " " + java.util.Arrays.toString(entry.getValue()));
                        }
                    }
                }
            }, "clock-diagnostic");
            diagnostic.setDaemon(true);
            diagnostic.start();
        }

        // 2. Setup WebView dengan orientasi portrait dan akselerasi hardware
        getWindow().setFlags(
                android.view.WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED,
                android.view.WindowManager.LayoutParams.FLAG_HARDWARE_ACCELERATED);

        webView = new WebView(this);
        webView.setBackgroundColor(Color.parseColor("#0F1720"));
        webView.setLayerType(android.view.View.LAYER_TYPE_NONE, null); // Mencegah GPU RenderThread crash pada Android WebView (Bug #31)
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setOverScrollMode(android.view.View.OVER_SCROLL_NEVER);
        content = new android.widget.FrameLayout(this);
        content.setBackgroundColor(Color.parseColor("#070b14"));
        content.addView(webView, new android.widget.FrameLayout.LayoutParams(
                android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(content);
        if (android.os.Build.VERSION.SDK_INT >= 30) {
            content.setOnApplyWindowInsetsListener((view, insets) -> {
                int types = android.view.WindowInsets.Type.systemBars()
                        | android.view.WindowInsets.Type.displayCutout() | android.view.WindowInsets.Type.ime();
                android.graphics.Insets safe = insets.getInsets(types);
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return new android.view.WindowInsets.Builder(insets)
                        .setInsets(types, android.graphics.Insets.NONE).setDisplayCutout(null).build();
            });
        } else if (android.os.Build.VERSION.SDK_INT >= 28) {
            content.setOnApplyWindowInsetsListener((view, insets) -> {
                int left = insets.getSystemWindowInsetLeft();
                int top = insets.getSystemWindowInsetTop();
                int right = insets.getSystemWindowInsetRight();
                int bottom = insets.getSystemWindowInsetBottom();
                android.view.DisplayCutout cutout = insets.getDisplayCutout();
                if (cutout != null) {
                    left = Math.max(left, cutout.getSafeInsetLeft());
                    top = Math.max(top, cutout.getSafeInsetTop());
                    right = Math.max(right, cutout.getSafeInsetRight());
                    bottom = Math.max(bottom, cutout.getSafeInsetBottom());
                }
                view.setPadding(left, top, right, bottom);
                return insets.consumeDisplayCutout().replaceSystemWindowInsets(0, 0, 0, 0);
            });
        } else {
            content.setOnApplyWindowInsetsListener((view, insets) -> {
                view.setPadding(insets.getSystemWindowInsetLeft(),
                        insets.getSystemWindowInsetTop(),
                        insets.getSystemWindowInsetRight(),
                        insets.getSystemWindowInsetBottom());
                return insets.replaceSystemWindowInsets(0, 0, 0, 0);
            });
        }
        content.requestApplyInsets();

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setLoadsImagesAutomatically(true);

        // Pasang Native Bridge ke domain ekonomi
        webView.addJavascriptInterface(bridge, "TradingNativeBridge");

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                if (message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    android.util.Log.e("GameWebView", message.sourceId() + ":" + message.lineNumber() + " " + message.message());
                }
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Game Saham")
                        .setMessage(message)
                        .setPositiveButton(android.R.string.ok, (dialog, which) -> result.confirm())
                        .setCancelable(false)
                        .show();
                return true;
            }

            @Override
            public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Konfirmasi")
                        .setMessage(message)
                        .setPositiveButton("Lanjutkan", (dialog, which) -> result.confirm())
                        .setNegativeButton("Batal", (dialog, which) -> result.cancel())
                        .setCancelable(false)
                        .show();
                return true;
            }

            @Override
            public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
                final android.widget.EditText input = new android.widget.EditText(MainActivity.this);
                input.setText(defaultValue);
                input.setInputType(android.text.InputType.TYPE_CLASS_NUMBER);
                new AlertDialog.Builder(MainActivity.this)
                        .setTitle("Input Angka")
                        .setMessage(message)
                        .setView(input)
                        .setPositiveButton("Lanjut", (dialog, which) -> result.confirm(input.getText().toString()))
                        .setNegativeButton("Batal", (dialog, which) -> result.cancel())
                        .setCancelable(false)
                        .show();
                return true;
            }
        });

        // The Java bridge is available only to packaged application content.
        settings.setAllowContentAccess(false);
        webView.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !request.getUrl().toString().startsWith("file:///android_asset/www/");
            }
            @Override public void onPageFinished(WebView view, String url) { showSaveFailure(); }
        });
        webView.loadUrl("file:///android_asset/www/index.html");
        if (android.os.Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, this::handleBack);
        }
    }

    @Override
    protected void onPause() {
        super.onPause();
        resumed = false;
        calendarUi.removeCallbacks(calendarTick);
        GameRuntime.foreground = false;
        if (bridge != null) bridge.beginClockSync(false);
    }

    @Override
    protected void onStop() {
        super.onStop();
        // Fail-safe autosave saat aplikasi diminimalkan / diswipe keluar
        if (bridge != null) bridge.beginClockSync(false);
    }

    @Override
    protected void onDestroy() {
        nativeCalendar = null;
        calendarUi.removeCallbacks(calendarTick);
        if (bridge != null) {
            bridge.detachActivity(this);
        }
        if (webView != null) {
            webView.stopLoading();
            webView.clearHistory();
            webView.removeAllViews();
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }

    private boolean saveFailed;

    public void notifySaveFailed(boolean failed) {
        this.saveFailed = failed;
        if (failed) {
            runOnUiThread(this::showSaveFailure);
        } else if (webView != null) {
            runOnUiThread(() -> webView.evaluateJavascript("document.getElementById('native-save-warning')?.remove();", null));
        }
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        GameRuntime.foreground = true;
        if (runtime != null) runtime.notifications.schedule();
        if (bridge != null) bridge.beginClockSync(true);
        if (calendarShowing()) { calendarSignature = null; calendarUi.post(calendarTick); }
        showSaveFailure();
    }

    private void showSaveFailure() {
        if (saveFailed && webView != null) {
            webView.evaluateJavascript("window.showNativeSaveFailure && window.showNativeSaveFailure()", null);
            Toast.makeText(this, "Progres terakhir belum tersimpan. Coba simpan ulang melalui Pengaturan.", Toast.LENGTH_LONG).show();
        }
    }

    @Override
    @android.annotation.SuppressLint("GestureBackNavigation") // API 26–32 fallback; API 33+ registers native callback above.
    public void onBackPressed() {
        handleBack();
    }

    GameNotifications notifications() { return runtime.notifications; }

    void requestNotificationPermission() {
        runOnUiThread(() -> {
            if (android.os.Build.VERSION.SDK_INT >= 33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                    != android.content.pm.PackageManager.PERMISSION_GRANTED)
                requestPermissions(new String[]{android.Manifest.permission.POST_NOTIFICATIONS}, GameNotifications.PERMISSION_REQUEST);
            else refreshNotificationSettings();
        });
    }

    @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(requestCode, permissions, results);
        if (requestCode == GameNotifications.PERMISSION_REQUEST) refreshNotificationSettings();
    }

    private void refreshNotificationSettings() {
        if (runtime == null) return;
        runtime.notifications.schedule();
        bridge.refreshNotificationCheckpoint();
        if (webView != null) webView.evaluateJavascript("window.refreshGameNotificationSettings?.()", null);
    }

    void openNotificationPermissionSettings() {
        runOnUiThread(() -> startActivity(new android.content.Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, getPackageName())));
    }

    @Override protected void onNewIntent(android.content.Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (intent.getBooleanExtra("open_notification_inbox", false)) {
            if (nativeCalendar != null) closeNativeCalendar("BACK");
            notificationDestination.set(true);
            if (webView != null) webView.evaluateJavascript("window.openPendingNotificationDestination?.()", null);
        }
    }

    synchronized boolean consumeNotificationDestination() {
        return notificationDestination.getAndSet(false);
    }

    boolean hasNativeCalendar() { return calendarComparison; }

    private boolean calendarShowing() {
        return nativeCalendarLayer != null && nativeCalendarLayer.getVisibility() == android.view.View.VISIBLE;
    }

    void openNativeCalendar() {
        runOnUiThread(() -> {
            if (!calendarComparison || calendarShowing() || isFinishing()) return;
            if (nativeCalendar != null) {
                nativeCalendarLayer.setVisibility(android.view.View.VISIBLE);
                webView.setVisibility(android.view.View.INVISIBLE);
                if (calendarReportOpener != null && calendarReportOpener.isAttachedToWindow()) calendarReportOpener.requestFocus();
                calendarSignature = null;
                calendarUi.removeCallbacks(calendarTick);
                calendarUi.post(calendarTick);
                return;
            }
            nativeCalendarLayer = new android.widget.LinearLayout(this);
            nativeCalendarLayer.setOrientation(android.widget.LinearLayout.VERTICAL);
            nativeCalendarLayer.setBackgroundColor(0xff0f1716);
            android.widget.Button back = new android.widget.Button(this);
            back.setText("‹  Kalender"); back.setAllCaps(false);
            back.setContentDescription("Kembali ke Pusat Keuangan");
            back.setOnClickListener(view -> closeNativeCalendar("BACK"));
            nativeCalendarLayer.addView(back);
            nativeCalendar = new NativeCalendarView(this, this::closeNativeCalendar, () -> calendarSignature = null);
            nativeCalendarLayer.addView(nativeCalendar, new android.widget.LinearLayout.LayoutParams(-1, 0, 1));
            content.addView(nativeCalendarLayer, new android.widget.FrameLayout.LayoutParams(-1, -1));
            webView.setVisibility(android.view.View.INVISIBLE);
            calendarReading = false; calendarSignature = null;
            calendarUi.removeCallbacks(calendarTick); calendarUi.post(calendarTick);
        });
    }

    private void closeNativeCalendar(String destination) {
        if (nativeCalendar == null) return;
        calendarUi.removeCallbacks(calendarTick);
        if (destination.startsWith("EARNINGS:")) {
            calendarReportOpener = nativeCalendar.findFocus();
            nativeCalendarLayer.setVisibility(android.view.View.GONE);
        } else {
            calendarReportOpener = null;
            nativeCalendar = null;
            content.removeView(nativeCalendarLayer); nativeCalendarLayer = null;
        }
        webView.setVisibility(android.view.View.VISIBLE);
        webView.evaluateJavascript("window.finishNativeCalendar?.(" + org.json.JSONObject.quote(destination) + ")", null);
    }

    private void handleBack() {
        if (calendarShowing()) { closeNativeCalendar("BACK"); return; }
        if (webView == null) { finish(); return; }
        webView.evaluateJavascript("Boolean(window.closeActiveLayer && window.closeActiveLayer())", handled -> {
            if ("true".equals(handled)) return;
            if (webView.canGoBack()) webView.goBack();
            else finish();
        });
    }
}
