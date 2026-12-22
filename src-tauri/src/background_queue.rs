use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::{
    audio, native_audio_load_internal, native_audio_load_verified_fallback, offline_entry_path,
    resolve_direct_youtube_audio_candidates, NativeAudioSource, DIRECT_FALLBACK_VERIFY_MIN_BYTES,
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackgroundQueueTrack {
    pub(crate) track_id: String,
    pub(crate) title: String,
    pub(crate) artist: String,
    pub(crate) artwork_url: Option<String>,
    pub(crate) duration_sec: f64,
    pub(crate) source: Option<NativeAudioSource>,
}

const SOURCE_CACHE_TTL: Duration = Duration::from_secs(20 * 60);

fn is_expiring_stream_source(source: &NativeAudioSource) -> bool {
    matches!(source, NativeAudioSource::Stream { .. })
}

fn trim_old_tracks_if_needed(guard: &mut BackgroundQueueInner) {
    if guard.tracks.len() <= 200 {
        return;
    }
    let Some(current_idx) = guard
        .current_track_id
        .as_deref()
        .and_then(|id| guard.tracks.iter().position(|t| t.track_id == id))
    else {
        return;
    };
    if current_idx > 50 {
        guard.tracks.drain(0..(current_idx - 30));
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NativeQueueSyncPayload {
    pub(crate) current_track_id: Option<String>,
    pub(crate) tracks: Vec<BackgroundQueueTrack>,
    pub(crate) repeat_mode: String,
    pub(crate) stop_after_track_id: Option<String>,
    pub(crate) autoplay_enabled: bool,
    #[serde(default)]
    pub(crate) crossfade_sec: f64,
    #[serde(default)]
    pub(crate) clear_stale_sources: bool,
    #[serde(default)]
    pub(crate) known_native_advance_count: Option<u64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BackgroundPlaybackSyncState {
    pub(crate) current_track_id: Option<String>,
    pub(crate) current_track: Option<BackgroundQueueTrack>,
    pub(crate) is_playing: bool,
    pub(crate) advance_in_flight: bool,
    pub(crate) duration_sec: f64,
    pub(crate) position_sec: f64,
    pub(crate) native_advance_count: u64,
    pub(crate) audio_generation: u64,
    pub(crate) native_advanced_track_ids: Vec<String>,
    pub(crate) native_advanced_tracks: Vec<BackgroundQueueTrack>,
    pub(crate) upcoming_tracks: Vec<BackgroundQueueTrack>,
}

struct BackgroundQueueInner {
    tracks: Vec<BackgroundQueueTrack>,
    current_track_id: Option<String>,
    repeat_mode: String,
    stop_after_track_id: Option<String>,
    autoplay_enabled: bool,
    crossfade_sec: f64,
    user_paused: bool,
    audio_generation: u64,
    native_advance_count: u64,
    native_advanced_track_ids: Vec<String>,
    js_transition_deadline: Option<Instant>,
    js_transition_started_gen: Option<u64>,
    premature_retried_track_id: Option<String>,
    last_loaded_duration_sec: f64,
    last_known_playing: bool,
    advance_in_flight: bool,
    prewarm_in_flight_gen: Option<u64>,
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    prewarm_retry_after: Option<(u64, Instant)>,
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    crossfade_miss_at: Option<(u64, Instant)>,
    source_cached_at: HashMap<String, Instant>,
}

pub(crate) struct BackgroundQueueManager {
    inner: Arc<Mutex<BackgroundQueueInner>>,
    crossfade_bits: AtomicU64,
}

impl BackgroundQueueManager {
    pub(crate) fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(BackgroundQueueInner {
                tracks: Vec::new(),
                current_track_id: None,
                repeat_mode: "in-order".to_string(),
                stop_after_track_id: None,
                autoplay_enabled: true,
                crossfade_sec: 0.0,
                user_paused: false,
                audio_generation: 0,
                native_advance_count: 0,
                native_advanced_track_ids: Vec::new(),
                js_transition_deadline: None,
                js_transition_started_gen: None,
                premature_retried_track_id: None,
                last_loaded_duration_sec: 0.0,
                last_known_playing: false,
                advance_in_flight: false,
                prewarm_in_flight_gen: None,
                prewarm_retry_after: None,
                crossfade_miss_at: None,
                source_cached_at: HashMap::new(),
            })),
            crossfade_bits: AtomicU64::new(0.0_f64.to_bits()),
        }
    }

    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    pub(crate) fn crossfade_sec(&self) -> f64 {
        f64::from_bits(self.crossfade_bits.load(Ordering::Relaxed))
    }

    pub(crate) fn sync_queue(&self, payload: NativeQueueSyncPayload) {
        let clamped_crossfade = if payload.crossfade_sec.is_finite() {
            payload.crossfade_sec.clamp(0.0, 12.0)
        } else {
            0.0
        };
        self.crossfade_bits
            .store(clamped_crossfade.to_bits(), Ordering::Relaxed);
        if let Ok(mut guard) = self.inner.lock() {
            let now = Instant::now();
            guard.repeat_mode = payload.repeat_mode;
            guard.stop_after_track_id = payload.stop_after_track_id;
            guard.autoplay_enabled = payload.autoplay_enabled;
            guard.crossfade_sec = clamped_crossfade;

            if payload.clear_stale_sources {
                guard.source_cached_at.clear();
            }

            let is_stale_js_sync = guard.advance_in_flight
                || payload
                    .known_native_advance_count
                    .is_some_and(|known| known < guard.native_advance_count);

            if is_stale_js_sync {
                // Only merge freshly pre-resolved stream sources into existing Rust tracks;
                // never clobber Rust's current_track_id or radio-discovered queue with stale JS state.
                if !payload.clear_stale_sources {
                    let mut incoming_sources: HashMap<String, NativeAudioSource> = HashMap::new();
                    for t in payload.tracks {
                        if let Some(source) = t.source {
                            incoming_sources.insert(t.track_id, source);
                        }
                    }
                    let mut updated_ids: Vec<String> = Vec::new();
                    for existing in &mut guard.tracks {
                        if existing.source.is_none() {
                            if let Some(src) = incoming_sources.get(&existing.track_id) {
                                existing.source = Some(src.clone());
                                updated_ids.push(existing.track_id.clone());
                            }
                        }
                    }
                    for track_id in updated_ids {
                        guard.source_cached_at.insert(track_id, now);
                    }
                }
                return;
            }

            let mut existing_sources: HashMap<String, NativeAudioSource> = HashMap::new();
            for existing in &guard.tracks {
                if let Some(source) = &existing.source {
                    if !is_expiring_stream_source(source) {
                        existing_sources.insert(existing.track_id.clone(), source.clone());
                    } else if !payload.clear_stale_sources {
                        let is_fresh = guard
                            .source_cached_at
                            .get(&existing.track_id)
                            .is_some_and(|ts| now.duration_since(*ts) < SOURCE_CACHE_TTL);
                        if is_fresh {
                            existing_sources.insert(existing.track_id.clone(), source.clone());
                        }
                    }
                }
            }
            guard.tracks = payload
                .tracks
                .into_iter()
                .map(|mut track| {
                    if let Some(ref src) = track.source {
                        if is_expiring_stream_source(src) {
                            guard.source_cached_at.insert(track.track_id.clone(), now);
                        }
                    } else if let Some(cached) = existing_sources.get(&track.track_id) {
                        track.source = Some(cached.clone());
                    }
                    track
                })
                .collect();
            if payload.current_track_id.is_some() {
                guard.current_track_id = payload.current_track_id;
            }
        }
    }

    pub(crate) fn on_js_load_or_transition(&self, track_id: &str, duration_sec: f64, started_playing: bool) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.current_track_id = Some(track_id.to_string());
            let resolved_dur = if duration_sec > 0.0 {
                for item in &mut guard.tracks {
                    if item.track_id == track_id && item.duration_sec <= 0.0 {
                        item.duration_sec = duration_sec;
                    }
                }
                duration_sec
            } else {
                guard
                    .tracks
                    .iter()
                    .find(|t| t.track_id == track_id)
                    .map(|t| t.duration_sec.max(0.0))
                    .unwrap_or(0.0)
            };
            guard.last_loaded_duration_sec = resolved_dur;
            if started_playing {
                guard.user_paused = false;
                guard.last_known_playing = true;
            }
            guard.audio_generation = guard.audio_generation.saturating_add(1);
            guard.js_transition_deadline = None;
            guard.js_transition_started_gen = None;
            guard.premature_retried_track_id = None;
            guard.prewarm_in_flight_gen = None;
            guard.prewarm_retry_after = None;
        }
    }

    pub(crate) fn on_js_play(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.user_paused = false;
            guard.last_known_playing = true;
            guard.audio_generation = guard.audio_generation.saturating_add(1);
            guard.js_transition_deadline = None;
            guard.js_transition_started_gen = None;
            guard.prewarm_in_flight_gen = None;
            guard.prewarm_retry_after = None;
        }
    }

    pub(crate) fn on_js_pause_or_stop(&self, clear_track: bool) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.user_paused = true;
            guard.last_known_playing = false;
            if clear_track {
                guard.current_track_id = None;
                guard.last_loaded_duration_sec = 0.0;
            }
            guard.audio_generation = guard.audio_generation.saturating_add(1);
            guard.js_transition_deadline = None;
            guard.js_transition_started_gen = None;
            guard.prewarm_in_flight_gen = None;
            guard.prewarm_retry_after = None;
        }
    }

    pub(crate) fn pause_for_sleep_timer(&self, app: &AppHandle, pos_sec: f64) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.user_paused = true;
            guard.last_known_playing = false;
            guard.audio_generation = guard.audio_generation.saturating_add(1);
            guard.js_transition_deadline = None;
            guard.js_transition_started_gen = None;
            guard.prewarm_in_flight_gen = None;
            guard.prewarm_retry_after = None;
            if let Some(track_id) = guard.current_track_id.clone() {
                if let Some(track) = guard.tracks.iter().find(|t| t.track_id == track_id) {
                    notify_platform_media(track, false, pos_sec.max(0.0).round() as i64, "paused");
                }
            }
            emit_sync_state(app, &guard);
        }
    }

    pub(crate) fn on_js_prepare_track_switch(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.last_known_playing = false;
        }
    }

    pub(crate) fn begin_js_transition(&self, track_id: Option<String>) -> u64 {
        if let Ok(mut guard) = self.inner.lock() {
            if let Some(id) = track_id {
                guard.current_track_id = Some(id);
            }
            guard.user_paused = false;
            let current_gen = guard.audio_generation;
            guard.js_transition_started_gen = Some(current_gen);
            guard.js_transition_deadline = Some(Instant::now() + Duration::from_secs(8));
            guard.native_advance_count
        } else {
            0
        }
    }

    pub(crate) fn snapshot(&self, position_sec: f64) -> BackgroundPlaybackSyncState {
        if let Ok(guard) = self.inner.lock() {
            build_sync_state(&guard, position_sec)
        } else {
            BackgroundPlaybackSyncState {
                current_track_id: None,
                current_track: None,
                is_playing: false,
                advance_in_flight: false,
                duration_sec: 0.0,
                position_sec: 0.0,
                native_advance_count: 0,
                audio_generation: 0,
                native_advanced_track_ids: Vec::new(),
                native_advanced_tracks: Vec::new(),
                upcoming_tracks: Vec::new(),
            }
        }
    }

    pub(crate) fn ack_sync_state(&self, native_advance_count: u64) {
        if let Ok(mut guard) = self.inner.lock() {
            if guard.native_advance_count <= native_advance_count {
                guard.native_advanced_track_ids.clear();
            }
        }
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
struct InFlightGuard(Arc<Mutex<BackgroundQueueInner>>);
impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.0.lock() {
            guard.advance_in_flight = false;
        }
    }
}

pub(crate) fn on_native_track_ended(
    app: AppHandle,
    track_id: String,
    pos_sec: f64,
    duration_sec: f64,
    stream_failed: bool,
) {
    let Some(manager) = app.try_state::<BackgroundQueueManager>() else {
        return;
    };
    let seq = if let Ok(mut guard) = manager.inner.lock() {
        guard.last_known_playing = false;
        guard.audio_generation
    } else {
        return;
    };

    #[cfg(target_os = "android")]
    {
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            handle_android_background_track_end(
                app_clone,
                track_id,
                pos_sec,
                duration_sec,
                stream_failed,
                seq,
            )
            .await;
        });
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, track_id, pos_sec, duration_sec, stream_failed, seq);
    }
}

#[cfg(target_os = "android")]
async fn handle_android_background_track_end(
    app: AppHandle,
    ended_track_id: String,
    pos_sec: f64,
    duration_sec: f64,
    stream_failed: bool,
    initial_seq: u64,
) {
    let in_foreground = is_android_app_in_foreground();
    if in_foreground {
        // When foregrounded & interactive, wait briefly so JS handles crossfade/UI cleanly.
        tokio::time::sleep(Duration::from_millis(900)).await;

        let Some(manager) = app.try_state::<BackgroundQueueManager>() else {
            return;
        };

        // If JS acked `begin_js_transition`, give it up to its deadline before taking over.
        loop {
            let wait_more = {
                let Ok(guard) = manager.inner.lock() else {
                    return;
                };
                if guard.audio_generation != initial_seq || guard.user_paused {
                    return;
                }
                if guard.js_transition_started_gen == Some(initial_seq) {
                    match guard.js_transition_deadline {
                        Some(deadline) if Instant::now() < deadline => true,
                        _ => false,
                    }
                } else {
                    false
                }
            };
            if !wait_more {
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
    }

    advance_after_ended(
        &app,
        &ended_track_id,
        pos_sec,
        duration_sec,
        stream_failed,
        initial_seq,
    )
    .await;
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
async fn advance_after_ended(
    app: &AppHandle,
    ended_track_id: &str,
    pos_sec: f64,
    duration_sec: f64,
    stream_failed: bool,
    expected_seq: u64,
) {
    let Some(manager) = app.try_state::<BackgroundQueueManager>() else {
        return;
    };
    let inner_arc = Arc::clone(&manager.inner);

    let (mut candidates, stop_after_hit, attempt_premature_reload, fallback_track_meta, should_fetch_radio) = {
        let Ok(mut guard) = inner_arc.lock() else {
            return;
        };
        if guard.audio_generation != expected_seq || guard.user_paused || guard.advance_in_flight {
            return;
        }
        guard.advance_in_flight = true;

        let mut fallback_meta = guard
            .tracks
            .iter()
            .find(|t| t.track_id == ended_track_id)
            .cloned();

        if guard.stop_after_track_id.as_deref() == Some(ended_track_id) {
            guard.stop_after_track_id = None;
            guard.last_known_playing = false;
            guard.user_paused = true;
            guard.advance_in_flight = false;
            if let Some(meta) = fallback_meta {
                notify_platform_media(&meta, false, 0, "paused");
            }
            emit_sync_state(app, &guard);
            return;
        }

        let early_failure = stream_failed || (duration_sec > 20.0 && pos_sec < 15.0);
        if early_failure {
            for item in &guard.tracks {
                if item.track_id == ended_track_id {
                    if let Some(NativeAudioSource::Stream { url, .. }) = item.source.as_ref() {
                        crate::cooldown_direct_client_for_url(url);
                    }
                }
            }
            if let Some(NativeAudioSource::Stream { url, .. }) =
                fallback_meta.as_ref().and_then(|m| m.source.as_ref())
            {
                crate::cooldown_direct_client_for_url(url);
            }
        }

        let is_premature = (stream_failed
            || (duration_sec > 35.0 && pos_sec < duration_sec - 15.0))
            && guard.premature_retried_track_id.as_deref() != Some(ended_track_id);

        if is_premature {
            guard.premature_retried_track_id = Some(ended_track_id.to_string());
            guard.source_cached_at.remove(ended_track_id);
            // Clear cached URL so premature reload never replays an expired or 403 stream URL.
            for item in &mut guard.tracks {
                if item.track_id == ended_track_id
                    && item.source.as_ref().is_some_and(is_expiring_stream_source)
                {
                    item.source = None;
                }
            }
            if let Some(ref mut meta) = fallback_meta {
                if meta.source.as_ref().is_some_and(is_expiring_stream_source) {
                    meta.source = None;
                }
            }
        } else {
            guard.premature_retried_track_id = None;
        }

        let cands = build_next_candidates(&guard, ended_track_id);
        let need_radio = cands.is_empty()
            && guard.autoplay_enabled
            && guard.repeat_mode != "repeat-one"
            && !is_local_track_id(ended_track_id);
        (cands, false, is_premature, fallback_meta, need_radio)
    };
    let _in_flight_guard = InFlightGuard(Arc::clone(&inner_arc));
    if stop_after_hit {
        return;
    }

    if attempt_premature_reload {
        if let Some(meta) = fallback_track_meta.as_ref() {
            if try_load_and_play_track(app, &inner_arc, meta, expected_seq, pos_sec.max(0.0), false)
                .await
            {
                return;
            }
        }
    }

    if should_fetch_radio && is_generation_current(&inner_arc, expected_seq) {
        let mut fetched_radio = Vec::new();
        for attempt in 0..2 {
            if !is_generation_current(&inner_arc, expected_seq) {
                return;
            }
            if let Ok(radio_tracks) = crate::resolve_direct_youtube_next_tracks(ended_track_id).await {
                if !radio_tracks.is_empty() {
                    fetched_radio = radio_tracks;
                    break;
                }
            }
            if attempt == 0 {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
        if !fetched_radio.is_empty() {
            if let Ok(mut guard) = inner_arc.lock() {
                if guard.audio_generation == expected_seq && !guard.user_paused {
                    let recent_start = guard.tracks.len().saturating_sub(25);
                    for rt in fetched_radio {
                        if rt.track_id != ended_track_id
                            && !guard.tracks[recent_start..].iter().any(|existing| existing.track_id == rt.track_id)
                        {
                            guard.tracks.push(rt);
                        }
                    }
                    trim_old_tracks_if_needed(&mut guard);
                    candidates = build_next_candidates(&guard, ended_track_id);
                }
            }
        }
    }

    if candidates.is_empty() && is_generation_current(&inner_arc, expected_seq) {
        if let Ok(guard) = inner_arc.lock() {
            if guard.autoplay_enabled && guard.repeat_mode != "repeat-one" && guard.tracks.len() > 1 {
                candidates = guard
                    .tracks
                    .iter()
                    .filter(|t| t.track_id != ended_track_id)
                    .take(3)
                    .cloned()
                    .collect();
            }
        }
    }

    for candidate in candidates.iter().take(4) {
        if !is_generation_current(&inner_arc, expected_seq) {
            return;
        }
        if try_load_and_play_track(app, &inner_arc, candidate, expected_seq, 0.0, true).await {
            return;
        }
    }

    // Second-chance autoplay rescue: if queued candidates all failed (e.g. expired/deleted items),
    // fetch fresh YouTube radio recommendations so background autoplay never stops prematurely.
    if !should_fetch_radio && is_generation_current(&inner_arc, expected_seq) {
        let can_autoplay = inner_arc
            .lock()
            .map(|g| g.autoplay_enabled && g.repeat_mode != "repeat-one" && !is_local_track_id(ended_track_id))
            .unwrap_or(false);
        if can_autoplay {
            if let Ok(radio_tracks) = crate::resolve_direct_youtube_next_tracks(ended_track_id).await {
                if !radio_tracks.is_empty() && is_generation_current(&inner_arc, expected_seq) {
                    let mut fresh_candidates = Vec::new();
                    if let Ok(mut guard) = inner_arc.lock() {
                        if guard.audio_generation == expected_seq && !guard.user_paused {
                            let recent_start = guard.tracks.len().saturating_sub(25);
                            for rt in radio_tracks {
                                if rt.track_id != ended_track_id
                                    && !guard.tracks[recent_start..].iter().any(|existing| existing.track_id == rt.track_id)
                                {
                                    fresh_candidates.push(rt.clone());
                                    guard.tracks.push(rt);
                                }
                            }
                            trim_old_tracks_if_needed(&mut guard);
                        }
                    }
                    for candidate in fresh_candidates.iter().take(3) {
                        if !is_generation_current(&inner_arc, expected_seq) {
                            return;
                        }
                        if try_load_and_play_track(app, &inner_arc, candidate, expected_seq, 0.0, true).await {
                            return;
                        }
                    }
                }
            }
        }
    }

    // Nothing playable succeeded: ensure notification accurately exits active "playing" state.
    if let Ok(mut guard) = inner_arc.lock() {
        if guard.audio_generation == expected_seq {
            guard.last_known_playing = false;
            if let Some(meta) = fallback_track_meta {
                notify_platform_media(&meta, false, pos_sec.max(0.0) as i64, "paused");
            }
            emit_sync_state(app, &guard);
        }
    };
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) async fn handle_native_media_command(app: &AppHandle, command: &str) -> bool {
    let Some(manager) = app.try_state::<BackgroundQueueManager>() else {
        return false;
    };
    let Some(native_audio) = app.try_state::<audio::NativeAudio>() else {
        return false;
    };

    if let Some(rest) = command.strip_prefix("seekTo:") {
        if let Ok(sec) = rest.trim().parse::<f64>() {
            let _ = audio::request(&native_audio, |reply| audio::Command::Seek {
                seconds: sec.max(0.0),
                reply,
            });
            return true;
        }
        return false;
    }

    if let Some(rest) = command.strip_prefix("resumeFromCall:") {
        let resume_sec = rest.trim().parse::<f64>().unwrap_or(0.0).max(0.0);
        let (meta, seq) = {
            let Ok(mut guard) = manager.inner.lock() else {
                return false;
            };
            if guard.advance_in_flight {
                return true;
            }
            guard.user_paused = false;
            guard.advance_in_flight = true;
            guard.audio_generation = guard.audio_generation.saturating_add(1);
            (
                current_track_meta(&guard).map(|mut m| {
                    if m.source.as_ref().is_some_and(is_expiring_stream_source) {
                        m.source = None;
                    }
                    m
                }),
                guard.audio_generation,
            )
        };
        let _in_flight_guard = InFlightGuard(Arc::clone(&manager.inner));
        let mut dev_res = audio::request(&native_audio, |reply| audio::Command::SetOutputDevice {
            id: None,
            reply,
        });
        if !matches!(dev_res, Ok(Ok(()))) {
            tokio::time::sleep(Duration::from_millis(400)).await;
            dev_res = audio::request(&native_audio, |reply| audio::Command::SetOutputDevice {
                id: None,
                reply,
            });
        }
        let resumed = if matches!(dev_res, Ok(Ok(()))) {
            if let Some(ref track) = meta {
                try_load_and_play_track(app, &manager.inner, track, seq, resume_sec, false).await
                    || try_load_and_play_track(app, &manager.inner, track, seq, 0.0, false).await
            } else {
                false
            }
        } else {
            false
        };
        if resumed {
            return true;
        }
        drop(_in_flight_guard);
        if let Ok(mut guard) = manager.inner.lock() {
            if guard.audio_generation == seq {
                guard.last_known_playing = false;
                if let Some(ref track) = meta {
                    let pos_i64 = resume_sec.max(0.0).round() as i64;
                    notify_platform_media(track, false, pos_i64, "paused");
                }
                emit_sync_state(app, &guard);
            }
        }
        return false;
    }

    match command {
        "pause" => {
            let pos = audio::request(&native_audio, audio::Command::QueryPosition)
                .unwrap_or(0.0)
                .max(0.0)
                .round() as i64;
            manager.on_js_pause_or_stop(false);
            let _ = native_audio.send(audio::Command::Pause);
            if let Ok(guard) = manager.inner.lock() {
                if let Some(track) = current_track_meta(&guard) {
                    notify_platform_media(&track, false, pos, "paused");
                }
                emit_sync_state(app, &guard);
            }
            true
        }
        "play" => {
            manager.on_js_play();
            let play_res = audio::request(&native_audio, audio::Command::Play);
            if matches!(play_res, Ok(Ok(()))) {
                let pos = audio::request(&native_audio, audio::Command::QueryPosition)
                    .unwrap_or(0.0)
                    .max(0.0)
                    .round() as i64;
                if let Ok(guard) = manager.inner.lock() {
                    if let Some(track) = current_track_meta(&guard) {
                        notify_platform_media(&track, true, pos, "playing");
                    }
                    emit_sync_state(app, &guard);
                }
                return true;
            }
            // If deck was cleared (e.g. after end/stall), reload current track from queue cleanly.
            let (meta, seq) = {
                let Ok(mut guard) = manager.inner.lock() else {
                    return false;
                };
                if guard.advance_in_flight {
                    return true;
                }
                guard.advance_in_flight = true;
                (current_track_meta(&guard), guard.audio_generation)
            };
            let _in_flight_guard = InFlightGuard(Arc::clone(&manager.inner));
            if let Some(track) = meta {
                try_load_and_play_track(app, &manager.inner, &track, seq, 0.0, true).await
            } else {
                false
            }
        }
        "toggle" | "playPause" => {
            let is_playing = manager
                .inner
                .lock()
                .map(|g| g.last_known_playing)
                .unwrap_or(false);
            let next_cmd = if is_playing { "pause" } else { "play" };
            Box::pin(handle_native_media_command(app, next_cmd)).await
        }
        "next" => skip_in_native_queue(app, 1).await,
        "prev" => skip_in_native_queue(app, -1).await,
        "audioDeviceChanged" | "outputDeviceChanged" => {
            let (meta, seq, should_resume) = {
                let Ok(mut guard) = manager.inner.lock() else {
                    return false;
                };
                if guard.advance_in_flight {
                    return true;
                }
                let resume = guard.last_known_playing && !guard.user_paused;
                guard.advance_in_flight = resume;
                (
                    current_track_meta(&guard),
                    guard.audio_generation,
                    resume,
                )
            };
            let pos = audio::request(&native_audio, audio::Command::QueryPosition).unwrap_or(0.0);
            let _ = audio::request(&native_audio, |reply| audio::Command::SetOutputDevice {
                id: None,
                reply,
            });
            if !should_resume {
                return true;
            }
            let _in_flight_guard = InFlightGuard(Arc::clone(&manager.inner));
            if let Some(track) = meta {
                try_load_and_play_track(app, &manager.inner, &track, seq, pos, false).await
            } else {
                false
            }
        }
        _ => false,
    }
}

async fn skip_in_native_queue(app: &AppHandle, delta: isize) -> bool {
    let Some(manager) = app.try_state::<BackgroundQueueManager>() else {
        return false;
    };
    let Some(native_audio) = app.try_state::<audio::NativeAudio>() else {
        return false;
    };
    let inner_arc = Arc::clone(&manager.inner);

    if delta < 0 {
        let pos = audio::request(&native_audio, audio::Command::QueryPosition).unwrap_or(0.0);
        let should_restart_current = if pos > 3.0 {
            true
        } else {
            let Ok(guard) = inner_arc.lock() else {
                return false;
            };
            if guard.advance_in_flight || guard.tracks.is_empty() {
                return false;
            }
            let current_idx = guard
                .current_track_id
                .as_deref()
                .and_then(|id| guard.tracks.iter().position(|t| t.track_id == id))
                .unwrap_or(0) as isize;
            guard.repeat_mode != "repeat-all" && current_idx + delta < 0
        };

        if should_restart_current {
            let seek_ok = matches!(
                audio::request(&native_audio, |reply| audio::Command::Seek {
                    seconds: 0.0,
                    reply,
                }),
                Ok(Ok(()))
            );
            if seek_ok {
                if let Ok(guard) = inner_arc.lock() {
                    if let Some(track) = current_track_meta(&guard) {
                        let is_playing = guard.last_known_playing && !guard.user_paused;
                        notify_platform_media(
                            &track,
                            is_playing,
                            0,
                            if is_playing { "playing" } else { "paused" },
                        );
                    }
                    emit_sync_state(app, &guard);
                }
                return true;
            }
        }
    }

    enum SkipPlan {
        Track(BackgroundQueueTrack, u64),
        FetchRadio(String, u64),
        None,
    }

    let plan = {
        let Ok(mut guard) = inner_arc.lock() else {
            return false;
        };
        if guard.advance_in_flight || guard.tracks.is_empty() {
            return false;
        }
        let len = guard.tracks.len() as isize;
        let current_idx = guard
            .current_track_id
            .as_deref()
            .and_then(|id| guard.tracks.iter().position(|t| t.track_id == id))
            .unwrap_or(0) as isize;
        let mut target_idx = current_idx + delta;
        if guard.repeat_mode == "repeat-all" {
            target_idx = target_idx.rem_euclid(len);
        } else if target_idx < 0 {
            target_idx = current_idx;
        }

        if target_idx < len {
            guard.user_paused = false;
            guard.advance_in_flight = true;
            guard.audio_generation = guard.audio_generation.saturating_add(1);
            SkipPlan::Track(guard.tracks[target_idx as usize].clone(), guard.audio_generation)
        } else {
            let current_id = guard
                .current_track_id
                .clone()
                .or_else(|| guard.tracks.last().map(|t| t.track_id.clone()))
                .unwrap_or_default();
            if guard.autoplay_enabled
                && guard.repeat_mode != "repeat-one"
                && !current_id.is_empty()
                && !is_local_track_id(&current_id)
            {
                guard.user_paused = false;
                guard.advance_in_flight = true;
                guard.audio_generation = guard.audio_generation.saturating_add(1);
                SkipPlan::FetchRadio(current_id, guard.audio_generation)
            } else {
                SkipPlan::None
            }
        }
    };

    match plan {
        SkipPlan::Track(candidate, seq) => {
            let _in_flight_guard = InFlightGuard(Arc::clone(&inner_arc));
            try_load_and_play_track(app, &inner_arc, &candidate, seq, 0.0, true).await
        }
        SkipPlan::FetchRadio(current_track_id, seq) => {
            let _in_flight_guard = InFlightGuard(Arc::clone(&inner_arc));
            let Ok(radio_tracks) = crate::resolve_direct_youtube_next_tracks(&current_track_id).await else {
                return false;
            };
            if radio_tracks.is_empty() || !is_generation_current(&inner_arc, seq) {
                return false;
            }
            let mut fresh_candidates = Vec::new();
            if let Ok(mut guard) = inner_arc.lock() {
                if guard.audio_generation == seq && !guard.user_paused {
                    let recent_start = guard.tracks.len().saturating_sub(25);
                    for rt in radio_tracks {
                        if rt.track_id != current_track_id
                            && !guard.tracks[recent_start..].iter().any(|existing| existing.track_id == rt.track_id)
                        {
                            fresh_candidates.push(rt.clone());
                            guard.tracks.push(rt);
                        }
                    }
                    trim_old_tracks_if_needed(&mut guard);
                }
            }
            for candidate in fresh_candidates.iter().take(3) {
                if !is_generation_current(&inner_arc, seq) {
                    return false;
                }
                if try_load_and_play_track(app, &inner_arc, candidate, seq, 0.0, true).await {
                    return true;
                }
            }
            false
        }
        SkipPlan::None => false,
    }
}

fn current_track_meta(guard: &BackgroundQueueInner) -> Option<BackgroundQueueTrack> {
    guard
        .current_track_id
        .as_deref()
        .and_then(|id| guard.tracks.iter().find(|t| t.track_id == id))
        .or_else(|| guard.tracks.first())
        .cloned()
}

fn build_next_candidates(guard: &BackgroundQueueInner, ended_track_id: &str) -> Vec<BackgroundQueueTrack> {
    if guard.tracks.is_empty() {
        return Vec::new();
    }
    if guard.repeat_mode == "repeat-one" {
        if let Some(current) = guard.tracks.iter().find(|t| t.track_id == ended_track_id) {
            return vec![current.clone()];
        }
    }

    let Some(idx) = guard.tracks.iter().position(|t| t.track_id == ended_track_id) else {
        if guard.repeat_mode == "repeat-all" {
            return guard.tracks.iter().take(3).cloned().collect();
        }
        return Vec::new();
    };

    let mut out = Vec::new();
    let len = guard.tracks.len();
    for offset in 1..=3.min(len) {
        let next_idx = idx + offset;
        if next_idx < len {
            out.push(guard.tracks[next_idx].clone());
        } else if guard.repeat_mode == "repeat-all" && len > 0 {
            out.push(guard.tracks[next_idx % len].clone());
        } else {
            break;
        }
    }
    out
}

fn is_generation_current(inner: &Arc<Mutex<BackgroundQueueInner>>, expected_seq: u64) -> bool {
    inner
        .lock()
        .map(|g| g.audio_generation == expected_seq && !g.user_paused)
        .unwrap_or(false)
}

fn store_resolved_source(
    inner: &Arc<Mutex<BackgroundQueueInner>>,
    track_id: &str,
    source: &NativeAudioSource,
) {
    if let Ok(mut guard) = inner.lock() {
        guard.source_cached_at.insert(track_id.to_string(), Instant::now());
        for item in &mut guard.tracks {
            if item.track_id == track_id {
                item.source = Some(source.clone());
            }
        }
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn clear_resolved_source(inner: &Arc<Mutex<BackgroundQueueInner>>, track_id: &str) {
    if let Ok(mut guard) = inner.lock() {
        guard.source_cached_at.remove(track_id);
        for item in &mut guard.tracks {
            if item.track_id == track_id {
                item.source = None;
            }
        }
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn is_source_fresh(inner: &Arc<Mutex<BackgroundQueueInner>>, track_id: &str) -> bool {
    inner
        .lock()
        .ok()
        .and_then(|guard| {
            guard
                .source_cached_at
                .get(track_id)
                .map(|ts| Instant::now().duration_since(*ts) < SOURCE_CACHE_TTL)
        })
        .unwrap_or(false)
}

static NEXT_JS_STREAM_RESOLVE_ID: AtomicU64 = AtomicU64::new(1);
static PENDING_JS_STREAM_RESOLVES: OnceLock<
    Mutex<HashMap<String, tokio::sync::oneshot::Sender<Option<NativeAudioSource>>>>,
> = OnceLock::new();

pub(crate) fn complete_js_stream_resolve(
    request_id: &str,
    source: Option<NativeAudioSource>,
) {
    let sender = PENDING_JS_STREAM_RESOLVES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .ok()
        .and_then(|mut guard| guard.remove(request_id));
    if let Some(tx) = sender {
        let _ = tx.send(source);
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeResolveStreamPayload {
    request_id: String,
    track_id: String,
}

async fn request_js_stream_source(
    app: &AppHandle,
    track_id: &str,
) -> Option<NativeAudioSource> {
    let seq = NEXT_JS_STREAM_RESOLVE_ID.fetch_add(1, Ordering::Relaxed);
    let request_id = format!("{seq}:{track_id}");
    let (tx, mut rx) = tokio::sync::oneshot::channel();
    {
        let map = PENDING_JS_STREAM_RESOLVES.get_or_init(|| Mutex::new(HashMap::new()));
        let Ok(mut guard) = map.lock() else {
            return None;
        };
        guard.insert(request_id.clone(), tx);
    }

    if app
        .emit(
            "native-resolve-stream",
            NativeResolveStreamPayload {
                request_id: request_id.clone(),
                track_id: track_id.to_string(),
            },
        )
        .is_err()
    {
        if let Some(map) = PENDING_JS_STREAM_RESOLVES.get() {
            if let Ok(mut guard) = map.lock() {
                guard.remove(&request_id);
            }
        }
        return None;
    }

    #[cfg(target_os = "android")]
    audio::notify_android_media_command("pumpWebView");

    // Re-pump throttled Android WebViews every 2s while waiting up to 15s for
    // mintPoToken + getStreamData to complete in JS.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        let step = (deadline - now).min(Duration::from_secs(2));
        match tokio::time::timeout(step, &mut rx).await {
            Ok(Ok(source)) => return source,
            Ok(Err(_)) => break,
            Err(_) => {
                if tokio::time::Instant::now() >= deadline {
                    break;
                }
                #[cfg(target_os = "android")]
                audio::notify_android_media_command("pumpWebView");
            }
        }
    }

    if let Some(map) = PENDING_JS_STREAM_RESOLVES.get() {
        if let Ok(mut guard) = map.lock() {
            guard.remove(&request_id);
        }
    }
    None
}

/// Resolves and decodes `track` onto either the active (`standby = false`) or standby
/// (`standby = true`) Rust deck, cascading from offline disk -> pre-resolved URL -> InnerTube.
async fn resolve_and_load_native_track(
    app: &AppHandle,
    native_audio: &audio::NativeAudio,
    inner: &Arc<Mutex<BackgroundQueueInner>>,
    track: &BackgroundQueueTrack,
    expected_seq: u64,
    standby: bool,
) -> Option<f64> {
    if offline_entry_path(app, &track.track_id)
        .map(|p| p.is_file())
        .unwrap_or(false)
    {
        let offline_source = NativeAudioSource::Offline {
            track_id: track.track_id.clone(),
            mime_type: "audio/mp4".to_string(),
        };
        if let Ok(dur) = native_audio_load_internal(
            app,
            native_audio,
            track.track_id.clone(),
            offline_source,
            Some(track.duration_sec),
            Some(standby),
        )
        .await
        {
            return Some(dur);
        }
    }

    if !is_generation_current(inner, expected_seq) {
        return None;
    }

    if let Some(source) = track.source.clone() {
        let is_stream = is_expiring_stream_source(&source);
        if !is_stream || is_source_fresh(inner, &track.track_id) {
            if let Ok(dur) = native_audio_load_internal(
                app,
                native_audio,
                track.track_id.clone(),
                source,
                Some(track.duration_sec),
                Some(standby),
            )
            .await
            {
                return Some(dur);
            }
        }
        if is_stream {
            clear_resolved_source(inner, &track.track_id);
        }
    }

    if !is_generation_current(inner, expected_seq) || is_local_track_id(&track.track_id) {
        return None;
    }

    if let Some(js_source) = request_js_stream_source(app, &track.track_id).await {
        if !is_generation_current(inner, expected_seq) {
            return None;
        }
        if let Ok(dur) = native_audio_load_internal(
            app,
            native_audio,
            track.track_id.clone(),
            js_source.clone(),
            Some(track.duration_sec),
            Some(standby),
        )
        .await
        {
            store_resolved_source(inner, &track.track_id, &js_source);
            return Some(dur);
        }
    }

    // Standby pre-buffering must never fall back to un-PO-tokenized direct InnerTube
    // candidates, which YouTube cuts off around 30s.
    if standby {
        return None;
    }

    if let Ok(candidates) = resolve_direct_youtube_audio_candidates(&track.track_id).await {
        for (url, mime_type, content_length, loudness_db) in candidates {
            if !is_generation_current(inner, expected_seq) {
                return None;
            }
            let fallback_source = NativeAudioSource::Stream {
                url: url.clone(),
                mime_type,
                cookie: None,
                content_length,
                loudness_db,
            };
            if let Ok(dur) = native_audio_load_verified_fallback(
                app,
                native_audio,
                track.track_id.clone(),
                fallback_source.clone(),
                Some(track.duration_sec),
                Some(standby),
                DIRECT_FALLBACK_VERIFY_MIN_BYTES,
            )
            .await
            {
                store_resolved_source(inner, &track.track_id, &fallback_source);
                return Some(dur);
            }
            crate::cooldown_direct_client_for_url(&url);
        }
    }

    None
}

async fn try_load_and_play_track(
    app: &AppHandle,
    inner: &Arc<Mutex<BackgroundQueueInner>>,
    track: &BackgroundQueueTrack,
    expected_seq: u64,
    seek_sec: f64,
    allow_standby: bool,
) -> bool {
    let Some(native_audio) = app.try_state::<audio::NativeAudio>() else {
        return false;
    };

    // 1. Try instant zero-gap standby deck handover if already decoded in Rust.
    if allow_standby && seek_sec <= 0.5 {
        if let Ok(true) = audio::request(&native_audio, |reply| audio::Command::Transition {
            track_id: track.track_id.clone(),
            fade_ms: 0,
            reply,
        }) {
            let known_dur = inner
                .lock()
                .ok()
                .and_then(|g| g.tracks.iter().find(|t| t.track_id == track.track_id).map(|t| t.duration_sec))
                .unwrap_or(track.duration_sec)
                .max(track.duration_sec)
                .max(0.0);
            if commit_native_advance(app, inner, track, expected_seq, known_dur) {
                return true;
            }
        }
    }

    notify_platform_media(track, false, 0, "loading");

    // 2-4. Cascade offline disk -> pre-resolved source -> direct InnerTube stream into active deck.
    let Some(dur_sec) =
        resolve_and_load_native_track(app, &native_audio, inner, track, expected_seq, false).await
    else {
        return false;
    };

    if !is_generation_current(inner, expected_seq) {
        return false;
    }

    if seek_sec > 0.5 && dur_sec > 4.0 && seek_sec < dur_sec - 3.0 {
        let clamped = seek_sec.min(dur_sec - 1.0);
        match audio::request(&native_audio, |reply| audio::Command::Seek {
            seconds: clamped,
            reply,
        }) {
            Ok(Ok(())) => {}
            Ok(Err(err)) | Err(err) => {
                eprintln!(
                    "[internal][tauri][warn] background_queue seek failed ({err}), continuing from 0:00 track_id={}",
                    track.track_id
                );
            }
        }
    }

    if !matches!(audio::request(&native_audio, audio::Command::Play), Ok(Ok(()))) {
        return false;
    }

    commit_native_advance(app, inner, track, expected_seq, dur_sec)
}

fn is_local_track_id(track_id: &str) -> bool {
    track_id.starts_with("local:") || track_id.contains('/') || track_id.contains('\\')
}

fn commit_native_advance(
    app: &AppHandle,
    inner: &Arc<Mutex<BackgroundQueueInner>>,
    track: &BackgroundQueueTrack,
    expected_seq: u64,
    duration_sec: f64,
) -> bool {
    let Ok(mut guard) = inner.lock() else {
        return false;
    };
    if guard.audio_generation != expected_seq || guard.user_paused {
        return false;
    }
    guard.current_track_id = Some(track.track_id.clone());
    if duration_sec > 0.0 {
        for item in &mut guard.tracks {
            if item.track_id == track.track_id {
                item.duration_sec = duration_sec;
            }
        }
    }
    guard.last_loaded_duration_sec = if duration_sec > 0.0 {
        duration_sec
    } else {
        track.duration_sec
    };
    guard.last_known_playing = true;
    guard.audio_generation = guard.audio_generation.saturating_add(1);
    guard.native_advance_count = guard.native_advance_count.saturating_add(1);
    guard.advance_in_flight = false;
    guard.crossfade_miss_at = None;
    guard.prewarm_retry_after = None;
    guard.js_transition_deadline = None;
    guard.js_transition_started_gen = None;
    if guard.native_advanced_track_ids.last().map(|s| s.as_str()) != Some(&track.track_id) {
        guard.native_advanced_track_ids.push(track.track_id.clone());
        if guard.native_advanced_track_ids.len() > 50 {
            let overflow = guard.native_advanced_track_ids.len() - 50;
            guard.native_advanced_track_ids.drain(0..overflow);
        }
    }

    let mut updated_track = track.clone();
    if guard.last_loaded_duration_sec > 0.0 {
        updated_track.duration_sec = guard.last_loaded_duration_sec;
    }
    notify_platform_media(&updated_track, true, 0, "playing");
    emit_sync_state(app, &guard);
    let next_gen = guard.audio_generation;
    let current_id = track.track_id.clone();
    eprintln!(
        "[internal][tauri][info] background_queue advanced natively track_id={} title={} native_advance_count={}",
        track.track_id, track.title, guard.native_advance_count
    );
    drop(guard);
    #[cfg(target_os = "android")]
    spawn_background_prewarm(app, inner, current_id, next_gen, true);
    #[cfg(not(target_os = "android"))]
    let _ = (current_id, next_gen);
    true
}

#[cfg(target_os = "android")]
pub(crate) fn maybe_ensure_background_prewarm(
    app: AppHandle,
    current_track_id: String,
    pos_sec: f64,
) {
    if is_android_app_in_foreground() || !pos_sec.is_finite() || pos_sec < 2.0 {
        return;
    }
    let Some(manager) = app.try_state::<BackgroundQueueManager>() else {
        return;
    };
    let inner_arc = Arc::clone(&manager.inner);
    let expected_seq = {
        let Ok(guard) = inner_arc.try_lock() else {
            return;
        };
        if guard.user_paused
            || guard.advance_in_flight
            || !guard.last_known_playing
            || guard.current_track_id.as_deref() != Some(current_track_id.as_str())
            || guard.prewarm_in_flight_gen == Some(guard.audio_generation)
            || guard.prewarm_retry_after.is_some_and(|(gen, until)| {
                gen == guard.audio_generation && Instant::now() < until
            })
            || guard.stop_after_track_id.as_deref() == Some(current_track_id.as_str())
            || guard.repeat_mode == "repeat-one"
        {
            return;
        }
        guard.audio_generation
    };
    spawn_background_prewarm(&app, &inner_arc, current_track_id, expected_seq, false);
}

#[cfg(target_os = "android")]
pub(crate) fn maybe_trigger_native_crossfade(
    app: AppHandle,
    current_track_id: String,
    pos_sec: f64,
    duration_sec: f64,
) {
    if is_android_app_in_foreground() || duration_sec <= 0.0 || !pos_sec.is_finite() {
        return;
    }
    let Some(manager) = app.try_state::<BackgroundQueueManager>() else {
        return;
    };
    if manager.crossfade_sec() <= 0.0 {
        return;
    }
    let inner_arc = Arc::clone(&manager.inner);
    let (expected_seq, next_track, fade_ms) = {
        let Ok(mut guard) = inner_arc.try_lock() else {
            return;
        };
        if guard.user_paused
            || guard.advance_in_flight
            || guard.stop_after_track_id.as_deref() == Some(current_track_id.as_str())
            || guard.repeat_mode == "repeat-one"
            || guard.crossfade_sec <= 0.0
        {
            return;
        }
        if guard.current_track_id.as_deref() != Some(current_track_id.as_str()) {
            return;
        }
        if duration_sec <= guard.crossfade_sec + 4.0 {
            return;
        }
        let remaining = duration_sec - pos_sec;
        if remaining <= 0.3 || remaining > guard.crossfade_sec {
            return;
        }
        if let Some((miss_gen, miss_at)) = guard.crossfade_miss_at {
            if miss_gen == guard.audio_generation && miss_at.elapsed() < Duration::from_millis(1000) {
                return;
            }
        }
        let Some(next) = build_next_candidates(&guard, &current_track_id).into_iter().next() else {
            return;
        };
        if next.track_id.is_empty() || next.track_id == current_track_id {
            return;
        }
        let fade_ms = (remaining.min(guard.crossfade_sec) * 1000.0)
            .round()
            .clamp(500.0, 12000.0) as u64;
        guard.advance_in_flight = true;
        (guard.audio_generation, next, fade_ms)
    };

    tauri::async_runtime::spawn(async move {
        let _in_flight_guard = InFlightGuard(Arc::clone(&inner_arc));
        if is_android_app_in_foreground() || !is_generation_current(&inner_arc, expected_seq) {
            return;
        }
        let Some(native_audio) = app.try_state::<audio::NativeAudio>() else {
            return;
        };

        let has_standby = matches!(
            audio::request(&native_audio, |reply| audio::Command::HasStandby {
                track_id: next_track.track_id.clone(),
                reply,
            }),
            Ok(true)
        );
        if !has_standby {
            if let Ok(mut guard) = inner_arc.lock() {
                if guard.audio_generation == expected_seq {
                    guard.crossfade_miss_at = Some((expected_seq, Instant::now()));
                }
            }
            return;
        }

        if !is_generation_current(&inner_arc, expected_seq) || is_android_app_in_foreground() {
            return;
        }

        let transitioned = matches!(
            audio::request(&native_audio, |reply| audio::Command::Transition {
                track_id: next_track.track_id.clone(),
                fade_ms,
                reply,
            }),
            Ok(true)
        );
        if !transitioned {
            return;
        }

        let known_dur = inner_arc
            .lock()
            .ok()
            .and_then(|g| {
                g.tracks
                    .iter()
                    .find(|t| t.track_id == next_track.track_id)
                    .map(|t| t.duration_sec)
            })
            .unwrap_or(next_track.duration_sec)
            .max(next_track.duration_sec)
            .max(0.0);

        eprintln!(
            "[internal][tauri][info] background_queue native crossfade started next_track_id={} fade_ms={}",
            next_track.track_id, fade_ms
        );
        commit_native_advance(&app, &inner_arc, &next_track, expected_seq, known_dur);
    });
}

#[cfg(target_os = "android")]
fn reset_prewarm_in_flight(
    inner: &Arc<Mutex<BackgroundQueueInner>>,
    expected_seq: u64,
    retry_cooldown: Option<Duration>,
) {
    if let Ok(mut guard) = inner.lock() {
        if guard.audio_generation == expected_seq && guard.prewarm_in_flight_gen == Some(expected_seq)
        {
            guard.prewarm_in_flight_gen = None;
            guard.prewarm_retry_after = retry_cooldown.map(|d| (expected_seq, Instant::now() + d));
        }
    }
}

#[cfg(target_os = "android")]
fn spawn_background_prewarm(
    app: &AppHandle,
    inner: &Arc<Mutex<BackgroundQueueInner>>,
    current_track_id: String,
    expected_seq: u64,
    delay_for_active_crossfade: bool,
) {
    if is_android_app_in_foreground() {
        return;
    }
    let crossfade_sec = {
        let Ok(mut guard) = inner.lock() else {
            return;
        };
        if guard.audio_generation != expected_seq
            || guard.user_paused
            || !guard.last_known_playing
            || guard.prewarm_in_flight_gen == Some(expected_seq)
            || (!delay_for_active_crossfade
                && guard
                    .prewarm_retry_after
                    .is_some_and(|(gen, until)| gen == expected_seq && Instant::now() < until))
        {
            return;
        }
        guard.prewarm_in_flight_gen = Some(expected_seq);
        guard.prewarm_retry_after = None;
        guard.crossfade_sec
    };

    let app_clone = app.clone();
    let inner_clone = Arc::clone(inner);
    tauri::async_runtime::spawn(async move {
        // When invoked right after a crossfade transition, wait past the outgoing fade plus 600ms
        // so standby prewarming never displaces the outgoing crossfade deck. Mid-track prewarming
        // only needs a short 450ms settle window.
        let delay_ms = if delay_for_active_crossfade && crossfade_sec > 0.0 {
            ((crossfade_sec * 1000.0) as u64).saturating_add(600).max(450)
        } else {
            450
        };
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        if !is_generation_current(&inner_clone, expected_seq) {
            return;
        }
        if is_android_app_in_foreground() {
            reset_prewarm_in_flight(&inner_clone, expected_seq, None);
            return;
        }

        // Top up radio recommendations early when <= 1 upcoming track remains.
        let need_radio = {
            let Ok(guard) = inner_clone.lock() else {
                reset_prewarm_in_flight(&inner_clone, expected_seq, Some(Duration::from_secs(5)));
                return;
            };
            let remaining_after = guard
                .tracks
                .iter()
                .position(|t| t.track_id == current_track_id)
                .map(|idx| guard.tracks.len().saturating_sub(idx + 1))
                .unwrap_or(0);
            guard.autoplay_enabled
                && guard.repeat_mode != "repeat-one"
                && remaining_after <= 3
                && !is_local_track_id(&current_track_id)
        };

        if need_radio {
            if let Ok(radio_tracks) = crate::resolve_direct_youtube_next_tracks(&current_track_id).await {
                if !radio_tracks.is_empty() {
                    if let Ok(mut guard) = inner_clone.lock() {
                        if guard.audio_generation == expected_seq && !guard.user_paused {
                            let recent_start = guard.tracks.len().saturating_sub(25);
                            for rt in radio_tracks {
                                if rt.track_id != current_track_id
                                    && !guard.tracks[recent_start..].iter().any(|existing| existing.track_id == rt.track_id)
                                {
                                    guard.tracks.push(rt);
                                }
                            }
                        }
                    }
                }
            }
        }

        if !is_generation_current(&inner_clone, expected_seq) {
            return;
        }
        if is_android_app_in_foreground() {
            reset_prewarm_in_flight(&inner_clone, expected_seq, None);
            return;
        }

        let next_candidates = {
            let Ok(guard) = inner_clone.lock() else {
                reset_prewarm_in_flight(&inner_clone, expected_seq, Some(Duration::from_secs(5)));
                return;
            };
            build_next_candidates(&guard, &current_track_id)
        };
        let Some(native_audio) = app_clone.try_state::<audio::NativeAudio>() else {
            reset_prewarm_in_flight(&inner_clone, expected_seq, Some(Duration::from_secs(5)));
            return;
        };

        for cand in next_candidates.into_iter().take(2) {
            if !is_generation_current(&inner_clone, expected_seq) {
                return;
            }
            if is_android_app_in_foreground() {
                reset_prewarm_in_flight(&inner_clone, expected_seq, None);
                return;
            }
            if cand.track_id.is_empty() || cand.track_id == current_track_id {
                continue;
            }
            if matches!(
                audio::request(&native_audio, |reply| audio::Command::HasStandby {
                    track_id: cand.track_id.clone(),
                    reply,
                }),
                Ok(true)
            ) {
                return;
            }
            if let Some(dur) = resolve_and_load_native_track(
                &app_clone,
                &native_audio,
                &inner_clone,
                &cand,
                expected_seq,
                true,
            )
            .await
            {
                if dur > 0.0 {
                    if let Ok(mut guard) = inner_clone.lock() {
                        for item in &mut guard.tracks {
                            if item.track_id == cand.track_id && item.duration_sec <= 0.0 {
                                item.duration_sec = dur;
                            }
                        }
                    }
                }
                return;
            }
        }

        // No candidate was loaded into standby (e.g. transient network/PO-token timeout); clear
        // the in-flight latch with a short cooldown so background playback can retry safely.
        reset_prewarm_in_flight(&inner_clone, expected_seq, Some(Duration::from_secs(5)));
    });
}

fn strip_track_source(track: &BackgroundQueueTrack) -> BackgroundQueueTrack {
    BackgroundQueueTrack {
        track_id: track.track_id.clone(),
        title: track.title.clone(),
        artist: track.artist.clone(),
        artwork_url: track.artwork_url.clone(),
        duration_sec: track.duration_sec,
        source: None,
    }
}

fn build_sync_state(guard: &BackgroundQueueInner, position_sec: f64) -> BackgroundPlaybackSyncState {
    let mut current_track = current_track_meta(guard).map(|t| strip_track_source(&t));
    if let Some(ref mut ct) = current_track {
        if guard.last_loaded_duration_sec > 0.0 && ct.duration_sec <= 0.0 {
            ct.duration_sec = guard.last_loaded_duration_sec;
        }
    }
    let native_advanced_tracks = guard
        .native_advanced_track_ids
        .iter()
        .filter_map(|id| guard.tracks.iter().find(|t| t.track_id == *id))
        .map(strip_track_source)
        .collect();
    let upcoming_tracks = match guard
        .current_track_id
        .as_deref()
        .and_then(|id| guard.tracks.iter().position(|t| t.track_id == id))
    {
        Some(idx) => guard
            .tracks
            .iter()
            .skip(idx + 1)
            .take(25)
            .map(strip_track_source)
            .collect(),
        None => Vec::new(),
    };
    BackgroundPlaybackSyncState {
        current_track_id: guard.current_track_id.clone(),
        current_track,
        is_playing: guard.last_known_playing,
        advance_in_flight: guard.advance_in_flight,
        duration_sec: guard.last_loaded_duration_sec,
        position_sec,
        native_advance_count: guard.native_advance_count,
        audio_generation: guard.audio_generation,
        native_advanced_track_ids: guard.native_advanced_track_ids.clone(),
        native_advanced_tracks,
        upcoming_tracks,
    }
}

fn emit_sync_state(app: &AppHandle, guard: &BackgroundQueueInner) {
    let payload = build_sync_state(guard, 0.0);
    let _ = app.emit("native-audio-sync-state", payload);
}

pub(crate) fn on_native_sleep_timer_fired(app: &AppHandle, pos_sec: f64) {
    if let Some(manager) = app.try_state::<BackgroundQueueManager>() {
        manager.pause_for_sleep_timer(app, pos_sec);
    }
}

#[cfg(target_os = "android")]
pub(crate) fn is_android_app_in_foreground() -> bool {
    unsafe {
        let ctx = ndk_context::android_context();
        let vm_ptr = ctx.vm();
        if vm_ptr.is_null() {
            return false;
        }
        let Ok(vm) = jni::JavaVM::from_raw(vm_ptr as *mut jni::sys::JavaVM) else {
            return false;
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return false;
        };
        let result = env
            .with_local_frame(16, |env| -> jni::errors::Result<bool> {
                if !ctx.context().is_null() {
                    let context_obj = std::mem::ManuallyDrop::new(
                        jni::objects::JObject::from_raw(ctx.context() as jni::sys::jobject),
                    );
                    crate::android_cache_classes(env, &*context_obj);
                }
                let Some(cls_ref) = crate::android_main_activity_class() else {
                    return Ok(false);
                };
                let main_cls =
                    std::mem::ManuallyDrop::new(jni::objects::JClass::from_raw(cls_ref.as_raw()));
                let instance_res = env.get_static_field(
                    &*main_cls,
                    "instance",
                    "Lcom/neno/desktop/MainActivity;",
                );
                let Ok(instance_val) = instance_res else {
                    crate::android_clear_exception(env);
                    return Ok(false);
                };
                let Ok(instance_obj) = instance_val.l() else {
                    return Ok(false);
                };
                if instance_obj.is_null() {
                    return Ok(false);
                }
                let fg = env
                    .call_method(&instance_obj, "isAppInteractiveAndForeground", "()Z", &[])
                    .and_then(|v| v.z())
                    .unwrap_or_else(|_| {
                        crate::android_clear_exception(env);
                        false
                    });
                Ok(fg)
            })
            .unwrap_or_else(|_| {
                crate::android_clear_exception(&mut env);
                false
            });
        crate::android_clear_exception(&mut env);
        result
    }
}

#[cfg(not(target_os = "android"))]
#[allow(dead_code)]
pub(crate) fn is_android_app_in_foreground() -> bool {
    true
}

#[cfg(target_os = "android")]
fn notify_platform_media(
    track: &BackgroundQueueTrack,
    is_playing: bool,
    position_sec: i64,
    playback_state: &str,
) {
    use jni::objects::{JClass, JObject, JValue};

    let duration_sec = track.duration_sec.max(0.0).round() as i64;
    unsafe {
        let ctx = ndk_context::android_context();
        let vm_ptr = ctx.vm();
        if vm_ptr.is_null() {
            return;
        }
        let Ok(vm) = jni::JavaVM::from_raw(vm_ptr as *mut jni::sys::JavaVM) else {
            return;
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return;
        };
        let _ = env.with_local_frame(24, |env| -> jni::errors::Result<()> {
            if !ctx.context().is_null() {
                let context_obj = std::mem::ManuallyDrop::new(JObject::from_raw(
                    ctx.context() as jni::sys::jobject,
                ));
                crate::android_cache_classes(env, &*context_obj);
            }
            let Ok(title_j) = env.new_string(&track.title) else {
                crate::android_clear_exception(env);
                return Ok(());
            };
            let Ok(artist_j) = env.new_string(&track.artist) else {
                crate::android_clear_exception(env);
                return Ok(());
            };
            let Ok(state_j) = env.new_string(playback_state) else {
                crate::android_clear_exception(env);
                return Ok(());
            };
            let artwork_j = match track.artwork_url.as_deref() {
                Some(url) if !url.trim().is_empty() => match env.new_string(url) {
                    Ok(s) => JObject::from(s),
                    Err(_) => {
                        crate::android_clear_exception(env);
                        JObject::null()
                    }
                },
                _ => JObject::null(),
            };
            let title_obj = JObject::from(title_j);
            let artist_obj = JObject::from(artist_j);
            let state_obj = JObject::from(state_j);

            let invoked_via_activity = if let Some(cls_ref) = crate::android_main_activity_class() {
                let main_cls = std::mem::ManuallyDrop::new(JClass::from_raw(cls_ref.as_raw()));
                let inst_res = env.get_static_field(
                    &*main_cls,
                    "instance",
                    "Lcom/neno/desktop/MainActivity;",
                );
                match inst_res.and_then(|v| v.l()) {
                    Ok(instance_obj) if !instance_obj.is_null() => {
                        let ok = env
                            .call_method(
                                &instance_obj,
                                "updateMediaNotificationFromNative",
                                "(Ljava/lang/String;Ljava/lang/String;ZLjava/lang/String;JJLjava/lang/String;)V",
                                &[
                                    JValue::Object(&title_obj),
                                    JValue::Object(&artist_obj),
                                    JValue::Bool(u8::from(is_playing)),
                                    JValue::Object(&artwork_j),
                                    JValue::Long(duration_sec),
                                    JValue::Long(position_sec),
                                    JValue::Object(&state_obj),
                                ],
                            )
                            .is_ok();
                        if !ok {
                            crate::android_clear_exception(env);
                        }
                        ok
                    }
                    Ok(_) => false,
                    Err(_) => {
                        crate::android_clear_exception(env);
                        false
                    }
                }
            } else {
                false
            };

            if !invoked_via_activity {
                let context_ptr = ctx.context();
                if !context_ptr.is_null() {
                    if let Some(svc_ref) = crate::android_media_service_class() {
                        let context_obj = std::mem::ManuallyDrop::new(JObject::from_raw(
                            context_ptr as jni::sys::jobject,
                        ));
                        let service_cls =
                            std::mem::ManuallyDrop::new(JClass::from_raw(svc_ref.as_raw()));
                        let res = env.call_static_method(
                            &*service_cls,
                            "startOrUpdateFromNative",
                            "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;ZLjava/lang/String;JJLjava/lang/String;)V",
                            &[
                                JValue::Object(&*context_obj),
                                JValue::Object(&title_obj),
                                JValue::Object(&artist_obj),
                                JValue::Bool(u8::from(is_playing)),
                                JValue::Object(&artwork_j),
                                JValue::Long(duration_sec),
                                JValue::Long(position_sec),
                                JValue::Object(&state_obj),
                            ],
                        );
                        if res.is_err() {
                            crate::android_clear_exception(env);
                        }
                    }
                }
            }
            Ok(())
        });
        crate::android_clear_exception(&mut env);
    }
}

#[cfg(not(target_os = "android"))]
fn notify_platform_media(
    _track: &BackgroundQueueTrack,
    _is_playing: bool,
    _position_sec: i64,
    _playback_state: &str,
) {
}
