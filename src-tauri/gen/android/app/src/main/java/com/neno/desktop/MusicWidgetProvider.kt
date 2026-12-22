package com.neno.desktop

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.widget.RemoteViews

class MusicWidgetProvider : AppWidgetProvider() {

    companion object {
        const val ACTION_WIDGET_PLAY_PAUSE = "com.neno.desktop.ACTION_WIDGET_PLAY_PAUSE"
        const val ACTION_WIDGET_NEXT = "com.neno.desktop.ACTION_WIDGET_NEXT"
        const val ACTION_WIDGET_PREV = "com.neno.desktop.ACTION_WIDGET_PREV"

        private const val PREFS_NAME = "neno_widget_state"
        private const val KEY_TITLE = "title"
        private const val KEY_ARTIST = "artist"
        private const val KEY_IS_PLAYING = "is_playing"
        private const val MAX_WIDGET_ARTWORK_PX = 200

        private val stateLock = Any()
        private var lastTitle: String? = null
        private var lastArtist: String? = null
        private var lastIsPlaying: Boolean? = null
        private var lastArtworkSignature: String? = null

        private fun artworkSignature(artwork: Bitmap?): String {
            if (artwork == null || artwork.isRecycled) return "none"
            return "${System.identityHashCode(artwork)}:${artwork.generationId}:${artwork.width}x${artwork.height}"
        }

        private fun prepareWidgetBitmap(source: Bitmap): Bitmap? {
            if (source.isRecycled) return null
            var scaled: Bitmap? = null
            return try {
                val width = source.width
                val height = source.height
                if (width <= 0 || height <= 0) return null
                val scale = minOf(
                    MAX_WIDGET_ARTWORK_PX.toFloat() / width.toFloat(),
                    MAX_WIDGET_ARTWORK_PX.toFloat() / height.toFloat(),
                    1f
                )
                val targetW = (width * scale).toInt().coerceAtLeast(1)
                val targetH = (height * scale).toInt().coerceAtLeast(1)
                scaled = if (targetW != width || targetH != height) {
                    Bitmap.createScaledBitmap(source, targetW, targetH, true)
                } else {
                    source
                }
                val rounded = Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888)
                val canvas = Canvas(rounded)
                val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                    shader = BitmapShader(scaled, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP)
                }
                val radius = (minOf(targetW, targetH) * 0.16f)
                canvas.drawRoundRect(
                    RectF(0f, 0f, targetW.toFloat(), targetH.toFloat()),
                    radius,
                    radius,
                    paint
                )
                rounded
            } catch (_: Throwable) {
                null
            } finally {
                if (scaled != null && scaled !== source && !scaled.isRecycled) {
                    scaled.recycle()
                }
            }
        }

        private fun buildRemoteViews(
            context: Context,
            title: String,
            artist: String,
            isPlaying: Boolean,
            artwork: Bitmap?
        ): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_music_player)
            views.setTextViewText(R.id.widget_title, title.ifBlank { "Neon Music" })
            views.setTextViewText(R.id.widget_artist, artist.ifBlank { "Tap to play" })
            views.setImageViewResource(
                R.id.widget_btn_play_pause,
                if (isPlaying) R.drawable.ic_widget_pause else R.drawable.ic_widget_play
            )

            val preparedArt = artwork?.let { prepareWidgetBitmap(it) }
            if (preparedArt != null) {
                views.setImageViewBitmap(R.id.widget_artwork, preparedArt)
            } else {
                views.setImageViewResource(R.id.widget_artwork, R.drawable.ic_widget_music_note)
            }

            val openAppIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val openAppPending = PendingIntent.getActivity(
                context,
                100,
                openAppIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_artwork, openAppPending)
            views.setOnClickPendingIntent(R.id.widget_text_container, openAppPending)

            val prevIntent = Intent(context, MusicWidgetProvider::class.java).apply {
                action = ACTION_WIDGET_PREV
            }
            val prevPending = PendingIntent.getBroadcast(
                context,
                101,
                prevIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_btn_prev, prevPending)

            val playPauseIntent = Intent(context, MusicWidgetProvider::class.java).apply {
                action = ACTION_WIDGET_PLAY_PAUSE
            }
            val playPausePending = PendingIntent.getBroadcast(
                context,
                102,
                playPauseIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_btn_play_pause, playPausePending)

            val nextIntent = Intent(context, MusicWidgetProvider::class.java).apply {
                action = ACTION_WIDGET_NEXT
            }
            val nextPending = PendingIntent.getBroadcast(
                context,
                103,
                nextIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            views.setOnClickPendingIntent(R.id.widget_btn_next, nextPending)

            return views
        }

        fun updateAllWidgets(
            context: Context,
            title: String,
            artist: String,
            isPlaying: Boolean,
            artwork: Bitmap?,
            force: Boolean = false
        ) {
            try {
                val artSig = artworkSignature(artwork)
                synchronized(stateLock) {
                    if (
                        !force &&
                        lastTitle == title &&
                        lastArtist == artist &&
                        lastIsPlaying == isPlaying &&
                        lastArtworkSignature == artSig
                    ) {
                        return
                    }
                    lastTitle = title
                    lastArtist = artist
                    lastIsPlaying = isPlaying
                    lastArtworkSignature = artSig
                }

                val appContext = context.applicationContext ?: context
                appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(KEY_TITLE, title)
                    .putString(KEY_ARTIST, artist)
                    .putBoolean(KEY_IS_PLAYING, isPlaying)
                    .apply()

                val manager = AppWidgetManager.getInstance(appContext) ?: return
                val ids = manager.getAppWidgetIds(
                    ComponentName(appContext, MusicWidgetProvider::class.java)
                )
                if (ids == null || ids.isEmpty()) return

                val views = buildRemoteViews(appContext, title, artist, isPlaying, artwork)
                for (id in ids) {
                    manager.updateAppWidget(id, views)
                }
            } catch (_: Throwable) {}
        }
    }

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val title = prefs.getString(KEY_TITLE, "Neon Music") ?: "Neon Music"
        val artist = prefs.getString(KEY_ARTIST, "Tap to play") ?: "Tap to play"
        val isPlaying = prefs.getBoolean(KEY_IS_PLAYING, false)
        val artwork = MediaPlaybackService.instance?.getCurrentArtworkBitmap()

        val views = buildRemoteViews(context, title, artist, isPlaying, artwork)
        for (appWidgetId in appWidgetIds) {
            try {
                appWidgetManager.updateAppWidget(appWidgetId, views)
            } catch (_: Throwable) {}
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        val action = intent.action ?: return
        if (
            action != ACTION_WIDGET_PLAY_PAUSE &&
            action != ACTION_WIDGET_NEXT &&
            action != ACTION_WIDGET_PREV
        ) {
            return
        }

        val service = MediaPlaybackService.instance
        if (service != null && MediaPlaybackService.isServiceRunning) {
            service.handleWidgetAction(action)
        } else {
            // Avoid Android 12+ ForegroundServiceStartNotAllowedException from background broadcasts.
            try {
                val launch = Intent(context, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP
                }
                context.startActivity(launch)
            } catch (_: Throwable) {}
        }
    }
}
