# Backend — Rust Core, Commands & Platform Bridges

The Rust crate lives under `src-tauri/` (`package.name = "neno"`, `lib.name = "neno_lib"` in `Cargo.toml`) and exposes native audio playback, progressive HTTP streaming, persistent encrypted/local storage, cookie management, and OS media integration to the TypeScript frontend.

See [architecture.md](./architecture.md) for overall data flow and [frontend.md](./frontend.md) for how the React app calls these APIs.

---

## 1. Crate Module Breakdown (`src-tauri/src/`)

| Module | Role |
| :--- | :--- |
| `main.rs` | Desktop binary entrypoint forwarding directly into `neno_lib::run()` |
| `lib.rs` | Tauri builder setup, window lifecycle, app settings/cache stores, localhost HTTP range proxy, cookie vault, local file indexer, and IPC command handlers |
| `audio.rs` | Dedicated `rodio` / `symphonia` playback thread managing two live `Deck` sinks, `BufferReader`, seek, equalizer hook, gapless transitions, and equal-power crossfades |
| `background_queue.rs` | Native Rust `BackgroundQueueManager` with `ANDROID_VR` & `youtubei/v1/next` stream resolution for uninterrupted Screen-OFF auto-next playback on mobile |
| `equalizer.rs` | Multi-band parametric DSP source wrapper inserted into the active decode pipeline |
| `opus_source.rs` | Desktop (`#[cfg(not(target_os = "android"))]`) libopus decoder for WebM/Ogg Opus streams |
| `container_sniff.rs` | Inspects magic bytes on offline/local files (`ftyp`, EBML, Ogg, ID3/FLAC/RIFF) before choosing a demuxer |
| `windows_media.rs` | Windows SMTC (`SystemMediaTransportControls`) metadata, artwork, and transport buttons |
| `macos_media.rs` | macOS `MPNowPlayingInfoCenter` and `MPRemoteCommandCenter` bindings (`objc2`) |
| `linux_media.rs` | Linux MPRIS (`souvlaki`) media controls |
| `discord_rpc.rs` | Desktop Discord Rich Presence IPC client |
| `process_memory.rs` | Cross-platform resident memory reporting (`app_memory_report`) |

---

## 2. Audio Pipeline & Progressive Streaming

1. **Instant Header Start:** `native_audio_load` accepts `NativeAudioSource` variants (`Stream`, `Offline`, `File`). For remote streams, `open_native_audio_reader` inspects `clen` (query parameter or `content_length`) and immediately starts `fill_media_buffer` in the background.
2. **Non-Blocking Seekable `BufferReader`:** `audio::BufferReader` implements `Read + Seek + MediaSource` over the partially filled buffer. Symphonia probes headers out of chunk 0 (`128 KiB`) while 1 MiB chunks arrive asynchronously; reads past the downloaded frontier block cleanly up to the read timeout rather than failing prematurely.
3. **Dual-Deck Gapless & Crossfade:** Two sinks (`active` and `standby`) live inside `audio.rs`. `native_audio_load(..., standby = true)` cues the next song silently; `native_audio_transition` either swaps instantaneously (`fade_ms = 0`) or runs an equal-power sine/cosine gain curve between both decks.
4. **Video Range Proxy (`prepare_video_stream`, `fetch_video_range`):** Serves ranged video and dual-audio chunks to the WebView MSE player (`mseVideoPlayer.ts`) with YouTube cookies attached safely in native code.

---

## 3. Tauri IPC Command Surface (`lib.rs`)

### Native Playback & Background Queue
- `native_audio_load`, `native_audio_play`, `native_audio_pause`, `native_audio_stop`, `native_audio_seek`
- `native_audio_set_volume`, `native_audio_set_rate`, `native_audio_set_equalizer`
- `native_audio_transition`, `native_audio_has_standby`, `native_audio_drop_standby`, `native_audio_drop_active`
- `native_audio_sync_queue`, `native_audio_begin_transition`, `native_audio_get_sync_state`, `native_audio_ack_sync_state`
- `native_audio_list_output_devices`, `native_audio_set_output_device`

### Streaming, Offline & Local Library
- `fetch_audio_bytes`, `fetch_audio_source`, `fetch_youtube_music_audio`, `media_server_release`
- `prepare_video_stream`, `fetch_video_range`, `proxy_http_request`
- `offline_audio_save`, `offline_audio_source`, `offline_audio_has`, `offline_audio_remove`, `offline_audio_list`, `offline_audio_stats`, `offline_audio_prune`
- `local_audio_scan`, `local_audio_read`, `local_audio_read_tags`, `local_audio_write_tags`, `local_audio_artwork`, `local_audio_watch` (desktop)

### Accounts, Cookies, Settings & Diagnostics
- `load_youtube_music_cookie`, `sign_in_youtube_music`, `save_youtube_music_cookie_direct`, `refresh_youtube_music_cookie`, `delete_youtube_music_cookie`
- `list_youtube_music_accounts`, `switch_youtube_music_account`, `remove_youtube_music_account`, `update_youtube_music_account_profile`
- `app_setting_get`, `app_setting_set`, `app_setting_remove`, `app_settings_clear`
- `cache_get`, `cache_set`, `cache_stats`, `cache_set_max_bytes`, `cache_clear`
- `frontend_log`, `open_current_log`, `read_text_file`, `write_text_file`, `read_image_file`, `app_memory_report`

---

## 4. Android Native Bridge (`src-tauri/gen/android/`)

- **`MainActivity.kt`:**
  - Registers `AndroidMediaBridge` JS interface (`setInAppVideoMode`, `setVideoFullscreen`, `isAppInForeground`, media state sync).
  - Keeps WebView timers alive during background playback and triggers `window.__neno_prepare_background_video()` on `onPause()` when Video mode is active so video audio hands off cleanly to Rust.
  - Exposes JNI `nativeMediaCommand` to route hardware/notification controls directly to `audio.rs` when the WebView is asleep.
- **`MediaPlaybackService.kt`:**
  - Runs the foreground `MediaSessionCompat` service with notification art (`i.ytimg.com` high-res cascade), playback state, seek actions, and `AudioManager` phone-call focus pause/auto-resume.
