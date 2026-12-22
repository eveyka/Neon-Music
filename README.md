<div align="center">
  <br />
  <img width="120" src="assets/app-icon.png" alt="Neon Music Logo" />
  <h1>Neon Music</h1>
  <p>
    <strong>Ultra-fast, ad-free YouTube Music client with native Rust audio, synced karaoke lyrics, real-time DSP effects, and true edge-to-edge mobile polish.</strong><br />
    Built with <b>Tauri v2</b> · <b>Rust</b> · <b>React 19</b> · <b>TypeScript</b> for Android, iOS, Windows, macOS, and Linux.
  </p>

  <p>
    <a href="https://github.com/eveyka/Neon-Music/releases/tag/v1.0.0">
      <img src="https://img.shields.io/badge/Release-v1.0.0-ff0033?style=for-the-badge&logo=github&logoColor=white" alt="Release v1.0.0" />
    </a>
    <a href="https://github.com/eveyka/Neon-Music/releases/latest">
      <img src="https://img.shields.io/badge/Android-ARM64%20%7C%20Universal-3DDC84?style=for-the-badge&logo=android&logoColor=black" alt="Android APK" />
    </a>
    <a href="https://github.com/eveyka/Neon-Music/releases/latest">
      <img src="https://img.shields.io/badge/Platforms-Android%20%7C%20iOS%20%7C%20Desktop-6366f1?style=for-the-badge" alt="Supported Platforms" />
    </a>
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/License-Apache%202.0-0ea5e9?style=for-the-badge" alt="Apache 2.0 License" />
    </a>
    <a href="https://github.com/eveyka/Neon-Music/stargazers">
      <img src="https://img.shields.io/github/stars/eveyka/Neon-Music?style=for-the-badge&color=f59e0b&label=Stars" alt="GitHub Stars" />
    </a>
  </p>

  <p>
    <a href="#-downloads--installation"><strong>⬇️ Download v1.0.0</strong></a>
    &nbsp;•&nbsp;
    <a href="#-interface-showcase"><strong>📸 Screenshots</strong></a>
    &nbsp;•&nbsp;
    <a href="#-key-features"><strong>✨ Features</strong></a>
    &nbsp;•&nbsp;
    <a href="#%EF%B8%8F-architecture--tech-stack"><strong>🛠️ Architecture</strong></a>
    &nbsp;•&nbsp;
    <a href="#-building-from-source"><strong>💻 Build Guide</strong></a>
  </p>
</div>

---

## 🎧 Overview

**Neon Music** delivers a sleek, native, distraction-free YouTube Music experience without browser bloat or commercials. Its audio pipeline runs inside a **native Rust engine (Rodio & Symphonia)** paired with a GPU-accelerated 60fps UI — keeping cold launches instant, memory usage low, scrolling silky smooth, and screen-off background playback rock-solid.

> [!NOTE]
> Neon Music is an independent open-source project and is not affiliated with, authorized, or endorsed by Google or YouTube.

---

## 📥 Downloads & Installation

Download the signed **v1.0.0** release directly below or browse **[GitHub Releases](https://github.com/eveyka/Neon-Music/releases/tag/v1.0.0)** *(always [latest](https://github.com/eveyka/Neon-Music/releases/latest))*:

### 📱 Mobile (Android & iOS)

| Platform | Direct Download | Size | Notes |
| :--- | :--- | :---: | :--- |
| **Android (ARM64)** | [**`Neno-Music-v1.0.0-arm64-v8a.apk`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neno-Music-v1.0.0-arm64-v8a.apk) | `11.84 MB` | ⭐ **Recommended** for modern Android phones |
| **Android (Universal)** | [**`Neno-Music-v1.0.0-universal.apk`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neno-Music-v1.0.0-universal.apk) | `37.11 MB` | All-in-one APK for every Android CPU |
| **Android (ARMv7 32-bit)** | [**`Neno-Music-v1.0.0-armeabi-v7a.apk`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neno-Music-v1.0.0-armeabi-v7a.apk) | `10.45 MB` | Older 32-bit Android hardware |
| **Android (x86_64)** | [**`Neno-Music-v1.0.0-x86_64.apk`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neno-Music-v1.0.0-x86_64.apk) | `11.44 MB` | Emulators, ChromeOS & x86_64 tablets |
| **iOS (Unsigned IPA)** | [**`Neno-Music-v1.0.0-iOS.ipa`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neno-Music-v1.0.0-iOS.ipa) | `7.05 MB` | Sideload with AltStore / Sideloadly / TrollStore |
| **iOS (Xcode Project)** | [**`Neno-Music-v1.0.0-iOS-Xcode.zip`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neno-Music-v1.0.0-iOS-Xcode.zip) | `85.57 MB` | Build & sign directly in Xcode |

### 💻 Desktop (Windows, macOS & Linux)

| Platform | Direct Download | Size | Notes |
| :--- | :--- | :---: | :--- |
| **Windows (Installer)** | [**`Neon.Music_1.0.0_x64-setup.exe`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music_1.0.0_x64-setup.exe) | `6.61 MB` | ⭐ **Recommended** NSIS setup installer |
| **Windows (MSI)** | [**`Neon.Music_1.0.0_x64_en-US.msi`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music_1.0.0_x64_en-US.msi) | `8.79 MB` | Standard Windows MSI package |
| **Windows (Portable)** | [**`neno.exe`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/neno.exe) | `23.16 MB` | Run directly without installing |
| **macOS (Apple Silicon)** | [**`Neon.Music_1.0.0_aarch64.dmg`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music_1.0.0_aarch64.dmg) | `13.11 MB` | M1 / M2 / M3 / M4 Macs ([`.app.tar.gz`](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music_1.0.0_aarch64.app.tar.gz) · `11.14 MB`) |
| **macOS (Intel)** | [**`Neon.Music_1.0.0_x64.dmg`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music_1.0.0_x64.dmg) | `13.60 MB` | Intel x64 Macs ([`.app.tar.gz`](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music_1.0.0_x64.app.tar.gz) · `11.63 MB`) |
| **Linux (AppImage)** | [**`Neon.Music_1.0.0_amd64.AppImage`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music_1.0.0_amd64.AppImage) | `101.30 MB` | Portable universal Linux bundle |
| **Linux (Debian/Ubuntu)** | [**`Neon.Music_1.0.0_amd64.deb`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music_1.0.0_amd64.deb) | `11.09 MB` | Ubuntu, Debian, Linux Mint, Pop!_OS |
| **Linux (Fedora/RHEL)** | [**`Neon.Music-1.0.0-1.x86_64.rpm`**](https://github.com/eveyka/Neon-Music/releases/download/v1.0.0/Neon.Music-1.0.0-1.x86_64.rpm) | `11.08 MB` | Fedora, openSUSE, RHEL-based distros |

> [!TIP]
> **First-time Android install:** Enable **Install unknown apps** for your browser or file manager when prompted. All future `v1.x` APKs are signed with the same release key for seamless in-place updates — no uninstall required.

---

## 📸 Interface Showcase

<div align="center">
  <table>
    <tr>
      <td align="center" width="25%">
        <a href="assets/Screenshoots/01_Home_Dashboard.jpg">
          <img src="assets/Screenshoots/01_Home_Dashboard.jpg" alt="Home Dashboard" width="210" />
        </a>
        <br />
        <sub><b>🏠 Home & Made for You</b></sub>
      </td>
      <td align="center" width="25%">
        <a href="assets/Screenshoots/04_NowPlaying_Player.jpg">
          <img src="assets/Screenshoots/04_NowPlaying_Player.jpg" alt="Adaptive Now Playing" width="210" />
        </a>
        <br />
        <sub><b>🎵 Adaptive Now Playing</b></sub>
      </td>
      <td align="center" width="25%">
        <a href="assets/Screenshoots/11_Video_Mode_Player.jpg">
          <img src="assets/Screenshoots/11_Video_Mode_Player.jpg" alt="Live Video Mode" width="210" />
        </a>
        <br />
        <sub><b>🎬 Live Video Mode</b></sub>
      </td>
      <td align="center" width="25%">
        <a href="assets/Screenshoots/12_Synced_Lyrics_Player.jpg">
          <img src="assets/Screenshoots/12_Synced_Lyrics_Player.jpg" alt="Synced Karaoke Lyrics" width="210" />
        </a>
        <br />
        <sub><b>🎤 Real-Time Synced Lyrics</b></sub>
      </td>
    </tr>
  </table>
</div>

<details>
  <summary><strong>🖼️ Explore More Screens — Speed Dial, Queue, Library, Playlists, Search & Settings</strong></summary>
  <br />
  <div align="center">
    <table>
      <tr>
        <td align="center" width="33%">
          <a href="assets/Screenshoots/02_Home_SpeedDial.jpg">
            <img src="assets/Screenshoots/02_Home_SpeedDial.jpg" alt="Speed Dial" width="220" />
          </a>
          <br />
          <sub><b>⚡ Speed Dial & Quick Picks</b></sub>
        </td>
        <td align="center" width="33%">
          <a href="assets/Screenshoots/05_UpNext_Queue.jpg">
            <img src="assets/Screenshoots/05_UpNext_Queue.jpg" alt="Up Next Queue" width="220" />
          </a>
          <br />
          <sub><b>📑 Interactive Up Next Queue</b></sub>
        </td>
        <td align="center" width="33%">
          <a href="assets/Screenshoots/06_Library_LikedSongs.jpg">
            <img src="assets/Screenshoots/06_Library_LikedSongs.jpg" alt="Liked Songs Library" width="220" />
          </a>
          <br />
          <sub><b>❤️ Library & Liked Songs</b></sub>
        </td>
      </tr>
      <tr>
        <td align="center" width="33%">
          <a href="assets/Screenshoots/07_Playlist_View.jpg">
            <img src="assets/Screenshoots/07_Playlist_View.jpg" alt="Playlist View" width="220" />
          </a>
          <br />
          <sub><b>🎶 High-Contrast Playlist View</b></sub>
        </td>
        <td align="center" width="33%">
          <a href="assets/Screenshoots/08_Search_Discovery.jpg">
            <img src="assets/Screenshoots/08_Search_Discovery.jpg" alt="Search Discovery" width="220" />
          </a>
          <br />
          <sub><b>🔍 Instant Search & Discovery</b></sub>
        </td>
        <td align="center" width="33%">
          <a href="assets/Screenshoots/09_Settings_Audio.jpg">
            <img src="assets/Screenshoots/09_Settings_Audio.jpg" alt="Audio Settings" width="220" />
          </a>
          <br />
          <sub><b>⚙️ Audio, EQ & Effects</b></sub>
        </td>
      </tr>
    </table>
  </div>
</details>

---

## ✨ Key Features

<table>
  <tr>
    <td valign="top" width="50%">
      <h3>📱 True Edge-to-Edge Mobile Experience</h3>
      <ul>
        <li><b>Full-Bleed Android UI:</b> Transparent status & navigation bars with display-cutout support and zero black side/bottom borders.</li>
        <li><b>Floating Island Navigation:</b> Smooth expanding pill bottom bar with haptic feedback and auto-hiding scroll header.</li>
        <li><b>Polished Light & Dark Themes:</b> Semantic theme tokens across every screen plus automatic Android status/nav bar icon contrast sync.</li>
        <li><b>Fluid Swipe Gestures:</b> Finger-tracking swipes on MiniPlayer, Now Playing artwork, SeekBar timestamp pill, and swipe-to-queue / swipe-to-like song rows.</li>
      </ul>
    </td>
    <td valign="top" width="50%">
      <h3>🎚️ Native Rust Audio & DSP Effects</h3>
      <ul>
        <li><b>10-Band EQ & Live Reverb:</b> Real-time zero-allocation Rust stereo reverb (Freeverb-style) with throttled 60fps sliders.</li>
        <li><b>One-Tap Sound Presets:</b> Switch instantly between <i>Normal</i>, <i>Slowed + Reverb</i>, <i>Lofi / Chill</i>, and <i>Nightcore</i>.</li>
        <li><b>Loudness Normalization:</b> Automatic per-track <code>loudnessDb</code> leveling keeps volume consistent across every song.</li>
        <li><b>Native Sleep Timer & Crossfade:</b> Smooth 10-second fade-out sleep timer and equal-power crossfades that work even with the screen off.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td valign="top" width="50%">
      <h3>🎤 Live Lyrics, Quote Cards & Video</h3>
      <ul>
        <li><b>60fps Synced Karaoke Lyrics:</b> Multi-source lyrics with live 20+ language translation, font scaling (<code>A- / A+</code>), and sync offset nudging.</li>
        <li><b>Shareable Lyrics Quote Cards:</b> Pick 1–5 lyric lines on both mobile and desktop to export themed <code>4:5</code> or <code>9:16</code> PNG quote cards.</li>
        <li><b>Song ↔ Video Continuity:</b> Toggle seamlessly between audio and music video (360p–1080p) with exact timestamp background handoff.</li>
      </ul>
    </td>
    <td valign="top" width="50%">
      <h3>🔍 Instant Search, Recap & Widget</h3>
      <ul>
        <li><b>Upgraded Search Engine:</b> Official <b>Top Result</b> hero card, relevance ranking, <i>Videos</i> tab, edit-in-place query bar, recent search chips, and <i>Did you mean?</i> prompts.</li>
        <li><b>Neon Recap Stats:</b> Personal listening recap with 7d / 30d / All-Time filters, 24-hour activity chart, top artists/tracks, and shareable recap image.</li>
        <li><b>Home Screen Music Widget:</b> Native Android widget synced live with artwork and playback controls, plus offline downloads and smart call auto-resume.</li>
      </ul>
    </td>
  </tr>
</table>

---

## 🛠️ Architecture & Tech Stack

| Layer | Technologies | Role |
| :--- | :--- | :--- |
| **Frontend** | React 19 · TypeScript · Vite 7 · Tailwind CSS 4 | Adaptive desktop/mobile UI, Motion transitions, MSE video stage |
| **Core Shell** | Tauri v2 · Rust 2021 · Tokio | Cross-platform shell, IPC media bridge, ranged streaming buffer |
| **Audio & DSP** | Rodio · Symphonia · AAudio | Native decoding (Opus, AAC, fMP4, FLAC), 10-band EQ, stereo reverb |
| **Android System** | `MediaPlaybackService` · `MusicWidgetProvider` | Screen-off auto-next (`WifiLock` + `WakeLock`), call recovery, widget sync |
| **Catalog & Lyrics** | YouTube Music InnerTube · LRCLIB / YTM Lyrics | Persistent Home feed cache (15m TTL), radio continuation, synced lyrics |

---

## 💻 Building from Source

### Prerequisites
- **[Node.js](https://nodejs.org/)** v20 or newer
- **[Rust](https://rustup.rs/)** stable toolchain
- **Android builds:** Android SDK, NDK `26.1.10909125`, and JDK 17

### Quick Start
```bash
# 1. Clone the repository
git clone https://github.com/eveyka/Neon-Music.git
cd Neon-Music

# 2. Install frontend dependencies
npm ci

# 3. Run TypeScript & automated checks
npm run verify

# 4. Run in development mode
npm run dev          # Vite frontend dev server
npm run tauri dev    # Desktop app window

# 5. Build production artifacts
npm run tauri build            # Desktop installers
npx tauri android build --apk  # Release Android APKs
```

---

## 🤝 Contributing & License

Issues and pull requests are welcome!
Neon Music is licensed under the **Apache License, Version 2.0** — see [LICENSE](LICENSE) for full details.

<div align="center">
  <br />
  <sub><b>Neon Music v1.0.0</b> — Built for fast, smooth, uninterrupted listening everywhere.</sub>
</div>
