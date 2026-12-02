package com.neno.desktop

import android.content.pm.ActivityInfo
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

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
            backgroundKeepaliveHandler.postDelayed(this, 3500L)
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
    private val apkDownloadExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()
    private val nativeCommandExecutor = java.util.concurrent.Executors.newSingleThreadExecutor()
    @Volatile
    private var isApkDownloadRunning = false
    @Volatile
    private var pendingInstallApkVersion: String? = null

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

    override fun onCreate(savedInstanceState: Bundle?) {
        try {
            enableEdgeToEdge()
        } catch (_: Throwable) {}
        super.onCreate(savedInstanceState)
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
        setIntent(intent)
        syncForegroundBackgroundState()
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

        val pendingVersion = pendingInstallApkVersion
        pendingInstallApkVersion = null
        if (pendingVersion != null &&
            (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.O ||
                packageManager.canRequestPackageInstalls())
        ) {
            val apkFile = getUpdateApkFile(pendingVersion)
            if (isValidApkFile(apkFile)) {
                launchApkInstaller(apkFile, pendingVersion)
            }
        }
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
        val supportsNativeFallback =
            command == "next" ||
                command == "prev" ||
                command == "play" ||
                command == "pause" ||
                command == "toggle" ||
                command == "playPause" ||
                command == "audioDeviceChanged" ||
                command == "outputDeviceChanged" ||
                command.startsWith("seekTo:")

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
            var handledByJs = false
            val nativeFallbackRunnable = if (supportsNativeFallback) {
                Runnable {
                    if (!handledByJs) {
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
            nativeFallbackRunnable?.let { backgroundKeepaliveHandler.postDelayed(it, 650L) }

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
                            handledByJs = true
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
        fun downloadAndInstallApk(downloadUrl: String, version: String) {
            activity.startApkDownloadAndInstall(downloadUrl, version)
        }

        @JavascriptInterface
        fun isApkDownloaded(version: String): Boolean {
            return activity.isValidApkFile(activity.getUpdateApkFile(version))
        }

        @JavascriptInterface
        fun installDownloadedApk(version: String): Boolean {
            val apkFile = activity.getUpdateApkFile(version)
            if (!activity.isValidApkFile(apkFile)) {
                return false
            }
            activity.runOnUiThread {
                activity.launchApkInstaller(apkFile, version)
            }
            return true
        }
    }

    fun clearGoogleSession() {
        runOnUiThread {
            try {
                val cookieManager = android.webkit.CookieManager.getInstance()
                cookieManager.removeAllCookies(null)
                cookieManager.flush()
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
            var pageFinishedOnMusic = false

            fun checkCookies(url: String?, isPageFinished: Boolean) {
                if (signedIn) return
                val currentUrl = url ?: loginWebView.url ?: ""

                val uri = try { android.net.Uri.parse(currentUrl) } catch (e: Exception) { null }
                val host = uri?.host?.lowercase() ?: ""

                // Must actually be on music.youtube.com (not accounts.google.com with continue= param)
                if (host != "music.youtube.com") return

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

                val hasAuth = hasSapisid && (hasSession || isPageFinished)

                if (hasAuth) {
                    signedIn = true
                    titleView.text = "Signed in! Loading library..."
                    cookieManager.flush()
                    val fullCookieHeader = mergedCookies.entries.joinToString("; ") { "${it.key}=${it.value}" }
                    val quoted = org.json.JSONObject.quote(fullCookieHeader)

                    // Small delay to ensure all session cookie writes are fully flushed before closing
                    loginWebView.postDelayed({
                        targetWebView?.post {
                            targetWebView?.evaluateJavascript("if (window.__neno_on_google_signin) { window.__neno_on_google_signin($quoted); } else if (window.__zuno_on_google_signin) { window.__zuno_on_google_signin($quoted); }", null)
                        }
                        dialog.dismiss()
                    }, 600)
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

            dialog.setOnDismissListener {
                if (currentSignInDialog == dialog) {
                    currentSignInDialog = null
                }
                if (!signedIn) {
                    targetWebView?.evaluateJavascript("if (window.__neno_on_google_signin_cancelled) { window.__neno_on_google_signin_cancelled(); } else if (window.__zuno_on_google_signin_cancelled) { window.__zuno_on_google_signin_cancelled(); }", null)
                }
            }

            // Periodic cookie poll while dialog is visible
            val pollRunnable = object : Runnable {
                override fun run() {
                    if (!signedIn && dialog.isShowing) {
                        checkCookies(loginWebView.url, pageFinishedOnMusic)
                        loginWebView.postDelayed(this, 1000)
                    }
                }
            }
            loginWebView.postDelayed(pollRunnable, 1000)

            rootLayout.addView(loginWebView)
            dialog.setContentView(rootLayout)
            dialog.show()

            // Start fresh without stale cookies so Google always prompts cleanly
            cookieManager.removeAllCookies {
                cookieManager.flush()
                runOnUiThread {
                    loginWebView.loadUrl("https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F")
                }
            }
        }
    }

    private fun getUpdateApkFile(version: String): java.io.File {
        val cleaned = version.trim().replace(Regex("^v", RegexOption.IGNORE_CASE), "")
        val safeVersion = cleaned.replace(Regex("[^a-zA-Z0-9._-]"), "_").ifBlank { "latest" }
        val updatesDir = java.io.File(filesDir, "updates")
        if (!updatesDir.exists()) {
            updatesDir.mkdirs()
        }
        return java.io.File(updatesDir, "neno-update-$safeVersion.apk")
    }

    private fun isValidApkFile(file: java.io.File): Boolean {
        if (!file.exists() || !file.isFile || file.length() < 1_048_576L) {
            return false
        }
        return try {
            java.io.FileInputStream(file).use { input ->
                val b0 = input.read()
                val b1 = input.read()
                b0 == 0x50 && b1 == 0x4B // ZIP/APK magic header ("PK")
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun isTrustedGithubDownloadUrl(url: java.net.URL): Boolean {
        val host = url.host?.lowercase() ?: ""
        return url.protocol.equals("https", ignoreCase = true) && (
            host == "github.com" ||
                host.endsWith(".github.com") ||
                host == "githubusercontent.com" ||
                host.endsWith(".githubusercontent.com")
            )
    }

    private fun dispatchApkUpdateEvent(
        status: String,
        percent: Int? = null,
        downloaded: Long? = null,
        total: Long? = null,
        error: String? = null
    ) {
        val detail = org.json.JSONObject().apply {
            put("status", status)
            if (percent != null) put("percent", percent)
            if (downloaded != null) put("downloaded", downloaded)
            if (total != null && total > 0L) put("total", total)
            if (error != null) put("error", error)
        }
        val script = "window.dispatchEvent(new CustomEvent('neno-update-download-progress', { detail: $detail }));"
        runOnUiThread {
            resolveWebView()?.evaluateJavascript(script, null)
        }
    }

    private fun openConnectionFollowingGithubRedirects(initialUrl: java.net.URL): java.net.HttpURLConnection {
        var currentUrl = initialUrl
        for (hop in 0 until 8) {
            if (!isTrustedGithubDownloadUrl(currentUrl)) {
                throw java.lang.SecurityException("Untrusted update redirect host: ${currentUrl.host}")
            }
            val conn = (currentUrl.openConnection() as java.net.HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 20_000
                readTimeout = 30_000
                requestMethod = "GET"
                setRequestProperty("Accept", "application/vnd.android.package-archive, application/octet-stream, */*")
                setRequestProperty("User-Agent", "NeonMusic-AndroidUpdater")
            }
            val code = conn.responseCode
            if (code == java.net.HttpURLConnection.HTTP_MOVED_PERM ||
                code == java.net.HttpURLConnection.HTTP_MOVED_TEMP ||
                code == java.net.HttpURLConnection.HTTP_SEE_OTHER ||
                code == 307 ||
                code == 308
            ) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank()) {
                    throw java.io.IOException("Redirect response missing Location header (HTTP $code)")
                }
                currentUrl = java.net.URL(currentUrl, location)
                continue
            }
            return conn
        }
        throw java.io.IOException("Too many redirects while downloading update")
    }

    fun launchApkInstaller(apkFile: java.io.File, version: String) {
        try {
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O &&
                !packageManager.canRequestPackageInstalls()
            ) {
                pendingInstallApkVersion = version
                try {
                    android.widget.Toast.makeText(
                        this,
                        "Allow 'Install unknown apps' for Neon Music to install update",
                        android.widget.Toast.LENGTH_LONG
                    ).show()
                    val permIntent = android.content.Intent(
                        android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        android.net.Uri.parse("package:$packageName")
                    ).apply {
                        addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
                    }
                    startActivity(permIntent)
                    return
                } catch (_: Throwable) {
                    pendingInstallApkVersion = null
                }
            }

            pendingInstallApkVersion = null
            val contentUri = androidx.core.content.FileProvider.getUriForFile(
                this,
                "$packageName.fileprovider",
                apkFile
            )
            val installIntent = android.content.Intent(android.content.Intent.ACTION_VIEW).apply {
                setDataAndType(contentUri, "application/vnd.android.package-archive")
                addFlags(
                    android.content.Intent.FLAG_ACTIVITY_NEW_TASK or
                        android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION
                )
            }
            startActivity(installIntent)
        } catch (e: Throwable) {
            android.widget.Toast.makeText(
                this,
                "Could not open APK installer: ${e.message ?: "unknown error"}",
                android.widget.Toast.LENGTH_LONG
            ).show()
        }
    }

    fun startApkDownloadAndInstall(downloadUrl: String, version: String) {
        if (isApkDownloadRunning) {
            return
        }

        val initialUrl = try {
            java.net.URL(downloadUrl)
        } catch (e: Throwable) {
            dispatchApkUpdateEvent("error", error = e.message ?: "Invalid update URL")
            return
        }

        if (!isTrustedGithubDownloadUrl(initialUrl)) {
            dispatchApkUpdateEvent("error", error = "Untrusted update download URL")
            return
        }

        isApkDownloadRunning = true
        apkDownloadExecutor.execute {
            val targetFile = getUpdateApkFile(version)
            val tempFile = java.io.File(targetFile.parentFile, "${targetFile.name}.tmp")
            var connection: java.net.HttpURLConnection? = null
            try {
                // Clean up older update APKs / abandoned partial files.
                targetFile.parentFile?.listFiles()?.forEach { file ->
                    if (file.name != targetFile.name) {
                        file.delete()
                    }
                }

                dispatchApkUpdateEvent(status = "started", percent = 0, downloaded = 0L, total = 0L)

                connection = openConnectionFollowingGithubRedirects(initialUrl)
                val statusCode = connection.responseCode
                if (statusCode !in 200..299) {
                    throw java.io.IOException("Server returned HTTP $statusCode while downloading APK")
                }

                val totalBytes = connection.contentLengthLong
                var downloadedBytes = 0L
                var lastEmitAt = 0L
                var lastPercent = -1

                connection.inputStream.use { input ->
                    java.io.FileOutputStream(tempFile).use { output ->
                        val buffer = ByteArray(32 * 1024)
                        while (true) {
                            val read = input.read(buffer)
                            if (read <= 0) break
                            output.write(buffer, 0, read)
                            downloadedBytes += read

                            val percent = if (totalBytes > 0L) {
                                ((downloadedBytes * 100L) / totalBytes).toInt().coerceIn(0, 100)
                            } else {
                                null
                            }
                            val now = android.os.SystemClock.elapsedRealtime()
                            val pctChanged = percent != null && percent != lastPercent
                            if (now - lastEmitAt >= 150L || (pctChanged && (percent == 100 || percent!! - lastPercent >= 2))) {
                                lastEmitAt = now
                                if (percent != null) {
                                    lastPercent = percent
                                }
                                dispatchApkUpdateEvent(
                                    status = "progress",
                                    percent = percent,
                                    downloaded = downloadedBytes,
                                    total = if (totalBytes > 0L) totalBytes else null
                                )
                            }
                        }
                        output.fd.sync()
                    }
                }

                if (totalBytes > 0L && downloadedBytes != totalBytes) {
                    throw java.io.IOException("Incomplete APK download ($downloadedBytes / $totalBytes bytes)")
                }
                if (!isValidApkFile(tempFile)) {
                    throw java.io.IOException("Downloaded file is not a valid APK package")
                }

                if (targetFile.exists()) {
                    targetFile.delete()
                }
                if (!tempFile.renameTo(targetFile)) {
                    tempFile.copyTo(targetFile, overwrite = true)
                    tempFile.delete()
                }

                val finalSize = targetFile.length()
                dispatchApkUpdateEvent(
                    status = "finished",
                    percent = 100,
                    downloaded = finalSize,
                    total = finalSize
                )

                runOnUiThread {
                    launchApkInstaller(targetFile, version)
                }
            } catch (e: Throwable) {
                tempFile.delete()
                dispatchApkUpdateEvent(
                    status = "error",
                    error = e.message ?: "Failed to download APK update"
                )
            } finally {
                try {
                    connection?.disconnect()
                } catch (_: Throwable) {}
                isApkDownloadRunning = false
            }
        }
    }
}
