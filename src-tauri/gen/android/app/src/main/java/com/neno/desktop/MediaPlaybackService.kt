package com.neno.desktop

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.bluetooth.BluetoothA2dp
import android.bluetooth.BluetoothDevice
import android.bluetooth.BluetoothHeadset
import android.bluetooth.BluetoothProfile
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import androidx.core.app.NotificationCompat
import java.net.URL
import java.util.concurrent.Executors

class MediaPlaybackService : Service() {

    companion object {
        init {
            try {
                System.loadLibrary("neno_lib")
            } catch (_: Throwable) {
                try {
                    System.loadLibrary("zuno_lib")
                } catch (_: Throwable) {}
            }
        }

        const val CHANNEL_ID = "neno_playback_channel"
        const val NOTIFICATION_ID = 1001

        const val ACTION_PLAY = "com.neno.desktop.ACTION_PLAY"
        const val ACTION_PAUSE = "com.neno.desktop.ACTION_PAUSE"
        const val ACTION_NEXT = "com.neno.desktop.ACTION_NEXT"
        const val ACTION_PREV = "com.neno.desktop.ACTION_PREV"
        const val ACTION_STOP = "com.neno.desktop.ACTION_STOP"
        const val ACTION_UPDATE = "com.neno.desktop.ACTION_UPDATE"
        const val ACTION_SYNC_POSITION = "com.neno.desktop.ACTION_SYNC_POSITION"

        const val EXTRA_TITLE = "extra_title"
        const val EXTRA_ARTIST = "extra_artist"
        const val EXTRA_IS_PLAYING = "extra_is_playing"
        const val EXTRA_ARTWORK_URL = "extra_artwork_url"
        const val EXTRA_DURATION_SEC = "extra_duration_sec"
        const val EXTRA_POSITION_SEC = "extra_position_sec"
        const val EXTRA_PLAYBACK_STATE = "extra_playback_state"

        @Volatile
        var isPlaybackActive: Boolean = false
            private set

        @Volatile
        var isServiceRunning: Boolean = false
            private set

        @Volatile
        var isInAppVideoMode: Boolean = false

        @Volatile
        var lastVideoModeExitMs: Long = 0L

        @Volatile
        var instance: MediaPlaybackService? = null
            private set

        fun onExitInAppVideoMode() {
            isInAppVideoMode = false
            lastVideoModeExitMs = SystemClock.elapsedRealtime()
            val svc = instance ?: return
            if (isPlaybackActive) {
                svc.lastPlayStartTime = lastVideoModeExitMs
                svc.resumeHandler.post {
                    try {
                        if (!svc.isSystemInCallMode() && !svc.isCallOngoing) {
                            svc.pausedDueToInterruption = false
                            svc.isInterruptedByAudioFocus = false
                            svc.isInterruptedByBluetoothShift = false
                            if (!svc.hasAudioFocus) {
                                svc.requestAudioFocus()
                            }
                        }
                        svc.acquireWakeLock()
                        if (!svc.isPlaying || svc.currentPlaybackState != "playing") {
                            svc.isPlaying = true
                            svc.currentPlaybackState = "playing"
                            svc.updateNotification()
                        }
                    } catch (_: Throwable) {}
                }
            }
        }

        fun startOrUpdate(
            context: Context,
            title: String,
            artist: String,
            isPlaying: Boolean,
            artworkUrl: String? = null,
            durationSec: Long = 0L,
            positionSec: Long = 0L,
            playbackState: String? = null
        ) {
            val resolvedState = playbackState ?: if (isPlaying) "playing" else "paused"
            isPlaybackActive = isPlaying || resolvedState == "loading" || resolvedState == "playing"
            val existing = instance
            if (existing != null && isServiceRunning && !existing.isStopping) {
                existing.resumeHandler.post {
                    if (!existing.isStopping) {
                        existing.applyUpdate(
                            title,
                            artist,
                            isPlaying,
                            artworkUrl,
                            durationSec,
                            positionSec,
                            resolvedState
                        )
                    }
                }
                return
            }
            val intent = Intent(context, MediaPlaybackService::class.java).apply {
                action = ACTION_UPDATE
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_ARTIST, artist)
                putExtra(EXTRA_IS_PLAYING, isPlaying)
                putExtra(EXTRA_ARTWORK_URL, artworkUrl)
                putExtra(EXTRA_DURATION_SEC, durationSec)
                putExtra(EXTRA_POSITION_SEC, positionSec)
                putExtra(EXTRA_PLAYBACK_STATE, resolvedState)
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(intent)
                } else {
                    context.startService(intent)
                }
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }

        @JvmStatic
        fun startOrUpdateFromNative(
            context: Context,
            title: String,
            artist: String,
            isPlaying: Boolean,
            artworkUrl: String?,
            durationSec: Long,
            positionSec: Long,
            playbackState: String
        ) {
            startOrUpdate(
                context.applicationContext ?: context,
                title,
                artist,
                isPlaying,
                artworkUrl,
                durationSec,
                positionSec,
                playbackState
            )
        }

        fun syncPosition(context: Context, positionSec: Long) {
            if (!isServiceRunning) return
            val existing = instance
            if (existing != null && !existing.isStopping) {
                existing.resumeHandler.post {
                    if (!existing.isStopping) {
                        existing.applySyncPosition(positionSec)
                    }
                }
                return
            }
            val intent = Intent(context, MediaPlaybackService::class.java).apply {
                action = ACTION_SYNC_POSITION
                putExtra(EXTRA_POSITION_SEC, positionSec)
            }
            try {
                context.startService(intent)
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }

        fun stop(context: Context) {
            isPlaybackActive = false
            if (!isServiceRunning) return
            val existing = instance
            if (existing != null && !existing.isStopping) {
                existing.resumeHandler.post {
                    existing.applyStop()
                }
                return
            }
            val intent = Intent(context, MediaPlaybackService::class.java).apply {
                action = ACTION_STOP
            }
            try {
                context.startService(intent)
            } catch (e: Exception) {
                e.printStackTrace()
            }
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var mediaSession: MediaSessionCompat? = null
    private val imageExecutor = Executors.newSingleThreadExecutor()
    private val nativeCommandExecutor = Executors.newSingleThreadExecutor()
    @Volatile
    private var nativeContextReady = false

    private external fun initAndroidContext(context: Context)
    private external fun nativeMediaCommand(command: String): Boolean

    private fun ensureNativeContext() {
        if (nativeContextReady) return
        try {
            initAndroidContext(applicationContext)
            nativeContextReady = true
        } catch (_: Throwable) {}
    }

    private var audioManager: AudioManager? = null
    // Interruption State Management ("Shift System")
    private var hasAudioFocus: Boolean = false
    private var pausedDueToInterruption: Boolean = false
    private var isInterruptedByCall: Boolean = false
    private var isInterruptedByAudioFocus: Boolean = false
    private var isInterruptedByBluetoothShift: Boolean = false
    private var isCallOngoing: Boolean = false
    private var isCallMonitoringActive: Boolean = false
    private var audioFocusRequest: AudioFocusRequest? = null

    private var pendingResumeRunnable: Runnable? = null
    private val resumeHandler = Handler(Looper.getMainLooper())
    private val callModeCheckHandler = Handler(Looper.getMainLooper())
    private var lastCallEndedHandledMs: Long = 0L

    private fun isSystemInCallMode(): Boolean {
        val am = audioManager ?: (getSystemService(Context.AUDIO_SERVICE) as? AudioManager)
        val currentMode = am?.mode ?: AudioManager.MODE_NORMAL
        return currentMode == AudioManager.MODE_IN_CALL ||
            currentMode == AudioManager.MODE_IN_COMMUNICATION ||
            currentMode == AudioManager.MODE_RINGTONE ||
            (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && currentMode == AudioManager.MODE_CALL_SCREENING)
    }

    private var callModeMonitoringStartMs: Long = 0L

    private val callModeCheckRunnable = object : Runnable {
        override fun run() {
            if (!isCallOngoing || !isCallMonitoringActive) return
            val isStillInCall = isSystemInCallMode()

            // Never assume a phone call has ended just because some timer elapsed:
            // wait until Android AudioManager.mode genuinely exits call/communication mode.
            if (!isStillInCall) {
                stopCallModeMonitoring()
                handleCallEnded()
            } else {
                callModeCheckHandler.postDelayed(this, 500L)
            }
        }
    }

    private fun startCallModeMonitoring() {
        if (!isCallMonitoringActive) {
            isCallMonitoringActive = true
            callModeMonitoringStartMs = SystemClock.elapsedRealtime()
            callModeCheckHandler.removeCallbacks(callModeCheckRunnable)
            callModeCheckHandler.postDelayed(callModeCheckRunnable, 500L)
        }
    }

    private fun stopCallModeMonitoring() {
        isCallMonitoringActive = false
        callModeCheckHandler.removeCallbacks(callModeCheckRunnable)
    }

    private fun handleCallEnded() {
        if (isSystemInCallMode()) {
            isCallOngoing = true
            startCallModeMonitoring()
            return
        }
        val now = SystemClock.elapsedRealtime()
        if (now - lastCallEndedHandledMs < 2500L) {
            return
        }
        lastCallEndedHandledMs = now

        val wasOngoing = isCallOngoing
        val shouldResume = (wasOngoing || isInterruptedByCall || isInterruptedByAudioFocus) && (pausedDueToInterruption || isInterruptedByCall)
        isCallOngoing = false
        pausedDueToInterruption = false
        isInterruptedByCall = false
        isInterruptedByAudioFocus = false
        isInterruptedByBluetoothShift = false
        stopCallModeMonitoring()

        pendingResumeRunnable?.let { resumeHandler.removeCallbacks(it) }
        pendingResumeRunnable = null

        if (shouldResume) {
            pendingRouteChangeRunnable = null
            routeChangeHandler.removeCallbacksAndMessages(null)

            // Restore playback state immediately so notification, keepalive, and Android system know playback is resuming
            lastPlayStartTime = now
            isPlaying = true
            isPlaybackActive = true
            currentPlaybackState = "playing"
            try {
                acquireWakeLock()
            } catch (_: Throwable) {}
            try {
                requestAudioFocus()
            } catch (_: Throwable) {}
            try {
                registerNoisyReceiver()
            } catch (_: Throwable) {}
            MainActivity.instance?.setMediaPlaybackActive(true)
            try {
                updateNotification()
            } catch (_: Throwable) {}

            // Wait 900ms for Android audioserver & Bluetooth A2DP to restore media routing from telecom HAL
            val runnable = Runnable {
                pendingResumeRunnable = null
                if (isStopping || isSystemInCallMode() || isCallOngoing) return@Runnable
                val resumePos = if (positionSec > 0L) positionSec else lastPlaybackPositionSec
                sendMediaCommand("resumeFromCall:$resumePos")
            }
            pendingResumeRunnable = runnable
            resumeHandler.postDelayed(runnable, 900L)
        } else if (wasOngoing) {
            val runnable = Runnable {
                pendingResumeRunnable = null
                if (isStopping || isSystemInCallMode() || isCallOngoing) return@Runnable
                sendMediaCommand("audioDeviceChanged")
            }
            pendingResumeRunnable = runnable
            resumeHandler.postDelayed(runnable, 500L)
        }
    }

    private fun scheduleResumePlayback(delayMs: Long) {
        if (isSystemInCallMode() || isCallOngoing) return
        pendingResumeRunnable?.let { resumeHandler.removeCallbacks(it) }
        val runnable = Runnable {
            pendingResumeRunnable = null
            dispatchPlay(fromAutoResume = true)
        }
        pendingResumeRunnable = runnable
        resumeHandler.postDelayed(runnable, delayMs)
    }

    private var lastPlayStartTime: Long = 0L

    @Volatile
    private var lastInterruptionDispatchMs: Long = 0L

    private val audioFocusChangeListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        when (focusChange) {
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                // NEVER pause on DUCK. This is for notifications, tap/click sounds, and keyboard clicks.
                // Keep playing smoothly without interrupting the user.
                return@OnAudioFocusChangeListener
            }
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> {
                hasAudioFocus = false
                lastInterruptionDispatchMs = SystemClock.elapsedRealtime()
                val inCall = isSystemInCallMode()
                if ((isInAppVideoMode || SystemClock.elapsedRealtime() - lastVideoModeExitMs < 1200L) && !inCall) {
                    // Ignore focus loss caused by our own unmuted WebView <video> or its teardown
                    return@OnAudioFocusChangeListener
                }
                if (inCall) {
                    isCallOngoing = true
                    pausedDueToInterruption = true
                    isInterruptedByCall = true
                    startCallModeMonitoring()
                    if (isPlaying || currentPlaybackState == "playing") {
                        dispatchPause(isTransient = true)
                    }
                } else {
                    // Video playback, incoming ring before AudioManager.mode transitions, or transient media
                    val wasActive = isPlaying || currentPlaybackState == "playing"
                    if (wasActive) {
                        pausedDueToInterruption = true
                        isInterruptedByAudioFocus = true
                        dispatchPause(isTransient = true)
                    }
                    // Re-check AudioManager.mode shortly after: OEM dialers often transition to MODE_RINGTONE/IN_CALL
                    // a few hundred milliseconds after requesting transient audio focus.
                    resumeHandler.postDelayed({
                        if (pausedDueToInterruption && !isCallOngoing && isSystemInCallMode()) {
                            isCallOngoing = true
                            isInterruptedByCall = true
                            startCallModeMonitoring()
                        }
                    }, 450L)
                }
            }
            AudioManager.AUDIOFOCUS_LOSS -> {
                hasAudioFocus = false
                lastInterruptionDispatchMs = SystemClock.elapsedRealtime()
                val inCall = isSystemInCallMode()
                if ((isInAppVideoMode || SystemClock.elapsedRealtime() - lastVideoModeExitMs < 1200L) && !inCall && !isCallOngoing) {
                    // Ignore focus loss caused by our own unmuted WebView <video> or its teardown
                    return@OnAudioFocusChangeListener
                }
                if (inCall || isCallOngoing) {
                    isCallOngoing = true
                    pausedDueToInterruption = true
                    isInterruptedByCall = true
                    startCallModeMonitoring()
                    if (isPlaying || currentPlaybackState == "playing") {
                        dispatchPause(isTransient = true)
                    }
                } else {
                    val wasActive = isPlaying || currentPlaybackState == "playing"
                    val hadActiveOrInterrupted = wasActive || pausedDueToInterruption || isInterruptedByAudioFocus
                    // Keep transient hold briefly until we verify whether Telecom/VoIP call mode started;
                    // abandoning AudioFocus synchronously here prevented AUDIOFOCUS_GAIN from firing when the call ended.
                    if (wasActive) {
                        pausedDueToInterruption = true
                        isInterruptedByAudioFocus = true
                        dispatchPause(isTransient = true)
                    }
                    if (hadActiveOrInterrupted) {
                        resumeHandler.postDelayed({
                            if (isSystemInCallMode()) {
                                isCallOngoing = true
                                pausedDueToInterruption = true
                                isInterruptedByCall = true
                                startCallModeMonitoring()
                            } else if (pausedDueToInterruption && isInterruptedByAudioFocus && !isCallOngoing) {
                                // Genuine permanent focus loss (e.g. another music/video app started playing): release focus now.
                                pausedDueToInterruption = false
                                isInterruptedByAudioFocus = false
                                isInterruptedByBluetoothShift = false
                                abandonAudioFocus()
                            }
                        }, 550L)
                    }
                }
            }
            AudioManager.AUDIOFOCUS_GAIN -> {
                hasAudioFocus = true
                val inCall = isSystemInCallMode()
                if (inCall) {
                    // System audio is still routed through telecom mode; keep monitoring until returned to normal
                    isCallOngoing = true
                    pausedDueToInterruption = true
                    isInterruptedByCall = true
                    startCallModeMonitoring()
                    return@OnAudioFocusChangeListener
                }

                if (isCallOngoing || isInterruptedByCall) {
                    handleCallEnded()
                } else if (pausedDueToInterruption && (isInterruptedByAudioFocus || isInterruptedByBluetoothShift)) {
                    pausedDueToInterruption = false
                    isInterruptedByAudioFocus = false
                    isInterruptedByBluetoothShift = false
                    // The other video/media has officially finished or yielded audio focus back; auto-resume!
                    scheduleResumePlayback(400L)
                }
            }
        }
    }

    private fun requestAudioFocus(): Boolean {
        if (hasAudioFocus) return true
        val am = audioManager ?: return false
        val granted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            if (audioFocusRequest == null) {
                val audioAttributes = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                    .build()
                audioFocusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(audioAttributes)
                    .setAcceptsDelayedFocusGain(true)
                    .setOnAudioFocusChangeListener(audioFocusChangeListener)
                    .build()
            }
            val req = audioFocusRequest
            if (req != null) {
                am.requestAudioFocus(req) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
            } else {
                false
            }
        } else {
            @Suppress("DEPRECATION")
            am.requestAudioFocus(
                audioFocusChangeListener,
                AudioManager.STREAM_MUSIC,
                AudioManager.AUDIOFOCUS_GAIN
            ) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }
        hasAudioFocus = granted
        return granted
    }

    private fun abandonAudioFocus() {
        if (!hasAudioFocus) return
        hasAudioFocus = false
        val am = audioManager ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                audioFocusRequest?.let { am.abandonAudioFocusRequest(it) }
            } else {
                @Suppress("DEPRECATION")
                am.abandonAudioFocus(audioFocusChangeListener)
            }
        } catch (_: Exception) {}
    }

    private var telephonyManager: TelephonyManager? = null
    private var isNoisyReceiverRegistered: Boolean = false

    private var currentTitle: String = "Neon"
    private var currentArtist: String = "Playing"
    private var isPlaying: Boolean = true
    private var currentPlaybackState: String = "playing" // "playing" | "paused" | "loading" | "idle"
    private var currentArtworkUrl: String? = null
    @Volatile
    private var currentArtworkBitmap: Bitmap? = null
    @Volatile
    private var loadingArtworkUrl: String? = null
    @Volatile
    private var failedArtworkUrl: String? = null
    private var cachedFallbackIcon: Bitmap? = null
    private var durationSec: Long = 0L
    private var positionSec: Long = 0L
    private var lastPlaybackPositionSec: Long = 0L
    private var isForegroundStarted: Boolean = false
    @Volatile
    private var isStopping: Boolean = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        instance = this
        isStopping = false
        isServiceRunning = true
        try {
            ensureNativeContext()
            audioManager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            createNotificationChannel()
            acquireWakeLock()
            initMediaSession()
            setupTelephonyListener()
            registerAudioRouteMonitoring()
            updateNotification()
        } catch (e: Throwable) {
            e.printStackTrace()
        }
    }

    // ── Becoming Noisy & Audio Route Changes (Bluetooth / Headphones) ──
    private var audioDeviceCallback: android.media.AudioDeviceCallback? = null
    private var audioRouteReceiver: BroadcastReceiver? = null
    private var isAudioRouteMonitoringActive: Boolean = false
    private val routeChangeHandler = Handler(Looper.getMainLooper())
    private var pendingRouteChangeRunnable: Runnable? = null

    private fun notifyAudioDeviceChanged(delayMs: Long = 450L) {
        if (!isAudioRouteMonitoringActive || isCallOngoing) return
        // Do not interrupt audio stream with device changed event while fresh playback is initializing
        if (SystemClock.elapsedRealtime() - lastPlayStartTime < 2500L) return
        pendingRouteChangeRunnable?.let { routeChangeHandler.removeCallbacks(it) }
        val runnable = Runnable {
            pendingRouteChangeRunnable = null
            sendMediaCommand("audioDeviceChanged")
        }
        pendingRouteChangeRunnable = runnable
        routeChangeHandler.postDelayed(runnable, delayMs)
    }

    private fun handleBluetoothConnecting() {
        // Do not pause on connecting; allow audio to keep playing until fully connected
    }

    private fun hasExternalMediaOutputConnected(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return false
        val am = audioManager ?: (getSystemService(Context.AUDIO_SERVICE) as? AudioManager) ?: return false
        return try {
            am.getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { dev ->
                dev.type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
                    dev.type == android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                    dev.type == android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                    (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && (
                        dev.type == android.media.AudioDeviceInfo.TYPE_BLE_HEADSET ||
                            dev.type == android.media.AudioDeviceInfo.TYPE_BLE_SPEAKER
                        )) ||
                    (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && dev.type == android.media.AudioDeviceInfo.TYPE_USB_HEADSET)
            }
        } catch (_: Throwable) {
            false
        }
    }

    private fun handleBluetoothConnected() {
        if (!isAudioRouteMonitoringActive || isCallOngoing || isSystemInCallMode()) return
        // Allow Android Bluetooth A2DP audio link to settle (850ms)
        routeChangeHandler.removeCallbacksAndMessages(null)
        routeChangeHandler.postDelayed({
            if (isCallOngoing || isSystemInCallMode()) return@postDelayed
            sendMediaCommand("audioDeviceChanged")
            if (pausedDueToInterruption && isInterruptedByBluetoothShift) {
                pausedDueToInterruption = false
                isInterruptedByBluetoothShift = false
                scheduleResumePlayback(400L)
            }
        }, 850L)
    }

    private fun handleBluetoothDisconnected() {
        if (isSystemInCallMode() || isCallOngoing) {
            // During an ongoing phone call, stay paused for the call rather than clearing call state.
            return
        }
        // Standard Android behavior: pause playback immediately so music does not blast on phone speakers in public!
        if (isPlaying || currentPlaybackState == "playing") {
            pausedDueToInterruption = false // Do not auto-play through phone speaker
            isInterruptedByBluetoothShift = false
            dispatchPause(isTransient = false)
        }
        notifyAudioDeviceChanged(500L)
    }

    private fun registerAudioRouteMonitoring() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val am = audioManager ?: (getSystemService(Context.AUDIO_SERVICE) as? AudioManager)
                if (am != null) {
                    audioDeviceCallback = object : android.media.AudioDeviceCallback() {
                        override fun onAudioDevicesAdded(addedDevices: Array<out android.media.AudioDeviceInfo>?) {
                            val hasHeadsetOrBt = addedDevices?.any { dev ->
                                dev.type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
                                dev.type == android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                                dev.type == android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                                (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && (
                                    dev.type == android.media.AudioDeviceInfo.TYPE_BLE_HEADSET ||
                                        dev.type == android.media.AudioDeviceInfo.TYPE_BLE_SPEAKER
                                    ))
                            } ?: false

                            if (hasHeadsetOrBt) {
                                handleBluetoothConnected()
                            }
                        }

                        override fun onAudioDevicesRemoved(removedDevices: Array<out android.media.AudioDeviceInfo>?) {
                            val hadHeadsetOrBt = removedDevices?.any { dev ->
                                dev.type == android.media.AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
                                dev.type == android.media.AudioDeviceInfo.TYPE_WIRED_HEADSET ||
                                dev.type == android.media.AudioDeviceInfo.TYPE_WIRED_HEADPHONES ||
                                (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && (
                                    dev.type == android.media.AudioDeviceInfo.TYPE_BLE_HEADSET ||
                                        dev.type == android.media.AudioDeviceInfo.TYPE_BLE_SPEAKER
                                    ))
                            } ?: false

                            if (hadHeadsetOrBt) {
                                // Only pause if no external A2DP/headset output remains; profile/codec shifts
                                // during Bluetooth connect or call hangup leave A2DP active and shouldn't pause!
                                if (!hasExternalMediaOutputConnected()) {
                                    handleBluetoothDisconnected()
                                } else {
                                    notifyAudioDeviceChanged(500L)
                                }
                            }
                        }
                    }
                    try {
                        am.registerAudioDeviceCallback(audioDeviceCallback, android.os.Handler(android.os.Looper.getMainLooper()))
                    } catch (_: Throwable) {}
                }
            }

            audioRouteReceiver = object : BroadcastReceiver() {
                override fun onReceive(context: Context?, intent: Intent?) {
                    when (intent?.action) {
                        android.bluetooth.BluetoothDevice.ACTION_ACL_DISCONNECTED -> {
                            if (!hasExternalMediaOutputConnected()) {
                                handleBluetoothDisconnected()
                            } else {
                                notifyAudioDeviceChanged(500L)
                            }
                        }
                        android.bluetooth.BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED -> {
                            val state = intent.getIntExtra(android.bluetooth.BluetoothProfile.EXTRA_STATE, -1)
                            if (state == android.bluetooth.BluetoothProfile.STATE_CONNECTED) {
                                handleBluetoothConnected()
                            } else if (state == android.bluetooth.BluetoothProfile.STATE_DISCONNECTED) {
                                // HFP disconnects when a phone call finishes while A2DP music stays connected.
                                if (!hasExternalMediaOutputConnected()) {
                                    handleBluetoothDisconnected()
                                } else {
                                    notifyAudioDeviceChanged(500L)
                                }
                            }
                        }
                        android.bluetooth.BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED -> {
                            val state = intent.getIntExtra(android.bluetooth.BluetoothProfile.EXTRA_STATE, -1)
                            if (state == android.bluetooth.BluetoothProfile.STATE_CONNECTED) {
                                handleBluetoothConnected()
                            } else if (state == android.bluetooth.BluetoothProfile.STATE_DISCONNECTED) {
                                if (!hasExternalMediaOutputConnected()) {
                                    handleBluetoothDisconnected()
                                } else {
                                    notifyAudioDeviceChanged(500L)
                                }
                            }
                        }
                        AudioManager.ACTION_HEADSET_PLUG -> {
                            val state = intent.getIntExtra("state", -1)
                            if (state == 1) {
                                handleBluetoothConnected()
                            } else if (state == 0 && !hasExternalMediaOutputConnected()) {
                                handleBluetoothDisconnected()
                            }
                        }
                    }
                }
            }
            val filter = IntentFilter().apply {
                addAction(android.bluetooth.BluetoothDevice.ACTION_ACL_CONNECTED)
                addAction(android.bluetooth.BluetoothDevice.ACTION_ACL_DISCONNECTED)
                addAction(android.bluetooth.BluetoothHeadset.ACTION_CONNECTION_STATE_CHANGED)
                addAction(android.bluetooth.BluetoothA2dp.ACTION_CONNECTION_STATE_CHANGED)
                addAction(AudioManager.ACTION_HEADSET_PLUG)
            }
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    registerReceiver(audioRouteReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
                } else {
                    registerReceiver(audioRouteReceiver, filter)
                }
            } catch (_: Throwable) {}
        } catch (_: Throwable) {}

        Handler(Looper.getMainLooper()).postDelayed({
            isAudioRouteMonitoringActive = true
        }, 2000)
    }

    private fun unregisterAudioRouteMonitoring() {
        pendingRouteChangeRunnable?.let { routeChangeHandler.removeCallbacks(it) }
        pendingRouteChangeRunnable = null
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val am = audioManager ?: (getSystemService(Context.AUDIO_SERVICE) as? AudioManager)
            audioDeviceCallback?.let {
                try {
                    am?.unregisterAudioDeviceCallback(it)
                } catch (_: Exception) {}
                audioDeviceCallback = null
            }
        }
        audioRouteReceiver?.let {
            try {
                unregisterReceiver(it)
            } catch (_: Exception) {}
            audioRouteReceiver = null
        }
    }

    // ── Becoming Noisy (Headphones / Bluetooth unplugged) ───────────────
    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                handleBluetoothDisconnected()
            }
        }
    }

    private fun registerNoisyReceiver() {
        if (!isNoisyReceiverRegistered) {
            try {
                val filter = IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    registerReceiver(noisyReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
                } else {
                    registerReceiver(noisyReceiver, filter)
                }
                isNoisyReceiverRegistered = true
            } catch (_: Exception) {}
        }
    }

    private fun unregisterNoisyReceiver() {
        if (isNoisyReceiverRegistered) {
            try {
                unregisterReceiver(noisyReceiver)
            } catch (_: Exception) {}
            isNoisyReceiverRegistered = false
        }
    }

    // ── Telephony Call State Detection ─────────────────────────────────
    private var registeredTelephonyCallback: Any? = null
    @Suppress("DEPRECATION")
    private var registeredPhoneStateListener: PhoneStateListener? = null

    private fun setupTelephonyListener() {
        try {
            telephonyManager = getSystemService(Context.TELEPHONY_SERVICE) as? TelephonyManager
            val manager = telephonyManager ?: return

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val callback = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                    override fun onCallStateChanged(state: Int) {
                        handleCallState(state)
                    }
                }
                registeredTelephonyCallback = callback
                manager.registerTelephonyCallback(mainExecutor, callback)
            } else {
                @Suppress("DEPRECATION")
                val listener = object : PhoneStateListener() {
                    @Deprecated("Deprecated in Java")
                    override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                        handleCallState(state)
                    }
                }
                registeredPhoneStateListener = listener
                @Suppress("DEPRECATION")
                manager.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
            }
        } catch (_: Exception) {
            // Audio focus handles calls even if telephony access is restricted
        }
    }

    private fun stopTelephonyListener() {
        val manager = telephonyManager ?: return
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                (registeredTelephonyCallback as? TelephonyCallback)?.let {
                    manager.unregisterTelephonyCallback(it)
                }
                registeredTelephonyCallback = null
            } else {
                @Suppress("DEPRECATION")
                registeredPhoneStateListener?.let {
                    manager.listen(it, PhoneStateListener.LISTEN_NONE)
                }
                registeredPhoneStateListener = null
            }
        } catch (_: Exception) {}
    }

    private fun handleCallState(state: Int) {
        when (state) {
            TelephonyManager.CALL_STATE_RINGING,
            TelephonyManager.CALL_STATE_OFFHOOK -> {
                // Phone call incoming or active!
                lastCallEndedHandledMs = 0L
                if (isPlaying || currentPlaybackState == "playing") {
                    pausedDueToInterruption = true
                    isInterruptedByCall = true
                    isCallOngoing = true
                    startCallModeMonitoring()
                    dispatchPause(isTransient = true)
                }
            }
            TelephonyManager.CALL_STATE_IDLE -> {
                // Call ended ("call cut hone ke baad")! Auto-resume playback on fresh stream.
                if (isCallOngoing || isInterruptedByCall || pausedDueToInterruption) {
                    handleCallEnded()
                }
            }
        }
    }

    private var lastMediaCommandTime: Long = 0L
    private var lastMediaCommand: String? = null

    private fun sendMediaCommand(command: String) {
        val now = android.os.SystemClock.elapsedRealtime()
        if ((command == "next" || command == "prev" || command == "play" || command == "pause" || command == "toggle")
            && command == lastMediaCommand
            && (now - lastMediaCommandTime) < 450L
        ) {
            android.util.Log.d("MediaPlaybackService", "Debouncing duplicate media command: $command")
            return
        }
        lastMediaCommandTime = now
        lastMediaCommand = command

        val act = MainActivity.instance
        if (act != null) {
            act.dispatchMediaControl(command)
        } else {
            val supportsDirectNative =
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
            if (supportsDirectNative) {
                nativeCommandExecutor.execute {
                    try {
                        ensureNativeContext()
                        nativeMediaCommand(command)
                    } catch (_: Throwable) {}
                }
            } else {
                sendBroadcast(
                    Intent("com.neno.desktop.MEDIA_CONTROL")
                        .setPackage(packageName)
                        .putExtra("command", command)
                )
            }
        }
    }

    // ── Systematic Play / Pause Dispatching ────────────────────────────
    private fun dispatchPlay(fromAutoResume: Boolean = false) {
        if (fromAutoResume && (isSystemInCallMode() || isCallOngoing)) {
            return
        }
        pendingResumeRunnable?.let { resumeHandler.removeCallbacks(it) }
        pendingResumeRunnable = null
        lastPlayStartTime = SystemClock.elapsedRealtime()
        isPlaying = true
        isPlaybackActive = true
        currentPlaybackState = "playing"
        pausedDueToInterruption = false
        isInterruptedByCall = false
        isInterruptedByAudioFocus = false
        isInterruptedByBluetoothShift = false
        isCallOngoing = false
        requestAudioFocus()
        acquireWakeLock()
        registerNoisyReceiver()
        MainActivity.instance?.setMediaPlaybackActive(true)
        sendMediaCommand("play")
        MainActivity.instance?.pumpBackgroundWebView()
        updateNotification()
    }

    private fun dispatchPause(isTransient: Boolean = false) {
        if (!isTransient && !isCallOngoing && !pausedDueToInterruption) {
            pausedDueToInterruption = false
            isInterruptedByCall = false
            isInterruptedByAudioFocus = false
            isInterruptedByBluetoothShift = false
        }
        if (positionSec > 0L) {
            lastPlaybackPositionSec = positionSec
        }
        pendingResumeRunnable?.let { resumeHandler.removeCallbacks(it) }
        pendingResumeRunnable = null
        isPlaying = false
        isPlaybackActive = false
        currentPlaybackState = "paused"
        if (!isTransient && !pausedDueToInterruption) {
            abandonAudioFocus()
        }
        releaseWakeLock()
        unregisterNoisyReceiver()
        sendMediaCommand("pause")
        updateNotification()
    }

    private fun initMediaSession() {
        try {
            mediaSession = MediaSessionCompat(this, "NenoMediaSession").apply {
                isActive = true
                setCallback(object : MediaSessionCompat.Callback() {
                    override fun onPlay() {
                        dispatchPlay()
                    }

                    override fun onPause() {
                        pausedDueToInterruption = false
                        isInterruptedByCall = false
                        isInterruptedByAudioFocus = false
                        isInterruptedByBluetoothShift = false
                        dispatchPause(isTransient = false)
                    }

                    override fun onSkipToNext() {
                        sendMediaCommand("next")
                    }

                    override fun onSkipToPrevious() {
                        sendMediaCommand("prev")
                    }

                    override fun onSeekTo(pos: Long) {
                        val posSec = pos / 1000L
                        positionSec = posSec
                        sendMediaCommand("seekTo:$posSec")
                        updateNotification()
                    }

                    override fun onStop() {
                        stop(this@MediaPlaybackService)
                    }
                })
            }
        } catch (e: Exception) {
            e.printStackTrace()
        }
    }

    internal fun getCurrentArtworkBitmap(): Bitmap? = currentArtworkBitmap

    internal fun handleWidgetAction(action: String) {
        resumeHandler.post {
            if (isStopping) return@post
            when (action) {
                MusicWidgetProvider.ACTION_WIDGET_PLAY_PAUSE -> {
                    val isPlayingNow = isPlaying || currentPlaybackState == "playing" || currentPlaybackState == "loading"
                    if (isPlayingNow) {
                        pausedDueToInterruption = false
                        isInterruptedByCall = false
                        isInterruptedByAudioFocus = false
                        isInterruptedByBluetoothShift = false
                        dispatchPause(isTransient = false)
                    } else {
                        dispatchPlay()
                    }
                }
                MusicWidgetProvider.ACTION_WIDGET_NEXT -> {
                    sendMediaCommand("next")
                }
                MusicWidgetProvider.ACTION_WIDGET_PREV -> {
                    sendMediaCommand("prev")
                }
            }
        }
    }

    private fun applyStop() {
        isStopping = true
        isServiceRunning = false
        pausedDueToInterruption = false
        isInterruptedByCall = false
        isInterruptedByAudioFocus = false
        isInterruptedByBluetoothShift = false
        isPlaying = false
        isPlaybackActive = false
        currentPlaybackState = "paused"
        isForegroundStarted = false
        try {
            MusicWidgetProvider.updateAllWidgets(
                applicationContext,
                currentTitle,
                currentArtist,
                false,
                currentArtworkBitmap
            )
        } catch (_: Throwable) {}
        sendMediaCommand("pause")
        abandonAudioFocus()
        unregisterNoisyReceiver()
        releaseWakeLock(immediate = true)
        stopForeground(true)
        stopSelf()
    }

    private fun applySyncPosition(rawPosition: Long) {
        val rawPos = rawPosition.coerceAtLeast(0L)
        val clampedPos = if (durationSec > 0L) rawPos.coerceAtMost(durationSec) else rawPos
        if (Math.abs(clampedPos - positionSec) >= 1L) {
            positionSec = clampedPos
            updateMediaSessionPlaybackState()
        }
    }

    private fun applyUpdate(
        newTitle: String,
        newArtist: String,
        newIsPlaying: Boolean,
        newArtworkUrl: String?,
        incomingDurationSec: Long,
        rawPositionSec: Long,
        newPlaybackState: String
    ) {
        val sameTrack = (newTitle == currentTitle) && (newArtist == currentArtist)
        val newDurationSec = if (incomingDurationSec <= 0L && sameTrack && durationSec > 0L) {
            durationSec
        } else {
            incomingDurationSec.coerceAtLeast(0L)
        }
        val clampedPos = rawPositionSec.coerceAtLeast(0L)
        val newPositionSec = if (newDurationSec > 0L) clampedPos.coerceAtMost(newDurationSec) else clampedPos

        var metadataChanged = (newTitle != currentTitle) ||
            (newArtist != currentArtist) ||
            (newDurationSec != durationSec)

        if (newArtworkUrl.isNullOrBlank()) {
            if (currentArtworkUrl != null || currentArtworkBitmap != null || loadingArtworkUrl != null) {
                currentArtworkUrl = null
                currentArtworkBitmap = null
                loadingArtworkUrl = null
                metadataChanged = true
            }
        } else if (newArtworkUrl != currentArtworkUrl) {
            metadataChanged = true
        }

        val playStateChanged = (newIsPlaying != isPlaying) || (newPlaybackState != currentPlaybackState)

        currentTitle = newTitle
        currentArtist = newArtist
        durationSec = newDurationSec
        positionSec = newPositionSec
        currentPlaybackState = newPlaybackState

        if (newIsPlaying || newPlaybackState == "loading" || newPlaybackState == "playing") {
            audioFocusAbandonHandler.removeCallbacks(audioFocusAbandonRunnable)
            lastPlayStartTime = SystemClock.elapsedRealtime()
            isPlaying = (newPlaybackState == "playing" || newPlaybackState == "loading")
            isPlaybackActive = isPlaying
            val interruptionInProgress =
                isCallOngoing ||
                    isSystemInCallMode() ||
                    (pausedDueToInterruption &&
                        SystemClock.elapsedRealtime() - lastInterruptionDispatchMs < 2000L)
            if (!interruptionInProgress) {
                pausedDueToInterruption = false
                isInterruptedByCall = false
                isInterruptedByAudioFocus = false
                isInterruptedByBluetoothShift = false
            }
            if (!hasAudioFocus && !isSystemInCallMode() && !isCallOngoing) {
                requestAudioFocus()
            }
            acquireWakeLock()
            registerNoisyReceiver()
        } else {
            isPlaying = false
            isPlaybackActive = false
            if (!pausedDueToInterruption) {
                scheduleDelayedAbandonAudioFocus()
            }
            releaseWakeLock()
            unregisterNoisyReceiver()
        }

        if (metadataChanged || playStateChanged || !isForegroundStarted) {
            if (!newArtworkUrl.isNullOrBlank()) {
                loadArtworkAsync(newArtworkUrl)
            }
            updateNotification()
        } else {
            updateMediaSessionPlaybackState()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action != ACTION_STOP) {
            isStopping = false
            isServiceRunning = true
        }
        when (intent?.action) {
            ACTION_STOP -> {
                applyStop()
                return START_NOT_STICKY
            }
            ACTION_PLAY -> {
                dispatchPlay()
            }
            ACTION_PAUSE -> {
                pausedDueToInterruption = false
                isInterruptedByCall = false
                isInterruptedByAudioFocus = false
                isInterruptedByBluetoothShift = false
                dispatchPause(isTransient = false)
            }
            ACTION_NEXT -> {
                sendMediaCommand("next")
            }
            ACTION_PREV -> {
                sendMediaCommand("prev")
            }
            ACTION_SYNC_POSITION -> {
                applySyncPosition(intent.getLongExtra(EXTRA_POSITION_SEC, positionSec))
            }
            ACTION_UPDATE -> {
                val newTitle = intent.getStringExtra(EXTRA_TITLE) ?: "Neno"
                val newArtist = intent.getStringExtra(EXTRA_ARTIST) ?: "Playing"
                val newIsPlaying = intent.getBooleanExtra(EXTRA_IS_PLAYING, true)
                val incomingDurationSec = intent.getLongExtra(EXTRA_DURATION_SEC, 0L)
                val rawPositionSec = intent.getLongExtra(EXTRA_POSITION_SEC, 0L)
                val newArtworkUrl = intent.getStringExtra(EXTRA_ARTWORK_URL)
                val newPlaybackState = intent.getStringExtra(EXTRA_PLAYBACK_STATE) ?: if (newIsPlaying) "playing" else "paused"
                applyUpdate(
                    newTitle,
                    newArtist,
                    newIsPlaying,
                    newArtworkUrl,
                    incomingDurationSec,
                    rawPositionSec,
                    newPlaybackState
                )
            }
            else -> {
                updateNotification()
            }
        }
        if (!isForegroundStarted) {
            updateNotification()
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (!isPlaying && !isPlaybackActive) {
            applyStop()
        } else {
            updateNotification()
        }
        super.onTaskRemoved(rootIntent)
    }

    /**
     * Returns an ordered list of URLs to try for artwork, preferring the highest resolution HD images.
     *
     * For YouTube video thumbnails (i.ytimg.com/vi/…) maxresdefault (1280×720) and sddefault (640×480)
     * provide crystal clear notification artwork.
     * For YouTube Music covers (googleusercontent / ggpht), converting low-res thumbnails (=w120, =s60)
     * to =w1200-h1200-l90-rj or =s1200 provides pristine HD album art.
     */
    private fun artworkUrlCandidates(url: String): List<String> {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) return emptyList()

        val candidates = mutableListOf<String>()

        // 1. YouTube video thumbnails: i.ytimg.com, img.youtube.com
        val videoIdRegex = Regex("""(?:i\.ytimg\.com|img\.youtube\.com)/(?:vi|vi_webp)/([A-Za-z0-9_-]{11})""")
        val videoId = videoIdRegex.find(trimmed)?.groupValues?.getOrNull(1)
        if (videoId != null) {
            candidates.add("https://i.ytimg.com/vi/$videoId/maxresdefault.jpg")
            candidates.add("https://i.ytimg.com/vi/$videoId/sddefault.jpg")
            candidates.add("https://i.ytimg.com/vi/$videoId/hq720.jpg")
            candidates.add("https://i.ytimg.com/vi/$videoId/hqdefault.jpg")
            candidates.add(trimmed)
            return candidates.distinct()
        }

        // 2. Google User Content / GGPHT covers (YouTube Music albums, singles, artist covers)
        if (trimmed.contains("googleusercontent.com") || trimmed.contains("ggpht.com")) {
            val base = if (trimmed.contains("=")) trimmed.substringBeforeLast("=") else trimmed
            candidates.add("$base=w1200-h1200-l90-rj")
            candidates.add("$base=w800-h800-l90-rj")
            candidates.add("$base=w544-h544-l90-rj")
            candidates.add("$base=s1200")
            candidates.add("$base=s800")
            candidates.add(trimmed)
            return candidates.distinct()
        }

        // 3. Fallback for other URLs
        candidates.add(trimmed)
        return candidates.distinct()
    }

    private fun loadArtworkAsync(url: String?) {
        if (url.isNullOrBlank()) {
            currentArtworkUrl = null
            currentArtworkBitmap = null
            loadingArtworkUrl = null
            failedArtworkUrl = null
            return
        }
        if (url == currentArtworkUrl && currentArtworkBitmap != null) {
            return
        }
        if (url == loadingArtworkUrl || url == failedArtworkUrl) {
            return
        }

        loadingArtworkUrl = url
        imageExecutor.execute {
            val candidates = artworkUrlCandidates(url)
            var loaded: Bitmap? = null
            for (candidate in candidates) {
                if (loadingArtworkUrl != url) return@execute // track changed mid-load
                try {
                    val connection = (java.net.URL(candidate).openConnection() as java.net.HttpURLConnection).apply {
                        connectTimeout = 4000
                        readTimeout = 5000
                        instanceFollowRedirects = true
                        setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 10)")
                    }
                    if (connection.responseCode in 200..299) {
                        connection.inputStream.use { stream ->
                            val bitmap = BitmapFactory.decodeStream(stream)
                            if (bitmap != null && bitmap.width > 20 && bitmap.height > 20) {
                                // Downscale to max 512px for notification shade to prevent high RAM consumption and GC pauses
                                val maxDim = 512
                                if (bitmap.width > maxDim || bitmap.height > maxDim) {
                                    val scale = maxDim.toFloat() / Math.max(bitmap.width, bitmap.height)
                                    val scaledW = Math.max(1, Math.round(bitmap.width * scale))
                                    val scaledH = Math.max(1, Math.round(bitmap.height * scale))
                                    loaded = Bitmap.createScaledBitmap(bitmap, scaledW, scaledH, true)
                                    if (loaded != bitmap) {
                                        bitmap.recycle()
                                    }
                                } else {
                                    loaded = bitmap
                                }
                            }
                        }
                    }
                    connection.disconnect()
                    if (loaded != null) break
                } catch (_: Exception) {
                    // try next candidate
                }
            }
            resumeHandler.post {
                if (loadingArtworkUrl != url) return@post
                loadingArtworkUrl = null
                if (loaded != null) {
                    currentArtworkUrl = url
                    currentArtworkBitmap = loaded
                    failedArtworkUrl = null
                    updateNotification()
                } else {
                    failedArtworkUrl = url
                }
            }
        }
    }

    private val audioFocusAbandonHandler = Handler(Looper.getMainLooper())
    private val audioFocusAbandonRunnable = Runnable {
        if (!isPlaying && !isPlaybackActive && !pausedDueToInterruption) {
            abandonAudioFocus()
        }
    }

    private fun scheduleDelayedAbandonAudioFocus() {
        audioFocusAbandonHandler.removeCallbacks(audioFocusAbandonRunnable)
        audioFocusAbandonHandler.postDelayed(audioFocusAbandonRunnable, 2500L)
    }

    private val wakeLockReleaseHandler = Handler(Looper.getMainLooper())
    private val wakeLockReleaseRunnable = Runnable {
        if (!isPlaying) {
            releaseLocksNow()
        }
    }

    private fun releaseLocksNow() {
        try {
            wakeLock?.let {
                if (it.isHeld) {
                    it.release()
                }
            }
        } catch (_: Exception) {}
        try {
            wifiLock?.let {
                if (it.isHeld) {
                    it.release()
                }
            }
        } catch (_: Exception) {}
    }

    private fun acquireWakeLock() {
        wakeLockReleaseHandler.removeCallbacks(wakeLockReleaseRunnable)
        if (wakeLock == null) {
            val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = powerManager.newWakeLock(
                PowerManager.PARTIAL_WAKE_LOCK,
                "Neno:AudioPlaybackWakeLock"
            ).apply {
                setReferenceCounted(false)
            }
        }
        if (wakeLock?.isHeld == false) {
            wakeLock?.acquire(12 * 60 * 60 * 1000L) // 12 hours max
        }
        try {
            if (wifiLock == null) {
                val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val lockMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wifiManager?.createWifiLock(lockMode, "Neno:AudioPlaybackWifiLock")?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (_: Exception) {}
    }

    private fun releaseWakeLock(immediate: Boolean = false) {
        if (immediate) {
            wakeLockReleaseHandler.removeCallbacks(wakeLockReleaseRunnable)
            releaseLocksNow()
        } else {
            // 20-second grace period: prevents CPU/Wi-Fi from instantly sleeping during track
            // transition, buffering, or temporary pause.
            wakeLockReleaseHandler.removeCallbacks(wakeLockReleaseRunnable)
            wakeLockReleaseHandler.postDelayed(wakeLockReleaseRunnable, 20000L)
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Neon Music Playback",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Controls and status for music playback"
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            val manager = getSystemService(NotificationManager::class.java)
            manager.createNotificationChannel(channel)
        }
    }

    private fun updateMediaSessionPlaybackState() {
        try {
            val playbackActions = PlaybackStateCompat.ACTION_PLAY or
                PlaybackStateCompat.ACTION_PAUSE or
                PlaybackStateCompat.ACTION_PLAY_PAUSE or
                PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
                PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
                PlaybackStateCompat.ACTION_SEEK_TO or
                PlaybackStateCompat.ACTION_STOP

            val sessionState = when (currentPlaybackState) {
                "loading" -> PlaybackStateCompat.STATE_BUFFERING
                "playing" -> PlaybackStateCompat.STATE_PLAYING
                else -> PlaybackStateCompat.STATE_PAUSED
            }

            val playbackSpeed = if (sessionState == PlaybackStateCompat.STATE_PLAYING) 1.0f else 0.0f

            val stateBuilder = PlaybackStateCompat.Builder()
                .setActions(playbackActions)
                .setState(
                    sessionState,
                    positionSec * 1000L,
                    playbackSpeed
                )
            mediaSession?.setPlaybackState(stateBuilder.build())
        } catch (_: Exception) {}
    }

    private fun getFallbackLargeIcon(): Bitmap? {
        cachedFallbackIcon?.let { return it }
        val icon: Bitmap? = try {
            val drawable = androidx.core.content.ContextCompat.getDrawable(this, R.mipmap.ic_launcher)
                ?: androidx.core.content.ContextCompat.getDrawable(this, android.R.drawable.ic_menu_info_details)
            if (drawable != null) {
                val width = if (drawable.intrinsicWidth > 0) Math.min(drawable.intrinsicWidth, 256) else 192
                val height = if (drawable.intrinsicHeight > 0) Math.min(drawable.intrinsicHeight, 256) else 192
                val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
                val canvas = android.graphics.Canvas(bitmap)
                drawable.setBounds(0, 0, canvas.width, canvas.height)
                drawable.draw(canvas)
                bitmap
            } else {
                null
            }
        } catch (_: Throwable) {
            null
        }
        cachedFallbackIcon = icon
        return icon
    }

    private fun updateNotification() {
        try {
            updateMediaSessionPlaybackState()
            try {
                val metaBuilder = MediaMetadataCompat.Builder()
                    .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
                    .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist)
                    .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, "Neon Music")
                    .putLong(
                        MediaMetadataCompat.METADATA_KEY_DURATION,
                        if (durationSec > 0L) durationSec * 1000L else -1L
                    )

                currentArtworkBitmap?.let {
                    metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, it)
                    metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_ART, it)
                    metaBuilder.putBitmap(MediaMetadataCompat.METADATA_KEY_DISPLAY_ICON, it)
                }
                mediaSession?.setMetadata(metaBuilder.build())
            } catch (_: Throwable) {}

            val openAppIntent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val contentPendingIntent = PendingIntent.getActivity(
                this,
                0,
                openAppIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val prevIntent = Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_PREV }
            val prevPendingIntent = PendingIntent.getService(this, 1, prevIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

            val isLoading = (currentPlaybackState == "loading")
            val isPlayingNow = isPlaying && !isLoading

            val playPauseAction = if (isPlayingNow || isLoading) ACTION_PAUSE else ACTION_PLAY
            val playPauseIntent = Intent(this, MediaPlaybackService::class.java).apply { action = playPauseAction }
            val playPausePendingIntent = PendingIntent.getService(this, 2, playPauseIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

            val nextIntent = Intent(this, MediaPlaybackService::class.java).apply { action = ACTION_NEXT }
            val nextPendingIntent = PendingIntent.getService(this, 3, nextIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

            val mediaStyle = androidx.media.app.NotificationCompat.MediaStyle()
                .setShowActionsInCompactView(0, 1, 2)
            mediaSession?.sessionToken?.let { token ->
                mediaStyle.setMediaSession(token)
            }

            val largeIcon = currentArtworkBitmap ?: getFallbackLargeIcon()

            try {
                MusicWidgetProvider.updateAllWidgets(
                    applicationContext,
                    currentTitle,
                    currentArtist,
                    isPlayingNow || isLoading,
                    currentArtworkBitmap
                )
            } catch (_: Throwable) {}

            val subTextString = when {
                isLoading -> "Neon Music • Loading..."
                !isPlayingNow -> "Neon Music • Paused"
                else -> "Neon Music"
            }

            val contentTextString = if (isLoading) {
                "$currentArtist • Searching stream..."
            } else {
                currentArtist
            }

            val notificationBuilder = NotificationCompat.Builder(this, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(currentTitle)
                .setContentText(contentTextString)
                .setSubText(subTextString)
                .setContentIntent(contentPendingIntent)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(isPlayingNow || isLoading)
                .setColorized(true)
                .setColor(0xFFFF7700.toInt())
                .addAction(android.R.drawable.ic_media_previous, "Previous", prevPendingIntent)
                .addAction(
                    if (isPlayingNow || isLoading) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                    if (isPlayingNow || isLoading) "Pause" else "Play",
                    playPausePendingIntent
                )
                .addAction(android.R.drawable.ic_media_next, "Next", nextPendingIntent)
                .setStyle(mediaStyle)

            if (largeIcon != null) {
                notificationBuilder.setLargeIcon(largeIcon)
            }

            val notification = notificationBuilder.build()

            if (!isForegroundStarted) {
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        startForeground(
                            NOTIFICATION_ID,
                            notification,
                            ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                        )
                    } else {
                        startForeground(NOTIFICATION_ID, notification)
                    }
                    isForegroundStarted = true
                } catch (e: Throwable) {
                    e.printStackTrace()
                    try {
                        val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                        notificationManager?.notify(NOTIFICATION_ID, notification)
                    } catch (_: Throwable) {}
                }
            } else {
                try {
                    val notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                    notificationManager?.notify(NOTIFICATION_ID, notification)
                } catch (_: Throwable) {}
            }
        } catch (e: Throwable) {
            e.printStackTrace()
        }
    }

    override fun onDestroy() {
        if (instance === this) {
            instance = null
        }
        isPlaybackActive = false
        isServiceRunning = false
        isForegroundStarted = false
        stopCallModeMonitoring()
        stopTelephonyListener()
        pendingResumeRunnable?.let { resumeHandler.removeCallbacks(it) }
        pendingResumeRunnable = null
        pausedDueToInterruption = false
        isInterruptedByCall = false
        isInterruptedByAudioFocus = false
        isInterruptedByBluetoothShift = false
        isCallOngoing = false
        wakeLockReleaseHandler.removeCallbacks(wakeLockReleaseRunnable)
        abandonAudioFocus()
        unregisterNoisyReceiver()
        unregisterAudioRouteMonitoring()
        releaseWakeLock(immediate = true)
        try {
            mediaSession?.isActive = false
            mediaSession?.release()
            mediaSession = null
        } catch (_: Exception) {}
        imageExecutor.shutdown()
        nativeCommandExecutor.shutdown()
        super.onDestroy()
    }
}
