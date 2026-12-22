package com.neno.desktop

import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.util.concurrent.atomic.AtomicBoolean

class MainActivity : TauriActivity() {

    companion object {
        init {
            try {
                System.loadLibrary("neno_lib")
            } catch (e: Throwable) {
                try {
                    System.loadLibrary("zuno_lib")
                } catch (e2: Throwable) {
                    e2.printStackTrace()
                }
            }
        }

        @JvmStatic
        var instance: MainActivity? = null
            private set

        init {
            try {
                val previousHandler = Thread.getDefaultUncaughtExceptionHandler()
                Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
                    try {
                        android.util.Log.e("NenoCrash", "Fatal exception on thread ${thread.name}: ${throwable.message}", throwable)
                        instance?.let { act ->
                            val logFile = java.io.File(act.filesDir, "last_crash.log")
                            logFile.writeText("Time: ${System.currentTimeMillis()}\nThread: ${thread.name}\n${throwable.stackTraceToString()}\n")
                        }
                    } catch (_: Throwable) {}
                    previousHandler?.uncaughtException(thread, throwable)
                }
            } catch (_: Throwable) {}
        }
    }

    var targetWebView: WebView? = null

    /**
     * Background keepalive for the WebView's evaluateJavascript queue.
     *
     * When the Activity is stopped (screen locked / app minimised), Android defers
     * evaluateJavascript calls even though our onStop/onPause overrides call
     * webView.onResume() and resumeTimers(). Tauri uses evaluateJavascript to emit
     * events from Rust to JS — including `native-audio-ended` — so deferred calls
     * prevent the JS player from advancing the queue until the app is re-opened,
     * producing the symptom where the next song only starts on app open.
     *
     * Posting a no-op eval every 3500 ms keeps the WebView message loop active and
     * ensures any Tauri events queued by Rust are processed promptly in background.
     */
    private val backgroundKeepaliveHandler = Handler(Looper.getMainLooper())
    private val backgroundKeepaliveRunnable = object : Runnable {
        override fun run() {
            if (isActivityResumed || (!isMediaActive && !MediaPlaybackService.isPlaybackActive)) {
                stopBackgroundKeepalive()
                return
            }
            pumpBackgroundWebView()
            backgroundKeepaliveHandler.postDelayed(this, 30000L)
        }
    }

    fun isMediaPlaybackOngoing(): Boolean = isMediaActive || MediaPlaybackService.isPlaybackActive

    fun pumpBackgroundWebView() {
        runOnUiThread {
            if (!isMediaActive && !MediaPlaybackService.isPlaybackActive) {
                stopBackgroundKeepalive()
                return@runOnUiThread
            }
            try {
                val wv = resolveWebView()
                wv?.let {
                    it.onResume()
                    it.resumeTimers()
                    val tickJs = "if (typeof window.__neno_background_tick === 'function') { window.__neno_background_tick(); } else { void 0; }"
                    it.evaluateJavascript(tickJs, null)
                }
            } catch (_: Throwable) {}
        }
    }
    private var backgroundKeepaliveActive = false
    @Volatile
    private var isActivityResumed = false
    @Volatile
    private var isMediaActive = false
    /** Tracks whether the WebView settings have been applied for the current WebView instance. */
    private var hasWebViewSetup = false
    private val nativeCommandExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()

    fun setMediaPlaybackActive(active: Boolean) {
        isMediaActive = active
        if (!active && !isActivityResumed) {
            runOnUiThread { stopBackgroundKeepalive() }
        } else if (active && !isActivityResumed) {
            runOnUiThread { startBackgroundKeepalive() }
        }
    }

    private fun resolveWebView(): WebView? {
        val current = targetWebView?.takeIf { it.isAttachedToWindow }
        if (current != null) return current
        val discovered = findWebView(window.decorView)
        if (discovered != null && discovered !== targetWebView) {
            hasWebViewSetup = false
            targetWebView = discovered
        }
        return discovered ?: targetWebView
    }

    private fun startBackgroundKeepalive() {
        if (backgroundKeepaliveActive || (!isMediaActive && !MediaPlaybackService.isPlaybackActive)) return
        backgroundKeepaliveActive = true
        backgroundKeepaliveHandler.post(backgroundKeepaliveRunnable)
    }

    private fun stopBackgroundKeepalive() {
        backgroundKeepaliveActive = false
        backgroundKeepaliveHandler.removeCallbacks(backgroundKeepaliveRunnable)
    }

    private external fun initAndroidContext(context: android.content.Context)
    private external fun nativeMediaCommand(command: String): Boolean

    fun isActivityInForeground(): Boolean = isActivityResumed

    fun isAppInteractiveAndForeground(): Boolean {
        if (!isActivityResumed) return false
        return try {
            val pm = getSystemService(android.content.Context.POWER_SERVICE) as? android.os.PowerManager
            pm?.isInteractive != false
        } catch (_: Throwable) {
            isActivityResumed
        }
    }

    fun updateMediaNotificationFromNative(
        title: String,
        artist: String,
        isPlaying: Boolean,
        artworkUrl: String?,
        durationSec: Long,
        positionSec: Long,
        playbackState: String
    ) {
        isMediaActive = isPlaying || playbackState == "loading" || playbackState == "playing"
        if (isMediaActive && !isActivityResumed) {
            runOnUiThread { startBackgroundKeepalive() }
        }
        MediaPlaybackService.startOrUpdate(
            applicationContext,
            title,
            artist,
            isPlaying,
            artworkUrl,
            durationSec,
            positionSec,
            playbackState
        )
    }

    @Volatile
    private var pendingDeepLinkUrl: String? = null

    private fun extractDeepLinkFromIntent(intent: Intent?): String? {
        if (intent == null) return null
        return when (intent.action) {
            Intent.ACTION_VIEW -> intent.dataString?.takeIf { it.isNotBlank() }
            Intent.ACTION_SEND -> {
                if (intent.type?.startsWith("text/") == true || intent.type == "text/plain") {
                    val sharedText = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return null
                    val regex = Regex("""(?:https?://|neonmusic://)\S+""", RegexOption.IGNORE_CASE)
                    regex.find(sharedText)?.value?.trimEnd('.', ',', ')', ']', ';', '"', '\'')
                } else {
                    null
                }
            }
            else -> null
        }
    }

    private fun handleIncomingDeepLink(intent: Intent?, dispatchNow: Boolean = true) {
        val url = extractDeepLinkFromIntent(intent) ?: return
        pendingDeepLinkUrl = url
        if (!dispatchNow) return
        window.decorView.postDelayed({
            try {
                if (!isActivityResumed) return@postDelayed
                val wv = resolveWebView() ?: return@postDelayed
                val quotedUrl = org.json.JSONObject.quote(url)
                wv.evaluateJavascript(
                    "(function(){ if (typeof window.__neno_handle_deep_link === 'function') { return window.__neno_handle_deep_link($quotedUrl); } return 'pending'; })()"
                ) { result ->
                    if (result == "\"ok\"" || result == "ok") {
                        if (pendingDeepLinkUrl == url) {
                            pendingDeepLinkUrl = null
                        }
                    }
                }
            } catch (_: Throwable) {}
        }, 200L)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        try {
            enableEdgeToEdge()
        } catch (_: Throwable) {}
        super.onCreate(savedInstanceState)
        try {
            WindowCompat.setDecorFitsSystemWindows(window, false)
            @Suppress("DEPRECATION")
            window.statusBarColor = Color.TRANSPARENT
            @Suppress("DEPRECATION")
            window.navigationBarColor = Color.TRANSPARENT
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.isNavigationBarContrastEnforced = false
                window.isStatusBarContrastEnforced = false
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                window.attributes.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                window.attributes.layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
            window.attributes = window.attributes
        } catch (_: Throwable) {}
        instance = this

        // Prevent WryLifecycleObserver from putting Rust/Tao into Suspended state during background playback
        try {
            androidx.lifecycle.ProcessLifecycleOwner.get().lifecycle.removeObserver(WryLifecycleObserver)
        } catch (_: Throwable) {}

        try {
            initAndroidContext(applicationContext)
        } catch (e: Throwable) {
            e.printStackTrace()
        }

        try {
            onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    val webView = targetWebView
                    if (webView != null) {
                        webView.evaluateJavascript(
                            "(function() { if (typeof window.__neno_handle_android_back === 'function') { return window.__neno_handle_android_back(); } if (typeof window.__zuno_handle_android_back === 'function') { return window.__zuno_handle_android_back(); } return false; })()"
                        ) { result ->
                            if (result != "true") {
                                moveTaskToBack(true)
                            }
                        }
                    } else {
                        moveTaskToBack(true)
                    }
                }
            })
        } catch (_: Throwable) {}

        try {
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
                if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 101)
                }
            }
        } catch (_: Throwable) {}

        try {
            registerMediaControlReceiver()
        } catch (_: Throwable) {}

        try {
            window.decorView.post {
                setupWebView()
            }
        } catch (_: Throwable) {}

        try {
            handleIncomingDeepLink(intent, dispatchNow = false)
        } catch (_: Throwable) {}
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        if (targetWebView !== webView) {
            hasWebViewSetup = false
        }
        targetWebView = webView
        setupWebView()
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        try {
            setIntent(intent)
            syncForegroundBackgroundState()
            handleIncomingDeepLink(intent, dispatchNow = true)
        } catch (e: Throwable) {
            e.printStackTrace()
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            syncForegroundBackgroundState()
        }
    }

    private fun syncForegroundBackgroundState() {
        runOnUiThread {
            try {
                val wv = resolveWebView()
                wv?.let {
                    if (isActivityResumed) {
                        it.onResume()
                    }
                    it.resumeTimers()
                    it.evaluateJavascript(
                        "if (typeof window.__neno_sync_background_state === 'function') { window.__neno_sync_background_state(); }",
                        null
                    )
                }
            } catch (_: Throwable) {}
        }
    }

    override fun onResume() {
        super.onResume()
        isActivityResumed = true
        // App returned to foreground: stop the background keepalive — the foreground
        // rendering loop handles evaluateJavascript calls normally from here.
        stopBackgroundKeepalive()
        setupWebView()
        targetWebView?.resumeTimers()
        syncForegroundBackgroundState()
    }

    override fun onPause() {
        isActivityResumed = false
        if (MediaPlaybackService.isInAppVideoMode) {
            if (MediaPlaybackService.isPlaybackActive) {
                isMediaActive = true
            }
            resolveWebView()?.evaluateJavascript(
                "if (typeof window.__neno_prepare_background_video === 'function') { window.__neno_prepare_background_video(); }",
                null
            )
        }
        super.onPause()
        if (!isMediaActive && !MediaPlaybackService.isPlaybackActive) {
            stopBackgroundKeepalive()
            return
        }
        // WryActivity (auto-generated) calls mWebView.onPause() inside super.onPause().
        // Immediately resume WebView & timers while media is active so Chromium does not
        // pause the WebView renderer / keepalive audio elements during background playback.
        resolveWebView()?.let { wv ->
            wv.onResume()
            wv.resumeTimers()
        }
        startBackgroundKeepalive()
    }

    override fun onStop() {
        super.onStop()
        if (!isMediaActive && !MediaPlaybackService.isPlaybackActive) {
            stopBackgroundKeepalive()
            return
        }
        // Keep webview media playback engine active when screen locks or app minimizes
        resolveWebView()?.let { wv ->
            wv.onResume()
            wv.resumeTimers()
        }
        startBackgroundKeepalive()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val webView = targetWebView
        if (webView != null) {
            webView.evaluateJavascript(
                "(function() { if (typeof window.__neno_handle_android_back === 'function') { return window.__neno_handle_android_back(); } if (typeof window.__zuno_handle_android_back === 'function') { return window.__zuno_handle_android_back(); } return false; })()"
            ) { result ->
                if (result != "true") {
                    moveTaskToBack(true)
                }
            }
        } else {
            moveTaskToBack(true)
        }
    }

    private fun setupWebView() {
        val webView = resolveWebView()
        if (webView != null) {
            if (targetWebView !== webView) {
                // New WebView instance — reset the setup flag so settings are applied.
                hasWebViewSetup = false
            }
            targetWebView = webView
            // Settings and interface registration are expensive; only run once per instance.
            if (!hasWebViewSetup) {
                hasWebViewSetup = true
                webView.settings.apply {
                    mediaPlaybackRequiresUserGesture = false
                    domStorageEnabled = true
                    databaseEnabled = true
                    cacheMode = android.webkit.WebSettings.LOAD_DEFAULT
                    useWideViewPort = true
                    loadWithOverviewMode = true
                    mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
                    allowFileAccess = false
                    allowContentAccess = false
                    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
                        safeBrowsingEnabled = true
                    }
                }
                webView.setLayerType(View.LAYER_TYPE_HARDWARE, null)
                webView.setBackgroundColor(android.graphics.Color.parseColor("#050505"))
                webView.isVerticalScrollBarEnabled = false
                webView.isHorizontalScrollBarEnabled = false
                // Remove the edge-glow overscroll effect: it triggers a GPU compositing
                // layer on every scroll boundary, adding ~2 ms of jank on mid-range phones.
                webView.overScrollMode = View.OVER_SCROLL_NEVER
                // Suppress WebView's internal haptic scheduling — it runs on the main thread
                // and causes measurable lag during fast list scrolling.
                webView.isHapticFeedbackEnabled = false
                // Tell Android's process scheduler this WebView is user-visible and important
                // so it is not de-prioritised when memory pressure hits during playback.
                if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
                    webView.setRendererPriorityPolicy(
                        android.webkit.WebView.RENDERER_PRIORITY_IMPORTANT,
                        false
                    )
                }
                webView.settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                webView.addJavascriptInterface(WebAppInterface(this), "AndroidMediaBridge")
            }
        }
    }

    fun findWebView(view: View): WebView? {
        if (view is WebView) return view
        if (view is ViewGroup) {
            for (i in 0 until view.childCount) {
                val child = findWebView(view.getChildAt(i))
                if (child != null) return child
            }
        }
        return null
    }

    fun dispatchMediaControl(command: String) {
        if (command == "pumpWebView") {
            pumpBackgroundWebView()
            return
        }

        val supportsNativeFallback =
            command == "next" ||
                command == "prev" ||
                command == "play" ||
                command == "pause" ||
                command == "toggle" ||
                command == "playPause" ||
                command == "audioDeviceChanged" ||
                command == "outputDeviceChanged" ||
                command.startsWith("seekTo:") ||
                command.startsWith("resumeFromCall:")

        // While backgrounded / screen-off, Rust's BackgroundQueueManager owns the active
        // track and queue natively — execute directly on a serialized native worker thread
        // without touching tao/WebView foreground lifecycle.
        if (supportsNativeFallback && !isAppInteractiveAndForeground()) {
            nativeCommandExecutor.execute {
                try {
                    nativeMediaCommand(command)
                } catch (_: Throwable) {}
            }
            return
        }

        runOnUiThread {
            val handledByJs = AtomicBoolean(false)
            val fallbackDelayMs = if (
                command.startsWith("resumeFromCall:") ||
                command == "audioDeviceChanged"
            ) {
                1800L
            } else {
                650L
            }
            val nativeFallbackRunnable = if (supportsNativeFallback) {
                Runnable {
                    if (handledByJs.compareAndSet(false, true)) {
                        nativeCommandExecutor.execute {
                            try {
                                nativeMediaCommand(command)
                            } catch (_: Throwable) {}
                        }
                    }
                }
            } else {
                null
            }
            nativeFallbackRunnable?.let { backgroundKeepaliveHandler.postDelayed(it, fallbackDelayMs) }

            val wv = resolveWebView()
            if (wv == null) {
                nativeFallbackRunnable?.let {
                    backgroundKeepaliveHandler.removeCallbacks(it)
                    it.run()
                }
                return@runOnUiThread
            }
            wv.let {
                val escapedCommand = command.replace("'", "\\'")
                val js = "(function(){ if (window.__neno_media_command) { window.__neno_media_command('$escapedCommand'); return 'ok'; } if (window.__zuno_media_command) { window.__zuno_media_command('$escapedCommand'); return 'ok'; } window.dispatchEvent(new CustomEvent('com.neno.desktop.MEDIA_CONTROL', { detail: { command: '$escapedCommand' } })); return 'ev'; })()"
                try {
                    if (isActivityResumed) {
                        it.onResume()
                    }
                    it.resumeTimers()
                    it.evaluateJavascript(js) { result ->
                        if (result == "\"ok\"") {
                            handledByJs.set(true)
                            nativeFallbackRunnable?.let { r -> backgroundKeepaliveHandler.removeCallbacks(r) }
                        }
                    }
                } catch (_: Throwable) {
                    try {
                        it.loadUrl("javascript:(function(){try{" + js + "}catch(e){}})()")
                    } catch (_: Throwable) {}
                }
            }
        }
    }

    private var mediaControlReceiver: android.content.BroadcastReceiver? = null

    private fun registerMediaControlReceiver() {
        try {
            mediaControlReceiver = object : android.content.BroadcastReceiver() {
                override fun onReceive(context: android.content.Context?, intent: android.content.Intent?) {
                    val command = intent?.getStringExtra("command")
                    if (!command.isNullOrBlank()) {
                        dispatchMediaControl(command)
                    }
                }
            }
            val filter = android.content.IntentFilter().apply {
                addAction("com.neno.desktop.MEDIA_CONTROL")
                addAction("com.zuno.desktop.MEDIA_CONTROL")
            }
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(mediaControlReceiver, filter, android.content.Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(mediaControlReceiver, filter)
            }
        } catch (e: Throwable) {
            e.printStackTrace()
        }
    }

    private fun unregisterMediaControlReceiver() {
        mediaControlReceiver?.let {
            try {
                unregisterReceiver(it)
            } catch (_: Exception) {}
            mediaControlReceiver = null
        }
    }

    override fun onDestroy() {
        stopBackgroundKeepalive()
        unregisterMediaControlReceiver()
        if (instance == this) {
            instance = null
        }
        super.onDestroy()
    }

    var currentSignInDialog: android.app.Dialog? = null

    fun dismissGoogleSignInDialog() {
        runOnUiThread {
            if (currentSignInDialog?.isShowing == true) {
                currentSignInDialog?.dismiss()
            }
            currentSignInDialog = null
        }
    }

    class WebAppInterface(private val activity: MainActivity) {
        @JavascriptInterface
        fun consumePendingDeepLink(): String? {
            val url = activity.pendingDeepLinkUrl
            activity.pendingDeepLinkUrl = null
            return url
        }

        @JavascriptInterface
        fun getLastCrashLog(): String {
            return try {
                val file = java.io.File(activity.filesDir, "last_crash.log")
                if (file.exists()) file.readText() else ""
            } catch (_: Throwable) {
                ""
            }
        }

        @JavascriptInterface
        fun setSystemBarsLight(isLight: Boolean) {
            activity.runOnUiThread {
                try {
                    val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
                    controller.isAppearanceLightStatusBars = isLight
                    controller.isAppearanceLightNavigationBars = isLight
                } catch (_: Throwable) {}
            }
        }

        @JavascriptInterface
        fun updateMedia(title: String, artist: String, isPlaying: Boolean) {
            activity.setMediaPlaybackActive(isPlaying)
            MediaPlaybackService.startOrUpdate(activity, title, artist, isPlaying, null, 0L, 0L, if (isPlaying) "playing" else "paused")
        }

        @JavascriptInterface
        fun updateMedia(title: String, artist: String, isPlaying: Boolean, artworkUrl: String?, durationSec: Long, positionSec: Long) {
            activity.setMediaPlaybackActive(isPlaying)
            MediaPlaybackService.startOrUpdate(activity, title, artist, isPlaying, artworkUrl, durationSec, positionSec, if (isPlaying) "playing" else "paused")
        }

        @JavascriptInterface
        fun updateMedia(title: String, artist: String, isPlaying: Boolean, artworkUrl: String?, durationSec: Long, positionSec: Long, playbackState: String?) {
            val resolvedState = playbackState ?: if (isPlaying) "playing" else "paused"
            activity.setMediaPlaybackActive(isPlaying || resolvedState == "loading" || resolvedState == "playing")
            MediaPlaybackService.startOrUpdate(activity, title, artist, isPlaying, artworkUrl, durationSec, positionSec, resolvedState)
        }

        @JavascriptInterface
        fun syncPosition(positionSec: Long) {
            MediaPlaybackService.syncPosition(activity, positionSec)
        }

        @JavascriptInterface
        fun setInAppVideoMode(active: Boolean) {
            if (active) {
                MediaPlaybackService.isInAppVideoMode = true
            } else {
                MediaPlaybackService.onExitInAppVideoMode()
            }
        }

        @JavascriptInterface
        fun isAppInForeground(): Boolean = activity.isAppInteractiveAndForeground()

        @Volatile
        private var currentFullscreenLandscape = false

        @JavascriptInterface
        fun setVideoFullscreen(landscape: Boolean) {
            if (currentFullscreenLandscape == landscape) return
            currentFullscreenLandscape = landscape
            activity.runOnUiThread {
                try {
                    val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
                    if (landscape) {
                        controller.systemBarsBehavior =
                            WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                        controller.hide(WindowInsetsCompat.Type.systemBars())
                        activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
                    } else {
                        activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                        controller.show(WindowInsetsCompat.Type.systemBars())
                    }
                } catch (_: Throwable) {}
            }
        }

        @JavascriptInterface
        fun stopMedia() {
            activity.setMediaPlaybackActive(false)
            MediaPlaybackService.stop(activity)
        }

        @JavascriptInterface
        fun signInGoogle() {
            activity.showGoogleSignInDialog()
        }

        @JavascriptInterface
        fun cancelSignInGoogle() {
            activity.dismissGoogleSignInDialog()
        }

        @JavascriptInterface
        fun signOutGoogle() {
            activity.clearGoogleSession()
        }

        @JavascriptInterface
        fun shareText(title: String, text: String, url: String) {
            activity.runOnUiThread {
                try {
                    val shareBody = if (text.isNotBlank() && url.isNotBlank()) {
                        if (text.contains(url)) text else "$text\n$url"
                    } else if (url.isNotBlank()) {
                        url
                    } else {
                        text
                    }
                    val intent = android.content.Intent(android.content.Intent.ACTION_SEND).apply {
                        type = "text/plain"
                        putExtra(android.content.Intent.EXTRA_SUBJECT, title)
                        putExtra(android.content.Intent.EXTRA_TEXT, shareBody)
                    }
                    val chooser = android.content.Intent.createChooser(intent, if (title.isNotBlank()) title else "Share via")
                    activity.startActivity(chooser)
                } catch (e: Exception) {
                    e.printStackTrace()
                }
            }
        }

        @JavascriptInterface
        fun getDeviceAbis(): String {
            return android.os.Build.SUPPORTED_ABIS.joinToString(",")
        }

        @JavascriptInterface
        fun isIgnoringBatteryOptimizations(): Boolean {
            if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.M) {
                return true
            }
            return try {
                val pm = activity.getSystemService(android.content.Context.POWER_SERVICE) as? android.os.PowerManager
                pm?.isIgnoringBatteryOptimizations(activity.packageName) == true
            } catch (_: Throwable) {
                false
            }
        }

        @JavascriptInterface
        fun openBatteryOptimizationSettings(): Boolean {
            return try {
                activity.runOnUiThread {
                    // 1. One-tap system popup ("Allow Neon Music to always run in background?") when currently restricted
                    if (!isIgnoringBatteryOptimizations() &&
                        android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M
                    ) {
                        try {
                            val requestIntent = android.content.Intent(
                                android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                android.net.Uri.parse("package:${activity.packageName}")
                            ).apply {
                                addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                            }
                            if (activity.packageManager.resolveActivity(requestIntent, 0) != null) {
                                activity.startActivity(requestIntent)
                                return@runOnUiThread
                            }
                        } catch (_: Throwable) {}
                    }

                    // 2. Xiaomi / MIUI / HyperOS: open the exact per-app "No restrictions" battery screen
                    try {
                        val miuiIntent = android.content.Intent().apply {
                            setClassName(
                                "com.miui.powerkeeper",
                                "com.miui.powerkeeper.ui.HiddenAppsConfigActivity"
                            )
                            putExtra("package_name", activity.packageName)
                            putExtra("package_label", "Neon Music")
                            addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        if (activity.packageManager.resolveActivity(miuiIntent, 0) != null) {
                            activity.startActivity(miuiIntent)
                            return@runOnUiThread
                        }
                    } catch (_: Throwable) {}

                    // 2. Standard Android Battery Optimization settings screen (zero extra permissions)
                    try {
                        val batteryIntent = android.content.Intent(
                            android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS
                        ).apply {
                            addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                        }
                        if (activity.packageManager.resolveActivity(batteryIntent, 0) != null) {
                            activity.startActivity(batteryIntent)
                            return@runOnUiThread
                        }
                    } catch (_: Throwable) {}

                    // 3. Universal fallback: App Info screen for Neon Music
                    val appDetailsIntent = android.content.Intent(
                        android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        android.net.Uri.parse("package:${activity.packageName}")
                    ).apply {
                        addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    activity.startActivity(appDetailsIntent)
                }
                true
            } catch (_: Throwable) {
                false
            }
        }
    }

    fun clearGoogleSession() {
        runOnUiThread {
            try {
                val cookieManager = android.webkit.CookieManager.getInstance()
                cookieManager.removeSessionCookies(null)
                cookieManager.removeAllCookies {
                    try {
                        cookieManager.flush()
                    } catch (_: Throwable) {}
                }
                cookieManager.flush()
                android.webkit.WebStorage.getInstance().deleteAllData()
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }
    }

    fun showGoogleSignInDialog() {
        runOnUiThread {
            val dialog = android.app.Dialog(this, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
            currentSignInDialog = dialog

            val rootLayout = android.widget.LinearLayout(this).apply {
                orientation = android.widget.LinearLayout.VERTICAL
                setBackgroundColor(android.graphics.Color.BLACK)
            }

            // Top Bar
            val topBar = android.widget.LinearLayout(this).apply {
                orientation = android.widget.LinearLayout.HORIZONTAL
                setBackgroundColor(android.graphics.Color.parseColor("#18181b"))
                setPadding(32, 32, 32, 32)
                gravity = android.view.Gravity.CENTER_VERTICAL
            }

            val titleView = android.widget.TextView(this).apply {
                text = "Sign in to YouTube Music"
                setTextColor(android.graphics.Color.WHITE)
                textSize = 18f
                typeface = android.graphics.Typeface.DEFAULT_BOLD
                layoutParams = android.widget.LinearLayout.LayoutParams(0, android.view.ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            }

            val closeButton = android.widget.Button(this).apply {
                text = "✕ Close"
                setTextColor(android.graphics.Color.WHITE)
                setBackgroundColor(android.graphics.Color.TRANSPARENT)
                setOnClickListener {
                    dialog.dismiss()
                }
            }

            topBar.addView(titleView)
            topBar.addView(closeButton)
            rootLayout.addView(topBar)

            // Progress Bar
            val progressBar = android.widget.ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
                layoutParams = android.widget.LinearLayout.LayoutParams(
                    android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                    6
                )
                max = 100
                progress = 0
                visibility = android.view.View.VISIBLE
            }
            rootLayout.addView(progressBar)

            // WebView for Google login
            val loginWebView = android.webkit.WebView(this)
            loginWebView.layoutParams = android.widget.LinearLayout.LayoutParams(
                android.view.ViewGroup.LayoutParams.MATCH_PARENT,
                android.view.ViewGroup.LayoutParams.MATCH_PARENT
            )

            val settings = loginWebView.settings
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.setSupportZoom(true)
            settings.builtInZoomControls = true
            settings.displayZoomControls = false
            settings.setSupportMultipleWindows(false)
            settings.javaScriptCanOpenWindowsAutomatically = true

            // Critical: Google OAuth blocks WebView with disallowed_useragent if userAgent contains "; wv" or "Version/4.0"
            val defaultUa = settings.userAgentString
            val customUa = defaultUa
                .replace("; wv", "")
                .replace(Regex("""Version/\d+\.\d+\s*"""), "")
            settings.userAgentString = customUa

            val cookieManager = android.webkit.CookieManager.getInstance()
            cookieManager.setAcceptCookie(true)
            cookieManager.setAcceptThirdPartyCookies(loginWebView, true)

            var signedIn = false
            var handledCallback = false
            var pageFinishedOnMusic = false
            var firstMusicHostSeenAtMs = 0L

            fun dispatchSignInCookie(fullCookieHeader: String) {
                if (handledCallback) return
                handledCallback = true
                val quoted = org.json.JSONObject.quote(fullCookieHeader)
                runOnUiThread {
                    val wv = resolveWebView()
                    wv?.let {
                        it.onResume()
                        it.resumeTimers()
                        it.evaluateJavascript(
                            "if (window.__neno_on_google_signin) { window.__neno_on_google_signin($quoted); } else if (window.__zuno_on_google_signin) { window.__zuno_on_google_signin($quoted); }",
                            null
                        )
                    }
                    try {
                        if (dialog.isShowing) dialog.dismiss()
                    } catch (_: Throwable) {}
                }
            }

            fun checkCookies(url: String?, isPageFinished: Boolean) {
                if (signedIn) return
                val currentUrl = url ?: loginWebView.url ?: ""

                val uri = try { android.net.Uri.parse(currentUrl) } catch (e: Exception) { null }
                val host = uri?.host?.lowercase() ?: ""

                // Must actually be on music.youtube.com (not accounts.google.com with continue= param)
                if (host != "music.youtube.com") return

                val nowMs = android.os.SystemClock.elapsedRealtime()
                if (firstMusicHostSeenAtMs == 0L) {
                    firstMusicHostSeenAtMs = nowMs
                }

                cookieManager.flush()
                // Only inspect YouTube domains, NEVER accounts.google.com (which has mismatched SAPISID)
                val urls = listOf("https://www.youtube.com", "https://music.youtube.com")
                val mergedCookies = mutableMapOf<String, String>()
                for (u in urls) {
                    val raw = cookieManager.getCookie(u) ?: continue
                    for (part in raw.split(";")) {
                        val trimmed = part.trim()
                        if (trimmed.isEmpty()) continue
                        val eqIdx = trimmed.indexOf('=')
                        if (eqIdx > 0) {
                            val key = trimmed.substring(0, eqIdx).trim()
                            val value = trimmed.substring(eqIdx + 1).trim()
                            mergedCookies[key] = value
                        }
                    }
                }

                // YouTube Music API requires SAPISID to compute SAPISIDHASH for authentication
                val hasSapisid = mergedCookies.containsKey("SAPISID") ||
                    mergedCookies.containsKey("__Secure-1PAPISID") ||
                    mergedCookies.containsKey("__Secure-3PAPISID")

                // Ensure YouTube session authentication has completed (LOGIN_INFO or SID)
                val hasSession = mergedCookies.containsKey("LOGIN_INFO") ||
                    mergedCookies.containsKey("SID") ||
                    mergedCookies.containsKey("__Secure-1PSID") ||
                    mergedCookies.containsKey("__Secure-3PSID")

                // Wait for music.youtube.com page load (or 3s after reaching music.youtube.com) so
                // Set-Cookie headers for __Secure-3PAPISID / SIDCC finish flushing on the 1st attempt.
                val settledOnMusic = isPageFinished || (nowMs - firstMusicHostSeenAtMs >= 3000L)
                val hasAuth = hasSapisid && hasSession && settledOnMusic

                if (hasAuth) {
                    signedIn = true
                    titleView.text = "Signed in! Loading library..."
                    cookieManager.flush()
                    val fullCookieHeader = mergedCookies.entries.joinToString("; ") { "${it.key}=${it.value}" }

                    // Small delay to ensure all session cookie writes are fully flushed before closing
                    loginWebView.postDelayed({
                        // Re-read once more after flush settle to include any late Set-Cookie writes
                        cookieManager.flush()
                        val finalCookies = LinkedHashMap<String, String>(mergedCookies)
                        for (u in urls) {
                            val raw = cookieManager.getCookie(u) ?: continue
                            for (part in raw.split(";")) {
                                val trimmed = part.trim()
                                if (trimmed.isEmpty()) continue
                                val eqIdx = trimmed.indexOf('=')
                                if (eqIdx > 0) {
                                    val key = trimmed.substring(0, eqIdx).trim()
                                    val value = trimmed.substring(eqIdx + 1).trim()
                                    finalCookies[key] = value
                                }
                            }
                        }
                        val finalHeader = if (finalCookies.isNotEmpty()) {
                            finalCookies.entries.joinToString("; ") { "${it.key}=${it.value}" }
                        } else {
                            fullCookieHeader
                        }
                        dispatchSignInCookie(finalHeader)
                    }, 700)
                }
            }

            loginWebView.webChromeClient = object : android.webkit.WebChromeClient() {
                override fun onProgressChanged(view: android.webkit.WebView?, newProgress: Int) {
                    super.onProgressChanged(view, newProgress)
                    progressBar.progress = newProgress
                    if (newProgress >= 100) {
                        progressBar.visibility = android.view.View.GONE
                    } else {
                        progressBar.visibility = android.view.View.VISIBLE
                    }
                }
            }

            loginWebView.webViewClient = object : android.webkit.WebViewClient() {
                override fun onPageFinished(view: android.webkit.WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    val uri = try { android.net.Uri.parse(url ?: "") } catch (e: Exception) { null }
                    if (uri?.host?.lowercase() == "music.youtube.com") {
                        pageFinishedOnMusic = true
                    }
                    checkCookies(url, pageFinishedOnMusic)
                }
            }

            // Back button handling inside the Google sign-in dialog
            dialog.setOnKeyListener { _, keyCode, event ->
                if (keyCode == android.view.KeyEvent.KEYCODE_BACK && event.action == android.view.KeyEvent.ACTION_UP) {
                    if (loginWebView.canGoBack()) {
                        loginWebView.goBack()
                        true
                    } else {
                        dialog.dismiss()
                        true
                    }
                } else {
                    false
                }
            }

            // Periodic cookie poll while dialog is visible
            val pollRunnable = object : Runnable {
                override fun run() {
                    if (!signedIn && dialog.isShowing) {
                        checkCookies(loginWebView.url, pageFinishedOnMusic)
                        loginWebView.postDelayed(this, 600)
                    }
                }
            }
            loginWebView.postDelayed(pollRunnable, 600)

            dialog.setOnDismissListener {
                loginWebView.removeCallbacks(pollRunnable)
                if (currentSignInDialog == dialog) {
                    currentSignInDialog = null
                }
                if (!signedIn && !handledCallback) {
                    handledCallback = true
                    val wv = resolveWebView()
                    wv?.post {
                        wv.evaluateJavascript(
                            "if (window.__neno_on_google_signin_cancelled) { window.__neno_on_google_signin_cancelled(); } else if (window.__zuno_on_google_signin_cancelled) { window.__zuno_on_google_signin_cancelled(); }",
                            null
                        )
                    }
                }
            }

            rootLayout.addView(loginWebView)
            dialog.setContentView(rootLayout)
            dialog.show()

            // Start fresh without stale cookies so Google always prompts cleanly
            cookieManager.removeSessionCookies(null)
            cookieManager.removeAllCookies {
                cookieManager.flush()
                runOnUiThread {
                    loginWebView.loadUrl("https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F")
                }
            }
        }
    }
}
