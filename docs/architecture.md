# Architecture Overview

Neon Music is a cross-platform YouTube Music and local-audio client built on **Tauri v2**, a **Rust (2021)** native core, and a **React 19 + TypeScript** frontend.

Companion docs:
- [frontend.md](./frontend.md) — UI entry points, `App.tsx` root state, tabs, views, and settings modules
- [backend.md](./backend.md) — Rust crate layout, Tauri IPC commands, audio thread, streaming buffers, and OS bridges

---

## 1. High-Level System Topology

```text
┌───────────────────────────────────────────────────────────────────────────┐
│                          Frontend (React 19 + TS)                         │
│  src/ui/ (Desktop & Mobile UI, 60fps Synced Lyrics, Video Stage)          │
│  src/player/ (PlayerController, AudioEngine, Queue, videoSessionManager)  │
│  src/datasource/ (DataSource, YouTubeMusicDataSource, translate, types)   │
└───────────────────────────────┬───────────────────┬───────────────────────┘
                                │ Tauri IPC          │ Localhost HTTP Range
                                ▼                   ▼ (Video / HTMLAudio)
┌───────────────────────────────────────────────────────────────────────────┐
│                         Native Core (src-tauri/src)                       │
│  audio.rs (Dual-Deck Rodio/Symphonia Thread + Equalizer + Crossfade)      │
│  background_queue.rs (Screen-OFF Queue & Stream Auto-Resolution)          │
│  lib.rs (MediaBuffer Streaming, Cookies, Offline Store, Cache, Proxy HTTP) │
│  OS Bridges (windows_media, macos_media, linux_media, discord_rpc)        │
└───────────────────────────────┬───────────────────────────────────────────┘
                                │ JNI (Android only)
                                ▼
┌───────────────────────────────────────────────────────────────────────────┐
│              Android Shell (MainActivity.kt / MediaPlaybackService.kt)     │
│  Foreground MediaService · MediaSessionCompat · AudioFocus · Call Resume  │
└───────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Core Subsystems

### Frontend Playback & Tab Architecture (`src/player/`)
- **Multi-Tab Isolation (`TabManager.ts`):** Each open tab maintains its own `PlayerController`, `Queue`, navigation stack, and playback session (`appSession.ts`). Only the active tab claims audio hardware output.
- **Audio Engine Tiering (`AudioEngine.ts` + `rustAudio.ts`):**
  1. **Rust Native Engine (default):** Decodes streams directly in Rust over ranged `MediaBufferHandle` chunks without waiting for the entire file to download. Supports dual-deck (`active` / `standby`) gapless transitions and equal-power crossfade.
  2. **HTML5 `<audio>` / Native Proxy Fallback:** Used when Rust decoding encounters an unsupported container or falls back on desktop/webview.
  3. **YouTube IFrame Fallback:** Emergency embed path when signed googlevideo URLs fail attestation.
- **Video & Lyrics Continuity (`videoSessionManager.ts` + `mseVideoPlayer.ts`):**
  - Renders official music videos via MediaSource Extensions (`fMP4` + `sidx` segment indexing) up to `1080p` paired with its lip-synced `audio/mp4` stream.
  - When backgrounding or minimizing on Android during Video mode, `prepareBackgroundHandoff()` transfers the Video's own audio stream and live playback timestamp into Rust so background playback continues from the exact position.
  - Real-time lyrics (`LyricsView.tsx`, `MobileNowPlayingModal.tsx`, `lyricsTiming.ts`) interpolate Rust's playback clock at 60fps for smooth line/word progress sweeps, `[offset:]` alignment, instrumental breaks, and multi-language chunk translations (`translate.ts`).

### Data Layer & Attestation (`src/datasource/`)
- **`YouTubeMusicDataSource.ts`:** Communicates with YouTube Music InnerTube endpoints through Rust `proxy_http_request` (bypassing browser CORS and preserving authenticated session cookies per account).
- **PO Tokens (`poToken.ts`):** Mints proof-of-origin tokens via `bgutils-js` and caches resolved stream manifests for low-latency playback.

### Native Audio & Background Engine (`src-tauri/src/`)
- **Progressive Streaming (`BufferReader` + `fill_media_buffer`):** Parses `clen` and streams 1 MiB ranged chunks into an in-memory shared buffer. Decoders begin playing as soon as the 128 KiB header arrives while subsequent ranges stream in the background.
- **Screen-OFF Continuation (`background_queue.rs`):** Receives synced queue snapshots from JS (`native_audio_sync_queue`) and resolves upcoming `ANDROID_VR` / `youtubei/v1/next` streams autonomously in Rust whenever Android suspends foreground UI activity.

### Platform Integration
- **Android (`src-tauri/gen/android/app/src/main/java/com/neno/desktop/`):** `MediaPlaybackService.kt` maintains the persistent media notification, lock-screen metadata, artwork resolution, and phone-call audio focus pause/auto-resume. `MainActivity.kt` bridges hardware media keys and prepares background video audio handoff inside `onPause()`.
- **Desktop:** Native OS media controls (`windows_media.rs`, `macos_media.rs`, `linux_media.rs`), Rich Presence (`discord_rpc.rs`), local folder scanning/tag editing, and process memory diagnostics (`process_memory.rs`).

---

## 3. Repository Layout

| Path | Responsibility |
| :--- | :--- |
| `src/ui/` | React views, modals, mobile player components, themes, settings stores |
| `src/player/` | Playback state machines, dual-deck engine, offline storage, session recovery |
| `src/datasource/` | DataSource interface, YouTube Music InnerTube adapter, lyrics & translation |
| `src/internal/` | Durable settings synced to Rust, logging, artwork cache, self-updater |
| `src-tauri/src/` | Rust core, Rodio/Symphonia playback thread, local HTTP proxy, OS bridges |
| `src-tauri/gen/android/` | Android Kotlin shell, Gradle build setup, foreground service |
| `landing/` | Standalone Vite marketing & release-download site |
| `.github/` | CI (`verify`, `rust`), multi-platform release workflows, rulesets, templates |
