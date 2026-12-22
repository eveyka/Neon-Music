// Learn more about Tauri commands at https://tauri.app/develop/calling-rust/
use base64::{engine::general_purpose::STANDARD, Engine as _};
#[cfg(all(not(debug_assertions), not(any(target_os = "android", target_os = "ios"))))]
use portpicker::pick_unused_port;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, TcpListener};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

macro_rules! eprintln {
    ($($arg:tt)*) => {{
        let message = $crate::sanitize_log_message(&format!($($arg)*));
        std::eprintln!("{}", message);
        $crate::append_log_line(format_args!("{}", message));
    }};
}

#[cfg(all(not(debug_assertions), not(any(target_os = "android", target_os = "ios"))))]
use tauri::utils::config::FrontendDist;
#[cfg(all(not(debug_assertions), not(any(target_os = "android", target_os = "ios"))))]
use tauri::utils::config_v1::WindowUrl;


use tauri::{Emitter, Manager};

#[cfg(target_os = "macos")]
use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
// Unconditional: OsRng also backs generate_slot_id, used on every platform for account slot
// ids, not just the macOS-only encryption key it originally served.
use rand::{rngs::OsRng, RngCore};

#[cfg(target_os = "macos")]
mod macos_media;
#[cfg(target_os = "windows")]
mod windows_media;
#[cfg(target_os = "linux")]
mod linux_media;

mod audio;
mod background_queue;
mod process_memory;

static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod discord_rpc;
mod equalizer;
mod container_sniff;
#[cfg(not(target_os = "android"))]
mod opus_source;


// Keep the legacy service name so existing sign-in credentials survive the product rename.
const KEYRING_SERVICE: &str = "com.ytmusicdock.app";

/// Durable settings store. Also the marker the app-data migration checks for.
const APP_SETTINGS_FILE_NAME: &str = "settings-v1.json";

/// Copies the pre-rename app-data directory into the current one, once.
///
/// Runs on every start but does nothing after the first: the presence of a settings file in
/// the new location is the "already migrated" marker. Deliberately a copy rather than a
/// move, so a half-finished run cannot destroy the only copy of the user's settings — the
/// old directory is left untouched for them to delete when they are satisfied.
///
/// Only the roaming data directory is migrated. Caches, logs and the webview profile live in
/// the local data directory and all regenerate on their own; copying them would mean moving
/// hundreds of megabytes to no benefit.
fn migrate_legacy_app_data(app: &tauri::AppHandle) {
    let Ok(new_dir) = app.path().app_data_dir() else {
        return;
    };
    // Marker: anything already written here means this ran before, or the user is new.
    if new_dir.join(APP_SETTINGS_FILE_NAME).exists() {
        return;
    }
    let Some(base) = new_dir.parent() else {
        return;
    };
    let legacy_dir = base.join(LEGACY_BUNDLE_IDENTIFIER);
    if !legacy_dir.is_dir() || legacy_dir == new_dir {
        return;
    }

    if let Err(error) = copy_dir_contents(&legacy_dir, &new_dir) {
        eprintln!("[internal][tauri][warn] legacy app data migration failed: {error}");
        return;
    }
    eprintln!(
        "[internal][tauri][info] migrated app data from {}",
        legacy_dir.display()
    );
}

fn copy_dir_contents(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir_contents(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

/// Bundle identifier used before the rename to Zuno.
///
/// Tauri derives the app-data directory from the identifier, so changing it points the app
/// at an empty folder and strands every stored preference — including user-created local
/// playlists. `migrate_legacy_app_data` copies the old directory across once.
///
/// Sign-in credentials are unaffected: they live in the OS keyring under `KEYRING_SERVICE`,
/// which is deliberately decoupled from the identifier.
const LEGACY_BUNDLE_IDENTIFIER: &str = "com.justanothermusicclient.desktop";
const KEYRING_USER: &str = "youtube-oauth";
const YOUTUBE_COOKIE_KEYRING_USER: &str = "youtube-music-cookie";
/// Slot id for the one account that existed before multi-account support.
///
/// Pinned rather than randomly generated so migrating an existing install keeps using the
/// *exact* original shared webview partition (`YOUTUBE_LOGIN_DATA_DIR` /
/// `YOUTUBE_LOGIN_DATA_STORE_ID`, unsuffixed) instead of a fresh, empty one — see
/// `login_partition_directory_name`. A fresh partition has no warm Google browser session in
/// it, which would have made silent refresh less reliable for every existing user on the very
/// next launch after this shipped.
const LEGACY_ACCOUNT_SLOT_ID: &str = "legacy-primary-account";
#[cfg(target_os = "macos")]
const YOUTUBE_COOKIE_ENCRYPTION_KEY_USER: &str = "youtube-music-cookie-encryption-key-v1";
#[cfg(target_os = "macos")]
const YOUTUBE_COOKIE_ENCRYPTED_FILE: &str = "youtube-music-session-v1.bin";
const YOUTUBE_COOKIE_FILE: &str = "youtube-music-session-v1.json";
const YOUTUBE_LOGIN_WINDOW: &str = "youtube-music-login";
const YOUTUBE_LOGIN_URL: &str = "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fmusic.youtube.com%2F";
/// Storage partition for the sign-in webview, so clearing it cannot touch the app's own.
///
/// `clear_all_browsing_data` is a *profile*-wide operation on every platform — WebView2 calls
/// `ClearBrowsingDataAll` on the profile, WKWebView empties the shared default data store — and
/// every webview in the process shares one profile by default. The login window used to clear
/// that shared profile twice per sign-in cycle, which wiped the main window's localStorage:
/// the downloads manifest, local playlists, play history, tabs, shortcuts, the lot. Worse, a
/// lost manifest made the next launch delete every downloaded file as an orphan.
const YOUTUBE_LOGIN_DATA_DIR: &str = "youtube-login-webview";
/// The same partition across launches, so the login window is not a fresh profile every time.
#[cfg(target_os = "macos")]
const YOUTUBE_LOGIN_DATA_STORE_ID: [u8; 16] = [
    0x7a, 0x75, 0x6e, 0x6f, 0x6c, 0x6f, 0x67, 0x69, 0x6e, 0x77, 0x65, 0x62, 0x76, 0x69, 0x65, 0x77,
];
const YOUTUBE_PLAYER_API_URL: &str = "https://www.youtube.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8&prettyPrint=false";
const YOUTUBE_MUSIC_PLAYER_API_URL: &str = "https://music.youtube.com/youtubei/v1/player?key=AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8&prettyPrint=false";
#[cfg(target_os = "macos")]
const MACOS_LOGIN_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
const YOUTUBE_COOKIE_CHUNK_SIZE: usize = 900;
/// Bytes: `YOUTUBE_COOKIE_CHUNK_SIZE * YOUTUBE_COOKIE_MAX_CHUNKS` ~= 57.6 KB.
///
/// One account's cookie header used to be the whole stored blob; it is now one entry in a JSON
/// array of them, so the ceiling went up from a single session (~14.4 KB of headroom) to
/// comfortably cover several. Nobody is juggling dozens of Google accounts in a desktop music
/// app — this is generous, not unlimited.
const YOUTUBE_COOKIE_MAX_CHUNKS: usize = 64;
/// How often a rotation of `YOUTUBE_SLOW_PERSIST_COOKIES` is written back to secure storage.
///
/// Not on every response: Google rotates SIDCC on almost all of them, and the Windows
/// credential store takes sixteen writes per save. Every *other* rotation is written at once —
/// see `YOUTUBE_SLOW_PERSIST_COOKIES` for why that distinction is the whole game.
const YOUTUBE_COOKIE_PERSIST_INTERVAL: Duration = Duration::from_secs(300);
/// Cookies whose rotation may be persisted late, because nothing authenticates with them.
///
/// Everything else — `__Secure-*PSIDTS` above all — is written the moment it changes. Google
/// retires the superseded value, so quitting inside the throttle window left a dead credential
/// on disk and the next launch presented it: the session looked lost overnight when it was only
/// lost between the last rotation and the last write.
const YOUTUBE_SLOW_PERSIST_COOKIES: [&str; 3] = ["SIDCC", "__Secure-1PSIDCC", "__Secure-3PSIDCC"];
/// Seconds a silent renewal may spend before giving up and asking the user.
///
/// Generous enough for a cold WebView2 start plus the Google redirect chain, because the cost of
/// being a second too impatient is a sign-in prompt the user did not need.
const YOUTUBE_SILENT_REFRESH_POLLS: u32 = 25;
const DEFAULT_CACHE_MAX_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const CURRENT_LOG_FILE_NAME: &str = "current.log";

static APP_LOG_FILE: OnceLock<Mutex<Option<File>>> = OnceLock::new();

struct CacheLock(Mutex<()>);
struct AppSettingsLock(Mutex<()>);
/// Serializes every read-modify-write of the YouTube account store — sign-in, silent refresh,
/// switch, remove, and the ambient cookie-rotation persist inside `proxy_http_request` all go
/// through it. Without this, two of those racing (e.g. a rotation persisting at the same moment
/// a different window removes an account) could interleave: both read the same base, and
/// whichever writes last silently undoes the other's change — an account switch reverting, or a
/// removed account coming back.
struct AccountStoreLock(Mutex<()>);

/// The live YouTube cookie, kept current from every response that rotates it.
///
/// The signed-in session used to be a snapshot taken once at sign-in and replayed forever,
/// with every `Set-Cookie` thrown away. Google rotates `SIDCC` and `__Secure-*PSIDTS`
/// continuously and stops trusting a session that keeps presenting stale ones, so the app
/// quietly lost its authentication overnight while still looking signed in. This is the one
/// authoritative copy: `proxy_http_request` stamps outgoing requests from it and folds every
/// `Set-Cookie` back into it.
#[derive(Default)]
struct CookieJarState {
    cookie: Option<String>,
    persisted_at: Option<Instant>,
}

struct YoutubeCookieJar(Mutex<CookieJarState>);

fn parse_cookie_header(header: &str) -> Vec<(String, String)> {
    header
        .split(';')
        .filter_map(|part| part.trim().split_once('='))
        .map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
        .collect()
}

fn serialize_cookie_pairs(pairs: &[(String, String)]) -> String {
    pairs
        .iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("; ")
}

/// The leading `name=value` of a `Set-Cookie` value.
///
/// The attributes after it describe where a browser should send the cookie, and this jar has
/// exactly one destination.
fn split_set_cookie(set_cookie: &str) -> Option<(&str, &str)> {
    let (name, value) = set_cookie.split(';').next()?.split_once('=')?;
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    Some((name, value.trim()))
}

/// Folds one `Set-Cookie` value into the jar, reporting whether anything changed.
fn apply_set_cookie(pairs: &mut Vec<(String, String)>, set_cookie: &str) -> bool {
    let Some((name, value)) = split_set_cookie(set_cookie) else {
        return false;
    };
    let name = name.to_string();
    let value = value.to_string();

    // Google clears a cookie by echoing it back empty or as a tombstone rather than by
    // omitting it. Keeping those would keep presenting a value the server has retired.
    if value.is_empty() || value == "EXPIRED" || value == "deleted" {
        let before = pairs.len();
        pairs.retain(|(existing, _)| existing != &name);
        return pairs.len() != before;
    }

    match pairs.iter_mut().find(|(existing, _)| existing == &name) {
        Some(entry) if entry.1 == value => false,
        Some(entry) => {
            entry.1 = value;
            true
        }
        None => {
            pairs.push((name, value));
            true
        }
    }
}

/// Joins an error with its full `.source()` chain, so a wrapper like reqwest's "error sending
/// request for url" comes with the DNS/TLS/connection failure underneath it instead of hiding it.
fn error_cause_chain(error: &dyn std::error::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut source = error.source();
    while let Some(cause) = source {
        parts.push(cause.to_string());
        source = cause.source();
    }
    parts.join(" -> caused by: ")
}

fn is_youtube_cookie_host(url: &url::Url) -> bool {
    url.host_str()
        .is_some_and(|host| host == "youtube.com" || host.ends_with(".youtube.com"))
}

/// Whether this rotation may wait for `YOUTUBE_COOKIE_PERSIST_INTERVAL` before being stored.
fn is_slow_persist_cookie(set_cookie: &str) -> bool {
    split_set_cookie(set_cookie)
        .is_some_and(|(name, _)| YOUTUBE_SLOW_PERSIST_COOKIES.contains(&name))
}

/// Which Google account a cookie header belongs to, as far as the app needs to care.
///
/// Used for one question: did signing in again land on the same account? A re-mint of a lapsed
/// session keeps this value, so answering "same" is what lets a renewal keep the cached library
/// and the chosen channel instead of resyncing from scratch. It is a fingerprint, never logged
/// and never handed to the frontend — only the boolean answer is.
fn cookie_account_identity(cookie: &str) -> Option<String> {
    let pairs = parse_cookie_header(cookie);
    ["SAPISID", "__Secure-3PAPISID", "__Secure-1PAPISID"]
        .iter()
        .find_map(|name| {
            pairs
                .iter()
                .find(|(existing, value)| existing == name && !value.is_empty())
                .map(|(_, value)| value.clone())
        })
}

fn generate_slot_id() -> String {
    let mut bytes = [0_u8; 16];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn unix_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// One signed-in Google account's durable session.
///
/// `identity` is the same fingerprint `cookie_account_identity` documents: never serialized to
/// the frontend (see the `YoutubeAccountSummary` DTO, which omits it entirely), kept only so a
/// re-authentication of an already-stored account can be recognized as a refresh rather than a
/// new slot.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct StoredYoutubeAccount {
    slot_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    identity: Option<String>,
    cookie: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar_url: Option<String>,
    added_at_ms: u64,
}

/// Every Google account with a stored session, and which one is active.
///
/// This is the one blob persisted through the existing `save_youtube_music_cookie` /
/// `read_stored_youtube_music_cookie` transport — macOS's AES-GCM-encrypted file (orphan
/// recovery included) or the chunked OS-keyring entries elsewhere — unchanged underneath. Only
/// what gets encrypted changed, from a bare cookie header to this struct's JSON.
#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
struct YoutubeAccountStore {
    #[serde(skip_serializing_if = "Option::is_none")]
    active_slot_id: Option<String>,
    accounts: Vec<StoredYoutubeAccount>,
}

impl YoutubeAccountStore {
    /// A bare cookie header from before multi-account support, as the one stored account.
    fn from_legacy_cookie(cookie: &str, slot_id: String) -> Self {
        YoutubeAccountStore {
            active_slot_id: Some(slot_id.clone()),
            accounts: vec![StoredYoutubeAccount {
                slot_id,
                identity: cookie_account_identity(cookie),
                cookie: cookie.to_string(),
                display_name: None,
                avatar_url: None,
                added_at_ms: unix_millis(),
            }],
        }
    }

    /// The active account, self-healing to the first stored one if the recorded active slot id
    /// does not (or no longer) match anything — corrupt state should degrade to "signed in as
    /// *someone*" rather than "signed out" when there is clearly at least one stored session.
    fn active(&self) -> Option<&StoredYoutubeAccount> {
        self.active_slot_id
            .as_deref()
            .and_then(|id| self.find(id))
            .or_else(|| self.accounts.first())
    }

    fn find(&self, slot_id: &str) -> Option<&StoredYoutubeAccount> {
        self.accounts.iter().find(|account| account.slot_id == slot_id)
    }

    fn find_by_identity(&self, identity: &str) -> Option<&StoredYoutubeAccount> {
        self.accounts.iter().find(|account| account.identity.as_deref() == Some(identity))
    }

    /// Interactive sign-in landed on `cookie`. Refreshes the matching stored account in place
    /// when this identity is already known — so re-authenticating an account you already have
    /// never creates a duplicate slot — otherwise stores it fresh under `candidate_slot_id`.
    /// Either way the result is active afterward.
    ///
    /// Returns the slot id that ended up holding this cookie (the caller's candidate, or the
    /// existing one it matched) and whether that differs from whatever was active before —
    /// the signal for whether this is a new account instead of a lapsed-session renewal.
    fn upsert_signed_in_account(&mut self, cookie: &str, candidate_slot_id: String) -> (String, bool) {
        let previously_active = self.active_slot_id.clone();
        let identity = cookie_account_identity(cookie);
        let matched_slot_id = identity
            .as_deref()
            .and_then(|identity| self.find_by_identity(identity))
            .map(|account| account.slot_id.clone());

        let slot_id = match matched_slot_id {
            Some(existing_slot_id) => {
                if let Some(account) =
                    self.accounts.iter_mut().find(|account| account.slot_id == existing_slot_id)
                {
                    account.cookie = cookie.to_string();
                }
                existing_slot_id
            }
            None => {
                self.accounts.push(StoredYoutubeAccount {
                    slot_id: candidate_slot_id.clone(),
                    identity,
                    cookie: cookie.to_string(),
                    display_name: None,
                    avatar_url: None,
                    added_at_ms: unix_millis(),
                });
                candidate_slot_id
            }
        };
        self.active_slot_id = Some(slot_id.clone());
        let account_changed = previously_active.as_deref() != Some(slot_id.as_str());
        (slot_id, account_changed)
    }

    /// Removes one stored account. When it was the active one, another stored account (if any)
    /// becomes active in its place — the whole point being that losing one account should not
    /// force the others out too. Returns the newly active cookie, if any, and whether a slot
    /// actually existed to remove.
    fn remove(&mut self, slot_id: &str) -> (Option<String>, bool) {
        let existed = self.accounts.iter().any(|account| account.slot_id == slot_id);
        self.accounts.retain(|account| account.slot_id != slot_id);
        if self.active_slot_id.as_deref() == Some(slot_id) {
            self.active_slot_id = self.accounts.first().map(|account| account.slot_id.clone());
        }
        (self.active().map(|account| account.cookie.clone()), existed)
    }

    /// Makes a stored account active, e.g. for a switch that does not need the browser at all.
    /// `None` means it is not (or no longer) stored — removed from another window, perhaps.
    fn switch_active(&mut self, slot_id: &str) -> Option<String> {
        let cookie = self.find(slot_id)?.cookie.clone();
        self.active_slot_id = Some(slot_id.to_string());
        Some(cookie)
    }
}

/// Merges rotated cookies into the jar, returning the new header when it changed.
fn refresh_youtube_cookie_jar(
    app: &tauri::AppHandle,
    jar: &YoutubeCookieJar,
    account_lock: &AccountStoreLock,
    set_cookies: &[String],
) -> Option<String> {
    let (merged, should_persist) = {
        let mut state = jar.0.lock().ok()?;
        // No stored session means an anonymous request; it has no jar to update.
        let mut pairs = parse_cookie_header(state.cookie.as_deref()?);
        // Every cookie is applied; `any` would stop at the first change and drop the rest.
        let mut changed = false;
        let mut credential_changed = false;
        for set_cookie in set_cookies {
            if apply_set_cookie(&mut pairs, set_cookie) {
                changed = true;
                credential_changed |= !is_slow_persist_cookie(set_cookie);
            }
        }
        if !changed {
            return None;
        }

        let merged = serialize_cookie_pairs(&pairs);
        state.cookie = Some(merged.clone());
        // A rotated credential is written now; only the noisy ones wait for the interval.
        let should_persist = credential_changed
            || state
                .persisted_at
                .is_none_or(|at| at.elapsed() >= YOUTUBE_COOKIE_PERSIST_INTERVAL);
        if should_persist {
            state.persisted_at = Some(Instant::now());
        }
        (merged, should_persist)
    };

    // Hold `account_lock` across both load and save so concurrent account modifications cannot
    // interleave between reading the active slot and persisting the rotated cookie.
    if should_persist {
        let persist_result = (|| -> Result<Option<usize>, CommandError> {
            let _guard = account_lock.0.lock().map_err(|_| CommandError {
                message: "account store lock unavailable".to_string(),
            })?;
            let mut store = load_account_store(app)?;
            let Some(slot_id) = store.active_slot_id.clone() else {
                return Ok(None);
            };
            let Some(account) = store.accounts.iter_mut().find(|account| account.slot_id == slot_id) else {
                return Ok(None);
            };
            account.cookie = merged.clone();
            if account.identity.is_none() {
                account.identity = cookie_account_identity(&merged);
            }
            save_account_store(app, &store)?;
            Ok(Some(merged.len()))
        })();
        match persist_result {
            Ok(Some(bytes)) => eprintln!(
                "[internal][tauri][info] youtube cookie rotated and persisted bytes={}",
                bytes
            ),
            Ok(None) => {}
            Err(error) => eprintln!(
                "[internal][tauri][warn] youtube cookie persist failed: {}",
                error.message
            ),
        }
    }
    Some(merged)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheSettings {
    max_bytes: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheEntry {
    key: String,
    value: String,
    updated_at_ms: u64,
    last_accessed_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CacheStats {
    max_bytes: u64,
    used_bytes: u64,
    entry_count: usize,
}

#[derive(Serialize)]
struct CacheWriteResult {
    changed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalAudioFile {
    path: String,
    title: String,
    artist: Option<String>,
    album: Option<String>,
    duration_sec: Option<u64>,
    /// Whether the file carries embedded cover art, so the UI knows to ask for it.
    has_artwork: bool,
}

/// Embedded cover art. Base64 because a `Vec<u8>` crosses Tauri's IPC as a JSON number array.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalArtwork {
    mime_type: String,
    data_base64: String,
}

pub(crate) fn cache_error(message: impl Into<String>) -> CommandError {
    CommandError {
        message: message.into(),
    }
}

fn signed_googlevideo_local_address(url: &url::Url) -> Option<IpAddr> {
    if !url
        .host_str()
        .is_some_and(|host| host.ends_with(".googlevideo.com"))
    {
        return None;
    }

    let signed_ip = url.query_pairs().find_map(|(key, value)| {
        (key == "ip")
            .then(|| value.parse::<IpAddr>().ok())
            .flatten()
    })?;

    Some(match signed_ip {
        IpAddr::V4(_) => IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        IpAddr::V6(_) => IpAddr::V6(Ipv6Addr::UNSPECIFIED),
    })
}

fn local_audio_mime_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "mp3" => "audio/mpeg",
        "m4a" | "mp4" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        "webm" => "audio/webm",
        _ => "application/octet-stream",
    }
}

fn is_local_audio_file(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "mp3" | "m4a" | "mp4" | "aac" | "flac" | "wav" | "ogg" | "oga" | "opus" | "webm"
    )
}

fn local_audio_title(path: &Path) -> String {
    path.file_stem()
        .and_then(|name| name.to_str())
        .filter(|name| !name.trim().is_empty())
        .unwrap_or("Untitled")
        .to_string()
}

/**
 * One scanned file, described by its tags.
 *
 * The filename and the parent folder are the fallback, not the answer. The scan used to stop
 * there — every local track came back titled after its file, attributed to nothing, with no
 * duration and no art, because the tag reader existed only behind the tag editor.
 *
 * A tag read per file makes the scan slower than a `read_dir`; that is the cost of the metadata
 * being right, and it is paid once per page load rather than per play.
 */
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn local_audio_entry(path: &Path) -> LocalAudioFile {
    use lofty::file::{AudioFile, TaggedFileExt};
    use lofty::tag::Accessor;

    let mut entry = LocalAudioFile {
        path: path.to_string_lossy().to_string(),
        title: local_audio_title(path),
        artist: None,
        album: path
            .parent()
            .and_then(|parent| parent.file_name())
            .and_then(|name| name.to_str())
            .map(|name| name.to_string()),
        duration_sec: None,
        has_artwork: false,
    };

    // An unreadable or untagged file keeps the filesystem fallback rather than disappearing.
    let Ok(tagged) = lofty::read_from_path(path) else {
        return entry;
    };

    let duration = tagged.properties().duration().as_secs();
    if duration > 0 {
        entry.duration_sec = Some(duration);
    }

    let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) else {
        return entry;
    };

    let text = |value: Option<std::borrow::Cow<'_, str>>| {
        value
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    };

    if let Some(title) = text(tag.title()) {
        entry.title = title;
    }
    entry.artist = text(tag.artist());
    if let Some(album) = text(tag.album()) {
        entry.album = Some(album);
    }
    entry.has_artwork = !tag.pictures().is_empty();

    entry
}

/**
 * Reads an image the user picked, for the tag editor to preview and then embed.
 *
 * The magic-byte check is the point: a file picker filter is a suggestion, and lofty will
 * happily embed whatever bytes it is handed under whatever mime type it is told — which
 * produces a file every other player renders as a broken cover.
 */
#[tauri::command]
fn read_image_file(path: String) -> Result<LocalArtwork, CommandError> {
    use base64::Engine;

    let path = PathBuf::from(path);
    let metadata =
        fs::metadata(&path).map_err(|error| cache_error(format!("image stat failed: {error}")))?;
    if metadata.len() > MAX_ARTWORK_BYTES as u64 {
        return Err(cache_error("that image is too large to embed"));
    }
    let data = fs::read(&path).map_err(|error| cache_error(format!("image read failed: {error}")))?;
    if data.len() > MAX_ARTWORK_BYTES {
        return Err(cache_error("that image is too large to embed"));
    }

    let mime_type = match data.as_slice() {
        [0xff, 0xd8, 0xff, ..] => "image/jpeg",
        [0x89, b'P', b'N', b'G', ..] => "image/png",
        [b'G', b'I', b'F', b'8', ..] => "image/gif",
        [b'B', b'M', ..] => "image/bmp",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
        _ => return Err(cache_error("that file is not a PNG, JPEG, GIF, BMP or WebP image")),
    };

    Ok(LocalArtwork {
        mime_type: mime_type.to_string(),
        data_base64: base64::engine::general_purpose::STANDARD.encode(&data),
    })
}

/// The first embedded picture, for the one file the UI is about to show.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn local_audio_artwork(path: String) -> Result<Option<LocalArtwork>, CommandError> {
    use base64::Engine;
    use lofty::file::TaggedFileExt;

    let path = PathBuf::from(path);
    if !path.is_file() || !is_local_audio_file(&path) {
        return Err(cache_error("local audio file is unavailable."));
    }

    let tagged = lofty::read_from_path(&path)
        .map_err(|error| cache_error(format!("tag read failed: {error}")))?;
    let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) else {
        return Ok(None);
    };
    let Some(picture) = tag.pictures().first() else {
        return Ok(None);
    };

    Ok(Some(LocalArtwork {
        mime_type: picture
            .mime_type()
            .map(|mime| mime.to_string())
            .unwrap_or_else(|| "image/jpeg".to_string()),
        data_base64: base64::engine::general_purpose::STANDARD.encode(picture.data()),
    }))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn scan_local_audio_path(path: &Path, files: &mut Vec<LocalAudioFile>) -> Result<(), CommandError> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(_) => return Ok(()),
    };

    if metadata.is_file() {
        if is_local_audio_file(path) {
            files.push(local_audio_entry(path));
        }
        return Ok(());
    }

    if !metadata.is_dir() {
        return Ok(());
    }

    let entries = fs::read_dir(path).map_err(|error| CommandError {
        message: format!("local audio directory read failed: {error}"),
    })?;

    for entry in entries.flatten() {
        scan_local_audio_path(&entry.path(), files)?;
    }

    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn local_audio_scan(paths: Vec<String>) -> Result<Vec<LocalAudioFile>, CommandError> {
    let mut files = Vec::new();
    for path in paths {
        let trimmed_path = path.trim();
        if trimmed_path.is_empty() {
            continue;
        }
        scan_local_audio_path(Path::new(trimmed_path), &mut files)?;
    }
    files.sort_by(|left, right| left.path.to_lowercase().cmp(&right.path.to_lowercase()));
    files.dedup_by(|left, right| left.path == right.path);
    Ok(files)
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LocalAudioTags {
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    album_artist: Option<String>,
    genre: Option<String>,
    track_number: Option<u32>,
    year: Option<u32>,
    /// Write-only: absent means leave the existing cover alone. See `ArtworkEdit`.
    #[serde(default, skip_serializing)]
    artwork: Option<ArtworkEdit>,
}

/**
 * What to do with the file's cover on save.
 *
 * Three states, not two. A plain `Option<Picture>` could only say "set this" or "remove it",
 * so every save from a dialog the user never touched the artwork in would rewrite or delete a
 * cover they meant to keep.
 */
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
enum ArtworkEdit {
    Keep,
    Remove,
    Replace {
        mime_type: String,
        data_base64: String,
    },
}

/// Cover art is embedded in the file, so an unreasonable one bloats every copy of the song.
const MAX_ARTWORK_BYTES: usize = 12 * 1024 * 1024;

/// Reads real tags from a file.
///
/// The scanner falls back to the filename and parent folder, which is fine for a quick list
/// but wrong often enough that an editor needs the actual values — otherwise "save" would
/// write the guessed name back into the file as if it were the truth.
/// Reads a user-chosen text file. Used for playlist import.
///
/// Size-capped: the picker lets someone choose any file at all, and reading a multi-gigabyte
/// one into a string to discover it is not a playlist would take the app down with it.
#[tauri::command]
fn read_text_file(path: String) -> Result<String, CommandError> {
    const MAX_IMPORT_BYTES: u64 = 16 * 1024 * 1024;

    let path = PathBuf::from(path);
    let metadata = fs::metadata(&path)
        .map_err(|error| cache_error(format!("file read failed: {error}")))?;
    if metadata.len() > MAX_IMPORT_BYTES {
        return Err(cache_error("that file is too large to be a playlist"));
    }

    fs::read_to_string(&path).map_err(|error| cache_error(format!("file read failed: {error}")))
}

/// Writes a user-chosen text file. Used for playlist export.
#[tauri::command]
fn write_text_file(path: String, contents: String) -> Result<(), CommandError> {
    let path = PathBuf::from(path);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| cache_error(format!("directory creation failed: {error}")))?;
    }
    fs::write(&path, contents).map_err(|error| cache_error(format!("file write failed: {error}")))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn local_audio_read_tags(path: String) -> Result<LocalAudioTags, CommandError> {
    use lofty::file::TaggedFileExt;
    use lofty::tag::Accessor;

    let path = PathBuf::from(path);
    if !path.is_file() || !is_local_audio_file(&path) {
        return Err(cache_error("local audio file is unavailable."));
    }

    let tagged = lofty::read_from_path(&path)
        .map_err(|error| cache_error(format!("tag read failed: {error}")))?;
    let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) else {
        return Ok(LocalAudioTags::default());
    };

    Ok(LocalAudioTags {
        title: tag.title().map(|value| value.to_string()),
        artist: tag.artist().map(|value| value.to_string()),
        album: tag.album().map(|value| value.to_string()),
        album_artist: tag
            .get_string(lofty::tag::ItemKey::AlbumArtist)
            .map(|value| value.to_string()),
        genre: tag.genre().map(|value| value.to_string()),
        track_number: tag.track(),
        // Year lives under a plain item key rather than an Accessor method in lofty 0.24.
        year: tag
            .get_string(lofty::tag::ItemKey::Year)
            .and_then(|value| value.trim().get(..4).and_then(|text| text.parse().ok())),
        artwork: None,
    })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn local_audio_write_tags(path: String, tags: LocalAudioTags) -> Result<(), CommandError> {
    use lofty::config::WriteOptions;
    use lofty::file::{AudioFile, TaggedFileExt};
    use lofty::tag::{Accessor, ItemKey, Tag};

    let path = PathBuf::from(path);
    if !path.is_file() || !is_local_audio_file(&path) {
        return Err(cache_error("local audio file is unavailable."));
    }

    let mut tagged = lofty::read_from_path(&path)
        .map_err(|error| cache_error(format!("tag read failed: {error}")))?;

    // A file with no tag at all still needs somewhere to put these, so one is created in the
    // format that file type expects rather than failing the edit.
    let tag_type = tagged.primary_tag_type();
    if tagged.primary_tag().is_none() {
        tagged.insert_tag(Tag::new(tag_type));
    }
    let Some(tag) = tagged.primary_tag_mut() else {
        return Err(cache_error("this file cannot store tags"));
    };

    fn apply(tag: &mut Tag, key: ItemKey, value: Option<&String>) {
        match value.map(|text| text.trim()).filter(|text| !text.is_empty()) {
            // An empty field is an instruction to clear the tag, not to leave it alone.
            Some(text) => {
                let _ = tag.insert_text(key, text.to_string());
            }
            None => {
                let _ = tag.remove_key(key);
            }
        }
    }

    apply(tag, ItemKey::TrackTitle, tags.title.as_ref());
    apply(tag, ItemKey::TrackArtist, tags.artist.as_ref());
    apply(tag, ItemKey::AlbumTitle, tags.album.as_ref());
    apply(tag, ItemKey::AlbumArtist, tags.album_artist.as_ref());
    apply(tag, ItemKey::Genre, tags.genre.as_ref());

    match tags.track_number {
        Some(number) => tag.set_track(number),
        None => tag.remove_track(),
    }
    match tags.year {
        Some(year) => {
            let _ = tag.insert_text(ItemKey::Year, year.to_string());
        }
        None => {
            let _ = tag.remove_key(ItemKey::Year);
        }
    }

    match tags.artwork {
        None | Some(ArtworkEdit::Keep) => {}
        Some(ArtworkEdit::Remove) => {
            // Every picture, not just the front cover: leaving a stray back-cover or artist
            // shot behind is what makes a "removed" cover reappear somewhere else.
            while !tag.pictures().is_empty() {
                let _ = tag.remove_picture(0);
            }
        }
        Some(ArtworkEdit::Replace {
            mime_type,
            data_base64,
        }) => {
            use base64::Engine;
            use lofty::picture::{MimeType, Picture, PictureType};

            let data = base64::engine::general_purpose::STANDARD
                .decode(data_base64.as_bytes())
                .map_err(|error| cache_error(format!("artwork decode failed: {error}")))?;
            if data.is_empty() {
                return Err(cache_error("that image is empty"));
            }
            if data.len() > MAX_ARTWORK_BYTES {
                return Err(cache_error("that image is too large to embed"));
            }

            while !tag.pictures().is_empty() {
                let _ = tag.remove_picture(0);
            }
            tag.push_picture(
                Picture::unchecked(data)
                    .pic_type(PictureType::CoverFront)
                    .mime_type(MimeType::from_str(&mime_type))
                    .build(),
            );
        }
    }

    tagged
        .save_to_path(&path, WriteOptions::default())
        .map_err(|error| cache_error(format!("tag write failed: {error}")))?;

    eprintln!(
        "[internal][tauri][info] local_audio_write_tags path={}",
        path.display()
    );
    Ok(())
}

/// Holds the active folder watcher. Replaced wholesale whenever the watched set changes.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct LocalAudioWatcher(Mutex<Option<notify::RecommendedWatcher>>);

/// Watches folders for changes and tells the frontend to rescan.
///
/// Deliberately coarse: it emits one debounced "something changed" event rather than a diff.
/// The scan is cheap, and a precise change feed would have to model renames, temp files and
/// editors that write-then-replace — all of which produce the same user-visible outcome.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn local_audio_watch(
    app: tauri::AppHandle,
    state: tauri::State<'_, LocalAudioWatcher>,
    paths: Vec<String>,
) -> Result<(), CommandError> {
    use notify::{RecursiveMode, Watcher};

    let mut guard = state
        .0
        .lock()
        .map_err(|_| cache_error("watcher lock unavailable"))?;
    // Dropping the previous watcher unregisters every path it held.
    *guard = None;

    if paths.is_empty() {
        return Ok(());
    }

    let emitter = app.clone();
    let last_emit = Arc::new(Mutex::new(Instant::now() - Duration::from_secs(60)));
    let mut watcher = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
        let Ok(event) = event else { return };
        if !matches!(
            event.kind,
            notify::EventKind::Create(_) | notify::EventKind::Remove(_) | notify::EventKind::Modify(_)
        ) {
            return;
        }

        // A single save can fire several events; one rescan per second is plenty.
        if let Ok(mut last) = last_emit.lock() {
            if last.elapsed() < Duration::from_millis(1000) {
                return;
            }
            *last = Instant::now();
        }
        let _ = emitter.emit("local-audio-changed", ());
    })
    .map_err(|error| cache_error(format!("watcher creation failed: {error}")))?;

    for path in &paths {
        let candidate = Path::new(path.trim());
        if !candidate.exists() {
            continue;
        }
        if let Err(error) = watcher.watch(candidate, RecursiveMode::Recursive) {
            eprintln!(
                "[internal][tauri][warn] local_audio_watch failed path={} error={}",
                path, error
            );
        }
    }

    *guard = Some(watcher);
    eprintln!(
        "[internal][tauri][info] local_audio_watch watching {} paths",
        paths.len()
    );
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn local_audio_unwatch(state: tauri::State<'_, LocalAudioWatcher>) -> Result<(), CommandError> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| cache_error("watcher lock unavailable"))?;
    *guard = None;
    Ok(())
}

#[tauri::command]
fn local_audio_read(path: String) -> Result<AudioPayload, CommandError> {
    let path = PathBuf::from(path);
    if !path.is_file() || !is_local_audio_file(&path) {
        return Err(CommandError {
            message: "local audio file is unavailable.".to_string(),
        });
    }
    let bytes = fs::read(&path).map_err(|error| CommandError {
        message: format!("local audio read failed: {error}"),
    })?;
    Ok(AudioPayload {
        body_base64: STANDARD.encode(bytes),
        mime_type: local_audio_mime_type(&path).to_string(),
    })
}

fn cache_root(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_cache_dir()
        .map(|path| path.join("data-cache-v1"))
        .map_err(|error| cache_error(format!("cache directory unavailable: {error}")))
}

fn cache_entries_dir(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    Ok(cache_root(app)?.join("entries"))
}

fn cache_settings_path(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    Ok(cache_root(app)?.join("settings.json"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn cache_key_hash(key: &str) -> u64 {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in key.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn cache_entry_path(app: &tauri::AppHandle, key: &str) -> Result<PathBuf, CommandError> {
    Ok(cache_entries_dir(app)?.join(format!("{:016x}.json", cache_key_hash(key))))
}

fn write_json_file<T: Serialize>(path: &Path, value: &T) -> Result<(), CommandError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| cache_error(format!("cache directory creation failed: {error}")))?;
    }
    let bytes = serde_json::to_vec(value)
        .map_err(|error| cache_error(format!("cache serialization failed: {error}")))?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("data");
    let unique_suffix = format!("{}.{}.tmp", std::process::id(), now_ms());
    let temp_path = path.with_file_name(format!("{file_name}.{unique_suffix}"));
    if let Err(error) = (|| -> std::io::Result<()> {
        let mut file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&temp_path)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    })() {
        let _ = fs::remove_file(&temp_path);
        return Err(cache_error(format!("cache write failed: {error}")));
    }
    if let Err(error) = fs::rename(&temp_path, path) {
        let _ = fs::remove_file(&temp_path);
        return Err(cache_error(format!("cache finalize failed: {error}")));
    }
    Ok(())
}

fn app_settings_path(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_data_dir()
        .map(|path| path.join(APP_SETTINGS_FILE_NAME))
        .map_err(|error| CommandError {
            message: format!("application settings directory unavailable: {error}"),
        })
}

fn read_app_settings(
    app: &tauri::AppHandle,
) -> Result<HashMap<String, serde_json::Value>, CommandError> {
    let path = app_settings_path(app)?;
    if !path.exists() {
        return Ok(HashMap::new());
    }

    let bytes = fs::read(path).map_err(|error| CommandError {
        message: format!("application settings read failed: {error}"),
    })?;
    if bytes.iter().all(|byte| byte.is_ascii_whitespace()) {
        return Ok(HashMap::new());
    }
    serde_json::from_slice(&bytes).map_err(|error| CommandError {
        message: format!("application settings parse failed: {error}"),
    })
}

#[tauri::command]
async fn app_setting_get(
    app: tauri::AppHandle,
    key: String,
) -> Result<Option<serde_json::Value>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<AppSettingsLock>();
        let _guard = lock.0.lock().map_err(|_| CommandError {
            message: "application settings lock unavailable".to_string(),
        })?;
        Ok(read_app_settings(&app)?.remove(&key))
    })
    .await
    .map_err(|error| CommandError {
        message: format!("app_setting_get task failed: {error}"),
    })?
}

#[tauri::command]
async fn app_setting_set(
    app: tauri::AppHandle,
    key: String,
    value: serde_json::Value,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<AppSettingsLock>();
        let _guard = lock.0.lock().map_err(|_| CommandError {
            message: "application settings lock unavailable".to_string(),
        })?;
        let mut settings = read_app_settings(&app)?;
        if settings.get(&key) == Some(&value) {
            return Ok(());
        }
        settings.insert(key, value);
        write_json_file(&app_settings_path(&app)?, &settings)
    })
    .await
    .map_err(|error| CommandError {
        message: format!("app_setting_set task failed: {error}"),
    })?
}

#[tauri::command]
async fn app_setting_remove(
    app: tauri::AppHandle,
    key: String,
) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<AppSettingsLock>();
        let _guard = lock.0.lock().map_err(|_| CommandError {
            message: "application settings lock unavailable".to_string(),
        })?;
        let mut settings = read_app_settings(&app)?;
        if settings.remove(&key).is_none() {
            return Ok(());
        }
        write_json_file(&app_settings_path(&app)?, &settings)
    })
    .await
    .map_err(|error| CommandError {
        message: format!("app_setting_remove task failed: {error}"),
    })?
}

fn current_log_path(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_log_dir()
        .map(|path| path.join(CURRENT_LOG_FILE_NAME))
        .map_err(|error| CommandError {
            message: format!("log directory unavailable: {error}"),
        })
}

fn initialize_app_log(app: &tauri::AppHandle) -> Result<(), CommandError> {
    let log_path = current_log_path(app)?;
    let log_dir = log_path.parent().ok_or_else(|| CommandError {
        message: "log directory unavailable".to_string(),
    })?;

    fs::create_dir_all(log_dir).map_err(|error| CommandError {
        message: format!("log directory creation failed: {error}"),
    })?;

    if let Ok(entries) = fs::read_dir(log_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path != log_path
                && path
                    .extension()
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("log"))
            {
                let _ = fs::remove_file(path);
            }
        }
    }

    let file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&log_path)
        .map_err(|error| CommandError {
            message: format!("log file creation failed: {error}"),
        })?;

    let log_file = APP_LOG_FILE.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = log_file.lock() {
        *guard = Some(file);
    }

    append_log_line(format_args!(
        "[internal][tauri][info] log initialized path={}",
        log_path.display()
    ));
    Ok(())
}

pub(crate) fn append_log_line(args: fmt::Arguments<'_>) {
    let Some(log_file) = APP_LOG_FILE.get() else {
        return;
    };
    let Ok(mut guard) = log_file.lock() else {
        return;
    };
    let Some(file) = guard.as_mut() else {
        return;
    };
    let _ = writeln!(file, "{args}");
}

pub(crate) fn sanitize_log_message(message: &str) -> String {
    message
        .split_whitespace()
        .map(sanitize_log_token)
        .collect::<Vec<_>>()
        .join(" ")
}

fn sanitize_log_token(token: &str) -> String {
    if let Some((key, value)) = token.split_once('=') {
        let normalized_key = key
            .trim_matches(|character: char| !character.is_ascii_alphanumeric() && character != '_')
            .to_ascii_lowercase();
        if normalized_key.contains("cookie")
            || normalized_key.contains("authorization")
            || normalized_key.contains("credential")
            || normalized_key.contains("token")
            || normalized_key.contains("secret")
            || normalized_key.contains("password")
            || normalized_key.contains("signature")
            || normalized_key.contains("cipher")
            || normalized_key.contains("visitor")
        {
            return format!("{key}=[redacted]");
        }
        if value.starts_with("http://") || value.starts_with("https://") {
            return format!("{key}={}", sanitize_log_url(value));
        }
    }

    if token.starts_with("http://") || token.starts_with("https://") {
        return sanitize_log_url(token);
    }

    token.to_string()
}

/// Query parameters kept verbatim when a URL is logged.
///
/// An allowlist, not a blocklist: googlevideo grows new parameters constantly and a blocklist
/// would silently start writing down the next credential it invents. Everything here is
/// descriptive — expiry, format, size, client identity — and none of it authenticates anything.
const LOGGABLE_URL_PARAMS: &[&str] = &[
    "expire", "id", "itag", "source", "mime", "clen", "dur", "lmt", "c", "cver", "mn", "ms",
    "mv", "mt", "fvip", "keepalive", "ratebypass", "requiressl", "gir", "sq", "rn", "ver",
    "xpc", "spc", "vprv", "svpuc", "txp", "range", "met", "rqh", "aitags", "sabr", "pcm2",
];

/// Renders a URL for the log with its credentials removed but its diagnostics intact.
///
/// The previous behaviour dropped the whole query string, which made a signed media URL
/// unreadable — the parameters that explain a 403 (expiry, itag, client version) were discarded
/// alongside the ones that must never be written down. Withheld values are replaced by their
/// length, which answers the question actually being asked of them ("is it present and
/// plausible, or missing and truncated?") without recording the secret itself.
fn sanitize_log_url(value: &str) -> String {
    let Ok(parsed) = url::Url::parse(value) else {
        return "[redacted-url]".to_string();
    };

    let base = format!(
        "{}://{}{}",
        parsed.scheme(),
        parsed.host_str().unwrap_or("?"),
        parsed.path()
    );

    let query: Vec<String> = parsed
        .query_pairs()
        .map(|(key, value)| {
            if LOGGABLE_URL_PARAMS.contains(&key.as_ref()) {
                format!("{key}={value}")
            } else {
                format!("{key}=[{}ch]", value.len())
            }
        })
        .collect();

    if query.is_empty() {
        base
    } else {
        format!("{base}?{}", query.join("&"))
    }
}

#[tauri::command]
fn open_current_log(app: tauri::AppHandle) -> Result<(), CommandError> {
    let log_path = current_log_path(&app)?;
    if !log_path.exists() {
        initialize_app_log(&app)?;
    }
    tauri_plugin_opener::open_path(&log_path, None::<&str>).map_err(|error| CommandError {
        message: format!("unable to open log file: {error}"),
    })
}

#[tauri::command]
async fn app_settings_clear(app: tauri::AppHandle) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<AppSettingsLock>();
        let _guard = lock.0.lock().map_err(|_| CommandError {
            message: "application settings lock unavailable".to_string(),
        })?;
        let path = app_settings_path(&app)?;
        if path.exists() {
            fs::remove_file(path).map_err(|error| CommandError {
                message: format!("application settings clear failed: {error}"),
            })?;
        }
        Ok(())
    })
    .await
    .map_err(|error| CommandError {
        message: format!("app_settings_clear task failed: {error}"),
    })?
}

fn read_cache_settings(app: &tauri::AppHandle) -> Result<CacheSettings, CommandError> {
    let path = cache_settings_path(app)?;
    if !path.exists() {
        return Ok(CacheSettings {
            max_bytes: DEFAULT_CACHE_MAX_BYTES,
        });
    }
    let bytes = fs::read(path)
        .map_err(|error| cache_error(format!("cache settings read failed: {error}")))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| cache_error(format!("cache settings parse failed: {error}")))
}

fn cache_files(app: &tauri::AppHandle) -> Result<Vec<PathBuf>, CommandError> {
    let directory = cache_entries_dir(app)?;
    if !directory.exists() {
        return Ok(Vec::new());
    }
    let files = fs::read_dir(directory)
        .map_err(|error| cache_error(format!("cache directory read failed: {error}")))?
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .collect::<Vec<_>>();
    Ok(files)
}

fn read_cache_entry(path: &Path) -> Result<CacheEntry, CommandError> {
    let bytes =
        fs::read(path).map_err(|error| cache_error(format!("cache entry read failed: {error}")))?;
    serde_json::from_slice(&bytes)
        .map_err(|error| cache_error(format!("cache entry parse failed: {error}")))
}

fn calculate_cache_stats(app: &tauri::AppHandle) -> Result<CacheStats, CommandError> {
    let files = cache_files(app)?;
    let used_bytes = files
        .iter()
        .filter_map(|path| fs::metadata(path).ok().map(|metadata| metadata.len()))
        .sum();
    Ok(CacheStats {
        max_bytes: read_cache_settings(app)?.max_bytes,
        used_bytes,
        entry_count: files.len(),
    })
}

fn enforce_cache_limit(app: &tauri::AppHandle) -> Result<(), CommandError> {
    let max_bytes = read_cache_settings(app)?.max_bytes;
    let file_meta = cache_files(app)?
        .into_iter()
        .filter_map(|path| {
            let meta = fs::metadata(&path).ok()?;
            Some((path, meta.len(), meta.modified().ok()))
        })
        .collect::<Vec<_>>();
    let mut used_bytes = file_meta.iter().map(|(_, size, _)| *size).sum::<u64>();
    if used_bytes <= max_bytes {
        return Ok(());
    }

    let mut entries = file_meta
        .into_iter()
        .map(|(path, size, modified)| {
            let modified_ms = modified
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            let last_accessed_ms = read_cache_entry(&path)
                .map(|entry| entry.last_accessed_ms)
                .unwrap_or(modified_ms);
            (path, size, last_accessed_ms)
        })
        .collect::<Vec<_>>();
    entries.sort_by_key(|(_, _, last_accessed_ms)| *last_accessed_ms);

    for (path, size, _) in entries {
        if used_bytes <= max_bytes {
            break;
        }
        if fs::remove_file(path).is_ok() {
            used_bytes = used_bytes.saturating_sub(size);
        }
    }
    Ok(())
}

#[tauri::command]
async fn cache_get(
    app: tauri::AppHandle,
    key: String,
) -> Result<Option<String>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<CacheLock>();
        let _guard = lock
            .0
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        let path = cache_entry_path(&app, &key)?;
        if !path.exists() {
            return Ok(None);
        }
        let mut entry = match read_cache_entry(&path) {
            Ok(entry) if entry.key == key => entry,
            Ok(_) => return Ok(None),
            Err(_) => {
                let _ = fs::remove_file(path);
                return Ok(None);
            }
        };
        let now = now_ms();
        let value = entry.value.clone();
        // Only rewrite the cache file when last_accessed_ms is stale (> 5 min)
        // so frequent reads do not rewrite multi-MB JSON files to disk.
        if now.saturating_sub(entry.last_accessed_ms) > 300_000 {
            entry.last_accessed_ms = now;
            write_json_file(&path, &entry)?;
        }
        Ok(Some(value))
    })
    .await
    .map_err(|error| cache_error(format!("cache_get task failed: {error}")))?
}

#[tauri::command]
async fn cache_set(
    app: tauri::AppHandle,
    key: String,
    value: String,
) -> Result<CacheWriteResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<CacheLock>();
        let _guard = lock
            .0
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        let path = cache_entry_path(&app, &key)?;
        let existing = if path.exists() {
            read_cache_entry(&path)
                .ok()
                .filter(|entry| entry.key == key)
        } else {
            None
        };
        let changed = existing.as_ref().map_or(true, |entry| entry.value != value);
        let timestamp = now_ms();
        if !changed {
            if let Some(ref existing_entry) = existing {
                if timestamp.saturating_sub(existing_entry.last_accessed_ms) <= 300_000 {
                    return Ok(CacheWriteResult { changed: false });
                }
            }
        }
        let entry = CacheEntry {
            key,
            value,
            updated_at_ms: if changed {
                timestamp
            } else {
                existing
                    .as_ref()
                    .map(|entry| entry.updated_at_ms)
                    .unwrap_or(timestamp)
            },
            last_accessed_ms: timestamp,
        };
        write_json_file(&path, &entry)?;
        if changed {
            enforce_cache_limit(&app)?;
        }
        Ok(CacheWriteResult { changed })
    })
    .await
    .map_err(|error| cache_error(format!("cache_set task failed: {error}")))?
}

#[tauri::command]
async fn cache_stats(app: tauri::AppHandle) -> Result<CacheStats, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<CacheLock>();
        let _guard = lock
            .0
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        calculate_cache_stats(&app)
    })
    .await
    .map_err(|error| cache_error(format!("cache_stats task failed: {error}")))?
}

#[tauri::command]
async fn cache_set_max_bytes(
    app: tauri::AppHandle,
    max_bytes: u64,
) -> Result<CacheStats, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<CacheLock>();
        let _guard = lock
            .0
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        write_json_file(&cache_settings_path(&app)?, &CacheSettings { max_bytes })?;
        enforce_cache_limit(&app)?;
        calculate_cache_stats(&app)
    })
    .await
    .map_err(|error| cache_error(format!("cache_set_max_bytes task failed: {error}")))?
}

#[tauri::command]
async fn cache_clear(app: tauri::AppHandle) -> Result<CacheStats, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let lock = app.state::<CacheLock>();
        let _guard = lock
            .0
            .lock()
            .map_err(|_| cache_error("cache lock unavailable"))?;
        let entries = cache_entries_dir(&app)?;
        if entries.exists() {
            fs::remove_dir_all(&entries)
                .map_err(|error| cache_error(format!("cache clear failed: {error}")))?;
        }
        fs::create_dir_all(entries)
            .map_err(|error| cache_error(format!("cache directory creation failed: {error}")))?;
        calculate_cache_stats(&app)
    })
    .await
    .map_err(|error| cache_error(format!("cache_clear task failed: {error}")))?
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

/// Key written by the frontend's durable settings layer. Read here rather than pushed from
/// JS so the close handler answers correctly even before the webview has finished booting.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
const MINIMIZE_TO_TRAY_SETTING: &str = "minimize-to-tray";

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn minimize_to_tray_enabled(app: &tauri::AppHandle) -> bool {
    read_app_settings(app)
        .ok()
        .and_then(|settings| settings.get(MINIMIZE_TO_TRAY_SETTING).and_then(|v| v.as_bool()))
        .unwrap_or(false)
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        #[cfg(desktop)]
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Hides to the tray when the user asked for that, otherwise exits.
///
/// Both the titlebar close button and the OS close request come through here so they cannot
/// disagree — a window that vanishes from one and quits from the other is the classic
/// minimize-to-tray bug.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn close_or_hide_main_window(app: &tauri::AppHandle) {
    if minimize_to_tray_enabled(app) {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.hide();
        }
        eprintln!("[internal][tauri][info] main window hidden to tray");
        return;
    }
    app.exit(0);
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn build_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{TrayIconBuilder, TrayIconEvent};

    let show = MenuItem::with_id(app, "tray-show", "Show Neno", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray-quit", "Quit Neno", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;

    TrayIconBuilder::with_id("main-tray")
        .icon(app.default_window_icon().cloned().ok_or_else(|| {
            tauri::Error::AssetNotFound("default window icon".to_string())
        })?)
        .tooltip("Neno")
        .menu(&menu)
        // The menu is for the right-click; a left click should just bring the window back.
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-show" => show_main_window(app),
            // The only path that always exits, whatever the setting says.
            "tray-quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button, button_state, .. } = event {
                if button == tauri::tray::MouseButton::Left
                    && button_state == tauri::tray::MouseButtonState::Up
                {
                    show_main_window(tray.app_handle());
                }
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn quit_app(app: tauri::AppHandle) {
    eprintln!("[internal][tauri][info] quit_app invoked");
    close_or_hide_main_window(&app);
}

#[tauri::command]
fn frontend_log(level: String, context: String, payload: String) {
    eprintln!("[internal][frontend][{}] {} {}", level, context, payload);
}

fn youtube_keyring_entry() -> Result<keyring::Entry, CommandError> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(|error| CommandError {
        message: format!("credential store unavailable: {error}"),
    })
}

fn youtube_cookie_keyring_entry() -> Result<keyring::Entry, CommandError> {
    keyring::Entry::new(KEYRING_SERVICE, YOUTUBE_COOKIE_KEYRING_USER).map_err(|error| {
        CommandError {
            message: format!("credential store unavailable: {error}"),
        }
    })
}

fn youtube_cookie_chunk_entry(index: usize) -> Result<keyring::Entry, CommandError> {
    keyring::Entry::new(
        KEYRING_SERVICE,
        &format!("{YOUTUBE_COOKIE_KEYRING_USER}-{index}"),
    )
    .map_err(|error| CommandError {
        message: format!("credential store unavailable: {error}"),
    })
}

fn save_youtube_music_cookie_entries(cookie: &str) -> Result<(), CommandError> {
    let chunks = cookie
        .as_bytes()
        .chunks(YOUTUBE_COOKIE_CHUNK_SIZE)
        .map(|chunk| std::str::from_utf8(chunk).expect("YouTube cookie header must be UTF-8"))
        .collect::<Vec<_>>();

    if chunks.len() > YOUTUBE_COOKIE_MAX_CHUNKS {
        return Err(CommandError {
            message: "YouTube Music session is too large for secure storage.".to_string(),
        });
    }

    eprintln!(
        "[internal][tauri][info] save_youtube_music_cookie chunks={} bytes={}",
        chunks.len(),
        cookie.len()
    );
    delete_youtube_music_cookie_entries()?;
    for (index, chunk) in chunks.iter().enumerate() {
        youtube_cookie_chunk_entry(index)?
            .set_password(chunk)
            .map_err(|error| CommandError {
                message: format!("YouTube Music session chunk {index} save failed: {error}"),
            })?;
    }
    youtube_cookie_keyring_entry()?
        .set_password(&format!("chunks:{}", chunks.len()))
        .map_err(|error| CommandError {
            message: format!("YouTube Music session manifest save failed: {error}"),
        })?;
    Ok(())
}

#[cfg(target_os = "macos")]
fn youtube_cookie_encryption_key_entry() -> Result<keyring::Entry, CommandError> {
    keyring::Entry::new(KEYRING_SERVICE, YOUTUBE_COOKIE_ENCRYPTION_KEY_USER).map_err(|error| {
        CommandError {
            message: format!("credential store unavailable: {error}"),
        }
    })
}

#[cfg(target_os = "macos")]
fn youtube_cookie_encrypted_file(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_data_dir()
        .map(|path| path.join(YOUTUBE_COOKIE_ENCRYPTED_FILE))
        .map_err(|error| CommandError {
            message: format!("application data directory unavailable: {error}"),
        })
}

#[cfg(target_os = "macos")]
fn load_or_create_cookie_encryption_key() -> Result<[u8; 32], CommandError> {
    let entry = youtube_cookie_encryption_key_entry()?;
    match entry.get_password() {
        Ok(encoded) => {
            let decoded = STANDARD.decode(encoded).map_err(|error| CommandError {
                message: format!("stored session encryption key is invalid: {error}"),
            })?;
            decoded.try_into().map_err(|_| CommandError {
                message: "stored session encryption key has an invalid length.".to_string(),
            })
        }
        Err(keyring::Error::NoEntry) => {
            let mut key = [0_u8; 32];
            OsRng.fill_bytes(&mut key);
            entry
                .set_password(&STANDARD.encode(key))
                .map_err(|error| CommandError {
                    message: format!("session encryption key save failed: {error}"),
                })?;
            Ok(key)
        }
        Err(error) => Err(CommandError {
            message: format!("session encryption key load failed: {error}"),
        }),
    }
}

fn youtube_cookie_file(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_data_dir()
        .map(|path| path.join(YOUTUBE_COOKIE_FILE))
        .map_err(|error| CommandError {
            message: format!("application data directory unavailable: {error}"),
        })
}

#[cfg(target_os = "macos")]
fn save_youtube_music_cookie(app: &tauri::AppHandle, cookie: &str) -> Result<(), CommandError> {
    let key = load_or_create_cookie_encryption_key()?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|error| CommandError {
        message: format!("session encryption setup failed: {error}"),
    })?;
    let mut nonce_bytes = [0_u8; 12];
    OsRng.fill_bytes(&mut nonce_bytes);
    let encrypted = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), cookie.as_bytes())
        .map_err(|error| CommandError {
            message: format!("session encryption failed: {error}"),
        })?;

    let path = youtube_cookie_encrypted_file(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| CommandError {
            message: format!("session directory creation failed: {error}"),
        })?;
    }
    let mut contents = Vec::with_capacity(nonce_bytes.len() + encrypted.len());
    contents.extend_from_slice(&nonce_bytes);
    contents.extend_from_slice(&encrypted);
    fs::write(path, contents).map_err(|error| CommandError {
        message: format!("encrypted session save failed: {error}"),
    })
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn save_youtube_music_cookie(app: &tauri::AppHandle, cookie: &str) -> Result<(), CommandError> {
    let path = youtube_cookie_file(app)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| CommandError {
            message: format!("session directory creation failed: {error}"),
        })?;
    }
    fs::write(path, cookie).map_err(|error| CommandError {
        message: format!("session file save failed: {error}"),
    })
}

#[cfg(not(any(target_os = "macos", target_os = "android", target_os = "ios")))]
fn save_youtube_music_cookie(app: &tauri::AppHandle, cookie: &str) -> Result<(), CommandError> {
    match save_youtube_music_cookie_entries(cookie) {
        Ok(()) => {
            if let Ok(path) = youtube_cookie_file(app) {
                if let Some(parent) = path.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let _ = fs::write(path, cookie);
            }
            Ok(())
        }
        Err(err) => {
            eprintln!("[internal][tauri][warn] keyring save failed, falling back to file: {}", err.message);
            let path = youtube_cookie_file(app)?;
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).map_err(|error| CommandError {
                    message: format!("session directory creation failed: {error}"),
                })?;
            }
            fs::write(path, cookie).map_err(|error| CommandError {
                message: format!("session file save failed: {error}"),
            })
        }
    }
}

fn delete_youtube_music_cookie_entries() -> Result<(), CommandError> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        return Ok(());
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if let Ok(entry) = youtube_cookie_keyring_entry() {
            let _ = entry.delete_credential();
        }

        for index in 0..YOUTUBE_COOKIE_MAX_CHUNKS {
            if let Ok(entry) = youtube_cookie_chunk_entry(index) {
                let _ = entry.delete_credential();
            }
        }
        Ok(())
    }
}

/// Clears the OAuth credential left behind by the version of the app that used one.
///
/// Nothing writes that entry any more — sign-in is entirely cookie-based — but an install old
/// enough to predate the change may still be holding one in the keyring. Removing it on sign-out
/// is the only reason this key is still known about; there is no command for it, because a
/// command implies a second way of being signed in and there is no such thing.
fn delete_legacy_youtube_credentials() {
    if let Ok(entry) = youtube_keyring_entry() {
        match entry.delete_credential() {
            Ok(()) => eprintln!("[internal][tauri][info] removed legacy OAuth credential"),
            Err(keyring::Error::NoEntry) => {}
            Err(error) => eprintln!(
                "[internal][tauri][warn] legacy OAuth credential delete failed: {error}"
            ),
        }
    }
}

fn load_youtube_music_cookie_entries() -> Result<Option<String>, CommandError> {
    match youtube_cookie_keyring_entry()?.get_password() {
        Ok(manifest) if manifest.starts_with("chunks:") => {
            let chunk_count = manifest
                .trim_start_matches("chunks:")
                .parse::<usize>()
                .map_err(|error| CommandError {
                    message: format!("invalid YouTube Music session manifest: {error}"),
                })?;
            if chunk_count == 0 || chunk_count > YOUTUBE_COOKIE_MAX_CHUNKS {
                return Err(CommandError {
                    message: "invalid YouTube Music session chunk count.".to_string(),
                });
            }

            let mut cookie = String::new();
            for index in 0..chunk_count {
                let chunk = youtube_cookie_chunk_entry(index)?
                    .get_password()
                    .map_err(|error| CommandError {
                        message: format!(
                            "YouTube Music session chunk {index} load failed: {error}"
                        ),
                    })?;
                cookie.push_str(&chunk);
            }
            eprintln!(
                "[internal][tauri][info] load_youtube_music_cookie assembled chunks={} bytes={}",
                chunk_count,
                cookie.len(),
            );
            Ok(Some(cookie))
        }
        Ok(cookie) => {
            eprintln!(
                "[internal][tauri][info] load_youtube_music_cookie found legacy credential bytes={}",
                cookie.len()
            );
            Ok(Some(cookie))
        }
        Err(keyring::Error::NoEntry) => {
            eprintln!("[internal][tauri][info] load_youtube_music_cookie no credential");
            Ok(None)
        }
        Err(error) => Err(CommandError {
            message: format!("YouTube Music session load failed: {error}"),
        }),
    }
}

/*
 * The Keychain entry backing `load_or_create_cookie_encryption_key` is scoped to this build's
 * code signature. Zuno's macOS builds are ad-hoc signed (no paid Developer ID), so that
 * signature — and with it, access to the old key — changes on every single update. Before this
 * guarded against it, a stale key read as `NoEntry`, the loader minted a brand new random one,
 * and it was handed straight to AES-GCM against ciphertext only the *old* key could ever open:
 * decryption fails its tag check, load_youtube_music_cookie surfaces that as an Err, and
 * restoreSession's catch quietly reports the user as logged out. The file never gets cleaned up,
 * so every later launch repeats the exact same failure — indistinguishable, from a signed-in
 * user's perspective, from having never logged in at all.
 *
 * Anything that goes wrong past "the file exists" is therefore treated as an orphaned session
 * rather than a hard error: delete the undecryptable file and report no session, so the state is
 * clean and the next login starts fresh instead of retrying against the same dead bytes forever.
 */
#[cfg(target_os = "macos")]
fn load_encrypted_youtube_music_cookie(
    app: &tauri::AppHandle,
) -> Result<Option<String>, CommandError> {
    let path = youtube_cookie_encrypted_file(app)?;
    let contents = match fs::read(&path) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => {
            return Err(CommandError {
                message: format!("encrypted session load failed: {error}"),
            })
        }
    };

    let discard_orphaned_session = |reason: String| -> Result<Option<String>, CommandError> {
        eprintln!(
            "[internal][tauri][warn] discarding unreadable YouTube Music session: {reason}"
        );
        let _ = fs::remove_file(&path);
        Ok(None)
    };

    if contents.len() <= 12 {
        return discard_orphaned_session("encrypted session file is invalid.".to_string());
    }
    let key = match load_or_create_cookie_encryption_key() {
        Ok(key) => key,
        Err(error) => return discard_orphaned_session(error.message),
    };
    let cipher = match Aes256Gcm::new_from_slice(&key) {
        Ok(cipher) => cipher,
        Err(error) => {
            return discard_orphaned_session(format!("session decryption setup failed: {error}"))
        }
    };
    let decrypted = match cipher.decrypt(Nonce::from_slice(&contents[..12]), &contents[12..]) {
        Ok(decrypted) => decrypted,
        Err(error) => {
            return discard_orphaned_session(format!("session decryption failed: {error}"))
        }
    };
    match String::from_utf8(decrypted) {
        Ok(cookie) => Ok(Some(cookie)),
        Err(error) => discard_orphaned_session(format!("decrypted session is invalid: {error}")),
    }
}

fn read_stored_youtube_music_cookie(app: &tauri::AppHandle) -> Result<Option<String>, CommandError> {
    #[cfg(target_os = "macos")]
    {
        if let Some(cookie) = load_encrypted_youtube_music_cookie(app)? {
            return Ok(Some(cookie));
        }
        if let Some(cookie) = load_youtube_music_cookie_entries()? {
            save_youtube_music_cookie(app, &cookie)?;
            delete_youtube_music_cookie_entries()?;
            return Ok(Some(cookie));
        }
        return Ok(None);
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let path = youtube_cookie_file(app)?;
        if !path.exists() {
            return Ok(None);
        }
        match fs::read_to_string(path) {
            Ok(content) => {
                let trimmed = content.trim();
                if trimmed.is_empty() {
                    Ok(None)
                } else {
                    Ok(Some(trimmed.to_string()))
                }
            }
            Err(error) => {
                eprintln!("[internal][tauri][warn] mobile session read failed: {error}");
                Ok(None)
            }
        }
    }

    #[cfg(not(any(target_os = "macos", target_os = "android", target_os = "ios")))]
    {
        match load_youtube_music_cookie_entries() {
            Ok(Some(cookie)) => Ok(Some(cookie)),
            _ => {
                if let Ok(path) = youtube_cookie_file(app) {
                    if path.exists() {
                        if let Ok(content) = fs::read_to_string(path) {
                            let trimmed = content.trim();
                            if !trimmed.is_empty() {
                                return Ok(Some(trimmed.to_string()));
                            }
                        }
                    }
                }
                Ok(None)
            }
        }
    }
}

/// Loads the account store, transparently migrating a pre-multi-account install's bare cookie
/// header into it the first time it is read.
///
/// The migration is persisted immediately (pinned to `LEGACY_ACCOUNT_SLOT_ID`, not a random id)
/// so it happens once, not on every call — and so every other command sees an ordinary
/// multi-account store from then on, never the legacy shape.
fn load_account_store(app: &tauri::AppHandle) -> Result<YoutubeAccountStore, CommandError> {
    let Some(blob) = read_stored_youtube_music_cookie(app)? else {
        return Ok(YoutubeAccountStore::default());
    };
    match serde_json::from_str::<YoutubeAccountStore>(&blob) {
        Ok(store) => Ok(store),
        Err(_) => {
            let migrated = YoutubeAccountStore::from_legacy_cookie(&blob, LEGACY_ACCOUNT_SLOT_ID.to_string());
            match save_account_store(app, &migrated) {
                Ok(()) => eprintln!(
                    "[internal][tauri][info] migrated legacy single-account session to the multi-account store"
                ),
                Err(error) => eprintln!(
                    "[internal][tauri][warn] could not persist migrated account store: {}",
                    error.message
                ),
            }
            Ok(migrated)
        }
    }
}

fn save_account_store(app: &tauri::AppHandle, store: &YoutubeAccountStore) -> Result<(), CommandError> {
    let json = serde_json::to_string(store).map_err(|error| CommandError {
        message: format!("account store encode failed: {error}"),
    })?;
    save_youtube_music_cookie(app, &json)
}

/// Writes one slot's cookie into the durable store only — the live in-memory jar is untouched.
/// Used by the cookie-rotation path in `refresh_youtube_cookie_jar`, which has already updated
/// the jar itself and would otherwise redo that work.
fn persist_account_cookie(
    app: &tauri::AppHandle,
    account_lock: &AccountStoreLock,
    slot_id: &str,
    cookie: &str,
) -> Result<(), CommandError> {
    let _guard = account_lock.0.lock().map_err(|_| CommandError {
        message: "account store lock unavailable".to_string(),
    })?;
    let mut store = load_account_store(app)?;
    let Some(account) = store.accounts.iter_mut().find(|account| account.slot_id == slot_id) else {
        // Removed mid-flight (e.g. from another window) — nothing durable left to update.
        return Ok(());
    };
    account.cookie = cookie.to_string();
    if account.identity.is_none() {
        account.identity = cookie_account_identity(cookie);
    }
    save_account_store(app, &store)
}

/// `persist_account_cookie`, plus updating the live jar — for callers (silent renewal) that
/// have not already updated it themselves.
fn persist_active_account_cookie(
    app: &tauri::AppHandle,
    account_lock: &AccountStoreLock,
    jar: &YoutubeCookieJar,
    slot_id: &str,
    cookie: &str,
) -> Result<(), CommandError> {
    persist_account_cookie(app, account_lock, slot_id, cookie)?;
    if let Ok(mut state) = jar.0.lock() {
        state.cookie = Some(cookie.to_string());
        state.persisted_at = Some(Instant::now());
    }
    Ok(())
}

/// Removes one stored account and, when it was active, falls the active slot back to another
/// stored account if any remain. Shared by `delete_youtube_music_cookie` (removes whichever is
/// active — today's "sign out") and `remove_youtube_music_account` (removes a specific one).
fn remove_account_slot(
    app: &tauri::AppHandle,
    account_lock: &AccountStoreLock,
    jar: &YoutubeCookieJar,
    slot_id: &str,
) -> Result<Option<String>, CommandError> {
    let (new_active_cookie, existed) = {
        let _guard = account_lock.0.lock().map_err(|_| CommandError {
            message: "account store lock unavailable".to_string(),
        })?;
        let mut store = load_account_store(app)?;
        let result = store.remove(slot_id);
        save_account_store(app, &store)?;
        result
    };
    if existed {
        // Idempotent and cheap; sign-out has always swept this pre-cookie-auth leftover too.
        delete_legacy_youtube_credentials();
        remove_login_partition(app, slot_id);
    }
    if let Ok(mut state) = jar.0.lock() {
        state.cookie = new_active_cookie.clone();
        state.persisted_at = new_active_cookie.as_ref().map(|_| Instant::now());
    }
    Ok(new_active_cookie)
}

#[tauri::command]
fn load_youtube_music_cookie(
    app: tauri::AppHandle,
    jar: tauri::State<'_, YoutubeCookieJar>,
    account_lock: tauri::State<'_, AccountStoreLock>,
) -> Result<Option<String>, CommandError> {
    let _guard = account_lock.0.lock().map_err(|_| CommandError {
        message: "account store lock unavailable".to_string(),
    })?;
    let cookie = load_account_store(&app)?.active().map(|account| account.cookie.clone());
    if let Ok(mut state) = jar.0.lock() {
        state.cookie = cookie.clone();
        state.persisted_at = None;
    }
    Ok(cookie)
}

/// Every stored Google account, for the account switcher. Never includes the identity
/// fingerprint — only `slot_id`, an opaque random id with no information content, crosses into
/// the frontend.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YoutubeAccountSummary {
    slot_id: String,
    name: Option<String>,
    avatar_url: Option<String>,
    is_active: bool,
}

#[tauri::command]
fn list_youtube_music_accounts(
    app: tauri::AppHandle,
    account_lock: tauri::State<'_, AccountStoreLock>,
) -> Result<Vec<YoutubeAccountSummary>, CommandError> {
    let _guard = account_lock.0.lock().map_err(|_| CommandError {
        message: "account store lock unavailable".to_string(),
    })?;
    let store = load_account_store(&app)?;
    Ok(store
        .accounts
        .iter()
        .map(|account| YoutubeAccountSummary {
            slot_id: account.slot_id.clone(),
            name: account.display_name.clone(),
            avatar_url: account.avatar_url.clone(),
            is_active: store.active_slot_id.as_deref() == Some(account.slot_id.as_str()),
        })
        .collect())
}

/// Makes a stored account active without touching the browser at all — the whole point being
/// that this is instant, unlike sign-in.
#[tauri::command]
async fn switch_youtube_music_account(
    app: tauri::AppHandle,
    jar: tauri::State<'_, YoutubeCookieJar>,
    account_lock: tauri::State<'_, AccountStoreLock>,
    slot_id: String,
) -> Result<Option<String>, CommandError> {
    eprintln!("[internal][tauri][info] switch_youtube_music_account slot={slot_id}");
    let cookie = {
        let _guard = account_lock.0.lock().map_err(|_| CommandError {
            message: "account store lock unavailable".to_string(),
        })?;
        let mut store = load_account_store(&app)?;
        let Some(cookie) = store.switch_active(&slot_id) else {
            return Err(CommandError {
                message: "That account is no longer signed in on this device.".to_string(),
            });
        };
        save_account_store(&app, &store)?;
        cookie
    };
    if let Ok(mut state) = jar.0.lock() {
        state.cookie = Some(cookie.clone());
        state.persisted_at = Some(Instant::now());
    }
    Ok(Some(cookie))
}

/// Forgets one stored account. Removing the active one falls back to another stored account
/// automatically, the same as `delete_youtube_music_cookie` — see `remove_account_slot`.
#[tauri::command]
async fn remove_youtube_music_account(
    app: tauri::AppHandle,
    jar: tauri::State<'_, YoutubeCookieJar>,
    account_lock: tauri::State<'_, AccountStoreLock>,
    slot_id: String,
) -> Result<Option<String>, CommandError> {
    eprintln!("[internal][tauri][info] remove_youtube_music_account slot={slot_id}");
    remove_account_slot(&app, &account_lock, &jar, &slot_id)
}

/// Labels a stored account for the switcher UI. Best-effort from the caller's point of view —
/// Rust has no notion of "display name", it only stores whatever the frontend already fetched
/// from YouTube for that account.
#[tauri::command]
fn update_youtube_music_account_profile(
    app: tauri::AppHandle,
    account_lock: tauri::State<'_, AccountStoreLock>,
    slot_id: String,
    name: Option<String>,
    avatar_url: Option<String>,
) -> Result<(), CommandError> {
    let _guard = account_lock.0.lock().map_err(|_| CommandError {
        message: "account store lock unavailable".to_string(),
    })?;
    let mut store = load_account_store(&app)?;
    let Some(account) = store.accounts.iter_mut().find(|account| account.slot_id == slot_id) else {
        return Ok(()); // Removed already; nothing left to label.
    };
    account.display_name = name;
    account.avatar_url = avatar_url;
    save_account_store(&app, &store)
}

#[cfg(any(target_os = "macos", test))]
fn cookie_domain_matches(host: &str, cookie_domain: Option<&str>) -> bool {
    let Some(cookie_domain) = cookie_domain else {
        return false;
    };
    let cookie_domain = cookie_domain.trim_start_matches('.');

    host.eq_ignore_ascii_case(cookie_domain)
        || host
            .strip_suffix(cookie_domain)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

/// The webview data directory name for one account slot's own login partition.
///
/// The legacy slot keeps the exact original, unsuffixed name — see `LEGACY_ACCOUNT_SLOT_ID`.
/// Every other slot gets a directory nothing else uses, so two stored accounts can never share
/// (and therefore never cross-contaminate) a browser cookie jar.
fn login_partition_directory_name(slot_id: &str) -> String {
    if slot_id == LEGACY_ACCOUNT_SLOT_ID {
        YOUTUBE_LOGIN_DATA_DIR.to_string()
    } else {
        format!("{YOUTUBE_LOGIN_DATA_DIR}-{slot_id}")
    }
}

/// The macOS `WKWebsiteDataStore` identifier for one account slot's own login partition.
///
/// Decodes the slot id's own bytes back out rather than hashing the string: slot ids are
/// generated as 32 hex characters over exactly 16 random bytes (`generate_slot_id`), so this is
/// a plain, lossless encoding round-trip — stable forever. Hashing with something like
/// `DefaultHasher` would not be: its output is only guaranteed stable within one build, and this
/// id has to keep pointing at the same data store across every future release.
#[cfg(target_os = "macos")]
fn login_partition_store_id(slot_id: &str) -> [u8; 16] {
    if slot_id == LEGACY_ACCOUNT_SLOT_ID {
        return YOUTUBE_LOGIN_DATA_STORE_ID;
    }
    decode_slot_id_bytes(slot_id)
}

/// Decodes a slot id's own hex characters back into the 16 raw bytes `generate_slot_id` drew
/// from `OsRng` — a lossless, stable-forever encoding round-trip, not a hash. Any byte pair that
/// somehow is not valid hex (should not happen for an id this code generated itself) decodes to
/// 0 rather than panicking, so a garbled id degrades to a well-defined value instead of crashing
/// whatever asked for it.
///
/// Its one real caller, `login_partition_store_id`, is macOS-only, which makes this dead code by
/// the compiler's count on every other platform — split out anyway so the tests that exercise it
/// everywhere aren't gated to macOS along with it.
#[allow(dead_code)]
fn decode_slot_id_bytes(slot_id: &str) -> [u8; 16] {
    let mut bytes = [0_u8; 16];
    for (index, chunk) in slot_id.as_bytes().chunks(2).take(16).enumerate() {
        if let Ok(text) = std::str::from_utf8(chunk) {
            if let Ok(byte) = u8::from_str_radix(text, 16) {
                bytes[index] = byte;
            }
        }
    }
    bytes
}

/// Builds the sign-in webview on one account slot's own storage partition.
///
/// Every slot — including a brand new candidate one about to attempt an interactive sign-in —
/// gets its own partition, never shared with any other slot. That is what makes "add another
/// account" foolproof without having to reverse-engineer Google's own multi-login cookie
/// behavior inside a WebView2/WKWebView profile: a fresh, empty partition can only ever show a
/// clean login/account-chooser screen, and a silent refresh against a specific slot's partition
/// can only ever renew *that* account's session, never a different stored one.
///
/// `loaded` is raised once a navigation finishes, which the silent refresh needs: cookies read
/// before the page has actually loaded are the same stale ones we already hold.
fn build_login_window(
    app: &tauri::AppHandle,
    visible: bool,
    loaded: Arc<AtomicBool>,
    slot_id: &str,
) -> Result<tauri::WebviewWindow, CommandError> {
    build_login_window_with_label(app, YOUTUBE_LOGIN_WINDOW, visible, loaded, slot_id)
}

fn build_login_window_with_label(
    app: &tauri::AppHandle,
    window_label: &str,
    visible: bool,
    loaded: Arc<AtomicBool>,
    slot_id: &str,
) -> Result<tauri::WebviewWindow, CommandError> {
    if let Some(existing) = app.get_webview_window(window_label) {
        let _ = existing.close();
    }

    let blank_url = "about:blank".parse().map_err(|error| CommandError {
        message: format!("invalid blank login URL: {error}"),
    })?;
    let window_builder = tauri::WebviewWindowBuilder::new(
        app,
        window_label,
        tauri::WebviewUrl::External(blank_url),
    )
    .title("Sign in to YouTube Music")
    .visible(visible);

    #[cfg(desktop)]
    let window_builder = window_builder.skip_taskbar(!visible);

    let window_builder = window_builder
        .inner_size(520.0, 760.0)
    .on_page_load(move |_window, payload| {
        if payload.event() == tauri::webview::PageLoadEvent::Finished {
            loaded.store(true, Ordering::Relaxed);
        }
    });
    // See YOUTUBE_LOGIN_DATA_DIR: without its own partition, clearing this window's data
    // clears the main window's storage too.
    #[cfg(not(target_os = "macos"))]
    let window_builder = window_builder.data_directory(
        app.path()
            .app_local_data_dir()
            .map_err(|error| CommandError {
                message: format!("sign-in data directory unavailable: {error}"),
            })?
            .join(login_partition_directory_name(slot_id)),
    );
    #[cfg(target_os = "macos")]
    let window_builder = window_builder
        .user_agent(MACOS_LOGIN_USER_AGENT)
        // macOS 14+ only; older versions fall back to the shared store, as they did before.
        .data_store_identifier(login_partition_store_id(slot_id));

    window_builder.build().map_err(|error| CommandError {
        message: format!("unable to open YouTube Music sign-in: {error}"),
    })
}

/// Clears a stored account's own webview partition, e.g. when it is removed or when an
/// interactive sign-in's throwaway candidate partition went unused (it matched an
/// already-stored identity instead of becoming a new slot).
///
/// Goes through the webview's own `clear_all_browsing_data`, the same safe mechanism sign-out
/// has always used, rather than deleting files out from under a browser engine that might still
/// hold them open. The legacy partition is never touched here — it is shared with whichever
/// slot came from a pre-multi-account install, and clearing it out from under a *different*
/// stored account would be exactly the cross-contamination this design exists to prevent.
fn remove_login_partition(app: &tauri::AppHandle, slot_id: &str) {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (app, slot_id);
        return;
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if slot_id == LEGACY_ACCOUNT_SLOT_ID {
            return;
        }
        let cleanup_label = format!("youtube-login-cleanup-{slot_id}");
        let Ok(window) = build_login_window_with_label(
            app,
            &cleanup_label,
            false,
            Arc::new(AtomicBool::new(false)),
            slot_id,
        ) else {
            return;
        };
        let _ = window.clear_all_browsing_data();
        // The clear is asynchronous underneath and reports through a handler nobody waits on;
        // closing the webview out from under it can leave the partition half-cleared.
        thread::sleep(Duration::from_millis(750));
        let _ = window.close();
    }
}

/// The session cookie as the login webview currently holds it, if it holds one at all.
fn harvest_session_cookie(
    window: &tauri::WebviewWindow,
) -> Result<Option<String>, CommandError> {
    #[cfg(target_os = "macos")]
    let cookies = window
        .cookies()
        .map_err(|error| CommandError {
            message: format!("unable to read YouTube Music session: {error}"),
        })?
        .into_iter()
        .filter(|cookie| cookie_domain_matches("music.youtube.com", cookie.domain()))
        .collect::<Vec<_>>();
    #[cfg(not(target_os = "macos"))]
    let cookies = {
        let cookie_url: url::Url = "https://music.youtube.com/"
            .parse()
            .map_err(|error| CommandError {
                message: format!("invalid YouTube Music cookie URL: {error}"),
            })?;
        window
            .cookies_for_url(cookie_url)
            .map_err(|error| CommandError {
                message: format!("unable to read YouTube Music session: {error}"),
            })?
    };

    let cookie_names = cookies
        .iter()
        .map(|cookie| cookie.name())
        .collect::<std::collections::HashSet<_>>();
    let has_auth_cookie = ["SAPISID", "__Secure-1PAPISID", "__Secure-3PAPISID"]
        .iter()
        .any(|name| cookie_names.contains(name));
    let on_music_page = window
        .url()
        .map(|url| url.domain() == Some("music.youtube.com"))
        .unwrap_or(false);
    if !has_auth_cookie || !on_music_page {
        return Ok(None);
    }

    Ok(Some(
        cookies
            .iter()
            .map(|cookie| format!("{}={}", cookie.name(), cookie.value()))
            .collect::<Vec<_>>()
            .join("; "),
    ))
}

/// The outcome of an interactive sign-in.
///
/// `account_changed` is what stops a renewal from costing the user their library. Signing in
/// again is usually not a new account at all — it is the same person recovering a session that
/// lapsed, and wiping the cache and the chosen channel for that is a resync nobody asked for.
/// `slot_id` is the account's opaque handle for `switch_youtube_music_account` /
/// `remove_youtube_music_account` / `update_youtube_music_account_profile`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SignInResult {
    cookie: String,
    account_changed: bool,
    slot_id: String,
}

#[tauri::command]
async fn save_youtube_music_cookie_direct(
    cookie: String,
    app: tauri::AppHandle,
    jar: tauri::State<'_, YoutubeCookieJar>,
    account_lock: tauri::State<'_, AccountStoreLock>,
) -> Result<SignInResult, CommandError> {
    eprintln!("[internal][tauri][info] save_youtube_music_cookie_direct start bytes={}", cookie.len());
    let candidate_slot_id = generate_slot_id();
    let (slot_id, account_changed) = {
        let _guard = account_lock.0.lock().map_err(|_| CommandError {
            message: "account store lock unavailable".to_string(),
        })?;
        let mut store = load_account_store(&app)?;
        let (slot_id, account_changed) =
            store.upsert_signed_in_account(&cookie, candidate_slot_id);
        save_account_store(&app, &store)?;
        (slot_id, account_changed)
    };
    if let Ok(mut state) = jar.0.lock() {
        state.cookie = Some(cookie.clone());
        state.persisted_at = Some(Instant::now());
    }
    Ok(SignInResult {
        cookie,
        account_changed,
        slot_id,
    })
}

#[tauri::command]
async fn sign_in_youtube_music(
    app: tauri::AppHandle,
    jar: tauri::State<'_, YoutubeCookieJar>,
    account_lock: tauri::State<'_, AccountStoreLock>,
) -> Result<SignInResult, CommandError> {
    eprintln!("[internal][tauri][info] sign_in_youtube_music start");
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        return Err(CommandError {
            message: "Mobile platforms use native Google Sign-in flow.".to_string(),
        });
    }
    /*
     * A brand new candidate slot, up front — every interactive sign-in gets its own empty
     * webview partition (see `build_login_window`), so Google always shows a clean login or
     * account-chooser screen instead of silently continuing whatever identity a *shared*
     * partition last held. That ambiguity is exactly how adding a second account could
     * otherwise clobber the first one's session.
     *
     * If this sign-in turns out to re-authenticate an account already stored,
     * `upsert_signed_in_account` below finds it by identity and this candidate partition goes
     * unused — cleaned up rather than left as an orphaned directory.
     */
    let candidate_slot_id = generate_slot_id();
    let window = build_login_window(&app, true, Arc::new(AtomicBool::new(false)), &candidate_slot_id)?;
    eprintln!("[internal][tauri][info] sign_in_youtube_music login window created");

    let login_url = YOUTUBE_LOGIN_URL.parse().map_err(|error| CommandError {
        message: format!("invalid YouTube Music sign-in URL: {error}"),
    })?;
    window.navigate(login_url).map_err(|error| CommandError {
        message: format!("unable to navigate to YouTube Music sign-in: {error}"),
    })?;
    eprintln!("[internal][tauri][info] sign_in_youtube_music navigated to Google sign-in");

    for poll in 1..=300 {
        if let Some(cookie_header) = harvest_session_cookie(&window)? {
            let (slot_id, account_changed, reused_existing_slot) = {
                let _guard = account_lock.0.lock().map_err(|_| CommandError {
                    message: "account store lock unavailable".to_string(),
                })?;
                let mut store = load_account_store(&app)?;
                let (slot_id, account_changed) =
                    store.upsert_signed_in_account(&cookie_header, candidate_slot_id.clone());
                save_account_store(&app, &store)?;
                (slot_id.clone(), account_changed, slot_id != candidate_slot_id)
            };
            if reused_existing_slot {
                remove_login_partition(&app, &candidate_slot_id);
            }
            if let Ok(mut state) = jar.0.lock() {
                state.cookie = Some(cookie_header.clone());
                state.persisted_at = Some(Instant::now());
            }

            eprintln!(
                "[internal][tauri][info] sign_in_youtube_music detected session poll={} credential_bytes={} account_changed={} slot={}",
                poll,
                cookie_header.len(),
                account_changed,
                slot_id,
            );
            let _ = window.close();
            return Ok(SignInResult {
                cookie: cookie_header,
                account_changed,
                slot_id,
            });
        }

        if app.get_webview_window(YOUTUBE_LOGIN_WINDOW).is_none() {
            eprintln!(
                "[internal][tauri][warn] sign_in_youtube_music cancelled poll={}",
                poll
            );
            remove_login_partition(&app, &candidate_slot_id);
            return Err(CommandError {
                message: "YouTube Music sign-in was cancelled.".to_string(),
            });
        }
        thread::sleep(Duration::from_secs(1));
    }

    let _ = window.close();
    remove_login_partition(&app, &candidate_slot_id);
    eprintln!("[internal][tauri][warn] sign_in_youtube_music timed out");
    Err(CommandError {
        message: "YouTube Music sign-in timed out.".to_string(),
    })
}

/// Renews the session from the sign-in partition without involving the user.
///
/// Navigates to `YOUTUBE_LOGIN_URL` — the same Google entry point the interactive sign-in uses,
/// and the reason this works at all. Loading music.youtube.com directly does *not* re-mint
/// anything: presented with a retired `__Secure-*PSIDTS` it simply renders the signed-out page,
/// so this used to harvest the dead cookie back, report a renewal, and leave the app to discover
/// seconds later that it was still signed out. Only the accounts.google.com round trip reissues
/// the YouTube-domain cookies from the Google session the partition still holds.
///
/// The landing check in `harvest_session_cookie` does double duty here: reaching
/// music.youtube.com *is* the proof that Google accepted the session without asking anything.
/// When it needs a password or a second factor the redirect stops short, nothing is harvested,
/// and `None` says what it has always said — the sign-in genuinely lapsed and only the user can
/// fix it. Hidden throughout, because a window that needs interaction nobody can see is a window
/// that never finishes.
#[tauri::command]
async fn refresh_youtube_music_cookie(
    app: tauri::AppHandle,
    jar: tauri::State<'_, YoutubeCookieJar>,
    account_lock: tauri::State<'_, AccountStoreLock>,
) -> Result<Option<String>, CommandError> {
    eprintln!("[internal][tauri][info] refresh_youtube_music_cookie start");
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        eprintln!("[internal][tauri][info] refresh_youtube_music_cookie on mobile: keeping active cookie");
        let active_cookie = load_account_store(&app)?.active().map(|account| account.cookie.clone());
        if let Some(cookie) = active_cookie {
            if let Ok(mut state) = jar.0.lock() {
                state.cookie = Some(cookie.clone());
            }
            return Ok(Some(cookie));
        }
        return Ok(None);
    }

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let active_slot_id = {
            let _guard = account_lock.0.lock().map_err(|_| CommandError {
                message: "account store lock unavailable".to_string(),
            })?;
            load_account_store(&app)?.active_slot_id
        };
        let Some(active_slot_id) = active_slot_id else {
            eprintln!("[internal][tauri][info] refresh_youtube_music_cookie no active account to renew");
            return Ok(None);
        };

        let loaded = Arc::new(AtomicBool::new(false));
        let window = build_login_window_with_label(
            &app,
            "youtube-login-refresh",
            false,
            loaded.clone(),
            &active_slot_id,
        )?;

        let login_url = YOUTUBE_LOGIN_URL.parse().map_err(|error| CommandError {
            message: format!("invalid YouTube Music sign-in URL: {error}"),
        })?;
        window.navigate(login_url).map_err(|error| CommandError {
            message: format!("unable to renew the YouTube Music session silently: {error}"),
        })?;

        for poll in 1..=YOUTUBE_SILENT_REFRESH_POLLS {
            // Only after a load: harvesting early returns the same stale cookie we came in with,
            // because nothing has been through a round trip to Google yet.
            if loaded.load(Ordering::Relaxed) {
                if let Some(cookie_header) = harvest_session_cookie(&window)? {
                    eprintln!(
                        "[internal][tauri][info] refresh_youtube_music_cookie renewed poll={} credential_bytes={}",
                        poll,
                        cookie_header.len()
                    );
                    persist_active_account_cookie(&app, &account_lock, &jar, &active_slot_id, &cookie_header)?;
                    let _ = window.close();
                    return Ok(Some(cookie_header));
                }
            }
            thread::sleep(Duration::from_secs(1));
        }

        let _ = window.close();
        eprintln!("[internal][tauri][info] refresh_youtube_music_cookie found no usable session");
        Ok(None)
    }
}

/// Signs out of whichever account is currently active — today's one-account "sign out".
///
/// With more than one account stored, another one automatically becomes active in its place
/// (the returned cookie is Some) rather than dropping to fully signed out, the same way removing
/// your active Google account from a browser falls back to another one still signed in there.
/// Signing out of the *last* account behaves exactly as it always has: fully signed out.
#[tauri::command]
async fn delete_youtube_music_cookie(
    app: tauri::AppHandle,
    jar: tauri::State<'_, YoutubeCookieJar>,
    account_lock: tauri::State<'_, AccountStoreLock>,
    clear_all: Option<bool>,
) -> Result<Option<String>, CommandError> {
    let clear_all = clear_all.unwrap_or(false);
    eprintln!("[internal][tauri][info] delete_youtube_music_cookie start clear_all={clear_all}");
    if clear_all {
        let removed_slots = {
            let _guard = account_lock.0.lock().map_err(|_| CommandError {
                message: "account store lock unavailable".to_string(),
            })?;
            let mut store = load_account_store(&app)?;
            let slots = store
                .accounts
                .iter()
                .map(|account| account.slot_id.clone())
                .collect::<Vec<_>>();
            store.accounts.clear();
            store.active_slot_id = None;
            save_account_store(&app, &store)?;
            slots
        };
        delete_legacy_youtube_credentials();
        for slot_id in &removed_slots {
            remove_login_partition(&app, slot_id);
        }
        if let Ok(mut state) = jar.0.lock() {
            state.cookie = None;
            state.persisted_at = None;
        }
        eprintln!(
            "[internal][tauri][info] delete_youtube_music_cookie cleared_all_slots count={}",
            removed_slots.len()
        );
        return Ok(None);
    }
    let active_slot_id = {
        let _guard = account_lock.0.lock().map_err(|_| CommandError {
            message: "account store lock unavailable".to_string(),
        })?;
        load_account_store(&app)?.active_slot_id
    };
    let Some(active_slot_id) = active_slot_id else {
        // Nothing was signed in at all; still clear the live jar for good measure.
        if let Ok(mut state) = jar.0.lock() {
            state.cookie = None;
            state.persisted_at = None;
        }
        eprintln!("[internal][tauri][info] delete_youtube_music_cookie nothing signed in");
        return Ok(None);
    };
    let new_active_cookie = remove_account_slot(&app, &account_lock, &jar, &active_slot_id)?;
    eprintln!(
        "[internal][tauri][info] delete_youtube_music_cookie complete fell_back={}",
        new_active_cookie.is_some()
    );
    Ok(new_active_cookie)
}

#[derive(Serialize)]
pub(crate) struct CommandError {
    pub(crate) message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioPayload {
    body_base64: String,
    mime_type: String,
}

#[derive(serde::Deserialize)]
struct ProxyHttpRequestInput {
    url: String,
    method: String,
    headers: HashMap<String, String>,
    body_base64: Option<String>,
    timeout_ms: Option<u64>,
}

#[derive(Serialize)]
struct ProxyHttpResponse {
    status: u16,
    headers: HashMap<String, String>,
    body_base64: String,
    /// The rotated cookie, when this response changed it. Absent means "unchanged".
    #[serde(skip_serializing_if = "Option::is_none")]
    cookie: Option<String>,
}

#[derive(Clone)]
/**
 * A media body, which may still be arriving.
 *
 * Ranges are fetched in parallel and therefore land out of order, so "how much can be served"
 * is the leading run of present chunks — not how many bytes have arrived in total. A request
 * for a range past that prefix waits for it rather than being answered short, which is what
 * lets an `<audio>` element start on the first chunk while the rest is still downloading.
 */
pub(crate) struct MediaBuffer {
    /// Sized on creation; each slot's length is its own chunk size, so no stride is stored.
    chunks: Vec<Option<Vec<u8>>>,
    pub(crate) total: usize,
    /// Set when the download gave up. The server answers 503 rather than waiting out the clock.
    pub(crate) failed: bool,
}

impl MediaBuffer {
    fn complete(bytes: Vec<u8>) -> Self {
        let total = bytes.len();
        Self { chunks: vec![Some(bytes)], total, failed: false }
    }

    fn pending(total: usize, chunk_count: usize) -> Self {
        Self { chunks: vec![None; chunk_count], total, failed: false }
    }

    /// Bytes servable from offset 0 without a hole.
    pub(crate) fn contiguous_len(&self) -> usize {
        let mut len = 0;
        for chunk in &self.chunks {
            match chunk {
                Some(bytes) => len += bytes.len(),
                None => break,
            }
        }
        len
    }

    #[cfg(test)]
    fn put(&mut self, index: usize, bytes: Vec<u8>) {
        if index < self.chunks.len() {
            self.chunks[index] = Some(bytes);
        }
    }

    fn append_chunk_bytes(&mut self, index: usize, slice: &[u8]) {
        if index < self.chunks.len() {
            match &mut self.chunks[index] {
                Some(existing) => existing.extend_from_slice(slice),
                None => self.chunks[index] = Some(slice.to_vec()),
            }
        }
    }

    fn clear_chunk(&mut self, index: usize) {
        if index < self.chunks.len() {
            self.chunks[index] = None;
        }
    }

    /// Copies `start..=end` out of the chunk list, which may straddle several chunks.
    pub(crate) fn read(&self, start: usize, end: usize) -> Vec<u8> {
        let mut out = Vec::with_capacity(end.saturating_sub(start) + 1);
        let mut offset = 0;
        for chunk in &self.chunks {
            let Some(bytes) = chunk else { break };
            let chunk_end = offset + bytes.len();
            if chunk_end > start && offset <= end {
                let from = start.saturating_sub(offset);
                let to = (end - offset + 1).min(bytes.len());
                if from < to {
                    out.extend_from_slice(&bytes[from..to]);
                }
            }
            offset = chunk_end;
            if offset > end {
                break;
            }
        }
        out
    }
}

/// Synchronized handle around `MediaBuffer` paired with a `Condvar` so readers wake immediately
/// when new bytes arrive, complete, or fail rather than polling in a sleep loop.
pub(crate) struct MediaBufferHandle {
    inner: Mutex<MediaBuffer>,
    notify: std::sync::Condvar,
    /// Non-zero once a standby deck is promoted to active via `Command::Transition`.
    /// Holds the active-slot (`LOAD_GENERATION[0]`) generation so subsequent standby prewarms
    /// bumping `LOAD_GENERATION[1]` never kill the newly-active track's in-flight download.
    promoted_active_gen: AtomicU64,
}

impl MediaBufferHandle {
    pub(crate) fn new(buffer: MediaBuffer) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(buffer),
            notify: std::sync::Condvar::new(),
            promoted_active_gen: AtomicU64::new(0),
        })
    }

    pub(crate) fn promote_to_active(&self) {
        let active_gen = LOAD_GENERATION[0].fetch_add(1, Ordering::SeqCst) + 1;
        self.promoted_active_gen.store(active_gen, Ordering::SeqCst);
    }

    pub(crate) fn promoted_active_gen(&self) -> u64 {
        self.promoted_active_gen.load(Ordering::SeqCst)
    }

    pub(crate) fn lock(&self) -> std::sync::LockResult<std::sync::MutexGuard<'_, MediaBuffer>> {
        self.inner.lock()
    }

    pub(crate) fn wait_timeout<'a>(
        &self,
        guard: std::sync::MutexGuard<'a, MediaBuffer>,
        duration: Duration,
    ) -> std::sync::LockResult<(
        std::sync::MutexGuard<'a, MediaBuffer>,
        std::sync::WaitTimeoutResult,
    )> {
        self.notify.wait_timeout(guard, duration)
    }

    pub(crate) fn notify_all(&self) {
        self.notify.notify_all();
    }

    #[cfg(test)]
    pub(crate) fn put(&self, index: usize, bytes: Vec<u8>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.put(index, bytes);
            self.notify.notify_all();
        }
    }

    pub(crate) fn mark_failed(&self) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.failed = true;
            self.notify.notify_all();
        }
    }

    /// True while a stream buffer is still downloading from the network.
    pub(crate) fn is_waiting_on_network(&self) -> bool {
        self.inner
            .lock()
            .map(|guard| !guard.failed && guard.contiguous_len() < guard.total)
            .unwrap_or(false)
    }
}

/// Cloned per request so the handler can release the map lock before it waits on bytes.
#[derive(Clone)]
struct MediaItem {
    buffer: Arc<MediaBufferHandle>,
    mime_type: String,
    /// Insertion order, for evicting the coldest entry. A counter rather than a timestamp:
    /// two inserts inside the same millisecond still have to be orderable.
    sequence: u64,
}

#[derive(Clone)]
struct VideoStreamEntry {
    url: String,
    mime_type: String,
    cookie: Option<String>,
    content_length: usize,
    sequence: u64,
}

struct MediaServer {
    origin: String,
    items: Arc<Mutex<HashMap<String, MediaItem>>>,
    videos: Arc<Mutex<HashMap<String, VideoStreamEntry>>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AudioSourcePayload {
    url: String,
    mime_type: String,
    byte_length: usize,
}

static MEDIA_SERVER: OnceLock<MediaServer> = OnceLock::new();
static MEDIA_SEQUENCE: AtomicU64 = AtomicU64::new(0);

/**
 * Audio bodies held in memory at once.
 *
 * Two is the real working set — the track playing, and the one preloaded behind it — with a
 * third as slack for a fast skip that starts a fourth before the first has been let go. Each
 * entry is a whole song, so a slot costs megabytes: this is a cap, not a cache.
 */
const MEDIA_SERVER_MAX_ITEMS: usize = 4;

/// How long a range request waits for bytes that are still downloading before giving up.
const MEDIA_WAIT_TIMEOUT: Duration = Duration::from_secs(30);

/**
 * Publishes a body under `key`, evicting the coldest entries to stay under the cap.
 *
 * The eviction is the point. This map was insert-only, so with native audio on, every track
 * ever played stayed resident for the life of the process — a few megabytes per song, never
 * returned.
 *
 * Replacing an existing key is safe mid-playback: `handle_media_request` clones the `Arc`
 * before it writes, so a request already in flight finishes against the bytes it started with.
 */
fn store_media_item(
    items: &Arc<Mutex<HashMap<String, MediaItem>>>,
    key: String,
    bytes: Vec<u8>,
    mime_type: String,
) -> Result<(), CommandError> {
    store_media_buffer(
        items,
        key,
        MediaBufferHandle::new(MediaBuffer::complete(bytes)),
        mime_type,
    )
}

/// Publishes a body that may still be arriving. Same eviction rules as `store_media_item`.
fn store_media_buffer(
    items: &Arc<Mutex<HashMap<String, MediaItem>>>,
    key: String,
    buffer: Arc<MediaBufferHandle>,
    mime_type: String,
) -> Result<(), CommandError> {
    let mut items = items.lock().map_err(|_| CommandError {
        message: "media server cache lock poisoned".into(),
    })?;

    items.insert(
        key,
        MediaItem {
            buffer,
            mime_type,
            sequence: MEDIA_SEQUENCE.fetch_add(1, Ordering::Relaxed),
        },
    );

    while items.len() > MEDIA_SERVER_MAX_ITEMS {
        let coldest = items
            .iter()
            .min_by_key(|(_, item)| item.sequence)
            .map(|(key, _)| key.clone());
        match coldest {
            Some(key) => {
                items.remove(&key);
            }
            None => break,
        }
    }

    Ok(())
}

fn media_server() -> Result<&'static MediaServer, CommandError> {
    if let Some(server) = MEDIA_SERVER.get() {
        return Ok(server);
    }

    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|error| CommandError {
        message: format!("media server bind failed: {error}"),
    })?;
    let port = listener.local_addr().map_err(|error| CommandError {
        message: format!("media server local address failed: {error}"),
    })?.port();
    let items = Arc::new(Mutex::new(HashMap::<String, MediaItem>::new()));
    let videos = Arc::new(Mutex::new(HashMap::<String, VideoStreamEntry>::new()));
    let thread_items = Arc::clone(&items);
    let thread_videos = Arc::clone(&videos);
    thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    let items = Arc::clone(&thread_items);
                    let videos = Arc::clone(&thread_videos);
                    thread::spawn(move || handle_media_request(stream, items, videos));
                }
                Err(error) => {
                    eprintln!("[internal][tauri][warn] media server accept failed error={}", error);
                }
            }
        }
    });

    let server = MediaServer {
        origin: format!("http://127.0.0.1:{port}"),
        items,
        videos,
    };
    let _ = MEDIA_SERVER.set(server);
    MEDIA_SERVER.get().ok_or_else(|| CommandError {
        message: "media server initialization failed".into(),
    })
}

/**
 * Drops every audio body the media server is holding.
 *
 * What it costs to leave running is the map, not the socket: up to `MEDIA_SERVER_MAX_ITEMS`
 * whole songs, megabytes each, kept resident so an `<audio>` element can re-request a range.
 * The Rust engine reads through `MediaBuffer` in-process and never asks the server for
 * anything, so once it takes over those bodies are unreachable as well as unused.
 *
 * ponytail: the listener thread and its loopback port stay. Reclaiming them means turning the
 * `OnceLock` into a lock that can be emptied and teaching the accept loop to stop, and the
 * server would then have to be able to *restart* — the other two engines still need it. One
 * thread parked in `accept()` is not worth that; the megabytes were the point.
 *
 * Returns how many entries were dropped. Zero is the ordinary answer: in `rust` mode from a
 * cold start `media_server()` is never called, so there is nothing to release.
 */
#[tauri::command]
fn media_server_release() -> Result<usize, CommandError> {
    let Some(server) = MEDIA_SERVER.get() else {
        return Ok(0);
    };
    let mut items = server.items.lock().map_err(|_| CommandError {
        message: "media server cache lock poisoned".into(),
    })?;

    let released = items.len();
    if released > 0 {
        /*
         * Safe against a request already in flight: `handle_media_request` clones the `Arc`
         * before it reads, so a range being served finishes against the bytes it started with
         * rather than finding an empty map.
         */
        items.clear();
        eprintln!("[internal][tauri][info] media_server_release entries={released}");
    }
    Ok(released)
}

fn read_http_request_headers(stream: &mut std::net::TcpStream) -> std::io::Result<Vec<u8>> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let mut raw = Vec::with_capacity(2048);
    let mut buf = [0_u8; 2048];
    const MAX_HEADER_BYTES: usize = 16 * 1024;
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.windows(4).any(|window| window == b"\r\n\r\n")
                    || raw.len() >= MAX_HEADER_BYTES
                {
                    break;
                }
            }
            Err(error)
                if error.kind() == std::io::ErrorKind::WouldBlock
                    || error.kind() == std::io::ErrorKind::TimedOut =>
            {
                break;
            }
            Err(error) => return Err(error),
        }
    }
    let _ = stream.set_read_timeout(None);
    Ok(raw)
}

fn handle_video_request(
    stream: &mut std::net::TcpStream,
    method: &str,
    key: &str,
    range_header: Option<&str>,
    videos: &Arc<Mutex<HashMap<String, VideoStreamEntry>>>,
) {
    let entry = match videos.lock().ok().and_then(|map| map.get(key).cloned()) {
        Some(entry) => entry,
        None => {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
            return;
        }
    };

    let total_len = entry.content_length;
    let (status, start, requested_end) = match range_header {
        Some(range) if total_len > 0 => match parse_media_range(Some(range), total_len) {
            Some(parsed) => parsed,
            None => {
                let headers = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total_len}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(headers.as_bytes());
                return;
            }
        },
        _ if total_len > 0 => ("200 OK", 0, total_len.saturating_sub(1)),
        _ => ("200 OK", 0, 1024 * 1024 - 1),
    };

    // For 206 Partial Content, cap each chunk at 512 KiB so WebView <video> starts and seeks fast.
    // For 200 OK (no Range header), stream the entire file sequentially in 512 KiB chunks.
    let is_partial = status.starts_with("206");
    let final_end = if is_partial {
        requested_end.min(start.saturating_add(512 * 1024 - 1))
    } else {
        requested_end
    };
    let body_len = final_end.saturating_sub(start) + 1;
    let content_type = entry
        .mime_type
        .split(';')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("video/mp4");

    if method == "HEAD" {
        let content_range = if is_partial && total_len > 0 {
            format!("Content-Range: bytes {start}-{final_end}/{total_len}\r\n")
        } else {
            String::new()
        };
        let headers = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n",
            content_range,
            if total_len > 0 { body_len } else { 0 },
        );
        let _ = stream.write_all(headers.as_bytes());
        return;
    }

    // Fetch the first chunk BEFORE writing 200/206 headers so an upstream 403/502
    // surfaces as an HTTP 502 to <video> (triggering onError) instead of hanging on poster.
    let first_chunk_end = final_end.min(start.saturating_add(512 * 1024 - 1));
    let fetch_chunk = |chunk_start: usize, chunk_end: usize| -> Result<Vec<u8>, CommandError> {
        let range_url = audio_url_with_range(&entry.url, chunk_start as u64, chunk_end as u64);
        tauri::async_runtime::block_on(async {
            let parsed = url::Url::parse(&range_url)
                .map_err(|error| cache_error(format!("video URL parse failed: {error}")))?;
            let client = offline_http_client(&parsed)?;
            let response = send_audio_request(&client, &range_url, entry.cookie.as_deref(), key).await?;
            let data = response
                .bytes()
                .await
                .map_err(|error| cache_error(format!("video chunk read failed: {error}")))?;
            Ok(data.to_vec())
        })
    };

    let first_bytes = match fetch_chunk(start, first_chunk_end) {
        Ok(data) if !data.is_empty() => data,
        Ok(_) => {
            let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
            return;
        }
        Err(error) => {
            eprintln!("[internal][tauri][warn] video range proxy failed key={} error={}", key, error.message);
            let _ = stream.write_all(b"HTTP/1.1 502 Bad Gateway\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
            return;
        }
    };

    let response_end = if is_partial {
        start + first_bytes.len().saturating_sub(1)
    } else {
        final_end
    };
    let actual_body_len = if is_partial { first_bytes.len() } else { body_len };
    let content_range = if is_partial && total_len > 0 {
        format!("Content-Range: bytes {start}-{response_end}/{total_len}\r\n")
    } else {
        String::new()
    };
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n",
        content_range,
        actual_body_len,
    );
    if stream.write_all(headers.as_bytes()).is_err() || stream.write_all(&first_bytes).is_err() {
        return;
    }

    let mut pos = start.saturating_add(first_bytes.len());
    while pos <= final_end {
        let chunk_end = final_end.min(pos.saturating_add(512 * 1024 - 1));
        let bytes = match fetch_chunk(pos, chunk_end) {
            Ok(data) if !data.is_empty() => data,
            Ok(_) => break,
            Err(error) => {
                eprintln!("[internal][tauri][warn] video range proxy failed key={} error={}", key, error.message);
                break;
            }
        };
        if stream.write_all(&bytes).is_err() {
            return;
        }
        pos = pos.saturating_add(bytes.len());
    }
}

#[tauri::command]
async fn fetch_video_range(
    url: String,
    start: u64,
    end: u64,
    track_id: String,
    cookie: Option<String>,
) -> Result<tauri::ipc::Response, CommandError> {
    let ranged_url = audio_url_with_range(&url, start, end);
    let request_url = url::Url::parse(&ranged_url).map_err(|error| CommandError {
        message: format!("video URL parse failed: {error}"),
    })?;
    let client = offline_http_client(&request_url)?;
    let response = send_audio_request(&client, &ranged_url, cookie.as_deref(), &track_id).await?;
    let body = response.bytes().await.map_err(|error| CommandError {
        message: format!("video range read failed: {error}"),
    })?;
    Ok(tauri::ipc::Response::new(body.to_vec()))
}

#[tauri::command]
fn prepare_video_stream(
    url: String,
    track_id: String,
    mime_type: String,
    cookie: Option<String>,
    content_length: Option<usize>,
) -> Result<AudioSourcePayload, CommandError> {
    let request_url = url::Url::parse(&url)
        .map_err(|error| cache_error(format!("video URL parse failed: {error}")))?;
    let total = signed_content_length(&request_url)
        .map(|v| v as usize)
        .filter(|&v| v > 0)
        .or(content_length.filter(|&v| v > 0))
        .unwrap_or(0);
    let server = media_server()?;
    let mut videos = server.videos.lock().map_err(|_| CommandError {
        message: "video server cache lock poisoned".into(),
    })?;
    videos.insert(
        track_id.clone(),
        VideoStreamEntry {
            url,
            mime_type: mime_type.clone(),
            cookie,
            content_length: total,
            sequence: MEDIA_SEQUENCE.fetch_add(1, Ordering::Relaxed),
        },
    );
    while videos.len() > 3 {
        let coldest = videos
            .iter()
            .min_by_key(|(_, item)| item.sequence)
            .map(|(k, _)| k.clone());
        match coldest {
            Some(k) => {
                videos.remove(&k);
            }
            None => break,
        }
    }
    Ok(AudioSourcePayload {
        url: format!("{}/video/{}", server.origin, track_id),
        mime_type,
        byte_length: total,
    })
}

fn handle_media_request(
    mut stream: std::net::TcpStream,
    items: Arc<Mutex<HashMap<String, MediaItem>>>,
    videos: Arc<Mutex<HashMap<String, VideoStreamEntry>>>,
) {
    let raw_request = match read_http_request_headers(&mut stream) {
        Ok(raw) => raw,
        Err(error) => {
            eprintln!("[internal][tauri][warn] media server read failed error={}", error);
            return;
        }
    };
    let request = String::from_utf8_lossy(&raw_request);
    let mut lines = request.lines();
    let request_line = lines.next().unwrap_or_default();
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or_default();
    let path = request_parts.next().unwrap_or_default();
    if method == "OPTIONS" {
        let headers = "HTTP/1.1 204 No Content\r\n\
Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n\
Access-Control-Allow-Headers: Range, Content-Type, Accept, Origin\r\n\
Access-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n\
Access-Control-Max-Age: 86400\r\n\
Connection: close\r\n\r\n";
        let _ = stream.write_all(headers.as_bytes());
        return;
    }
    if method != "GET" && method != "HEAD" {
        let _ = stream.write_all(b"HTTP/1.1 405 Method Not Allowed\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
        return;
    }

    let range_header = lines.find_map(|line| {
        line.strip_prefix("Range:")
            .or_else(|| line.strip_prefix("range:"))
            .map(str::trim)
            .map(str::to_string)
    });
    if let Some(video_path) = path.strip_prefix("/video/") {
        let video_key = video_path.split('?').next().unwrap_or_default();
        handle_video_request(&mut stream, method, video_key, range_header.as_deref(), &videos);
        return;
    }
    let key = path
        .strip_prefix("/audio/")
        .unwrap_or_else(|| path.trim_start_matches("/audio/"))
        .split('?')
        .next()
        .unwrap_or_default();
    let item = match items.lock().ok().and_then(|items| items.get(key).cloned()) {
        Some(item) => item,
        None => {
            let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
            return;
        }
    };

    let total_len = match item.buffer.lock() {
        Ok(buffer) => buffer.total,
        Err(_) => {
            let _ = stream.write_all(b"HTTP/1.1 500 Internal Server Error\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
            return;
        }
    };
    let (status, start, end) = match range_header.as_deref() {
        Some(range) => match parse_media_range(Some(range), total_len) {
            Some(parsed) => parsed,
            None => {
                let headers = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total_len}\r\nAccept-Ranges: bytes\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = stream.write_all(headers.as_bytes());
                return;
            }
        },
        None => ("200 OK", 0, total_len.saturating_sub(1)),
    };

    if method == "HEAD" || total_len == 0 {
        let body_len = if total_len == 0 { 0 } else { end.saturating_sub(start) + 1 };
        let content_range = if status.starts_with("206") {
            format!("Content-Range: bytes {start}-{end}/{total_len}\r\n")
        } else {
            String::new()
        };
        let headers = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n{}Content-Length: {body_len}\r\nConnection: close\r\n\r\n",
            item.mime_type,
            content_range,
        );
        let _ = stream.write_all(headers.as_bytes());
        return;
    }

    // Wait until the initial byte (`start`) is available in the buffer before sending headers
    let deadline = Instant::now() + MEDIA_WAIT_TIMEOUT;
    if let Ok(mut guard) = item.buffer.lock() {
        loop {
            if guard.failed {
                drop(guard);
                let _ = stream.write_all(b"HTTP/1.1 503 Service Unavailable\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
                return;
            }
            if guard.contiguous_len() > start {
                break;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                drop(guard);
                let _ = stream.write_all(b"HTTP/1.1 503 Service Unavailable\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
                return;
            }
            match item.buffer.wait_timeout(guard, remaining) {
                Ok((next_guard, _)) => guard = next_guard,
                Err(_) => return,
            }
        }
    } else {
        let _ = stream.write_all(b"HTTP/1.1 500 Internal Server Error\r\nAccess-Control-Allow-Origin: *\r\nContent-Length: 0\r\n\r\n");
        return;
    }

    let body_len = end.saturating_sub(start) + 1;
    let content_range = if status.starts_with("206") {
        format!("Content-Range: bytes {start}-{end}/{total_len}\r\n")
    } else {
        String::new()
    };
    let headers = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Range, Content-Length, Accept-Ranges\r\n{}Content-Length: {body_len}\r\nConnection: close\r\n\r\n",
        item.mime_type,
        content_range,
    );
    if stream.write_all(headers.as_bytes()).is_err() {
        return;
    }

    // Progressively stream chunks across the socket as they arrive in the media buffer
    let mut pos = start;
    while pos <= end {
        let deadline = Instant::now() + MEDIA_WAIT_TIMEOUT;
        let bytes = {
            let Ok(mut guard) = item.buffer.lock() else { return };
            loop {
                if guard.failed {
                    return;
                }
                let available = guard.contiguous_len();
                if available > pos {
                    let chunk_end = (pos + 65536).min(end + 1).min(available);
                    break guard.read(pos, chunk_end.saturating_sub(1));
                }
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return;
                }
                match item.buffer.wait_timeout(guard, remaining) {
                    Ok((next_guard, _)) => guard = next_guard,
                    Err(_) => return,
                }
            }
        };
        if bytes.is_empty() || stream.write_all(&bytes).is_err() {
            return;
        }
        pos += bytes.len();
    }
}

fn parse_media_range(range_header: Option<&str>, total_len: usize) -> Option<(&'static str, usize, usize)> {
    let value = range_header?.strip_prefix("bytes=")?;
    if total_len == 0 {
        return None;
    }
    let (start_raw, end_raw) = value.split_once('-')?;
    let start = if start_raw.is_empty() {
        let suffix_len = end_raw.parse::<usize>().ok()?;
        total_len.saturating_sub(suffix_len)
    } else {
        start_raw.parse::<usize>().ok()?
    };
    let end = if end_raw.is_empty() {
        total_len - 1
    } else {
        end_raw.parse::<usize>().ok()?.min(total_len - 1)
    };
    (start <= end && start < total_len).then_some(("206 Partial Content", start, end))
}

#[tauri::command]
async fn fetch_audio_bytes(
    url: String,
    track_id: String,
    cookie: Option<String>,
) -> Result<Vec<u8>, CommandError> {
    let started_at = Instant::now();
    let url_target = url.split('?').next().unwrap_or(&url);
    eprintln!(
        "[internal][tauri][info] fetch_audio_bytes start target={} track_id={}",
        url_target, track_id
    );
    let request_url = url::Url::parse(&url).map_err(|error| CommandError {
        message: format!("audio URL parse failed: {error}"),
    })?;
    if let Some(local_address) = signed_googlevideo_local_address(&request_url) {
        eprintln!(
            "[internal][tauri][info] fetch_audio_bytes forcing signed IP family family={}",
            if local_address.is_ipv6() { "ipv6" } else { "ipv4" }
        );
    }
    let client = offline_http_client(&request_url)?;
    /*
     * The whole file in one request, asked for the way the browser asks: `range=0-{clen-1}` in
     * the query string. When `clen` is absent there is nothing to bound the request with, so it
     * goes out plain — still without a Range header, which is what gets these refused.
     */
    let ranged_url = match signed_content_length(&request_url) {
        Some(total) if total > 0 => audio_url_with_range(&url, 0, total - 1),
        _ => url.clone(),
    };
    let response = send_audio_request(&client, &ranged_url, cookie.as_deref(), &track_id).await?;

    let body = response.bytes().await.map_err(|error| {
        eprintln!(
            "[internal][tauri][error] fetch_audio_bytes body read failed target={} error={}",
            url_target, error
        );
        CommandError {
            message: format!("read body failed: {error}"),
        }
    })?;

    eprintln!(
        "[internal][tauri][info] fetch_audio_bytes success target={} bytes={} duration_ms={}",
        url_target,
        body.len(),
        started_at.elapsed().as_millis()
    );

    Ok(body.to_vec())
}

/// Where downloaded audio lives. Separate from the metadata cache on purpose: that one is
/// JSON and size-capped for throwaway data, whereas these files are the user's explicit
/// "keep this" and must survive a cache clear.
fn offline_dir(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_data_dir()
        .map(|path| path.join("offline-audio-v1"))
        .map_err(|error| cache_error(format!("offline directory unavailable: {error}")))
}

/// Track ids come from YouTube and are already filename-safe, but a hostile id must not be
/// able to escape the directory.
pub(crate) fn offline_entry_path(app: &tauri::AppHandle, track_id: &str) -> Result<PathBuf, CommandError> {
    let unsafe_char = track_id
        .chars()
        .any(|value| value == '/' || value == '\\' || value == ':' || value == '\0');
    if track_id.is_empty() || unsafe_char || track_id.contains("..") {
        return Err(cache_error("invalid offline track id"));
    }
    Ok(offline_dir(app)?.join(format!("{track_id}.bin")))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OfflineEntryInfo {
    track_id: String,
    byte_length: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OfflineStats {
    entry_count: u64,
    used_bytes: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OfflineProgress {
    track_id: String,
    received_bytes: u64,
    total_bytes: u64,
    percent: u8,
}

/// Bytes per range request. Large enough that per-request overhead is negligible, small
/// enough that several are in flight at once on an ordinary connection.
const OFFLINE_CHUNK_BYTES: u64 = 4 * 1024 * 1024;

/// Range requests in flight at once.
///
/// googlevideo throttles a single sequential stream hard — that is the documented behaviour
/// media downloaders work around, and it is why downloading a track took far longer than
/// streaming the same track takes to buffer. Several ranges in parallel side-step it. Kept
/// modest so a download does not starve playback of the same connection.
const OFFLINE_CHUNK_CONCURRENCY: usize = 6;

/**
 * One playback fill at a time, process-wide.
 *
 * Not a rate limit — a correctness guard. googlevideo answers 403 on the later of two range
 * requests that overlap on one session, so two tracks filling at once means the one being
 * listened to loses its tail. See `fill_media_buffer`, which holds this for its whole run.
 *
 * Downloads (`fetch_audio_ranged`) deliberately stay outside it: they fan out six ways on
 * purpose, they are a user-initiated bulk action rather than something a listener is waiting
 * on, and that path has not shown this failure.
 */
static PLAYBACK_FILL_LOCK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

/** Attempts per playback range before falling back. A 403 here is usually transient. */
const PLAYBACK_RANGE_ATTEMPTS: usize = 3;
/** Delay before retrying a refused range; doubled on each further attempt. */
const PLAYBACK_RETRY_BACKOFF: Duration = Duration::from_millis(250);

/**
 * One counter per native-audio load slot — foreground (`0`) and standby (`1`) — bumped every
 * time a new load targets that slot.
 *
 * A fill still running under a stale generation has been superseded: nobody is waiting on it
 * any more, so it abandons instead of running its retries and whole-file fallback to
 * completion. Without this, a track that died left its fill orphaned but still holding
 * `PLAYBACK_FILL_LOCK` — a single global permit — for as long as its own retries took to
 * exhaust. That is exactly what the one reload `recoverFromPrematureEnd` sends right behind it
 * needs to not queue up behind, and a starved retry there is what turned one stalled download
 * into a skipped track.
 */
static LOAD_GENERATION: [AtomicU64; 2] = [AtomicU64::new(0), AtomicU64::new(0)];

/// True once a fill's slot has moved on to a newer load. `None` opts out, for the media-server
/// (`<audio>`) path, which has no load slots to be superseded in.
fn load_superseded(slot: Option<(usize, u64)>) -> bool {
    match slot {
        Some((index, generation)) => LOAD_GENERATION[index].load(Ordering::SeqCst) != generation,
        None => false,
    }
}

/// Checks whether a `fill_media_buffer` task has been superseded, respecting standby->active
/// deck promotion so prewarming the next track never aborts the currently playing track's fill.
fn fill_superseded(slot: Option<(usize, u64)>, buffer: &MediaBufferHandle) -> bool {
    let promoted = buffer.promoted_active_gen();
    if promoted != 0 {
        return LOAD_GENERATION[0].load(Ordering::SeqCst) != promoted;
    }
    load_superseded(slot)
}

/**
 * Smallest total worth splitting, and the floor on a range.
 *
 * Chunking a file below this buys nothing: the per-request overhead is a larger share than the
 * parallelism recovers.
 */
const AUDIO_MIN_CHUNK_BYTES: u64 = 512 * 1024;

/**
 * Range size for a given total.
 *
 * Aims for roughly `OFFLINE_CHUNK_CONCURRENCY` ranges so the whole file is in flight at once,
 * floored so a small file does not become a swarm of tiny requests and capped so a large one
 * does not become a handful of huge ones.
 *
 * A fixed 4 MiB was both the range size *and* the threshold, which meant a typical song — 2 to
 * 4 MB of Opus — fell under it and took the single sequential stream this exists to avoid.
 */
/**
 * Bytes in the first range.
 *
 * Deliberately much smaller than the rest. A media element cannot report `canplay` until it
 * has the container header and a little audio, and it asks for the whole file in one range —
 * so whatever the first chunk weighs is exactly how long a click waits for sound. Sizing it
 * like the others meant ~700 KB before the first note; this is enough to decode a header.
 */
const AUDIO_HEAD_CHUNK_BYTES: usize = 96 * 1024;
const AUDIO_TAIL_CHUNK_BYTES: usize = 2 * 1024 * 1024;
const DIRECT_CLIENT_HEALTH_THRESHOLD_BYTES: usize = 256 * 1024;
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) const DIRECT_FALLBACK_VERIFY_MIN_BYTES: usize = 192 * 1024;

fn is_direct_un_po_tokenized_url(url: &url::Url) -> bool {
    let mut is_mobile_direct = false;
    let mut has_po_token = false;
    for (key, value) in url.query_pairs() {
        if key == "c" && matches!(value.as_ref(), "ANDROID_VR" | "IOS" | "ANDROID") {
            is_mobile_direct = true;
        } else if key == "pot" && !value.trim().is_empty() {
            has_po_token = true;
        }
    }
    is_mobile_direct || !has_po_token
}

fn stream_ranges_for_url(url: &url::Url, total: usize) -> Vec<(usize, usize)> {
    if total == 0 {
        return Vec::new();
    }
    if is_direct_un_po_tokenized_url(url) {
        vec![(0, total - 1)]
    } else {
        playback_ranges(total)
    }
}

/**
 * Splits a playback body into sequential ranges: a small 96 KB head for instant playback start,
 * followed by 2 MiB sequential tail slices fetched one at a time.
 *
 * Playback still never fans out concurrently (googlevideo refuses parallel ranges on the same
 * session), while keeping tail ranges at 2 MiB completes a typical 4-8 MB song in 2-4
 * sequential requests instead of 10-16 tiny round-trips, and interrupted chunks resume from
 * their received byte offset.
 */
fn playback_ranges(total: usize) -> Vec<(usize, usize)> {
    if total == 0 {
        return Vec::new();
    }
    let head = AUDIO_HEAD_CHUNK_BYTES.min(total);
    let mut ranges = vec![(0, head - 1)];
    let mut offset = head;
    while offset < total {
        let end = (offset + AUDIO_TAIL_CHUNK_BYTES - 1).min(total - 1);
        ranges.push((offset, end));
        offset = end + 1;
    }
    ranges
}

fn audio_chunk_size(total: u64) -> u64 {
    (total / OFFLINE_CHUNK_CONCURRENCY as u64)
        .max(AUDIO_MIN_CHUNK_BYTES)
        .min(OFFLINE_CHUNK_BYTES)
}

static SHARED_AUDIO_CLIENT_DEFAULT: OnceLock<reqwest::Client> = OnceLock::new();
static SHARED_AUDIO_CLIENT_IPV4: OnceLock<reqwest::Client> = OnceLock::new();
static SHARED_AUDIO_CLIENT_IPV6: OnceLock<reqwest::Client> = OnceLock::new();

fn build_pooled_audio_client(
    local_address: Option<IpAddr>,
) -> Result<reqwest::Client, CommandError> {
    let mut client_builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(25))
        .pool_idle_timeout(Duration::from_secs(20))
        .pool_max_idle_per_host(4)
        .tcp_keepalive(Duration::from_secs(15));
    if let Some(local_address) = local_address {
        client_builder = client_builder.local_address(local_address);
    }
    client_builder
        .build()
        .map_err(|error| cache_error(format!("audio HTTP client creation failed: {error}")))
}

fn offline_http_client(request_url: &url::Url) -> Result<reqwest::Client, CommandError> {
    let local_address = signed_googlevideo_local_address(request_url);
    let slot = match local_address {
        None => &SHARED_AUDIO_CLIENT_DEFAULT,
        Some(IpAddr::V4(_)) => &SHARED_AUDIO_CLIENT_IPV4,
        Some(IpAddr::V6(_)) => &SHARED_AUDIO_CLIENT_IPV6,
    };
    if let Some(client) = slot.get() {
        return Ok(client.clone());
    }
    let built = build_pooled_audio_client(local_address)?;
    let _ = slot.set(built);
    slot.get()
        .cloned()
        .ok_or_else(|| cache_error("audio HTTP client initialization failed"))
}

/// Appends googlevideo's `range` query parameter.
///
/// The browser asks for bytes *here*, not with a Range header: a live YouTube Music session
/// sends `&range=1754030-3508710` and no Range header at all. A signed URL fetched with a Range
/// header is refused with a bare 403 and an empty body.
///
/// This is why every earlier attempt failed identically — two header styles, a bounded range and
/// an open one, four combinations, all refused. The Range header itself was the problem, so
/// varying its value or the headers around it could never have helped.
fn audio_url_with_range(url: &str, start: u64, end: u64) -> String {
    let separator = if url.contains('?') { '&' } else { '?' };
    format!("{url}{separator}range={start}-{end}")
}

/// Total byte length as declared by the URL's own `clen`.
///
/// Needed because a `range=` query answers 200 with just that slice rather than 206 with a
/// Content-Range, so the response cannot say how large the whole file is.
fn signed_content_length(request_url: &url::Url) -> Option<u64> {
    request_url
        .query_pairs()
        .find(|(key, _)| key == "clen")
        .and_then(|(_, value)| value.parse::<u64>().ok())
}

/// A googlevideo media request, matching headers to the `c=` InnerTube client encoded in the URL.
///
/// Native mobile clients (`ANDROID_VR`, `IOS`, `ANDROID`) must send their matching mobile
/// `User-Agent` without browser `Origin`/`Referer`/`Cookie` headers; otherwise googlevideo CDN
/// throttles or 403-refuses chunk 1+.
fn googlevideo_audio_request(
    client: &reqwest::Client,
    url: &str,
    cookie: Option<&str>,
) -> reqwest::RequestBuilder {
    let client_tag = url::Url::parse(url)
        .ok()
        .and_then(|parsed| {
            parsed
                .query_pairs()
                .find(|(key, _)| key == "c")
                .map(|(_, value)| value.into_owned())
        });

    match client_tag.as_deref() {
        Some("ANDROID_VR") => client
            .get(url)
            .header(
                "User-Agent",
                "com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
            )
            .header("Accept", "*/*")
            .header("Accept-Encoding", "identity;q=1, *;q=0"),
        Some("IOS") => client
            .get(url)
            .header(
                "User-Agent",
                "com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)",
            )
            .header("Accept", "*/*")
            .header("Accept-Encoding", "identity;q=1, *;q=0"),
        Some("ANDROID") => client
            .get(url)
            .header(
                "User-Agent",
                "com.google.android.youtube/21.03.36(Linux; U; Android 16; en_US; SM-S908E Build/TP1A.220624.014) gzip",
            )
            .header("Accept", "*/*")
            .header("Accept-Encoding", "identity;q=1, *;q=0"),
        Some("TVHTML5") => {
            let request = client
                .get(url)
                .header("User-Agent", "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version")
                .header("Accept", "*/*")
                .header("Accept-Encoding", "identity;q=1, *;q=0")
                .header("Origin", "https://www.youtube.com")
                .header("Referer", "https://www.youtube.com/");
            match cookie.filter(|value| !value.trim().is_empty()) {
                Some(cookie) => request.header("Cookie", cookie),
                None => request,
            }
        }
        _ => {
            let request = client
                .get(url)
                .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
                .header("Accept", "*/*")
                // identity so the CDN does not gzip audio that is already compressed; the length
                // check downstream depends on Content-Length meaning what it says.
                .header("Accept-Encoding", "identity;q=1, *;q=0")
                .header("Accept-Language", "en-US,en;q=0.9")
                .header("Origin", "https://music.youtube.com")
                .header("Referer", "https://music.youtube.com/");

            match cookie.filter(|value| !value.trim().is_empty()) {
                Some(cookie) => request.header("Cookie", cookie),
                None => request,
            }
        }
    }
}

/// Fetches a signed audio URL whose byte range, if any, is already in the URL.
async fn send_audio_request(
    client: &reqwest::Client,
    url: &str,
    cookie: Option<&str>,
    track_id: &str,
) -> Result<reqwest::Response, CommandError> {
    let started_at = Instant::now();
    let response = googlevideo_audio_request(client, url, cookie)
        .send()
        .await
        .map_err(|error| cache_error(format!("audio request failed: {error}")))?;

    if response.status().is_success() {
        return Ok(response);
    }

    /*
     * googlevideo answers a refused media request with an empty body, so its reason — if it gives
     * one at all — is only ever in the response headers. None of them are secret.
     */
    let headers: Vec<String> = response
        .headers()
        .iter()
        .map(|(name, value)| format!("{name}={}", value.to_str().unwrap_or("?")))
        .collect();
    let status = response.status();
    eprintln!(
        "[internal][tauri][warn] googlevideo refused track_id={} status={} duration_ms={} headers=[{}]",
        track_id,
        status,
        started_at.elapsed().as_millis(),
        headers.join(", ")
    );

    Err(cache_error(format!("request returned {status}")))
}

fn emit_offline_progress(
    app: &tauri::AppHandle,
    track_id: &str,
    received: u64,
    total: u64,
    last_percent: &mut u8,
) {
    if total == 0 {
        return;
    }
    let percent = ((received * 100) / total).min(100) as u8;
    // One event per whole percent; a chunk-rate feed would flood the webview.
    if percent > *last_percent {
        *last_percent = percent;
        let _ = app.emit(
            "offline-download-progress",
            OfflineProgress {
                track_id: track_id.to_string(),
                received_bytes: received,
                total_bytes: total,
                percent,
            },
        );
    }
}

async fn fetch_verified_offline_audio(
    app: &tauri::AppHandle,
    url: &str,
    track_id: &str,
    cookie: Option<&str>,
    expected_total_hint: Option<u64>,
) -> Result<(Vec<u8>, u64), CommandError> {
    let request_url = url::Url::parse(url)
        .map_err(|error| cache_error(format!("audio URL parse failed: {error}")))?;
    let total_bytes = signed_content_length(&request_url)
        .or(expected_total_hint)
        .unwrap_or(0);
    let mut last_percent: u8 = 0;
    let bytes = fetch_audio_ranged(url, track_id, cookie, |received, total| {
        let effective_total = if total > 0 { total } else { total_bytes };
        emit_offline_progress(app, track_id, received, effective_total, &mut last_percent);
    })
    .await?;

    if bytes.is_empty() {
        return Err(cache_error("audio download returned no data"));
    }
    if total_bytes > 0 && (bytes.len() as u64) != total_bytes {
        return Err(cache_error(format!(
            "audio download was incomplete: {} of {} bytes",
            bytes.len(),
            total_bytes
        )));
    }
    Ok((bytes, total_bytes))
}

/// Downloads a track to the offline store, reporting real progress as it goes.
///
/// Tries parallel range requests first and falls back to a single stream when the server
/// answers 200 instead of 206 — a server that ignores Range would otherwise hand back the
/// whole body for every chunk and the pieces would be spliced into nonsense.
#[tauri::command]
async fn offline_audio_save(
    app: tauri::AppHandle,
    url: String,
    track_id: String,
    cookie: Option<String>,
) -> Result<u64, CommandError> {
    let started_at = Instant::now();
    let trimmed_url = url.trim();

    /*
     * One line per download attempt, carrying the track it belongs to. The refusals used to be
     * correlatable only by their position in the file, which made a ladder of attempts across
     * several tracks genuinely hard to read.
     *
     * The URL is passed raw: the eprintln! macro sanitizes every line on its way out, so
     * pre-sanitizing here would redact the redaction and report the length of "[105ch]" rather
     * than of the signature.
     */
    eprintln!(
        "[internal][tauri][info] offline_audio_save request track_id={} url={}",
        track_id, trimmed_url
    );

    let primary_error = if !trimmed_url.is_empty() {
        match fetch_verified_offline_audio(
            &app,
            trimmed_url,
            &track_id,
            cookie.as_deref(),
            None,
        )
        .await
        {
            Ok((bytes, total_bytes)) => {
                return write_offline_entry(
                    &app,
                    &track_id,
                    &bytes,
                    started_at,
                    total_bytes > AUDIO_MIN_CHUNK_BYTES,
                );
            }
            Err(error) => Some(error),
        }
    } else {
        None
    };

    if let Some(ref error) = primary_error {
        eprintln!(
            "[internal][tauri][warn] offline_audio_save primary failed track_id={} err={}; trying direct InnerTube fallback",
            track_id, error.message
        );
    }

    let (direct_url, _mime_type, expected_len, _loudness_db) =
        resolve_direct_youtube_audio_stream(&track_id)
            .await
            .map_err(|fallback_err| match primary_error {
                Some(ref primary) => cache_error(format!(
                    "{} (direct fallback also failed: {})",
                    primary.message, fallback_err.message
                )),
                None => fallback_err,
            })?;

    eprintln!(
        "[internal][tauri][info] offline_audio_save direct fallback request track_id={} url={}",
        track_id, direct_url
    );

    let (bytes, total_bytes) =
        fetch_verified_offline_audio(&app, &direct_url, &track_id, None, expected_len)
            .await
            .map_err(|fallback_err| match primary_error {
                Some(ref primary) => cache_error(format!(
                    "{} (direct fallback download failed: {})",
                    primary.message, fallback_err.message
                )),
                None => fallback_err,
            })?;

    write_offline_entry(
        &app,
        &track_id,
        &bytes,
        started_at,
        total_bytes > AUDIO_MIN_CHUNK_BYTES,
    )
}

/**
 * Downloads a signed audio URL, in parallel ranges whenever the size is known.
 *
 * googlevideo throttles a single sequential stream hard, which is why one whole-file request
 * takes far longer than the same bytes fetched as several ranges at once. Shared by the
 * offline store and by native playback so the two cannot drift apart on speed — playback used
 * the slow path while the download feature used this one, and a skip paid for the difference.
 *
 * `on_progress` receives `(received, total)`. Playback passes a closure that does nothing.
 */
async fn fetch_audio_ranged(
    url: &str,
    track_id: &str,
    cookie: Option<&str>,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<Vec<u8>, CommandError> {
    use futures_util::stream::StreamExt;

    let request_url = url::Url::parse(url)
        .map_err(|error| cache_error(format!("audio URL parse failed: {error}")))?;

    /*
     * `clen` rather than a probe request. A `range=` query is answered with 200 and just that
     * slice — there is no 206 and no Content-Range — so the response cannot report the total
     * size. The URL states the length itself, and it is covered by the signature, so it cannot
     * disagree with the file.
     */
    let total_bytes = signed_content_length(&request_url).unwrap_or(0);

    // Small enough for one request, or `clen` was absent and there is nothing to chunk by.
    if total_bytes <= AUDIO_MIN_CHUNK_BYTES {
        let whole = fetch_audio_bytes(
            url.to_string(),
            track_id.to_string(),
            cookie.map(str::to_string),
        )
        .await?;
        let received = whole.len() as u64;
        on_progress(received, if total_bytes > 0 { total_bytes } else { received });
        return Ok(whole);
    }

    let client = offline_http_client(&request_url)?;

    let chunk_size = audio_chunk_size(total_bytes);
    let mut ranges = Vec::new();
    let mut start = 0u64;
    while start < total_bytes {
        let end = (start + chunk_size - 1).min(total_bytes - 1);
        ranges.push((start, end));
        start = end + 1;
    }

    let mut chunks: Vec<(u64, Vec<u8>)> = Vec::with_capacity(ranges.len());
    let mut received = 0u64;
    let mut stream = futures_util::stream::iter(ranges.into_iter().map(|(start, end)| {
        let client = client.clone();
        let url = url.to_string();
        let cookie = cookie.map(str::to_string);
        async move {
            let response = googlevideo_audio_request(
                &client,
                &audio_url_with_range(&url, start, end),
                cookie.as_deref(),
            )
            .send()
            .await
            .map_err(|error| cache_error(format!("audio range request failed: {error}")))?;
            if !response.status().is_success() {
                return Err(cache_error(format!("range returned {}", response.status())));
            }
            let body = response
                .bytes()
                .await
                .map_err(|error| cache_error(format!("audio range read failed: {error}")))?;
            Ok::<(u64, Vec<u8>), CommandError>((start, body.to_vec()))
        }
    }))
    .buffer_unordered(OFFLINE_CHUNK_CONCURRENCY);

    let mut chunk_error: Option<CommandError> = None;
    while let Some(result) = stream.next().await {
        match result {
            Ok((start, body)) => {
                received += body.len() as u64;
                on_progress(received, total_bytes);
                chunks.push((start, body));
            }
            Err(error) => {
                chunk_error = Some(error);
                break;
            }
        }
    }
    drop(stream);

    // One refused chunk invalidates the whole assembly, so restart on the proven path instead
    // of returning a buffer with a hole in it.
    if let Some(error) = chunk_error {
        eprintln!(
            "[internal][tauri][warn] fetch_audio_ranged chunk failed ({}) falling back track_id={}",
            error.message, track_id
        );
        return fetch_audio_bytes(
            url.to_string(),
            track_id.to_string(),
            cookie.map(str::to_string),
        )
        .await;
    }

    // Ranges complete out of order, so the buffer is reassembled by offset.
    chunks.sort_by_key(|(start, _)| *start);
    let mut bytes = Vec::with_capacity(total_bytes as usize);
    for (_, body) in chunks {
        bytes.extend_from_slice(&body);
    }
    Ok(bytes)
}

/// Commits a completed download to the offline store.
///
/// Shared by the ranged and fallback paths so the temp-file-then-rename guarantee holds for
/// both: an interrupted write must never leave a truncated file that looks complete and then
/// fails to play.
fn write_offline_entry(
    app: &tauri::AppHandle,
    track_id: &str,
    bytes: &[u8],
    started_at: Instant,
    ranged: bool,
) -> Result<u64, CommandError> {
    let path = offline_entry_path(app, track_id)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| cache_error(format!("offline directory creation failed: {error}")))?;
    }
    let temp_path = path.with_extension("part");
    fs::write(&temp_path, bytes)
        .map_err(|error| cache_error(format!("offline write failed: {error}")))?;
    fs::rename(&temp_path, &path)
        .map_err(|error| cache_error(format!("offline rename failed: {error}")))?;

    eprintln!(
        "[internal][tauri][info] offline_audio_save track_id={} bytes={} ranged={} duration_ms={}",
        track_id,
        bytes.len(),
        ranged,
        started_at.elapsed().as_millis()
    );
    Ok(bytes.len() as u64)
}

/// Serves an already-downloaded track through the same local media server the online path
/// uses, so playback needs no special case for offline sources.
#[tauri::command]
fn offline_audio_source(
    app: tauri::AppHandle,
    track_id: String,
    mime_type: String,
) -> Result<AudioSourcePayload, CommandError> {
    let path = offline_entry_path(&app, &track_id)?;
    let bytes =
        fs::read(&path).map_err(|error| cache_error(format!("offline read failed: {error}")))?;
    let byte_length = bytes.len();

    let server = media_server()?;
    let key = format!("offline-{track_id}");
    store_media_item(&server.items, key.clone(), bytes, mime_type.clone())?;

    Ok(AudioSourcePayload {
        url: format!("{}/audio/{}", server.origin, key),
        mime_type,
        byte_length,
    })
}

#[tauri::command]
fn offline_audio_has(app: tauri::AppHandle, track_id: String) -> Result<bool, CommandError> {
    Ok(offline_entry_path(&app, &track_id)?.exists())
}

#[tauri::command]
fn offline_audio_remove(app: tauri::AppHandle, track_id: String) -> Result<(), CommandError> {
    let path = offline_entry_path(&app, &track_id)?;
    if path.exists() {
        fs::remove_file(&path)
            .map_err(|error| cache_error(format!("offline delete failed: {error}")))?;
    }
    Ok(())
}

fn offline_audio_list_sync(app: &tauri::AppHandle) -> Result<Vec<OfflineEntryInfo>, CommandError> {
    let dir = offline_dir(app)?;
    if !dir.exists() {
        return Ok(Vec::new());
    }

    let mut entries = Vec::new();
    let read_dir = fs::read_dir(&dir)
        .map_err(|error| cache_error(format!("offline listing failed: {error}")))?;
    for entry in read_dir.flatten() {
        let path = entry.path();
        if path.extension().and_then(|value| value.to_str()) != Some("bin") {
            continue;
        }
        let Some(track_id) = path.file_stem().and_then(|value| value.to_str()) else {
            continue;
        };
        entries.push(OfflineEntryInfo {
            track_id: track_id.to_string(),
            byte_length: entry.metadata().map(|meta| meta.len()).unwrap_or(0),
        });
    }
    Ok(entries)
}

/// The source of truth for what is downloaded. The frontend keeps its own manifest for track
/// metadata, but this is what reconciles it when the two disagree.
#[tauri::command]
async fn offline_audio_list(app: tauri::AppHandle) -> Result<Vec<OfflineEntryInfo>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || offline_audio_list_sync(&app))
        .await
        .map_err(|error| cache_error(format!("offline_audio_list task failed: {error}")))?
}

#[tauri::command]
async fn offline_audio_stats(app: tauri::AppHandle) -> Result<OfflineStats, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let entries = offline_audio_list_sync(&app)?;
        Ok(OfflineStats {
            entry_count: entries.len() as u64,
            used_bytes: entries.iter().map(|entry| entry.byte_length).sum(),
        })
    })
    .await
    .map_err(|error| cache_error(format!("offline_audio_stats task failed: {error}")))?
}

/// Deletes least-recently-*modified* entries until the store fits `max_bytes`.
///
/// Modification time rather than access time: access times are unreliable on Windows and
/// playing a track does not rewrite the file, so mtime is effectively "when it was
/// downloaded" -- a blunt but stable ordering.
#[tauri::command]
fn offline_audio_prune(app: tauri::AppHandle, max_bytes: u64) -> Result<OfflineStats, CommandError> {
    let dir = offline_dir(&app)?;
    if !dir.exists() {
        return Ok(OfflineStats {
            entry_count: 0,
            used_bytes: 0,
        });
    }

    let mut files: Vec<(PathBuf, u64, SystemTime)> = fs::read_dir(&dir)
        .map_err(|error| cache_error(format!("offline listing failed: {error}")))?
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("bin") {
                return None;
            }
            let meta = entry.metadata().ok()?;
            Some((path, meta.len(), meta.modified().unwrap_or(UNIX_EPOCH)))
        })
        .collect();

    files.sort_by_key(|(_, _, modified)| *modified);
    let mut used_bytes: u64 = files.iter().map(|(_, size, _)| *size).sum();
    let mut entry_count = files.len() as u64;

    for (path, size, _) in &files {
        if used_bytes <= max_bytes {
            break;
        }
        if fs::remove_file(path).is_ok() {
            used_bytes = used_bytes.saturating_sub(*size);
            entry_count = entry_count.saturating_sub(1);
        }
    }

    Ok(OfflineStats {
        entry_count,
        used_bytes,
    })
}

#[tauri::command]
async fn fetch_audio_source(
    url: String,
    track_id: String,
    mime_type: String,
    cookie: Option<String>,
) -> Result<AudioSourcePayload, CommandError> {
    let request_url = url::Url::parse(&url)
        .map_err(|error| cache_error(format!("audio URL parse failed: {error}")))?;
    let total = signed_content_length(&request_url).unwrap_or(0) as usize;
    let server = media_server()?;
    let key = format!("stream-{track_id}");

    /*
     * Too small to stream progressively, or no `clen` to plan a fill with. Downloading it whole
     * costs one request either way, and the caller gets a body that is already complete.
     */
    if total <= AUDIO_MIN_CHUNK_BYTES as usize {
        let bytes = fetch_audio_ranged(&url, &track_id, cookie.as_deref(), |_, _| {}).await?;
        verify_audio_container(&bytes, &mime_type)?;
        let byte_length = bytes.len();
        store_media_item(&server.items, key.clone(), bytes, mime_type.clone())?;
        return Ok(AudioSourcePayload {
            url: format!("{}/audio/{}", server.origin, key),
            mime_type,
            byte_length,
        });
    }

    /*
     * Published empty, then filled behind the caller.
     *
     * Playback used to wait for the last byte of the file before it was handed a URL, which put
     * the whole download between a click and the first sound. The entry now carries its final
     * size from the start, so the media element can request the head of the file and begin
     * while the rest is still arriving; `handle_media_request` waits for whichever range it
     * asks for.
     */
    let ranges = stream_ranges_for_url(&request_url, total);
    let buffer = MediaBufferHandle::new(MediaBuffer::pending(total, ranges.len()));
    store_media_buffer(&server.items, key.clone(), Arc::clone(&buffer), mime_type.clone())?;

    tauri::async_runtime::spawn(fill_media_buffer(
        url,
        track_id,
        cookie,
        mime_type.clone(),
        buffer,
        ranges,
        None,
    ));

    Ok(AudioSourcePayload {
        url: format!("{}/audio/{}", server.origin, key),
        mime_type,
        byte_length: total,
    })
}

/**
 * Rejects a body that is not the container that was asked for.
 *
 * Only meaningful for MP4: `resolveStreamUrl` falls back to Opus-in-WebM when a track has no
 * AAC, and "high" ranks across every format, so this has to follow what was requested rather
 * than assume.
 */
fn verify_audio_container(bytes: &[u8], mime_type: &str) -> Result<(), CommandError> {
    if bytes.is_empty() {
        return Err(CommandError {
            message: "Audio stream returned 0 bytes.".to_string(),
        });
    }
    if mime_type.contains("mp4") {
        if bytes.len() < 8 || &bytes[4..8] != b"ftyp" {
            let preview = String::from_utf8_lossy(&bytes[..bytes.len().min(120)]).replace('\n', " ");
            return Err(CommandError {
                message: format!("Audio download was not an MP4 file. Response started with: {preview}"),
            });
        }
    } else if mime_type.contains("webm") {
        if bytes.len() < 4 || &bytes[0..4] != [0x1A, 0x45, 0xDF, 0xA3] {
            let preview = String::from_utf8_lossy(&bytes[..bytes.len().min(120)]).replace('\n', " ");
            return Err(CommandError {
                message: format!("Audio download was not a WebM file. Response started with: {preview}"),
            });
        }
    }
    Ok(())
}

/**
 * A short, log-safe look at bytes a decoder just rejected.
 *
 * `verify_audio_container` above only ever checks MP4 — a WebM/Opus response that is not
 * actually WebM sails through it untouched and is only ever caught once symphonia's probe
 * chokes on it, by which point the only trace left of *what* arrived is whatever this prints.
 * Both hex and a lossy UTF-8 decode: binary garbage reads as hex, but a wrong response is often
 * an HTML or JSON error page, which is unreadable as hex and exactly the case this exists for.
 */
fn bytes_preview(bytes: &[u8]) -> String {
    let head = &bytes[..bytes.len().min(32)];
    let hex: String = head.iter().map(|byte| format!("{byte:02x}")).collect();
    let text = String::from_utf8_lossy(&bytes[..bytes.len().min(120)]).replace('\n', " ");
    format!("{} bytes, starts hex={hex} text={text:?}", bytes.len())
}

/**
 * Fills a published buffer with sequential range requests.
 *
 * Chunks land in order and the condvar wakes readers as each piece arrives. A failure marks the
 * buffer and wakes waiters so readers get EOF / 503 promptly instead of hanging.
 *
 * `slot` is the native-audio load slot this fill belongs to (see `LOAD_GENERATION`), `None` for
 * the media-server path. Checked at every point that would otherwise spend time on a track
 * nobody wants any more, so a superseded fill gives up `PLAYBACK_FILL_LOCK` promptly instead of
 * running its retries and fallback to completion first.
 */
enum ChunkStreamOutcome {
    Eof { received: usize },
    ReadError(CommandError),
    BadContainer,
    Aborted,
}

async fn stream_response_chunks_into_buffer(
    mut response: reqwest::Response,
    url: &str,
    mime_type: &str,
    track_id: &str,
    buffer: &Arc<MediaBufferHandle>,
    slot: Option<(usize, u64)>,
    chunk_index: usize,
    max_append_bytes: Option<usize>,
    verified_container: &mut bool,
    confirmed_health: &mut bool,
    record_health_on_success: bool,
) -> ChunkStreamOutcome {
    let mut received = 0usize;
    loop {
        if fill_superseded(slot, buffer) || buffer.lock().map(|g| g.failed).unwrap_or(true) {
            return ChunkStreamOutcome::Aborted;
        }
        match tokio::time::timeout(Duration::from_secs(10), response.chunk()).await {
            Ok(Ok(Some(chunk_bytes))) => {
                let slice = match max_append_bytes {
                    Some(limit) => {
                        let remaining = limit.saturating_sub(received);
                        &chunk_bytes[..chunk_bytes.len().min(remaining)]
                    }
                    None => &chunk_bytes[..],
                };
                if slice.is_empty() {
                    continue;
                }
                received += slice.len();
                let mut container_error = false;
                let mut reached_health = false;
                if let Ok(mut guard) = buffer.lock() {
                    guard.append_chunk_bytes(chunk_index, slice);
                    let contiguous = guard.contiguous_len();
                    let total_len = guard.total;
                    if chunk_index == 0
                        && !*verified_container
                        && (contiguous >= 16 || (total_len > 0 && contiguous >= total_len))
                    {
                        let head_bytes = guard.read(0, contiguous.min(131072).saturating_sub(1));
                        if verify_audio_container(&head_bytes, mime_type).is_err() {
                            container_error = true;
                        } else {
                            *verified_container = true;
                        }
                    }
                    if record_health_on_success
                        && !*confirmed_health
                        && (contiguous >= DIRECT_CLIENT_HEALTH_THRESHOLD_BYTES
                            || (total_len > 0 && contiguous >= total_len))
                    {
                        *confirmed_health = true;
                        reached_health = true;
                    }
                    buffer.notify_all();
                }
                if container_error {
                    eprintln!(
                        "[internal][tauri][warn] fill_media_buffer bad container track_id={}",
                        track_id
                    );
                    cooldown_direct_client_for_url(url);
                    return ChunkStreamOutcome::BadContainer;
                }
                if reached_health {
                    confirm_direct_client_health_for_url(url);
                }
            }
            Ok(Ok(None)) => {
                let mut container_error = false;
                let mut reached_health = false;
                if let Ok(guard) = buffer.lock() {
                    let contiguous = guard.contiguous_len();
                    let total_len = guard.total;
                    if chunk_index == 0 && !*verified_container && contiguous > 0 {
                        let head_bytes = guard.read(0, contiguous.min(131072).saturating_sub(1));
                        if verify_audio_container(&head_bytes, mime_type).is_err() {
                            container_error = true;
                        } else {
                            *verified_container = true;
                        }
                    }
                    if record_health_on_success
                        && !*confirmed_health
                        && total_len > 0
                        && contiguous >= total_len
                    {
                        *confirmed_health = true;
                        reached_health = true;
                    }
                }
                if container_error {
                    eprintln!(
                        "[internal][tauri][warn] fill_media_buffer bad container track_id={}",
                        track_id
                    );
                    cooldown_direct_client_for_url(url);
                    return ChunkStreamOutcome::BadContainer;
                }
                if reached_health {
                    confirm_direct_client_health_for_url(url);
                }
                return ChunkStreamOutcome::Eof { received };
            }
            Ok(Err(err)) => {
                return ChunkStreamOutcome::ReadError(cache_error(format!(
                    "audio stream read error: {err}"
                )));
            }
            Err(_) => {
                return ChunkStreamOutcome::ReadError(cache_error(
                    "audio stream chunk read timed out",
                ));
            }
        }
    }
}

async fn fill_media_buffer(
    url: String,
    track_id: String,
    cookie: Option<String>,
    mime_type: String,
    buffer: Arc<MediaBufferHandle>,
    ranges: Vec<(usize, usize)>,
    slot: Option<(usize, u64)>,
) {
    let fail = |buffer: &Arc<MediaBufferHandle>| {
        buffer.mark_failed();
    };

    /*
     * Held for the whole fill, both ranges and the fallback.
     *
     * `playback_ranges` removed the fan-out *within* a track after googlevideo was found to
     * refuse ranges whenever several are in flight on one session — always the later ones,
     * never the first. What it could not fix from where it sat is the fan-out *across* tracks:
     * `warmNextTrack` starts the next track's fill the moment the current one loads, so two
     * fills raced roughly 15 ms apart and the playing track's tail range came back 403. The
     * whole-file fallback, issued while the other fill was still going, was refused in turn,
     * and the track died.
     *
     * The warmed track waits, which is the right way round: it is an optimisation, and the one
     * making sound is not.
     */
    let _fill_permit = PLAYBACK_FILL_LOCK.acquire().await;

    // The wait for the permit above is where a superseded fill most likely spent its time —
    // recheck now, before spending a request on a track that moved on while this was queued.
    if fill_superseded(slot, &buffer) {
        eprintln!(
            "[internal][tauri][info] fill_media_buffer superseded before start track_id={}",
            track_id
        );
        fail(&buffer);
        return;
    }

    let Ok(request_url) = url::Url::parse(&url) else {
        fail(&buffer);
        return;
    };
    let has_signed_clen = signed_content_length(&request_url).is_some();
    let local_address = signed_googlevideo_local_address(&request_url);
    let mut client = match offline_http_client(&request_url) {
        Ok(client) => client,
        Err(_) => {
            fail(&buffer);
            return;
        }
    };

    let ranges_len = ranges.len();
    let mut verified_container = false;
    let mut confirmed_health = false;

    for (index, (start, end)) in ranges.into_iter().enumerate() {
        if buffer.lock().map(|guard| guard.failed).unwrap_or(true) || fill_superseded(slot, &buffer) {
            eprintln!(
                "[internal][tauri][info] fill_media_buffer abandoned track_id={}",
                track_id
            );
            fail(&buffer);
            return;
        }

        let expected_bytes = end.saturating_sub(start) + 1;
        let mut received_chunk_bytes = 0usize;
        let mut backoff = PLAYBACK_RETRY_BACKOFF;
        let mut last_error: CommandError = cache_error("range never attempted");
        let mut success = false;

        for attempt in 0..PLAYBACK_RANGE_ATTEMPTS {
            if fill_superseded(slot, &buffer) {
                fail(&buffer);
                return;
            }
            if attempt > 0 {
                tokio::time::sleep(backoff).await;
                backoff *= 2;
                // Rebuild a fresh client so retries never reuse a dead post-sleep pooled socket.
                if let Ok(fresh_client) = build_pooled_audio_client(local_address) {
                    client = fresh_client;
                }
            }

            let req_start = start.saturating_add(received_chunk_bytes);
            if req_start > end {
                success = true;
                break;
            }
            let ranged = audio_url_with_range(&url, req_start as u64, end as u64);

            match tokio::time::timeout(
                Duration::from_secs(12),
                googlevideo_audio_request(&client, &ranged, cookie.as_deref()).send(),
            )
            .await
            {
                Ok(Ok(response)) if response.status().is_success() => {
                    let remaining_limit = Some(expected_bytes.saturating_sub(received_chunk_bytes));
                    match stream_response_chunks_into_buffer(
                        response,
                        &url,
                        &mime_type,
                        &track_id,
                        &buffer,
                        slot,
                        index,
                        remaining_limit,
                        &mut verified_container,
                        &mut confirmed_health,
                        true,
                    )
                    .await
                    {
                        ChunkStreamOutcome::Eof { received } => {
                            received_chunk_bytes += received;
                        }
                        ChunkStreamOutcome::ReadError(err) => {
                            last_error = err;
                            if let Ok(mut guard) = buffer.lock() {
                                if let Some(chunk_len) = guard.chunks.get(index).and_then(|c| c.as_ref().map(|b| b.len())) {
                                    received_chunk_bytes = chunk_len;
                                }
                                if received_chunk_bytes == 0 {
                                    guard.clear_chunk(index);
                                    buffer.notify_all();
                                }
                            }
                            continue;
                        }
                        ChunkStreamOutcome::BadContainer | ChunkStreamOutcome::Aborted => {
                            fail(&buffer);
                            return;
                        }
                    }
                    if received_chunk_bytes == 0 {
                        last_error = cache_error(format!(
                            "incomplete audio range (0/{expected_bytes} bytes)"
                        ));
                        if let Ok(mut guard) = buffer.lock() {
                            guard.clear_chunk(index);
                            buffer.notify_all();
                        }
                        continue;
                    }
                    if has_signed_clen && received_chunk_bytes < expected_bytes {
                        last_error = cache_error(format!(
                            "incomplete audio range ({received_chunk_bytes}/{expected_bytes} bytes)"
                        ));
                        // Keep received bytes and resume the remaining sub-range on retry.
                        continue;
                    }

                    success = true;
                    break;
                }
                Ok(Ok(response)) => {
                    let status = response.status();
                    last_error = cache_error(format!("range returned {status}"));
                    if status.is_client_error() {
                        received_chunk_bytes = 0;
                        if let Ok(mut guard) = buffer.lock() {
                            guard.clear_chunk(index);
                            buffer.notify_all();
                        }
                    }
                }
                Ok(Err(error)) => {
                    last_error = cache_error(format!("audio range request failed: {error}"));
                }
                Err(_) => {
                    last_error = cache_error("audio range connect/headers timed out");
                }
            }
        }

        if !success {
            if buffer.lock().map(|guard| guard.failed).unwrap_or(true) || fill_superseded(slot, &buffer) {
                fail(&buffer);
                return;
            }
            cooldown_direct_client_for_url(&url);
            let (contiguous, total_len) = buffer
                .lock()
                .map(|guard| (guard.contiguous_len(), guard.total))
                .unwrap_or((0, 0));
            if total_len > 0 && contiguous >= total_len {
                return;
            }
            eprintln!(
                "[internal][tauri][warn] fill_media_buffer chunk {} failed ({}) falling back to incremental stream offset={} track_id={}",
                index, last_error.message, contiguous, track_id
            );
            let fallback_client = build_pooled_audio_client(local_address).unwrap_or_else(|_| client.clone());
            let fallback_url = if total_len > 0 && (contiguous > 0 || ranges_len > 1) {
                audio_url_with_range(&url, contiguous as u64, (total_len - 1) as u64)
            } else {
                url.clone()
            };
            match tokio::time::timeout(
                Duration::from_secs(12),
                googlevideo_audio_request(&fallback_client, &fallback_url, cookie.as_deref()).send(),
            )
            .await
            {
                Ok(Ok(response)) if response.status().is_success() => {
                    let limit = (total_len > 0).then(|| total_len.saturating_sub(contiguous));
                    match stream_response_chunks_into_buffer(
                        response,
                        &url,
                        &mime_type,
                        &track_id,
                        &buffer,
                        slot,
                        index,
                        limit,
                        &mut verified_container,
                        &mut confirmed_health,
                        false,
                    )
                    .await
                    {
                        ChunkStreamOutcome::Eof { received } => {
                            let final_contiguous = buffer
                                .lock()
                                .map(|guard| guard.contiguous_len())
                                .unwrap_or(0);
                            let missing_tail = has_signed_clen && total_len > 0 && final_contiguous < total_len;
                            if (received == 0 && final_contiguous == 0) || !verified_container || missing_tail {
                                fail(&buffer);
                            }
                        }
                        _ => fail(&buffer),
                    }
                }
                _ => fail(&buffer),
            }
            return;
        }
    }
}

/* ---------------------------------------------------------------------------------------- *
 * Native audio engine
 *
 * The `<audio>` path above hands bytes to the webview over loopback HTTP and lets Chromium
 * decode them. These commands hand the same bytes to symphonia instead, so nothing leaves the
 * Rust process — no media server round trip, no second copy of the song in the renderer, and
 * two real decks to fade between. `audio.rs` owns the decoding and output; this layer only
 * resolves a source into something readable and forwards the request.
 * ---------------------------------------------------------------------------------------- */

/**
 * Where a track's bytes come from. The three cases the player actually has.
 *
 * Each variant carries its **own** `rename_all`. The container attribute renames the *variants*
 * — which is what matches `kind: "stream"` — and does nothing at all to the fields inside them,
 * so with only the outer one this asked the frontend for `mime_type` and rejected every load
 * with "missing field `mime_type`". `rename_all_fields` would also work; this spells it out per
 * variant so a serde downgrade cannot quietly take it away again.
 */
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub(crate) enum NativeAudioSource {
    /// A signed googlevideo URL, decoded as it downloads.
    #[serde(rename_all = "camelCase")]
    Stream {
        url: String,
        mime_type: String,
        cookie: Option<String>,
        #[serde(default)]
        content_length: Option<u64>,
        #[serde(default)]
        loudness_db: Option<f32>,
    },
    /// A track already in the offline store.
    #[serde(rename_all = "camelCase")]
    Offline { track_id: String, mime_type: String },
    /// A file the user pointed at a music folder.
    #[serde(rename_all = "camelCase")]
    File { path: String },
}

/**
 * Opens a source as a blocking reader.
 *
 * The streaming case is the interesting one: it publishes an empty buffer sized from the URL's
 * own `clen`, starts the same ranged fill the media server uses, and returns a reader over it
 * straight away. The decoder then reads the container header out of the head chunk while the
 * rest is still arriving — which is the whole difference from the `<audio>` path, where the
 * body had to be published before an element could be pointed at it.
 *
 * `standby` picks the load slot for `LOAD_GENERATION`: this load's fill becomes the one worth
 * waiting for in its slot, and whatever fill was previously running there — a track that has
 * since died, been skipped, or already played out — is now free to abandon instead of running
 * its retries and fallback to completion.
 */
fn open_native_audio_reader(
    app: &tauri::AppHandle,
    track_id: &str,
    source: NativeAudioSource,
    standby: bool,
) -> Result<NativeAudioReader, CommandError> {
    match source {
        NativeAudioSource::Stream {
            url,
            mime_type,
            cookie,
            content_length,
            ..
        } => {
            let request_url = url::Url::parse(&url)
                .map_err(|error| cache_error(format!("audio URL parse failed: {error}")))?;
            let total = signed_content_length(&request_url)
                .or(content_length)
                .unwrap_or(0) as usize;
            if total == 0 {
                return Err(cache_error("audio URL declared no length"));
            }

            let ranges = stream_ranges_for_url(&request_url, total);
            let buffer = MediaBufferHandle::new(MediaBuffer::pending(total, ranges.len()));
            let slot_index = standby as usize;
            if !standby {
                // Loading a new active track invalidates any stale standby download holding
                // PLAYBACK_FILL_LOCK so it yields immediately to the active track.
                LOAD_GENERATION[1].fetch_add(1, Ordering::SeqCst);
            }
            let generation = LOAD_GENERATION[slot_index].fetch_add(1, Ordering::SeqCst) + 1;
            tauri::async_runtime::spawn(fill_media_buffer(
                url,
                track_id.to_string(),
                cookie,
                mime_type.clone(),
                Arc::clone(&buffer),
                ranges,
                Some((slot_index, generation)),
            ));
            Ok(NativeAudioReader {
                reader: Box::new(audio::BufferReader::new(Arc::clone(&buffer))),
                mime_type,
                buffer: Some(buffer),
            })
        }
        NativeAudioSource::Offline { track_id, mime_type } => {
            let path = offline_entry_path(app, &track_id)?;
            let mut file = File::open(&path)
                .map_err(|error| cache_error(format!("offline read failed: {error}")))?;
            Ok(NativeAudioReader {
                mime_type: sniffed_mime(&mut file, mime_type, &track_id),
                reader: Box::new(file),
                buffer: None,
            })
        }
        NativeAudioSource::File { path } => {
            let path = PathBuf::from(path);
            // Re-validated here rather than trusted from the frontend, exactly as
            // `local_audio_read` does — this is the same trust boundary.
            if !path.is_file() || !is_local_audio_file(&path) {
                return Err(cache_error("local audio file is unavailable."));
            }
            // The extension is the only codec hint a local file carries, and it is a claim
            // rather than a fact — the bytes below get the final say.
            let declared = local_audio_mime_type(&path).to_string();
            let mut file = File::open(&path)
                .map_err(|error| cache_error(format!("local audio read failed: {error}")))?;
            let label = path.file_name().and_then(|name| name.to_str()).unwrap_or("file");
            Ok(NativeAudioReader {
                mime_type: sniffed_mime(&mut file, declared, label),
                reader: Box::new(file),
                buffer: None,
            })
        }
    }
}

/**
 * The container a stored body really is, preferring its own bytes over what was declared.
 *
 * Only for things already on disk. A *stream* keeps its declared type: that came from the format
 * selection which produced the very URL being fetched, so it cannot drift, and sniffing it would
 * mean waiting on the network before choosing a decoder.
 */
fn sniffed_mime(
    file: &mut File,
    declared: String,
    label: &str,
) -> String {
    match container_sniff::sniff_container_mime(file) {
        Ok(Some(sniffed)) if sniffed != declared => {
            eprintln!(
                "[internal][tauri][info] container sniffed {} declared={} actual={}",
                label, declared, sniffed
            );
            sniffed.to_string()
        }
        Ok(_) => declared,
        // Unreadable here means unreadable for the decoder too; let that report it.
        Err(_) => declared,
    }
}

/**
 * A reader, plus the buffer behind it when one is still filling.
 *
 * The buffer comes back so a *failed* decode can abandon the download. Without it a track whose
 * codec symphonia cannot handle still pulled its whole body over the network — and, worse, held
 * `PLAYBACK_FILL_LOCK` while doing it, so every refusal delayed the next real load.
 */
struct NativeAudioReader {
    /// `MediaSource` is `Read + Seek + Send + Sync` plus a length — exactly what symphonia's
    /// probe needs and a superset of what rodio's decoder does, so one box serves both.
    reader: Box<dyn symphonia::core::io::MediaSource>,
    /// The declared codec, which is what decides *which* decoder gets the box.
    mime_type: String,
    buffer: Option<Arc<MediaBufferHandle>>,
}



/**
 * Decodes a track onto a deck.
 *
 * `standby` loads it onto the idle deck instead of the playing one, which is what
 * `native_audio_transition` later swaps to. Returns the duration actually decoded, falling back
 * to the provider's when the container declares none — Opus in WebM usually does not.
 *
 * The decode runs on a blocking pool thread, not on the audio thread: building a decoder reads
 * the container header, and for a stream that means waiting on the network. Doing it here keeps
 * the audio thread free to go on reporting the position of the track that is still playing.
 */
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
async fn wait_for_buffer_health(
    buffer: &Arc<MediaBufferHandle>,
    min_bytes: usize,
    timeout: Duration,
) -> bool {
    let buf = Arc::clone(buffer);
    tauri::async_runtime::spawn_blocking(move || {
        let deadline = Instant::now() + timeout;
        let Ok(mut guard) = buf.lock() else {
            return false;
        };
        loop {
            if guard.failed {
                return false;
            }
            let total = guard.total;
            let target = if total > 0 { min_bytes.min(total) } else { min_bytes };
            let contiguous = guard.contiguous_len();
            if total > 0 && contiguous >= target {
                return true;
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            let wait_slice = remaining.min(Duration::from_millis(250));
            match buf.wait_timeout(guard, wait_slice) {
                Ok((next_guard, _)) => guard = next_guard,
                Err(_) => return false,
            }
        }
    })
    .await
    .unwrap_or(false)
}

pub(crate) async fn native_audio_load_internal(
    app: &tauri::AppHandle,
    state: &audio::NativeAudio,
    track_id: String,
    source: NativeAudioSource,
    duration_sec: Option<f64>,
    standby: Option<bool>,
) -> Result<f64, CommandError> {
    native_audio_load_impl(app, state, track_id, source, duration_sec, standby, 0).await
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) async fn native_audio_load_verified_fallback(
    app: &tauri::AppHandle,
    state: &audio::NativeAudio,
    track_id: String,
    source: NativeAudioSource,
    duration_sec: Option<f64>,
    standby: Option<bool>,
    min_healthy_bytes: usize,
) -> Result<f64, CommandError> {
    native_audio_load_impl(
        app,
        state,
        track_id,
        source,
        duration_sec,
        standby,
        min_healthy_bytes,
    )
    .await
}

async fn native_audio_load_impl(
    app: &tauri::AppHandle,
    state: &audio::NativeAudio,
    track_id: String,
    source: NativeAudioSource,
    duration_sec: Option<f64>,
    standby: Option<bool>,
    min_healthy_bytes: usize,
) -> Result<f64, CommandError> {
    let loudness_db = match &source {
        NativeAudioSource::Stream { loudness_db, .. } => *loudness_db,
        _ => None,
    };
    let NativeAudioReader { reader, mime_type, buffer } =
        open_native_audio_reader(app, &track_id, source, standby.unwrap_or(false))?;
    let started_at = Instant::now();

    let decoded = tauri::async_runtime::spawn_blocking(move || {
        /*
         * Opus goes to libopus on desktop platforms, everything else to rodio.
         */
        #[cfg(not(target_os = "android"))]
        if opus_source::is_opus(&mime_type) {
            return opus_source::OpusSource::new(reader, &mime_type).map(equalized);
        }

        let clean_mime = mime_type.split(';').next().unwrap_or(&mime_type).trim();
        let hint_ext = if clean_mime.contains("mp4") {
            Some("mp4")
        } else if clean_mime.contains("webm") || clean_mime.contains("mkv") {
            Some("webm")
        } else if clean_mime.contains("ogg") {
            Some("ogg")
        } else if clean_mime.contains("mp3") || clean_mime.contains("mpeg") {
            Some("mp3")
        } else if clean_mime.contains("flac") {
            Some("flac")
        } else if clean_mime.contains("wav") {
            Some("wav")
        } else {
            None
        };

        let mut builder = rodio::Decoder::builder().with_data(reader);
        if !clean_mime.is_empty() {
            builder = builder.with_mime_type(clean_mime);
        }
        if let Some(ext) = hint_ext {
            builder = builder.with_hint(ext);
        }

        builder
            .build()
            .map(equalized)
            .map_err(|error| format!("audio decode failed: {error}"))
    })
    .await
    .map_err(|error| cache_error(format!("audio decode task failed: {error}")))?;

    /*
     * A decode that failed has no reader left, so the fill behind it is downloading a body
     * nobody will ever read. Marking the buffer stops it at its next range and, more to the
     * point, gives up the fill permit — otherwise a run of undecodable tracks queues a run of
     * pointless downloads in front of the next one that would have played.
     */
    let (decoded, decoded_duration) = match decoded {
        Ok(decoded) => decoded,
        Err(message) => {
            // Read before `failed` is set — the preview is what actually arrived, and setting
            // the flag first would not change these bytes, only make the intent read backwards.
            let preview = buffer.as_ref().and_then(|buffer| {
                let guard = buffer.lock().ok()?;
                let available = guard.contiguous_len();
                Some(bytes_preview(&guard.read(0, available.saturating_sub(1))))
            });
            if let Some(buffer) = &buffer {
                buffer.mark_failed();
            }
            eprintln!(
                "[internal][tauri][warn] native_audio_load decode failed track_id={} error={} preview=[{}]",
                track_id, message, preview.as_deref().unwrap_or("no stream buffer"),
            );
            return Err(cache_error(message));
        }
    };

    /*
     * The deck's window onto its own download.
     *
     * A deck is reported loaded as soon as the decoder can read the container header out of the
     * head chunk, while the rest of the file is still arriving. If that fill then fails — and
     * googlevideo refuses individual ranges often enough that it does — the deck still holds a
     * real source with a real duration, and nothing about it looks wrong until it is played and
     * stops after a few seconds. Handing the deck a probe is what lets `HasStandby` and
     * `Transition` refuse it instead of swapping into a track that cannot finish.
     *
     * Offline and local files pass `None`: their bytes are already on disk, so there is no
     * fill to fail.
     */
    let on_promote: Option<audio::DeckPromote> = buffer.as_ref().map(|buffer| {
        let buf = Arc::clone(buffer);
        Arc::new(move || buf.promote_to_active()) as audio::DeckPromote
    });
    let waiting_on_network: Option<audio::DeckNetworkWait> = buffer.as_ref().map(|buffer| {
        let buf = Arc::clone(buffer);
        Arc::new(move || buf.is_waiting_on_network()) as audio::DeckNetworkWait
    });
    let health: Option<audio::DeckHealth> = buffer.as_ref().map(|buffer| {
        let buf = Arc::clone(buffer);
        Arc::new(move || buf.lock().map(|guard| !guard.failed).unwrap_or(false))
            as audio::DeckHealth
    });

    if min_healthy_bytes > 0 {
        if let Some(ref buf) = buffer {
            if !wait_for_buffer_health(buf, min_healthy_bytes, Duration::from_secs(5)).await {
                buf.mark_failed();
                return Err(cache_error("fallback stream failed buffer health check"));
            }
        }
    }

    let duration = audio::request(state, |reply| audio::Command::Load {
        track_id: track_id.clone(),
        source: decoded,
        fallback_duration_sec: duration_sec.unwrap_or(0.0),
        decoded_duration_sec: decoded_duration,
        loudness_db,
        standby: standby.unwrap_or(false),
        health,
        waiting_on_network,
        on_promote,
        reply,
    })
    .map_err(cache_error)?
    .map_err(cache_error)?;

    eprintln!(
        "[internal][tauri][info] native_audio_load track_id={} standby={} duration_sec={} decode_ms={}",
        track_id,
        standby.unwrap_or(false),
        duration,
        started_at.elapsed().as_millis()
    );
    Ok(duration)
}

#[tauri::command]
async fn native_audio_load(
    app: tauri::AppHandle,
    state: tauri::State<'_, audio::NativeAudio>,
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
    track_id: String,
    source: NativeAudioSource,
    duration_sec: Option<f64>,
    standby: Option<bool>,
) -> Result<f64, CommandError> {
    let is_standby = standby.unwrap_or(false);
    let duration = native_audio_load_internal(
        &app,
        &state,
        track_id.clone(),
        source,
        duration_sec,
        Some(is_standby),
    )
    .await?;
    if !is_standby {
        queue.on_js_load_or_transition(&track_id, duration, false);
    }
    Ok(duration)
}

/**
 * Puts the equaliser and a limiter between a decoded stream and its deck.
 *
 * The limiter is not decoration. Ten bands boosted 12 dB is far more headroom than a normalised
 * track has, and without it the sum clips into distortion that sounds like a broken decoder
 * rather than like an equaliser set too high. rodio ships one, so this is a line.
 *
 * The duration is read *before* wrapping: it is what the caller reports back to the frontend,
 * and reading it through two adapters is one more place for it to go missing.
 */
fn equalized<S>(source: S) -> (audio::BoxedSource, Option<f64>)
where
    S: rodio::Source + Send + 'static,
{
    let duration = source.total_duration().map(|value| value.as_secs_f64());
    // EqualizedSource already enforces a transparent 0.985 ceiling when flat (bit-exact below)
    // and soft-knee 0.88 limiting when EQ gains are active. Stacking rodio's default -1 dBFS /
    // 4 dB-knee limiter on top compressed peaks starting at -3 dBFS and dulled dynamics.
    let shaped = equalizer::EqualizedSource::new(source);
    (Box::new(shaped) as audio::BoxedSource, duration)
}

/// The ten band gains and the preamp, in dB. Applies to whatever is playing, immediately.
#[tauri::command]
fn native_audio_set_equalizer(preamp_db: f32, bands_db: Vec<f32>) -> Result<(), CommandError> {
    if bands_db.len() != equalizer::BAND_COUNT {
        return Err(cache_error(format!(
            "equaliser expects {} bands, got {}",
            equalizer::BAND_COUNT,
            bands_db.len()
        )));
    }
    let mut values =
        equalizer::EqualizerValues { preamp_db, bands_db: [0.0; equalizer::BAND_COUNT] };
    values.bands_db.copy_from_slice(&bands_db);
    equalizer::set_values(values);
    Ok(())
}

#[tauri::command]
fn native_audio_set_reverb(
    enabled: bool,
    mix: f32,
    room_size: f32,
    damping: f32,
) -> Result<(), CommandError> {
    equalizer::set_reverb_values(equalizer::ReverbValues {
        enabled,
        mix,
        room_size,
        damping,
    });
    Ok(())
}

#[tauri::command]
fn native_audio_set_normalization(
    state: tauri::State<'_, audio::NativeAudio>,
    enabled: bool,
) -> Result<(), CommandError> {
    state
        .send(audio::Command::SetNormalization(enabled))
        .map_err(cache_error)
}

#[tauri::command]
fn native_audio_set_sleep_timer(
    state: tauri::State<'_, audio::NativeAudio>,
    duration_ms: Option<u64>,
    fade_ms: Option<u64>,
) -> Result<(), CommandError> {
    state
        .send(audio::Command::SetSleepTimer {
            duration_ms,
            fade_ms: fade_ms.unwrap_or(10_000),
        })
        .map_err(cache_error)
}

#[tauri::command]
fn native_audio_play(
    state: tauri::State<'_, audio::NativeAudio>,
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
) -> Result<(), CommandError> {
    audio::request(&state, audio::Command::Play)
        .map_err(cache_error)?
        .map_err(cache_error)?;
    queue.on_js_play();
    Ok(())
}

#[tauri::command]
fn native_audio_pause(
    state: tauri::State<'_, audio::NativeAudio>,
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
) -> Result<(), CommandError> {
    queue.on_js_pause_or_stop(false);
    state.send(audio::Command::Pause).map_err(cache_error)
}

#[tauri::command]
fn native_audio_stop(
    state: tauri::State<'_, audio::NativeAudio>,
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
    clear_background: Option<bool>,
) -> Result<(), CommandError> {
    if clear_background.unwrap_or(false) {
        queue.on_js_pause_or_stop(true);
    } else {
        queue.on_js_prepare_track_switch();
    }
    state.send(audio::Command::Stop).map_err(cache_error)
}

#[tauri::command]
fn native_audio_seek(
    state: tauri::State<'_, audio::NativeAudio>,
    position_sec: f64,
) -> Result<(), CommandError> {
    audio::request(&state, |reply| audio::Command::Seek {
        seconds: position_sec,
        reply,
    })
    .map_err(cache_error)?
    .map_err(cache_error)
}

#[tauri::command]
fn native_audio_set_volume(
    state: tauri::State<'_, audio::NativeAudio>,
    volume: f32,
    muted: bool,
) -> Result<(), CommandError> {
    state
        .send(audio::Command::Volume { volume, muted })
        .map_err(cache_error)
}

/**
 * Playback speed.
 *
 * ponytail: this resamples, so it transposes — a song at 1.25x plays a little sharp, where the
 * `<audio>` element corrected the pitch for free. Rate is a podcast feature in a music app and
 * defaults to 1, so it buys a time-stretcher's worth of DSP for very few listeners. Add
 * `signalsmith-stretch` between the decoder and the sink if it turns out to matter.
 */
#[tauri::command]
fn native_audio_set_rate(
    state: tauri::State<'_, audio::NativeAudio>,
    rate: f32,
) -> Result<(), CommandError> {
    state.send(audio::Command::Rate(rate)).map_err(cache_error)
}

/// Hands playback to the standby deck, over an equal-power crossfade when `fade_ms` is above
/// zero and in a single step when it is not. False means nothing was preloaded and the caller
/// should load normally.
#[tauri::command]
fn native_audio_transition(
    state: tauri::State<'_, audio::NativeAudio>,
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
    track_id: String,
    fade_ms: u64,
) -> Result<bool, CommandError> {
    let tid = track_id.clone();
    let swapped = audio::request(&state, |reply| audio::Command::Transition {
        track_id,
        fade_ms,
        reply,
    })
    .map_err(cache_error)?;
    if swapped {
        let active_dur = audio::request(&state, audio::Command::QueryDuration)
            .unwrap_or(0.0)
            .max(0.0);
        queue.on_js_load_or_transition(&tid, active_dur, true);
    }
    Ok(swapped)
}

#[tauri::command]
fn native_audio_has_standby(
    state: tauri::State<'_, audio::NativeAudio>,
    track_id: String,
) -> Result<bool, CommandError> {
    audio::request(&state, |reply| audio::Command::HasStandby { track_id, reply })
        .map_err(cache_error)
}

#[tauri::command]
fn native_audio_drop_standby(
    state: tauri::State<'_, audio::NativeAudio>,
) -> Result<(), CommandError> {
    state.send(audio::Command::DropStandby).map_err(cache_error)
}

/// Abandons the active deck's load without touching a standby that may already hold the next
/// track. See `Command::DropActive`.
#[tauri::command]
fn native_audio_drop_active(
    state: tauri::State<'_, audio::NativeAudio>,
) -> Result<(), CommandError> {
    state.send(audio::Command::DropActive).map_err(cache_error)
}

#[tauri::command]
fn native_audio_sync_queue(
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
    payload: background_queue::NativeQueueSyncPayload,
) -> Result<(), CommandError> {
    queue.sync_queue(payload);
    Ok(())
}

#[tauri::command]
fn native_audio_begin_transition(
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
    track_id: Option<String>,
) -> Result<u64, CommandError> {
    Ok(queue.begin_js_transition(track_id))
}

#[tauri::command]
fn native_audio_get_sync_state(
    state: tauri::State<'_, audio::NativeAudio>,
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
) -> Result<background_queue::BackgroundPlaybackSyncState, CommandError> {
    let pos = audio::request(&state, audio::Command::QueryPosition).unwrap_or(0.0);
    Ok(queue.snapshot(pos))
}

#[tauri::command]
fn native_audio_ack_sync_state(
    queue: tauri::State<'_, background_queue::BackgroundQueueManager>,
    native_advance_count: u64,
) -> Result<(), CommandError> {
    queue.ack_sync_state(native_advance_count);
    Ok(())
}

#[tauri::command]
fn native_provide_stream_source(
    request_id: String,
    source: Option<NativeAudioSource>,
) -> Result<(), CommandError> {
    background_queue::complete_js_stream_resolve(&request_id, source);
    Ok(())
}

/// Devices cpal can currently see, for the output-device picker in Settings.
#[tauri::command]
fn native_audio_list_output_devices() -> Result<Vec<audio::AudioOutputDevice>, CommandError> {
    audio::list_output_devices().map_err(cache_error)
}

/// Switches the device the Rust engine plays to, by the `id` `native_audio_list_output_devices`
/// reported. `id: None` is the OS default. See `NativeAudio::set_output_device` for what this
/// does before playback has started versus during it — the latter clears both decks, so the
/// frontend reloads whatever was playing.
#[tauri::command]
fn native_audio_set_output_device(
    state: tauri::State<'_, audio::NativeAudio>,
    id: Option<String>,
) -> Result<(), CommandError> {
    state.set_output_device(id).map_err(cache_error)
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
async fn fetch_direct_youtube_audio_candidate(
    client: &reqwest::Client,
    video_id: &str,
    attempt_name: &str,
    api_url: &str,
    context: serde_json::Value,
    client_name: &str,
) -> Option<(String, String, Option<u64>, Option<f32>)> {
    let client_version = context
        .get("client")
        .and_then(|c| c.get("clientVersion"))
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let user_agent = context
        .get("client")
        .and_then(|c| c.get("userAgent"))
        .and_then(|v| v.as_str())
        .unwrap_or("Mozilla/5.0")
        .to_string();
    let body = serde_json::json!({
        "context": context,
        "videoId": video_id,
        "racyCheckOk": true,
        "contentCheckOk": true
    });
    let body_str = serde_json::to_string(&body).ok()?;
    let mut request = client
        .post(api_url)
        .timeout(Duration::from_secs(8))
        .header("Content-Type", "application/json")
        .header("User-Agent", user_agent)
        .header("Accept", "application/json")
        .header("X-YouTube-Client-Name", client_name)
        .header("X-YouTube-Client-Version", client_version);
    if client_name == "7" {
        request = request
            .header("Referer", "https://www.youtube.com/")
            .header("Origin", "https://www.youtube.com");
    }
    let resp = request
        .body(body_str)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let resp_text = resp.text().await.ok()?;
    let json = serde_json::from_str::<serde_json::Value>(&resp_text).ok()?;
    if json
        .get("playabilityStatus")
        .and_then(|p| p.get("status"))
        .and_then(|s| s.as_str())
        != Some("OK")
    {
        return None;
    }
    let formats = json
        .get("streamingData")
        .and_then(|sd| sd.get("adaptiveFormats"))
        .and_then(|af| af.as_array())?;
    let loudness_db = json
        .get("playerConfig")
        .and_then(|pc| pc.get("audioConfig"))
        .and_then(|ac| ac.get("loudnessDb"))
        .and_then(|v| v.as_f64())
        .map(|v| v as f32)
        .filter(|v| v.is_finite());

    let mut best_url: Option<String> = None;
    let mut best_mime: Option<String> = None;
    let mut best_clen: Option<u64> = None;
    let mut best_rank: (u8, u8, u8, u64, u64, u8) = (0, 0, 0, 0, 0, 0);

    for fmt in formats {
        let Some(obj) = fmt.as_object() else { continue };
        let Some(url) = obj.get("url").and_then(|u| u.as_str()) else { continue };
        let Some(mime_str) = obj.get("mimeType").and_then(|m| m.as_str()) else { continue };
        let lower_mime = mime_str.to_ascii_lowercase();
        if !lower_mime.starts_with("audio/")
            || lower_mime.contains("ec-3")
            || lower_mime.contains("ac-3")
        {
            continue;
        }
        #[cfg(target_os = "android")]
        if !lower_mime.starts_with("audio/mp4") || lower_mime.contains("opus") {
            continue;
        }
        let clen_val = obj
            .get("contentLength")
            .and_then(|v| v.as_str().and_then(|s| s.parse::<u64>().ok()).or_else(|| v.as_u64()))
            .or_else(|| url::Url::parse(url).ok().and_then(|u| signed_content_length(&u)));
        if clen_val.unwrap_or(0) == 0 {
            continue;
        }
        let is_default_track = obj
            .get("audioTrack")
            .and_then(|at| at.get("audioIsDefault"))
            .and_then(|v| v.as_bool())
            .map(u8::from)
            .unwrap_or(1);
        let not_drc = u8::from(
            !obj.get("isDrc").and_then(|v| v.as_bool()).unwrap_or(false)
                && !obj
                    .get("xtags")
                    .and_then(|v| v.as_str())
                    .is_some_and(|x| x.to_ascii_lowercase().contains("drc")),
        );
        let not_he_aac = u8::from(!lower_mime.contains("mp4a.40.5"));
        let bitrate = obj
            .get("bitrate")
            .and_then(|b| b.as_u64())
            .filter(|&b| b > 0)
            .or_else(|| obj.get("averageBitrate").and_then(|b| b.as_u64()))
            .unwrap_or(0);
        let sample_rate = obj
            .get("audioSampleRate")
            .and_then(|v| v.as_str().and_then(|s| s.parse::<u64>().ok()).or_else(|| v.as_u64()))
            .unwrap_or(0);
        let opus_bonus = u8::from(lower_mime.contains("opus"));
        let rank = (is_default_track, not_drc, not_he_aac, bitrate, sample_rate, opus_bonus);
        if best_url.is_none() || rank > best_rank {
            best_url = Some(url.to_string());
            best_mime = Some(
                mime_str
                    .split(';')
                    .next()
                    .unwrap_or("audio/mp4")
                    .trim()
                    .to_string(),
            );
            best_clen = clen_val;
            best_rank = rank;
        }
    }

    best_url.map(|url| {
        eprintln!(
            "[internal][tauri][info] resolve_direct_youtube_audio_stream candidate video_id={} client={} bitrate={}",
            video_id, attempt_name, best_rank.3
        );
        (
            url,
            best_mime.unwrap_or_else(|| "audio/mp4".to_string()),
            best_clen,
            loudness_db,
        )
    })
}

const DIRECT_YOUTUBE_CLIENT_COOLDOWN: Duration = Duration::from_secs(5 * 60);
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const DIRECT_YOUTUBE_CLIENT_ORDER: [&str; 4] = ["ANDROID_VR", "iOS", "ANDROID", "TV"];

static DIRECT_YOUTUBE_CLIENT_FAILURES: std::sync::OnceLock<Mutex<HashMap<&'static str, Instant>>> =
    std::sync::OnceLock::new();

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn plan_direct_youtube_clients(
    failures: &mut HashMap<&'static str, Instant>,
    now: Instant,
) -> (Vec<&'static str>, bool) {
    failures.retain(|_, failed_at| {
        now.saturating_duration_since(*failed_at) < DIRECT_YOUTUBE_CLIENT_COOLDOWN
    });
    let non_cooled: Vec<&'static str> = DIRECT_YOUTUBE_CLIENT_ORDER
        .iter()
        .copied()
        .filter(|key| !failures.contains_key(key))
        .collect();
    if !non_cooled.is_empty() {
        return (non_cooled, false);
    }
    let mut cooled: Vec<(&'static str, Instant, usize)> = DIRECT_YOUTUBE_CLIENT_ORDER
        .iter()
        .copied()
        .enumerate()
        .map(|(idx, key)| (key, failures.get(key).copied().unwrap_or(now), idx))
        .collect();
    cooled.sort_by_key(|&(_, failed_at, idx)| (failed_at, idx));
    (cooled.into_iter().map(|(key, _, _)| key).collect(), true)
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
fn sort_cooled_direct_clients(
    failures: &HashMap<&'static str, Instant>,
    keys: Vec<&'static str>,
    now: Instant,
) -> Vec<&'static str> {
    let mut items: Vec<(&'static str, Instant, usize)> = keys
        .into_iter()
        .enumerate()
        .map(|(idx, key)| (key, failures.get(key).copied().unwrap_or(now), idx))
        .collect();
    items.sort_by_key(|&(_, failed_at, idx)| (failed_at, idx));
    items.into_iter().map(|(key, _, _)| key).collect()
}

fn record_direct_client_outcome_in_map(
    failures: &mut HashMap<&'static str, Instant>,
    client_key: &'static str,
    succeeded: bool,
    now: Instant,
) {
    if succeeded {
        failures.remove(client_key);
    } else {
        failures.insert(client_key, now);
    }
}

fn record_direct_client_outcome(client_key: &'static str, succeeded: bool) {
    let map = DIRECT_YOUTUBE_CLIENT_FAILURES.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        record_direct_client_outcome_in_map(&mut guard, client_key, succeeded, Instant::now());
    }
}

fn direct_client_key_from_url(url: &str) -> Option<&'static str> {
    let parsed = url::Url::parse(url).ok()?;
    let client_val = parsed
        .query_pairs()
        .find(|(key, _)| key == "c")
        .map(|(_, value)| value.into_owned())?;
    match client_val.as_str() {
        "ANDROID_VR" => Some("ANDROID_VR"),
        "IOS" => Some("iOS"),
        "ANDROID" => Some("ANDROID"),
        "TVHTML5" => Some("TV"),
        _ => None,
    }
}

pub(crate) fn cooldown_direct_client_for_url(url: &str) {
    if let Some(client_key) = direct_client_key_from_url(url) {
        record_direct_client_outcome(client_key, false);
    }
}

fn confirm_direct_client_health_for_url(url: &str) {
    if let Some(client_key) = direct_client_key_from_url(url) {
        record_direct_client_outcome(client_key, true);
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
async fn query_direct_clients_in_order(
    client: &reqwest::Client,
    video_id: &str,
    client_keys: &[&'static str],
) -> Vec<(String, String, Option<u64>, Option<f32>)> {
    let queries = client_keys.iter().copied().map(|client_key| async move {
        let (attempt_name, context, client_name) = match client_key {
            "ANDROID_VR" => ("YouTube ANDROID_VR", create_android_vr_context(), "28"),
            "iOS" => ("YouTube iOS", create_ios_context(), "5"),
            "ANDROID" => ("YouTube ANDROID", create_android_context(), "3"),
            "TV" => ("YouTube TV", create_tv_context(), "7"),
            _ => return None,
        };
        let res = fetch_direct_youtube_audio_candidate(
            client,
            video_id,
            attempt_name,
            YOUTUBE_PLAYER_API_URL,
            context,
            client_name,
        )
        .await;
        // Only mark failed when JSON resolution fails; stream health (>= 256 KB) clears cooldown.
        if res.is_none() {
            record_direct_client_outcome(client_key, false);
        }
        res
    });
    futures_util::future::join_all(queries)
        .await
        .into_iter()
        .flatten()
        .collect()
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) async fn resolve_direct_youtube_audio_candidates(
    video_id: &str,
) -> Result<Vec<(String, String, Option<u64>, Option<f32>)>, CommandError> {
    let client = shared_proxy_client()?;
    let now = Instant::now();
    let (planned, all_cooled, cooled_fallback) = {
        let map = DIRECT_YOUTUBE_CLIENT_FAILURES.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(mut guard) = map.lock() {
            let (planned, all_cooled) = plan_direct_youtube_clients(&mut guard, now);
            let remaining: Vec<&'static str> = if all_cooled {
                Vec::new()
            } else {
                let rem: Vec<&'static str> = DIRECT_YOUTUBE_CLIENT_ORDER
                    .iter()
                    .copied()
                    .filter(|k| !planned.contains(k))
                    .collect();
                sort_cooled_direct_clients(&guard, rem, now)
            };
            (planned, all_cooled, remaining)
        } else {
            (DIRECT_YOUTUBE_CLIENT_ORDER.to_vec(), false, Vec::new())
        }
    };

    let mut results = query_direct_clients_in_order(client, video_id, &planned).await;
    if results.is_empty() && !all_cooled && !cooled_fallback.is_empty() {
        results = query_direct_clients_in_order(client, video_id, &cooled_fallback).await;
    }

    if results.is_empty() {
        Err(cache_error("no direct YouTube audio stream available"))
    } else {
        Ok(results)
    }
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) async fn resolve_direct_youtube_audio_stream(
    video_id: &str,
) -> Result<(String, String, Option<u64>, Option<f32>), CommandError> {
    resolve_direct_youtube_audio_candidates(video_id)
        .await?
        .into_iter()
        .next()
        .ok_or_else(|| cache_error("no direct YouTube audio stream available"))
}

fn parse_clock_duration_sec(text: &str) -> f64 {
    let mut total = 0.0f64;
    for part in text.trim().split(':') {
        let Ok(v) = part.trim().parse::<f64>() else {
            return 0.0;
        };
        total = total * 60.0 + v;
    }
    total
}

#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub(crate) async fn resolve_direct_youtube_next_tracks(
    seed_video_id: &str,
) -> Result<Vec<background_queue::BackgroundQueueTrack>, CommandError> {
    let client = shared_proxy_client()?;
    let body = serde_json::json!({
        "context": create_web_remix_context(),
        "playlistId": format!("RDAMVM{seed_video_id}"),
        "videoId": seed_video_id,
        "isAudioOnly": true
    });
    let body_str = serde_json::to_string(&body)
        .map_err(|e| cache_error(format!("youtube next serialize failed: {e}")))?;
    let resp = client
        .post("https://music.youtube.com/youtubei/v1/next?prettyPrint=false")
        .timeout(Duration::from_secs(12))
        .header("Content-Type", "application/json")
        .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36")
        .header("X-YouTube-Client-Name", "67")
        .header("X-YouTube-Client-Version", "1.20250506.00.00")
        .header("Origin", "https://music.youtube.com")
        .header("Referer", "https://music.youtube.com/")
        .body(body_str)
        .send()
        .await
        .map_err(|e| cache_error(format!("youtube next request failed: {e}")))?;

    if !resp.status().is_success() {
        return Err(cache_error(format!("youtube next returned {}", resp.status())));
    }

    let resp_text = resp
        .text()
        .await
        .map_err(|e| cache_error(format!("youtube next read failed: {e}")))?;
    let json: serde_json::Value = serde_json::from_str(&resp_text)
        .map_err(|e| cache_error(format!("youtube next json parse failed: {e}")))?;

    let contents = json
        .get("contents")
        .and_then(|c| c.get("singleColumnMusicWatchNextResultsRenderer"))
        .and_then(|s| s.get("tabbedRenderer"))
        .and_then(|t| t.get("watchNextTabbedResultsRenderer"))
        .and_then(|w| w.get("tabs"))
        .and_then(|tabs| tabs.as_array())
        .and_then(|tabs| tabs.first())
        .and_then(|t| t.get("tabRenderer"))
        .and_then(|tr| tr.get("content"))
        .and_then(|c| c.get("musicQueueRenderer"))
        .and_then(|m| m.get("content"))
        .and_then(|c| c.get("playlistPanelRenderer"))
        .and_then(|p| p.get("contents"))
        .and_then(|c| c.as_array())
        .ok_or_else(|| cache_error("youtube next missing playlist panel"))?;

    let mut tracks = Vec::new();
    for item in contents {
        let Some(renderer) = item.get("playlistPanelVideoRenderer") else {
            continue;
        };
        let Some(vid) = renderer.get("videoId").and_then(|v| v.as_str()) else {
            continue;
        };
        if vid == seed_video_id {
            continue;
        }
        let title = renderer
            .get("title")
            .and_then(|t| t.get("runs"))
            .and_then(|r| r.as_array())
            .map(|runs| {
                runs.iter()
                    .filter_map(|r| r.get("text").and_then(|t| t.as_str()))
                    .collect::<String>()
            })
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Unknown Track".to_string());
        let artist = renderer
            .get("longBylineText")
            .or_else(|| renderer.get("shortBylineText"))
            .and_then(|b| b.get("runs"))
            .and_then(|r| r.as_array())
            .and_then(|runs| runs.first())
            .and_then(|r| r.get("text"))
            .and_then(|t| t.as_str())
            .unwrap_or("Unknown Artist")
            .to_string();
        let duration_sec = renderer
            .get("lengthText")
            .and_then(|l| l.get("runs"))
            .and_then(|r| r.as_array())
            .map(|runs| {
                runs.iter()
                    .filter_map(|r| r.get("text").and_then(|t| t.as_str()))
                    .collect::<String>()
            })
            .map(|s| parse_clock_duration_sec(&s))
            .unwrap_or(0.0);
        let artwork_url = renderer
            .get("thumbnail")
            .and_then(|t| t.get("thumbnails"))
            .and_then(|arr| arr.as_array())
            .and_then(|arr| arr.last())
            .and_then(|t| t.get("url"))
            .and_then(|u| u.as_str())
            .map(|s| s.to_string());

        tracks.push(background_queue::BackgroundQueueTrack {
            track_id: vid.to_string(),
            title,
            artist,
            artwork_url,
            duration_sec,
            source: None,
        });
    }

    Ok(tracks)
}

#[tauri::command]
async fn fetch_youtube_music_audio(video_id: String) -> Result<AudioPayload, CommandError> {
    let started_at = Instant::now();
    eprintln!(
        "[internal][tauri][info] fetch_youtube_music_audio start video_id={}",
        video_id
    );

    let client = reqwest::Client::new();

    // Mobile and TV clients are preferred because they are more likely to
    // return direct media URLs that do not require player-JavaScript deciphering.
    let api_attempts = vec![
        ("YouTube iOS", YOUTUBE_PLAYER_API_URL, create_ios_context()),
        (
            "YouTube ANDROID",
            YOUTUBE_PLAYER_API_URL,
            create_android_context(),
        ),
        ("YouTube TV", YOUTUBE_PLAYER_API_URL, create_tv_context()),
        ("YouTube WEB", YOUTUBE_PLAYER_API_URL, create_web_context()),
        (
            "YouTube Music WEB_REMIX",
            YOUTUBE_MUSIC_PLAYER_API_URL,
            create_web_remix_context(),
        ),
    ];

    let mut failures = Vec::new();
    for (attempt_name, api_url, context) in api_attempts {
        eprintln!(
            "[internal][tauri][info] fetch_youtube_music_audio trying {} video_id={}",
            attempt_name, video_id
        );

        match try_youtube_api(&client, &api_url, &context, &video_id, &attempt_name).await {
            Ok(audio_bytes) => {
                eprintln!(
                    "[internal][tauri][info] fetch_youtube_music_audio success video_id={} attempt={} bytes={} duration_ms={}",
                    video_id,
                    attempt_name,
                    audio_bytes.body_base64.len(),
                    started_at.elapsed().as_millis()
                );
                return Ok(audio_bytes);
            }
            Err(error) => {
                eprintln!(
                    "[internal][tauri][error] fetch_youtube_music_audio attempt failed video_id={} attempt={} error={}",
                    video_id, attempt_name, error.message
                );
                failures.push(format!("{attempt_name}: {}", error.message));
            }
        }
    }

    eprintln!(
        "[internal][tauri][error] fetch_youtube_music_audio all attempts failed video_id={}",
        video_id
    );
    Err(CommandError {
        message: format!("all YouTube API attempts failed: {}", failures.join("; ")),
    })
}

fn create_web_remix_context() -> serde_json::Value {
    serde_json::json!({
        "client": {
            "clientName": "WEB_REMIX",
            "clientVersion": "1.20250506.00.00",
            "hl": "en",
            "gl": "US",
            "platform": "DESKTOP",
            "osName": "Windows",
            "osVersion": "10.0",
            "browserName": "Chrome",
            "browserVersion": "135.0.0.0",
            "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"
        }
    })
}

fn create_web_context() -> serde_json::Value {
    serde_json::json!({
        "client": {
            "clientName": "WEB",
            "clientVersion": "2.20260206.01.00",
            "hl": "en",
            "gl": "US",
            "platform": "DESKTOP",
            "osName": "Windows",
            "osVersion": "10.0",
            "browserName": "Chrome",
            "browserVersion": "135.0.0.0",
            "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"
        }
    })
}

fn create_ios_context() -> serde_json::Value {
    serde_json::json!({
        "client": {
            "clientName": "IOS",
            "clientVersion": "20.11.6",
            "hl": "en",
            "gl": "US",
            "deviceModel": "iPhone10,4",
            "osName": "iPhone",
            "osVersion": "16.7.7.20H330",
            "userAgent": "com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)"
        }
    })
}

fn create_android_context() -> serde_json::Value {
    serde_json::json!({
        "client": {
            "clientName": "ANDROID",
            "clientVersion": "21.03.36",
            "hl": "en",
            "gl": "US",
            "platform": "MOBILE",
            "osName": "Android",
            "osVersion": "16",
            "androidSdkVersion": 36,
            "userAgent": "com.google.android.youtube/21.03.36(Linux; U; Android 16; en_US; SM-S908E Build/TP1A.220624.014) gzip"
        }
    })
}

fn create_android_vr_context() -> serde_json::Value {
    serde_json::json!({
        "client": {
            "clientName": "ANDROID_VR",
            "clientVersion": "1.62.27",
            "hl": "en",
            "gl": "US",
            "deviceMake": "Oculus",
            "deviceModel": "Quest 3",
            "osName": "Android",
            "osVersion": "12L",
            "androidSdkVersion": 32,
            "userAgent": "com.google.android.apps.youtube.vr.oculus/1.62.27 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
        }
    })
}

fn create_tv_context() -> serde_json::Value {
    serde_json::json!({
        "client": {
            "clientName": "TVHTML5",
            "clientVersion": "7.20260311.12.00",
            "hl": "en",
            "gl": "US",
            "platform": "TV",
            "osName": "Linux",
            "userAgent": "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version"
        }
    })
}

async fn try_youtube_api(
    client: &reqwest::Client,
    api_url: &str,
    context: &serde_json::Value,
    video_id: &str,
    attempt_name: &str,
) -> Result<AudioPayload, CommandError> {
    let request_body = serde_json::json!({
        "context": context,
        "videoId": video_id,
        "racyCheckOk": true,
        "contentCheckOk": true
    });

    let request_body_str = serde_json::to_string(&request_body).map_err(|error| CommandError {
        message: format!("json serialize failed: {error}"),
    })?;

    let referer = if attempt_name.contains("Music") {
        "https://music.youtube.com/"
    } else {
        "https://www.youtube.com/"
    };

    let user_agent = if attempt_name.contains("iOS") {
        "com.google.ios.youtube/20.11.6 (iPhone10,4; U; CPU iOS 16_7_7 like Mac OS X)"
    } else if attempt_name.contains("ANDROID") {
        "com.google.android.youtube/21.03.36(Linux; U; Android 16; en_US; SM-S908E Build/TP1A.220624.014) gzip"
    } else if attempt_name.contains("TV") {
        "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version"
    } else {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36"
    };
    let client_name = if attempt_name.contains("iOS") {
        "5"
    } else if attempt_name.contains("ANDROID") {
        "3"
    } else if attempt_name.contains("Music") {
        "67"
    } else if attempt_name.contains("TV") {
        "7"
    } else {
        "1"
    };
    let client_version = context
        .get("client")
        .and_then(|client| client.get("clientVersion"))
        .and_then(|version| version.as_str())
        .unwrap_or_default();

    eprintln!(
        "[internal][tauri][debug] YOUTUBE API REQUEST - {} url={} body_bytes={}",
        attempt_name,
        api_url,
        request_body_str.len()
    );

    let response = client
        .post(api_url)
        .header("Content-Type", "application/json")
        .header("User-Agent", user_agent)
        .header("Accept", "application/json")
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("X-YouTube-Client-Name", client_name)
        .header("X-YouTube-Client-Version", client_version)
        .header("Referer", referer)
        .header("Origin", referer.trim_end_matches('/'))
        .body(request_body_str)
        .send()
        .await
        .map_err(|error| CommandError {
            message: format!("api request failed: {error}"),
        })?;

    let response_status = response.status();
    let response_text = response.text().await.map_err(|error| CommandError {
        message: format!("response read failed: {error}"),
    })?;
    if !response_status.is_success() {
        let response_preview = response_text.chars().take(500).collect::<String>();
        return Err(CommandError {
            message: format!("api request returned {response_status}: {response_preview}"),
        });
    }

    eprintln!(
        "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - response_bytes={}",
        attempt_name,
        response_text.len()
    );

    let response_json: serde_json::Value =
        serde_json::from_str(&response_text).map_err(|error| CommandError {
            message: format!("json parse failed: {error}"),
        })?;
    let visitor_data = response_json
        .get("responseContext")
        .and_then(|context| context.get("visitorData"))
        .and_then(|value| value.as_str());

    // LOG PARSED RESPONSE STRUCTURE
    eprintln!(
        "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - PARSED STRUCTURE",
        attempt_name
    );
    eprintln!(
        "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - TOP LEVEL KEYS: {:?}",
        attempt_name,
        response_json
            .as_object()
            .map(|obj| obj.keys().collect::<Vec<_>>())
            .unwrap_or_default()
    );

    // Check for playability status first
    if let Some(playability_status) = response_json.get("playabilityStatus") {
        let status = playability_status
            .get("status")
            .and_then(|value| value.as_str())
            .unwrap_or("unknown");
        let reason = playability_status
            .get("reason")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        eprintln!(
            "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - PLAYABILITY STATUS status={} has_reason={}",
            attempt_name, status, !reason.is_empty()
        );

        if status != "OK" {
            eprintln!(
                "[internal][tauri][warn] YOUTUBE API RESPONSE - {} - VIDEO NOT PLAYABLE: status={} has_reason={}",
                attempt_name, status, !reason.is_empty()
            );
            return Err(CommandError {
                message: format!("video not playable: {status}"),
            });
        }
    }

    // Check for video details
    if let Some(video_details) = response_json.get("videoDetails") {
        let duration_seconds = video_details
            .get("lengthSeconds")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        eprintln!(
            "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - VIDEO DETAILS has_title={} duration_seconds={}",
            attempt_name,
            video_details.get("title").is_some(),
            duration_seconds
        );
    }

    // Check for streaming data existence
    let has_streaming_data = response_json.get("streamingData").is_some();
    eprintln!(
        "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - HAS STREAMING DATA: {}",
        attempt_name, has_streaming_data
    );

    if has_streaming_data {
        if let Some(streaming_data) = response_json.get("streamingData") {
            eprintln!(
                "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - STREAMING DATA KEYS: {:?}",
                attempt_name,
                streaming_data
                    .as_object()
                    .map(|obj| obj.keys().collect::<Vec<_>>())
                    .unwrap_or_default()
            );

            // Log adaptive formats if they exist
            if let Some(adaptive_formats) = streaming_data.get("adaptiveFormats") {
                if let Some(formats_array) = adaptive_formats.as_array() {
                    eprintln!(
                        "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - ADAPTIVE FORMATS COUNT: {}",
                        attempt_name,
                        formats_array.len()
                    );

                    // Count audio vs video formats
                    let mut audio_count = 0;
                    let mut video_count = 0;
                    let mut audio_with_url = 0;
                    let mut video_with_url = 0;

                    for format in formats_array {
                        if let Some(format_obj) = format.as_object() {
                            if let Some(mime_type) =
                                format_obj.get("mimeType").and_then(|m| m.as_str())
                            {
                                if mime_type.contains("audio") {
                                    audio_count += 1;
                                    if format_obj.get("url").is_some() {
                                        audio_with_url += 1;
                                    }
                                } else if mime_type.contains("video") {
                                    video_count += 1;
                                    if format_obj.get("url").is_some() {
                                        video_with_url += 1;
                                    }
                                }
                            }
                        }
                    }

                    eprintln!(
                        "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - FORMAT SUMMARY: audio_total={}, audio_with_url={}, video_total={}, video_with_url={}",
                        attempt_name,
                        audio_count,
                        audio_with_url,
                        video_count,
                        video_with_url
                    );
                }
            }

            // Log regular formats if they exist
            if let Some(formats) = streaming_data.get("formats") {
                if let Some(formats_array) = formats.as_array() {
                    eprintln!(
                        "[internal][tauri][debug] YOUTUBE API RESPONSE - {} - REGULAR FORMATS COUNT: {}",
                        attempt_name,
                        formats_array.len()
                    );
                }
            }
        }
    }

    // Look for streaming data in the response
    let streaming_data = response_json
        .get("streamingData")
        .and_then(|sd| sd.get("adaptiveFormats"))
        .and_then(|af| af.as_array())
        .ok_or_else(|| {
            eprintln!(
                "[internal][tauri][error] YOUTUBE API RESPONSE - {} - NO STREAMING DATA FOUND",
                attempt_name
            );
            CommandError {
                message: "no streaming data found".to_string(),
            }
        })?;

    // Ciphered formats require YouTube's player JavaScript. This backend only
    // accepts direct URLs instead of sending an invalid encrypted signature.
    let mut best_audio_url: Option<String> = None;
    let mut best_mime_type: Option<String> = None;
    let mut best_is_mp4 = false;
    let mut best_bitrate: u32 = 0;

    for format in streaming_data {
        if let Some(format_obj) = format.as_object() {
            if let (Some(mime_type), Some(bitrate)) = (
                format_obj.get("mimeType"),
                format_obj.get("bitrate").and_then(|b| b.as_u64()),
            ) {
                if let Some(mime_str) = mime_type.as_str() {
                    let is_mp4 = mime_str.starts_with("audio/mp4");
                    let is_better = is_mp4 && !best_is_mp4
                        || is_mp4 == best_is_mp4 && bitrate > best_bitrate as u64;
                    if mime_str.starts_with("audio/") && is_better {
                        if let Some(url) = format_obj.get("url").and_then(|u| u.as_str()) {
                            best_audio_url = Some(url.to_string());
                            best_mime_type = Some(
                                mime_str
                                    .split(';')
                                    .next()
                                    .unwrap_or("audio/mp4")
                                    .to_string(),
                            );
                            best_is_mp4 = is_mp4;
                            best_bitrate = bitrate as u32;
                        }
                    }
                }
            }
        }
    }

    let audio_url = best_audio_url.ok_or_else(|| CommandError {
        message: "no suitable audio format found".to_string(),
    })?;
    let mime_type = best_mime_type.unwrap_or_else(|| "audio/mp4".to_string());

    eprintln!(
        "[internal][tauri][debug] Attempting to download audio from URL (first 200 chars): {}",
        audio_url.chars().take(200).collect::<String>()
    );

    let audio_url_parsed = url::Url::parse(&audio_url).map_err(|error| CommandError {
        message: format!("audio URL parse failed: {error}"),
    })?;
    if signed_googlevideo_local_address(&audio_url_parsed).is_some() {
        eprintln!(
            "[internal][tauri][info] fetch_youtube_music_audio forcing signed IP family attempt={}",
            attempt_name
        );
    }
    let audio_client = offline_http_client(&audio_url_parsed)?;

    // Download the audio
    let mut audio_request = audio_client
        .get(&audio_url)
        .header("User-Agent", user_agent)
        .header("Accept", "*/*")
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("Accept-Encoding", "identity;q=1, *;q=0")
        .header("Range", "bytes=0-");

    if let Some(visitor_data) = visitor_data {
        audio_request = audio_request.header("X-Goog-Visitor-Id", visitor_data);
    }

    if !attempt_name.contains("iOS") && !attempt_name.contains("ANDROID") {
        audio_request = audio_request
            .header("Referer", referer)
            .header("Origin", referer.trim_end_matches('/'))
            .header("Sec-Fetch-Dest", "audio")
            .header("Sec-Fetch-Mode", "no-cors")
            .header("Sec-Fetch-Site", "cross-site");
    }

    let audio_response = audio_request.send().await.map_err(|error| CommandError {
        message: format!("download failed: {error}"),
    })?;

    if !audio_response.status().is_success() {
        return Err(CommandError {
            message: format!("download returned {}", audio_response.status()),
        });
    }

    let audio_body = audio_response.bytes().await.map_err(|error| CommandError {
        message: format!("download body read failed: {error}"),
    })?;

    Ok(AudioPayload {
        body_base64: STANDARD.encode(audio_body),
        mime_type,
    })
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64;
            !v4.is_loopback()
                && !v4.is_private()
                && !v4.is_link_local()
                && !v4.is_unspecified()
                && !v4.is_broadcast()
                && !v4.is_multicast()
                && !v4.is_documentation()
                && !is_cgnat
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_public_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            let is_ula = (seg0 & 0xfe00) == 0xfc00;
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            !v6.is_loopback()
                && !v6.is_unspecified()
                && !v6.is_multicast()
                && !is_ula
                && !is_link_local
        }
    }
}

fn is_allowed_proxy_url(url: &url::Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let normalized = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if normalized.is_empty()
        || normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized.ends_with(".internal")
    {
        return false;
    }
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        return is_public_ip(ip);
    }
    true
}

fn proxy_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > 5 || !is_allowed_proxy_url(attempt.url()) {
            attempt.stop()
        } else {
            attempt.follow()
        }
    })
}

static SHARED_PROXY_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

fn build_proxy_client(local_address: Option<IpAddr>) -> Result<reqwest::Client, CommandError> {
    let mut builder = reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36")
        .connect_timeout(Duration::from_secs(10))
        .tcp_keepalive(Duration::from_secs(15))
        .pool_idle_timeout(Duration::from_secs(25))
        .pool_max_idle_per_host(4)
        .redirect(proxy_redirect_policy());
    if let Some(addr) = local_address {
        builder = builder.local_address(addr);
    }
    builder.build().map_err(|error| CommandError {
        message: format!("HTTP client creation failed: {error}"),
    })
}

fn build_proxy_request(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    timeout: Duration,
    headers: &HashMap<String, String>,
    body_bytes: Option<&[u8]>,
) -> reqwest::RequestBuilder {
    let mut request = client.request(method, url).timeout(timeout);
    for (key, value) in headers {
        request = request.header(key, value);
    }
    if let Some(bytes) = body_bytes {
        request = request.body(bytes.to_vec());
    }
    request
}

fn shared_proxy_client() -> Result<&'static reqwest::Client, CommandError> {
    if let Some(client) = SHARED_PROXY_CLIENT.get() {
        return Ok(client);
    }
    let client = build_proxy_client(None)?;
    let _ = SHARED_PROXY_CLIENT.set(client);
    SHARED_PROXY_CLIENT.get().ok_or_else(|| CommandError {
        message: "HTTP client initialization failed".to_string(),
    })
}

#[tauri::command]
async fn proxy_http_request(
    app: tauri::AppHandle,
    jar: tauri::State<'_, YoutubeCookieJar>,
    account_lock: tauri::State<'_, AccountStoreLock>,
    mut input: ProxyHttpRequestInput,
) -> Result<ProxyHttpResponse, CommandError> {
    let started_at = Instant::now();
    let request_url = url::Url::parse(&input.url).map_err(|error| CommandError {
        message: format!("invalid URL: {error}"),
    })?;
    if !is_allowed_proxy_url(&request_url) {
        return Err(CommandError {
            message: "blocked proxy target URL".to_string(),
        });
    }
    let request_target = format!(
        "{}://{}{}",
        request_url.scheme(),
        request_url.host_str().unwrap_or("unknown"),
        request_url.path()
    );
    eprintln!(
        "[internal][tauri][info] proxy_http_request start method={} url={} headers={} has_body={}",
        input.method,
        request_target,
        input.headers.len(),
        input.body_base64.is_some()
    );

    /*
     * Outgoing cookies come from the jar, not from the caller.
     *
     * youtubei.js bakes the cookie into a session when the client is constructed, so a session
     * that has been alive for hours would otherwise keep replaying whatever was current when it
     * was built. Only requests that already carry a Cookie header are stamped: the download
     * client is deliberately anonymous and has to stay that way.
     */
    let youtube_host = is_youtube_cookie_host(&request_url);
    if youtube_host {
        let live_cookie = jar
            .0
            .lock()
            .ok()
            .and_then(|state| state.cookie.clone());
        if let Some(live_cookie) = live_cookie {
            if let Some(key) = input
                .headers
                .keys()
                .find(|key| key.eq_ignore_ascii_case("cookie"))
                .cloned()
            {
                input.headers.insert(key, live_cookie);
            }
        }
    }

    /*
     * One line, not one call per header.
     *
     * This used to `eprintln!` every header separately — 10-15 calls per request, each through
     * the macro that sanitizes, writes to stderr *and* takes a mutex to append to the log file
     * on disk. A search-heavy session (or a track load, which alone fires several proxied
     * requests) turned this into hundreds of synchronous disk writes for a debug dump the line
     * above it already summarizes the count of. Joining first pays that cost once per request
     * instead of once per header, with the same redaction.
     */
    if !input.headers.is_empty() {
        let header_summary = input
            .headers
            .iter()
            .map(|(key, value)| {
                let normalized_key = key.to_ascii_lowercase();
                let safe_value = if normalized_key == "authorization" || normalized_key == "cookie"
                {
                    "[redacted]"
                } else {
                    value.as_str()
                };
                format!("{key}={safe_value}")
            })
            .collect::<Vec<_>>()
            .join(", ");
        eprintln!("[internal][tauri][debug] proxy_http_request headers: {header_summary}");
    }
    let method = reqwest::Method::from_bytes(input.method.as_bytes()).map_err(|error| {
        eprintln!(
            "[internal][tauri][error] proxy_http_request invalid method={} error={}",
            input.method, error
        );
        CommandError {
            message: format!("invalid method: {error}"),
        }
    })?;

    let timeout = input
        .timeout_ms
        .map(Duration::from_millis)
        .unwrap_or(Duration::from_secs(20));

    let local_address = signed_googlevideo_local_address(&request_url);
    let owned_client: Option<reqwest::Client>;
    let client = if let Some(addr) = local_address {
        eprintln!(
            "[internal][tauri][info] proxy_http_request forcing signed IP family url={} family={}",
            request_target,
            if addr.is_ipv6() { "ipv6" } else { "ipv4" }
        );
        owned_client = Some(build_proxy_client(Some(addr))?);
        owned_client.as_ref().unwrap()
    } else {
        shared_proxy_client()?
    };

    let body_bytes = match input.body_base64 {
        Some(body_base64) => Some(STANDARD.decode(body_base64).map_err(|error| {
            eprintln!(
                "[internal][tauri][error] proxy_http_request body decode failed url={} error={}",
                request_target, error
            );
            CommandError {
                message: format!("invalid body encoding: {error}"),
            }
        })?),
        None => None,
    };

    let response = match build_proxy_request(
        client,
        method.clone(),
        &input.url,
        timeout,
        &input.headers,
        body_bytes.as_deref(),
    )
    .send()
    .await
    {
        Ok(resp) => resp,
        Err(error) if error.is_connect() || error.is_request() || error.is_timeout() => {
            eprintln!(
                "[internal][tauri][warn] proxy_http_request transient error, retrying with fresh client url={} error={}",
                request_target,
                error_cause_chain(&error)
            );
            tokio::time::sleep(Duration::from_millis(150)).await;
            let fresh_client = build_proxy_client(local_address)?;
            build_proxy_request(
                &fresh_client,
                method.clone(),
                &input.url,
                timeout,
                &input.headers,
                body_bytes.as_deref(),
            )
            .send()
            .await
            .map_err(|retry_error| {
                eprintln!(
                    "[internal][tauri][error] proxy_http_request retry failed url={} error={}",
                    request_target,
                    error_cause_chain(&retry_error)
                );
                CommandError {
                    message: format!("request failed: {}", error_cause_chain(&retry_error)),
                }
            })?
        }
        Err(error) => {
            // reqwest's own Display is just the top-level "error sending request for url" wrapper —
            // the actual cause (DNS failure, TLS handshake, connection refused/reset) lives in the
            // source chain underneath it and was getting dropped, leaving every network failure
            // indistinguishable in the log from every other one.
            eprintln!(
                "[internal][tauri][error] proxy_http_request request failed url={} error={}",
                request_target,
                error_cause_chain(&error)
            );
            return Err(CommandError {
                message: format!("request failed: {}", error_cause_chain(&error)),
            });
        }
    };

    let status = response.status().as_u16();
    let mut headers = HashMap::new();
    for (key, value) in response.headers() {
        if let Ok(value_str) = value.to_str() {
            headers.insert(key.to_string(), value_str.to_string());
        }
    }

    // Read before the map above flattens them: a response sets several cookies at once, and a
    // HashMap keeps only the last.
    let refreshed_cookie = if youtube_host {
        let set_cookies = response
            .headers()
            .get_all(reqwest::header::SET_COOKIE)
            .iter()
            .filter_map(|value| value.to_str().ok().map(str::to_string))
            .collect::<Vec<_>>();
        (!set_cookies.is_empty())
            .then(|| refresh_youtube_cookie_jar(&app, &jar, &account_lock, &set_cookies))
            .flatten()
    } else {
        None
    };

    let body = response.bytes().await.map_err(|error| {
        eprintln!(
            "[internal][tauri][error] proxy_http_request body read failed url={} error={}",
            request_target, error
        );
        CommandError {
            message: format!("read body failed: {error}"),
        }
    })?;

    if status >= 400 {
        eprintln!(
            "[internal][tauri][warn] proxy_http_request error_response method={} url={} status={} bytes={}",
            input.method,
            request_target,
            status,
            body.len()
        );
    }

    eprintln!(
        "[internal][tauri][info] proxy_http_request success method={} url={} status={} bytes={} duration_ms={}",
        input.method,
        request_target,
        status,
        body.len(),
        started_at.elapsed().as_millis()
    );

    Ok(ProxyHttpResponse {
        status,
        headers,
        body_base64: STANDARD.encode(body),
        cookie: refreshed_cookie,
    })
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn discord_rpc_update(
    discord_manager: tauri::State<
        '_,
        std::sync::Arc<std::sync::Mutex<discord_rpc::DiscordRpcManager>>,
    >,
    title: String,
    artist: String,
    album: String,
    artwork_url: Option<String>,
    song_url: Option<String>,
    artist_url: Option<String>,
    album_url: Option<String>,
    duration: u64,
    current_time: u64,
    is_playing: bool,
) -> Result<(), CommandError> {
    let data = discord_rpc::DiscordPresenceData {
        title,
        artist,
        album,
        artwork_url,
        song_url,
        artist_url,
        album_url,
        duration,
        current_time,
        is_playing,
    };

    match discord_manager.lock() {
        Ok(manager) => {
            if let Err(e) = manager.update_presence(data) {
                eprintln!("[internal][discord_rpc] failed to update presence: {}", e);
                // Don't return error - Discord might not be running
            }
        }
        Err(e) => {
            eprintln!("[internal][discord_rpc] failed to lock manager: {}", e);
        }
    }
    Ok(())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
fn discord_rpc_clear(
    discord_manager: tauri::State<
        '_,
        std::sync::Arc<std::sync::Mutex<discord_rpc::DiscordRpcManager>>,
    >,
) -> Result<(), CommandError> {
    match discord_manager.lock() {
        Ok(manager) => {
            if let Err(e) = manager.clear_presence() {
                eprintln!("[internal][discord_rpc] failed to clear presence: {}", e);
            }
        }
        Err(e) => {
            eprintln!("[internal][discord_rpc] failed to lock manager: {}", e);
        }
    }
    Ok(())
}


/// The compositor the app is running under, so the frontend can decide whether the
/// window manager already provides window management (tiling compositors) or the app
/// must draw its own buttons.
#[tauri::command]
fn desktop_environment() -> String {
    std::env::var("XDG_CURRENT_DESKTOP")
        .or_else(|_| std::env::var("XDG_SESSION_DESKTOP"))
        .unwrap_or_default()
}

/// Bridges Android background MediaPlaybackService actions (update/stop) from the web layer.
#[tauri::command]
fn android_media_service_action(
    _app: tauri::AppHandle,
    action: String,
    payload: serde_json::Value,
) -> Result<(), CommandError> {
    let _ = (action, payload);
    Ok(())
}

#[cfg(target_os = "android")]
static ANDROID_CONTEXT_INITIALIZED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "android")]
static ANDROID_MAIN_ACTIVITY_CLASS: OnceLock<jni::objects::GlobalRef> = OnceLock::new();

#[cfg(target_os = "android")]
static ANDROID_MEDIA_SERVICE_CLASS: OnceLock<jni::objects::GlobalRef> = OnceLock::new();

#[cfg(target_os = "android")]
pub(crate) fn android_clear_exception(env: &mut jni::JNIEnv<'_>) {
    if matches!(env.exception_check(), Ok(true)) {
        let _ = env.exception_clear();
    }
}

#[cfg(target_os = "android")]
fn load_app_class_from_context<'a>(
    env: &mut jni::JNIEnv<'a>,
    context: &jni::objects::JObject<'_>,
    dotted_name: &str,
    slash_name: &str,
) -> Option<jni::objects::GlobalRef> {
    if let Ok(cls) = env.find_class(slash_name) {
        if let Ok(global) = env.new_global_ref(cls) {
            return Some(global);
        }
    }
    android_clear_exception(env);

    // Native pthreads attach with the system BootClassLoader; fall back to the
    // Application's PathClassLoader via Context.getClassLoader().loadClass(...).
    if !context.is_null() {
        if let Ok(loader) = env
            .call_method(context, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])
            .and_then(|v| v.l())
        {
            if let Ok(jname) = env.new_string(dotted_name) {
                if let Ok(loaded) = env
                    .call_method(
                        &loader,
                        "loadClass",
                        "(Ljava/lang/String;)Ljava/lang/Class;",
                        &[jni::objects::JValue::Object(&jname)],
                    )
                    .and_then(|v| v.l())
                {
                    if let Ok(global) = env.new_global_ref(loaded) {
                        return Some(global);
                    }
                }
            }
        }
    }
    android_clear_exception(env);
    None
}

#[cfg(target_os = "android")]
pub(crate) fn android_cache_classes(
    env: &mut jni::JNIEnv<'_>,
    context: &jni::objects::JObject<'_>,
) {
    if ANDROID_MAIN_ACTIVITY_CLASS.get().is_none() {
        if let Some(cls) = load_app_class_from_context(
            env,
            context,
            "com.neno.desktop.MainActivity",
            "com/neno/desktop/MainActivity",
        ) {
            let _ = ANDROID_MAIN_ACTIVITY_CLASS.set(cls);
        }
    }
    if ANDROID_MEDIA_SERVICE_CLASS.get().is_none() {
        if let Some(cls) = load_app_class_from_context(
            env,
            context,
            "com.neno.desktop.MediaPlaybackService",
            "com/neno/desktop/MediaPlaybackService",
        ) {
            let _ = ANDROID_MEDIA_SERVICE_CLASS.set(cls);
        }
    }
}

#[cfg(target_os = "android")]
pub(crate) fn android_main_activity_class() -> Option<&'static jni::objects::GlobalRef> {
    ANDROID_MAIN_ACTIVITY_CLASS.get()
}

#[cfg(target_os = "android")]
pub(crate) fn android_media_service_class() -> Option<&'static jni::objects::GlobalRef> {
    ANDROID_MEDIA_SERVICE_CLASS.get()
}

#[cfg(target_os = "android")]
static ANDROID_OUTPUT_SAMPLE_RATE: std::sync::OnceLock<u32> = std::sync::OnceLock::new();

#[cfg(target_os = "android")]
pub(crate) fn android_output_sample_rate() -> Option<u32> {
    if let Some(&cached) = ANDROID_OUTPUT_SAMPLE_RATE.get() {
        return Some(cached);
    }
    let ctx = ndk_context::android_context();
    let vm_ptr = ctx.vm();
    let context_ptr = ctx.context();
    if vm_ptr.is_null() || context_ptr.is_null() {
        return None;
    }
    let vm = unsafe { jni::JavaVM::from_raw(vm_ptr as *mut jni::sys::JavaVM) }.ok()?;
    let mut env = vm.attach_current_thread().ok()?;
    let result = env
        .with_local_frame(16, |env| -> jni::errors::Result<Option<u32>> {
            // Borrowed global ref: wrap in ManuallyDrop immediately so early `?` returns never
            // drop it and invoke DeleteLocalRef on an ART GlobalRef.
            let context_obj = std::mem::ManuallyDrop::new(unsafe {
                jni::objects::JObject::from_raw(context_ptr as jni::sys::jobject)
            });
            let service_name = env.new_string("audio")?;
            let audio_mgr = env
                .call_method(
                    &*context_obj,
                    "getSystemService",
                    "(Ljava/lang/String;)Ljava/lang/Object;",
                    &[jni::objects::JValue::Object(&service_name)],
                )?
                .l();
            let Ok(audio_mgr) = audio_mgr else {
                android_clear_exception(env);
                return Ok(None);
            };
            if audio_mgr.is_null() {
                return Ok(None);
            }
            let prop_name = env.new_string("android.media.property.OUTPUT_SAMPLE_RATE")?;
            let rate_obj = env
                .call_method(
                    &audio_mgr,
                    "getProperty",
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[jni::objects::JValue::Object(&prop_name)],
                )
                .and_then(|v| v.l());
            let Ok(rate_obj) = rate_obj else {
                android_clear_exception(env);
                return Ok(None);
            };
            if rate_obj.is_null() {
                return Ok(None);
            }
            let jstr = jni::objects::JString::from(rate_obj);
            let parsed = env
                .get_string(&jstr)
                .ok()
                .and_then(|s| s.to_string_lossy().trim().parse::<u32>().ok())
                .filter(|&r| (44_100..=192_000).contains(&r));
            Ok(parsed)
        })
        .unwrap_or_else(|_| {
            android_clear_exception(&mut env);
            None
        });
    android_clear_exception(&mut env);
    if let Some(rate) = result {
        let _ = ANDROID_OUTPUT_SAMPLE_RATE.set(rate);
    }
    result
}

#[cfg(target_os = "android")]
pub fn ensure_android_context_initialized(
    vm_ptr: *mut std::ffi::c_void,
    context_ptr: *mut std::ffi::c_void,
) {
    if !ANDROID_CONTEXT_INITIALIZED.swap(true, std::sync::atomic::Ordering::SeqCst) {
        unsafe {
            ndk_context::initialize_android_context(vm_ptr, context_ptr);
        }
        eprintln!("[internal][tauri][info] ndk_context successfully initialized");
    } else {
        eprintln!("[internal][tauri][info] ndk_context already initialized, skipping");
    }
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_neno_desktop_MainActivity_initAndroidContext(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    context: jni::objects::JObject,
) {
    android_cache_classes(&mut env, &context);
    if let Ok(vm) = env.get_java_vm() {
        let vm_ptr = vm.get_java_vm_pointer() as *mut std::ffi::c_void;
        if let Ok(global_context) = env.new_global_ref(context) {
            let context_ptr = global_context.as_raw() as *mut std::ffi::c_void;
            std::mem::forget(global_context);
            ensure_android_context_initialized(vm_ptr, context_ptr);
        }
    }
    android_clear_exception(&mut env);
}

#[cfg(target_os = "android")]
fn handle_jni_media_command(
    env: &mut jni::JNIEnv<'_>,
    command: &jni::objects::JString<'_>,
) -> jni::sys::jboolean {
    let Ok(cmd_jstr) = env.get_string(command) else {
        android_clear_exception(env);
        return 0;
    };
    let cmd = cmd_jstr.to_string_lossy().into_owned();
    let Some(app) = APP_HANDLE.get() else {
        android_clear_exception(env);
        return 0;
    };
    let handled = tauri::async_runtime::block_on(background_queue::handle_native_media_command(
        app,
        &cmd,
    ));
    android_clear_exception(env);
    if handled { 1 } else { 0 }
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_neno_desktop_MainActivity_nativeMediaCommand(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    command: jni::objects::JString,
) -> jni::sys::jboolean {
    handle_jni_media_command(&mut env, &command)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_neno_desktop_MediaPlaybackService_initAndroidContext(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    context: jni::objects::JObject,
) {
    android_cache_classes(&mut env, &context);
    if let Ok(vm) = env.get_java_vm() {
        let vm_ptr = vm.get_java_vm_pointer() as *mut std::ffi::c_void;
        if let Ok(global_context) = env.new_global_ref(context) {
            let context_ptr = global_context.as_raw() as *mut std::ffi::c_void;
            std::mem::forget(global_context);
            ensure_android_context_initialized(vm_ptr, context_ptr);
        }
    }
    android_clear_exception(&mut env);
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_neno_desktop_MediaPlaybackService_nativeMediaCommand(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    command: jni::objects::JString,
) -> jni::sys::jboolean {
    handle_jni_media_command(&mut env, &command)
}

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "C" fn Java_com_zuno_desktop_MainActivity_initAndroidContext(
    mut env: jni::JNIEnv,
    _class: jni::objects::JClass,
    context: jni::objects::JObject,
) {
    android_cache_classes(&mut env, &context);
    if let Ok(vm) = env.get_java_vm() {
        let vm_ptr = vm.get_java_vm_pointer() as *mut std::ffi::c_void;
        if let Ok(global_context) = env.new_global_ref(context) {
            let context_ptr = global_context.as_raw() as *mut std::ffi::c_void;
            std::mem::forget(global_context);
            ensure_android_context_initialized(vm_ptr, context_ptr);
        }
    }
    android_clear_exception(&mut env);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let discord_manager =
        std::sync::Arc::new(std::sync::Mutex::new(discord_rpc::DiscordRpcManager::new()));

    #[allow(unused_mut)]
    let mut context = tauri::generate_context!();
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default();


    // Single-instance enforcement: desktop-only. Android OS manages single-instance itself.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        show_main_window(app);
    }));

    // Discord RPC: desktop-only — Discord has no IPC on Android.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.manage(discord_manager);

    // Autostart: desktop-only — Android has its own launch lifecycle.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.plugin(tauri_plugin_autostart::Builder::new().build());

    #[allow(unused_mut)]
    let mut builder = builder
        .manage(CacheLock(Mutex::new(())))
        .manage(AppSettingsLock(Mutex::new(())))
        .manage(AccountStoreLock(Mutex::new(())))
        .manage(YoutubeCookieJar(Mutex::new(CookieJarState::default())))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());


    #[cfg(all(not(debug_assertions), not(any(target_os = "android", target_os = "ios"))))]
    {
        let port = pick_unused_port().expect("failed to find an unused localhost port");
        let url: url::Url = format!("http://localhost:{}", port)
            .parse()
            .expect("failed to parse localhost url");
        let _window_url = WindowUrl::External(url.clone());

        context.config_mut().build.frontend_dist = Some(FrontendDist::Url(url));
        builder = builder.plugin(tauri_plugin_localhost::Builder::new(port).build());
    }

    #[cfg(target_os = "windows")]
    let builder = builder.manage(windows_media::WindowsMediaSession::new());
    #[cfg(target_os = "macos")]
    let builder = builder.manage(macos_media::MacosMediaSession::new());
    #[cfg(target_os = "linux")]
    let builder = builder.manage(linux_media::LinuxMediaSession::new());

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder.manage(LocalAudioWatcher(Mutex::new(None)));

    builder
        .setup(|app| {
            let _ = APP_HANDLE.set(app.handle().clone());
            app.manage(background_queue::BackgroundQueueManager::new());
            /*
             * The audio thread and its output device are not opened here — `NativeAudio` starts
             * them on the first command. A listener on the IFrame engine should never claim a
             * handle from the OS mixer for a decoder they will not use.
             */
            app.manage(audio::NativeAudio::new(app.handle().clone()));
            // Before the log is initialised, so a first run after the rename still logs to
            // the directory the user's settings were just restored into.
            migrate_legacy_app_data(app.handle());
            if let Err(error) = initialize_app_log(app.handle()) {
                std::eprintln!("[internal][tauri][warn] {}", error.message);
            }
            // Tray icon is a desktop-only concept; Android has no system tray.
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if let Err(error) = build_tray(app.handle()) {
                std::eprintln!("[internal][tauri][warn] tray unavailable: {error}");
            }

            #[cfg(target_os = "android")]
            {
                use tauri::Manager;
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.with_webview(|webview| {
                        webview.jni_handle().exec(|mut env, context, _webview| {
                            crate::android_cache_classes(&mut env, &context);
                            if let Ok(vm) = env.get_java_vm() {
                                let vm_ptr = vm.get_java_vm_pointer() as *mut std::ffi::c_void;
                                let context_ptr = context.as_raw() as *mut std::ffi::c_void;
                                ensure_android_context_initialized(vm_ptr, context_ptr);
                            }
                        });
                    });
                }
            }
            Ok(())
        })
        .on_window_event(move |window, event| match event {
            tauri::WindowEvent::CloseRequested { api, .. } => {
                eprintln!(
                    "[internal][tauri][info] window close requested label={}",
                    window.label()
                );
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                if window.label() == "main" {
                    api.prevent_close();
                    close_or_hide_main_window(window.app_handle());
                }
                #[cfg(target_os = "android")]
                let _ = api;
            }
            tauri::WindowEvent::Focused(false) => {
                if window.label() == "main" {
                    let app = window.app_handle().clone();
                    thread::spawn(move || {
                        thread::sleep(Duration::from_millis(100));

                        let main = app.get_webview_window("main");

                        if let Some(main) = &main {
                            if let Ok(true) = main.is_focused() {
                                return;
                            }
                        }

                        if let Some(mini) = app.get_webview_window("mini-player") {
                            if let Ok(true) = mini.is_focused() {
                                return;
                            }
                        }

                        // Minimising is an unambiguous "put this away" — the frontend shows the
                        // mini player for it even while a recent window drag is suppressing the
                        // ordinary blur signal.
                        let minimized = main
                            .as_ref()
                            .and_then(|main| main.is_minimized().ok())
                            .unwrap_or(false);
                        if minimized {
                            let _ = app.emit("main-window-minimized", ());
                            return;
                        }

                        let _ = app.emit("main-window-backgrounded", ());
                    });
                }
            }
            tauri::WindowEvent::Focused(true) => {
                if window.label() == "main" {
                    let _ = window.app_handle().emit("window-focused", ());
                }
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            greet,
            desktop_environment,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            quit_app,
            frontend_log,

            app_setting_get,
            app_setting_set,
            app_setting_remove,
            app_settings_clear,
            open_current_log,
            fetch_audio_bytes,
            fetch_audio_source,
            offline_audio_save,
            offline_audio_source,
            offline_audio_has,
            offline_audio_remove,
            offline_audio_list,
            offline_audio_stats,
            offline_audio_prune,
            fetch_youtube_music_audio,
            native_audio_load,
            native_audio_play,
            native_audio_pause,
            native_audio_stop,
            native_audio_seek,
            native_audio_set_volume,
            native_audio_set_rate,
            native_audio_transition,
            native_audio_has_standby,
            native_audio_drop_standby,
            native_audio_drop_active,
            native_audio_sync_queue,
            native_audio_begin_transition,
            native_audio_get_sync_state,
            native_audio_ack_sync_state,
            native_provide_stream_source,
            native_audio_set_equalizer,
            native_audio_set_reverb,
            native_audio_set_normalization,
            native_audio_set_sleep_timer,
            native_audio_list_output_devices,
            native_audio_set_output_device,
            media_server_release,
            fetch_video_range,
            prepare_video_stream,
            proxy_http_request,
            load_youtube_music_cookie,
            sign_in_youtube_music,
            save_youtube_music_cookie_direct,
            refresh_youtube_music_cookie,
            delete_youtube_music_cookie,
            list_youtube_music_accounts,
            switch_youtube_music_account,
            remove_youtube_music_account,
            update_youtube_music_account_profile,
            cache_get,
            cache_set,
            cache_stats,
            cache_set_max_bytes,
            cache_clear,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            local_audio_scan,
            local_audio_read,
            read_text_file,
            write_text_file,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            local_audio_read_tags,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            local_audio_artwork,
            read_image_file,
            process_memory::app_memory_report,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            local_audio_write_tags,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            local_audio_watch,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            local_audio_unwatch,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            discord_rpc_update,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            discord_rpc_clear,
            #[cfg(target_os = "macos")]
            macos_media::update_macos_media_session,
            #[cfg(target_os = "windows")]
            windows_media::update_windows_media_session,
            #[cfg(target_os = "linux")]
            linux_media::update_linux_media_session,
            android_media_service_action
        ])
        .run(context)
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::{
        apply_set_cookie, audio_url_with_range, cookie_account_identity, cookie_domain_matches,
        error_cause_chain, is_slow_persist_cookie, is_youtube_cookie_host, parse_cookie_header, sanitize_log_url,
        audio_chunk_size, playback_ranges, stream_ranges_for_url, direct_client_key_from_url, plan_direct_youtube_clients, record_direct_client_outcome_in_map, serialize_cookie_pairs, MediaBuffer, MediaBufferHandle, AUDIO_HEAD_CHUNK_BYTES, signed_content_length, store_media_item,
        MediaItem, AUDIO_MIN_CHUNK_BYTES, MEDIA_SERVER_MAX_ITEMS, OFFLINE_CHUNK_BYTES,
        load_superseded, LOAD_GENERATION, bytes_preview,
        YoutubeAccountStore, generate_slot_id, login_partition_directory_name,
        decode_slot_id_bytes, LEGACY_ACCOUNT_SLOT_ID,
    };
    use std::sync::atomic::Ordering;
    use super::audio::BufferReader;
    use super::NativeAudioSource;
    use std::collections::HashMap;
    use std::io::{Read, Seek, SeekFrom};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    /**
     * Which decoder a track is sent to.
     *
     * The consequence of getting this wrong is not a fallback, it is a failed load: rodio
     * cannot decode Opus at all, and libopus cannot read anything else. The `audio/mp4` case is
     * the one that already worked when every WebM track was failing, so it is the one that must
     * not start being routed to libopus.
     */
    #[test]
    fn opus_routing_follows_the_declared_codec() {
        use super::opus_source::is_opus;

        // What YouTube actually serves at `high` — 13 of 14 resolves in the log that found this.
        assert!(is_opus(r#"audio/webm; codecs="opus""#));
        assert!(is_opus("audio/opus"), "a local .opus file");
        assert!(is_opus("audio/webm"), "WebM carries no other audio codec worth guessing");
        assert!(is_opus("AUDIO/WEBM; CODECS=\"OPUS\""), "the header case is not ours to assume");

        assert!(!is_opus(r#"audio/mp4; codecs="mp4a.40.2""#), "AAC is rodio's");
        assert!(!is_opus("audio/flac"));
        assert!(!is_opus("audio/mpeg"));
        // Ogg is Vorbis far more often than Opus, and rodio has a Vorbis decoder. An Opus
        // stream in an `.ogg` wrapper is the one shape this deliberately misroutes.
        assert!(!is_opus("audio/ogg"));
    }

    /**
     * The exact JSON `rustAudio.ts` puts on the wire.
     *
     * A cross-language boundary that neither `tsc` nor `cargo` can see across: TypeScript sends
     * `mimeType`, and `#[serde(rename_all)]` on an *enum* renames its variants and not their
     * fields, so every load was rejected with "missing field `mime_type`" while both sides
     * compiled and every other check passed. The payloads below are copied from the invoke
     * calls; keep them that way.
     */
    #[test]
    fn native_audio_source_parses_what_the_frontend_sends() {
        let stream = serde_json::from_str::<NativeAudioSource>(
            r#"{"kind":"stream","url":"https://r1.googlevideo.com/videoplayback?clen=99","mimeType":"audio/webm; codecs=\"opus\"","cookie":"SAPISID=x"}"#,
        )
        .expect("stream source");
        match stream {
            NativeAudioSource::Stream { url, mime_type, cookie, .. } => {
                assert!(url.contains("googlevideo"));
                assert_eq!(mime_type, "audio/webm; codecs=\"opus\"");
                assert_eq!(cookie.as_deref(), Some("SAPISID=x"));
            }
            _ => panic!("kind did not select the stream variant"),
        }

        let with_length = serde_json::from_str::<NativeAudioSource>(
            r#"{"kind":"stream","url":"https://r1.googlevideo.com/videoplayback","mimeType":"audio/webm; codecs=\"opus\"","contentLength":1234567}"#,
        )
        .expect("stream with content length");
        match with_length {
            NativeAudioSource::Stream { content_length, .. } => {
                assert_eq!(content_length, Some(1234567));
            }
            _ => panic!("kind did not select the stream variant"),
        }

        // The cookie is absent when the session is signed out, and absent must not mean invalid.
        let anonymous = serde_json::from_str::<NativeAudioSource>(
            r#"{"kind":"stream","url":"https://r1.googlevideo.com/videoplayback","mimeType":"audio/mp4"}"#,
        );
        assert!(anonymous.is_ok(), "a missing cookie is a signed-out session, not an error");

        let offline = serde_json::from_str::<NativeAudioSource>(
            r#"{"kind":"offline","trackId":"dQw4w9WgXcQ","mimeType":"audio/webm; codecs=\"opus\""}"#,
        )
        .expect("offline source");
        // The mime type rides along because a downloaded body has no extension to read it from,
        // and it is what decides whether libopus or rodio gets the file.
        match offline {
            NativeAudioSource::Offline { track_id, mime_type } => {
                assert_eq!(track_id, "dQw4w9WgXcQ");
                assert!(super::opus_source::is_opus(&mime_type));
            }
            _ => panic!("kind did not select the offline variant"),
        }

        let file = serde_json::from_str::<NativeAudioSource>(
            r#"{"kind":"file","path":"C:\\Music\\song.flac"}"#,
        )
        .expect("file source");
        assert!(matches!(file, NativeAudioSource::File { path } if path.ends_with("song.flac")));

        // snake_case is what the bug accepted; it must not be what the contract accepts.
        assert!(
            serde_json::from_str::<NativeAudioSource>(
                r#"{"kind":"stream","url":"https://x/y","mime_type":"audio/mp4"}"#,
            )
            .is_err(),
            "the wire format is camelCase and only camelCase",
        );
    }

    /**
     * The streaming reader the Rust decoder pulls through.
     *
     * This is the one place a mistake is inaudible until it is a corrupted song: ranges land
     * out of order, so a reader that measured "how much has arrived" rather than "how much has
     * arrived *from the start*" would happily hand the decoder chunk 1 as though it were chunk
     * 0 and splice the file together wrong.
     */
    #[test]
    fn buffer_reader_serves_only_the_contiguous_prefix() {
        let buffer = MediaBufferHandle::new(MediaBuffer::pending(6, 3));
        let mut reader = BufferReader::new(Arc::clone(&buffer));

        // The second range wins the race. Nothing is servable yet regardless: byte 0 is missing.
        buffer.put(1, vec![3, 4]);

        let filling = Arc::clone(&buffer);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(30));
            filling.put(0, vec![1, 2]);
        });

        let started_at = std::time::Instant::now();
        let mut head = [0u8; 2];
        let read = reader.read(&mut head).unwrap();
        /*
         * Two things at once: the bytes are the head, not the chunk that happened to land
         * first, and getting them took the wait. A reader that returned 0 here would look like
         * the end of the stream to the decoder, and one that returned `[3, 4]` would play the
         * middle of the song as its beginning.
         */
        assert_eq!(&head[..read], &[1, 2]);
        assert!(started_at.elapsed() >= Duration::from_millis(25));

        // The prefix is served as one run rather than one chunk at a time — the chunk layout is
        // the downloader's business, not something the decoder should feel.
        let mut out = [0u8; 8];
        let read = reader.read(&mut out).unwrap();
        assert_eq!(&out[..read], &[3, 4]);

        /*
         * The tail never arrives and the download gives up. EOF, not an error and not a hang:
         * the decoder finishes the frames it has and the track reports its end, so the queue
         * advances instead of stalling on a deck that will never empty.
         */
        buffer.mark_failed();
        assert_eq!(reader.read(&mut out).unwrap(), 0);
        assert!(!buffer.is_waiting_on_network());

        // Symphonia probes containers by seeking around; past the end must clamp rather than
        // fail, or a probe of a body still downloading kills the load.
        assert_eq!(reader.seek(SeekFrom::End(0)).unwrap(), 6);
        assert_eq!(reader.seek(SeekFrom::Start(999)).unwrap(), 6);
        assert_eq!(reader.seek(SeekFrom::Start(2)).unwrap(), 2);
    }

    /// The head decides how long a click waits for sound, and the sequential ranges must tile
    /// the body exactly — a gap here is a hole in the audio.
    #[test]
    fn playback_ranges_lead_with_a_small_head_and_cover_everything() {
        let total = 4_000_000;
        let ranges = playback_ranges(total);

        assert!(ranges.len() >= 2, "playback fetches a head and sequential tail slices");
        assert_eq!(ranges[0], (0, AUDIO_HEAD_CHUNK_BYTES - 1));
        for &(start, end) in &ranges[1..] {
            let len = end - start + 1;
            assert!(
                len <= 2 * 1024 * 1024,
                "each tail slice should be at most 2 MiB, got {len}"
            );
        }

        let mut next = 0;
        for (start, end) in &ranges {
            assert_eq!(*start, next, "ranges must tile without a gap");
            next = end + 1;
        }
        assert_eq!(next, total, "ranges must cover the whole body");

        // Smaller than one head is a single range, and nothing at all is no ranges.
        assert_eq!(playback_ranges(1000), vec![(0, 999)]);
        assert!(playback_ranges(0).is_empty());
    }

    /**
     * A fill knows when a newer load has taken its slot.
     *
     * This is what lets an orphaned fill — one whose track died, was skipped, or already
     * finished — give up `PLAYBACK_FILL_LOCK` instead of running its retries and whole-file
     * fallback to completion first, which is what starved the one retry
     * `recoverFromPrematureEnd` sends right behind it.
     */
    #[test]
    fn a_fill_notices_its_slot_was_taken_by_a_newer_load() {
        let slot_index = 1; // Standby — kept off slot 0 so a parallel test on the other slot can't race this one.
        let first = LOAD_GENERATION[slot_index].fetch_add(1, Ordering::SeqCst) + 1;
        assert!(
            !load_superseded(Some((slot_index, first))),
            "the load that just claimed the slot is not superseded by itself",
        );

        // A second load for the same slot — the track that died gets reloaded, or the queue
        // just moved on — bumps past it.
        let second = LOAD_GENERATION[slot_index].fetch_add(1, Ordering::SeqCst) + 1;
        assert!(
            load_superseded(Some((slot_index, first))),
            "the first load must see itself superseded once a second one claims the slot",
        );
        assert!(!load_superseded(Some((slot_index, second))), "the newest load is never stale");

        // No slot at all — the media-server path — is never superseded.
        assert!(!load_superseded(None));
    }

    /// Ranges land out of order, so what can be served is the leading run of chunks — not the
    /// byte count. Serving past a hole would hand the media element a corrupt body.
    #[test]
    fn media_buffer_serves_only_its_contiguous_prefix() {
        let mut buffer = MediaBuffer::pending(10, 4);
        assert_eq!(buffer.contiguous_len(), 0);

        // The tail arrives first: still nothing servable, because byte 0 is missing.
        buffer.put(2, vec![9, 9]);
        assert_eq!(buffer.contiguous_len(), 0);

        buffer.put(0, vec![1, 2, 3, 4]);
        assert_eq!(buffer.contiguous_len(), 4, "only the head is contiguous");

        // The hole closes and the whole file becomes readable in one step.
        buffer.put(1, vec![5, 6, 7, 8]);
        assert_eq!(buffer.contiguous_len(), 10);

        // A read spanning three chunks is reassembled in order.
        assert_eq!(buffer.read(2, 8), vec![3, 4, 5, 6, 7, 8, 9]);
        assert_eq!(buffer.read(0, 0), vec![1]);
    }

    #[test]
    fn media_buffer_handle_tracks_waiting_on_network_and_resumed_appends() {
        let handle = MediaBufferHandle::new(MediaBuffer::pending(6, 2));
        assert!(handle.is_waiting_on_network());

        {
            let mut guard = handle.lock().unwrap();
            guard.append_chunk_bytes(0, &[1, 2]);
            guard.append_chunk_bytes(1, &[3, 4]);
        }
        assert!(handle.is_waiting_on_network());

        // Resuming partial chunk 1 appends remaining bytes without discarding [3, 4].
        {
            let mut guard = handle.lock().unwrap();
            guard.append_chunk_bytes(1, &[5, 6]);
            assert_eq!(guard.contiguous_len(), 6);
            assert_eq!(guard.read(0, 5), vec![1, 2, 3, 4, 5, 6]);
        }
        assert!(!handle.is_waiting_on_network());
    }

    /// A typical song is 2-4 MB. A fixed 4 MiB range size meant exactly those never split at
    /// all, which is why a skip waited on the one throttled stream this is meant to avoid.
    #[test]
    fn audio_chunk_size_splits_a_song_and_bounds_the_extremes() {
        let song = 2_562_800_u64;
        let size = audio_chunk_size(song);
        assert!(size >= AUDIO_MIN_CHUNK_BYTES);
        assert!(song.div_ceil(size) > 1, "a song must split into several ranges");

        // Tiny files stay at the floor rather than becoming a swarm of requests.
        assert_eq!(audio_chunk_size(600_000), AUDIO_MIN_CHUNK_BYTES);
        // Large files stay capped rather than becoming a few huge ones.
        assert_eq!(audio_chunk_size(500 * 1024 * 1024), OFFLINE_CHUNK_BYTES);
    }

    /// The guard on the leak: this map was insert-only, so every song ever played stayed in
    /// memory for the life of the process.
    #[test]
    fn media_items_stay_capped_and_evict_the_coldest_first() {
        let items: Arc<Mutex<HashMap<String, MediaItem>>> = Arc::new(Mutex::new(HashMap::new()));

        for index in 0..MEDIA_SERVER_MAX_ITEMS + 3 {
            store_media_item(
                &items,
                format!("stream-track{index}"),
                vec![0_u8; 8],
                "audio/mp4".into(),
            )
            .map_err(|error| error.message)
            .expect("store succeeds");
        }

        let stored = items.lock().expect("lock");
        assert_eq!(stored.len(), MEDIA_SERVER_MAX_ITEMS, "cap is not enforced");
        // The newest survive; the first inserts are the ones that had to go.
        assert!(stored.contains_key(&format!("stream-track{}", MEDIA_SERVER_MAX_ITEMS + 2)));
        assert!(!stored.contains_key("stream-track0"));
    }

    /// A replay must reuse its slot rather than add a second copy of the same song — the other
    /// half of the leak, caused by the key carrying a timestamp.
    #[test]
    fn restoring_the_same_track_replaces_rather_than_accumulates() {
        let items: Arc<Mutex<HashMap<String, MediaItem>>> = Arc::new(Mutex::new(HashMap::new()));

        for _ in 0..5 {
            store_media_item(&items, "stream-same".into(), vec![7_u8; 4], "audio/mp4".into())
                .map_err(|error| error.message)
                .expect("store succeeds");
        }

        let stored = items.lock().expect("lock");
        assert_eq!(stored.len(), 1);
        assert_eq!(
            stored["stream-same"].buffer.lock().expect("buffer lock").total,
            4,
        );
    }

    /// The whole point of the jar: a rotated value replaces the stale one, a new value joins,
    /// an unchanged value reports no change, and a tombstone drops the cookie.
    #[test]
    fn set_cookie_merges_rotations_into_the_stored_session() {
        let mut pairs = parse_cookie_header("SAPISID=keepme; SIDCC=old; YSC=stay");

        assert!(apply_set_cookie(
            &mut pairs,
            "SIDCC=new; expires=Fri, 01 Jan 2027 00:00:00 GMT; path=/; secure",
        ));
        assert!(apply_set_cookie(&mut pairs, "__Secure-3PSIDTS=fresh; path=/"));
        // Same value again is not a rotation, and must not trigger a keyring write.
        assert!(!apply_set_cookie(&mut pairs, "SIDCC=new; path=/"));
        // Order is preserved, so a merged header still reads like the one YouTube issued.
        assert_eq!(
            serialize_cookie_pairs(&pairs),
            "SAPISID=keepme; SIDCC=new; YSC=stay; __Secure-3PSIDTS=fresh"
        );

        assert!(apply_set_cookie(
            &mut pairs,
            "YSC=EXPIRED; expires=Thu, 01 Jan 1970 00:00:00 GMT",
        ));
        assert_eq!(
            serialize_cookie_pairs(&pairs),
            "SAPISID=keepme; SIDCC=new; __Secure-3PSIDTS=fresh"
        );
        // Dropping something already gone is not a change either.
        assert!(!apply_set_cookie(&mut pairs, "YSC=; max-age=0"));
    }

    /// Which rotations may wait for the interval. Getting this backwards is what made a session
    /// look lost overnight: a `PSIDTS` rotated at 23:58 and never written before the app quit.
    #[test]
    fn only_the_noisy_cookies_may_be_persisted_late() {
        assert!(is_slow_persist_cookie("SIDCC=abc; path=/; secure"));
        assert!(is_slow_persist_cookie("__Secure-3PSIDCC=abc; path=/"));
        assert!(!is_slow_persist_cookie("__Secure-3PSIDTS=fresh; path=/"));
        assert!(!is_slow_persist_cookie("SAPISID=abc; path=/"));
        // A tombstone for a credential still has to be stored at once: it is a real change.
        assert!(!is_slow_persist_cookie("__Secure-1PSID=; max-age=0"));
        assert!(!is_slow_persist_cookie("not-a-cookie"));
    }

    /// Same account or not, which decides whether signing in again costs a full resync.
    #[test]
    fn account_identity_survives_a_renewal_and_changes_with_the_account() {
        let lapsed = "SAPISID=account-one; SIDCC=stale; __Secure-3PSIDTS=stale";
        let renewed = "SAPISID=account-one; SIDCC=fresh; __Secure-3PSIDTS=fresh";
        let other = "SAPISID=account-two; SIDCC=fresh";

        assert_eq!(
            cookie_account_identity(lapsed),
            cookie_account_identity(renewed),
            "a re-minted session is the same account and must keep its cache"
        );
        assert_ne!(cookie_account_identity(lapsed), cookie_account_identity(other));
        // Fallbacks, for a cookie set that carries no plain SAPISID.
        assert_eq!(
            cookie_account_identity("__Secure-3PAPISID=third-party; YSC=x").as_deref(),
            Some("third-party")
        );
        // Nothing to compare is treated as a different account by the caller, so it must be None
        // rather than an empty string that would match another empty one.
        assert_eq!(cookie_account_identity("SAPISID=; YSC=x"), None);
        assert_eq!(cookie_account_identity("YSC=x"), None);
    }

    #[test]
    fn only_youtube_hosts_touch_the_cookie_jar() {
        let youtube = |url: &str| is_youtube_cookie_host(&url::Url::parse(url).unwrap());
        assert!(youtube("https://music.youtube.com/youtubei/v1/browse"));
        assert!(youtube("https://youtube.com/"));
        // A suffix match alone would hand the session to a lookalike domain.
        assert!(!youtube("https://notyoutube.com/"));
        assert!(!youtube("https://rr6.googlevideo.com/videoplayback"));
    }

    #[test]
    fn audio_url_with_range_appends_without_disturbing_the_signature() {
        // The real shape: a query already present, so the range joins it with `&`.
        assert_eq!(
            audio_url_with_range("https://rr6.googlevideo.com/videoplayback?itag=140", 0, 1023),
            "https://rr6.googlevideo.com/videoplayback?itag=140&range=0-1023"
        );
        // A URL with no query at all still has to produce a valid one.
        assert_eq!(
            audio_url_with_range("https://rr6.googlevideo.com/videoplayback", 10, 20),
            "https://rr6.googlevideo.com/videoplayback?range=10-20"
        );
        // Percent-encoded values must survive untouched — re-encoding `==` breaks the signature.
        assert!(audio_url_with_range("https://x/y?xpc=EgVo2aDSNQ%3D%3D", 0, 1)
            .contains("xpc=EgVo2aDSNQ%3D%3D"));
    }

    #[test]
    fn signed_content_length_reads_clen() {
        let url = url::Url::parse("https://rr6.googlevideo.com/videoplayback?itag=140&clen=4844302")
            .expect("test URL parses");
        assert_eq!(signed_content_length(&url), Some(4_844_302));

        let no_clen =
            url::Url::parse("https://rr6.googlevideo.com/videoplayback?itag=140").expect("parses");
        assert_eq!(signed_content_length(&no_clen), None);
    }

    #[test]
    fn test_fetch_real_googlevideo_url() {
        let url_str = match std::fs::read_to_string("test_url.txt") {
            Ok(s) => s.trim().to_string(),
            Err(_) => return,
        };
        let request_url = url::Url::parse(&url_str).expect("parse url");
        eprintln!("signed_googlevideo_local_address: {:?}", super::signed_googlevideo_local_address(&request_url));
        let client = super::offline_http_client(&request_url).map_err(|e| e.message).unwrap();
        let ranged = super::audio_url_with_range(&url_str, 0, 98303);
        tauri::async_runtime::block_on(async {
            let resp = super::googlevideo_audio_request(&client, &ranged, None).send().await;
            eprintln!("resp result: {:?}", resp.as_ref().map(|r| r.status()));
            match resp {
                Ok(r) => {
                    let status = r.status();
                    let bytes = r.bytes().await.unwrap();
                    eprintln!("status: {}, bytes len: {}", status, bytes.len());
                    assert!(status.is_success());
                }
                Err(e) => {
                    eprintln!("fetch error: {e}");
                    panic!("request failed: {e}");
                }
            }
        });
    }


    #[test]
    fn sanitize_log_url_withholds_credentials_and_keeps_diagnostics() {
        let sanitized = sanitize_log_url(
            "https://rr6---sn-2uja.googlevideo.com/videoplayback\
             ?expire=1790000000&itag=140&mime=audio%2Fmp4&clen=4844302&c=WEB_REMIX&cver=1.0\
             &ip=203.0.113.7&sig=SECRETSIG&lsig=SECRETLSIG&pot=SECRETPOT&n=SECRETN",
        );

        // Nothing secret survives, checked by value so a future allowlist edit that admits one
        // of these fails here rather than in production.
        for secret in ["SECRETSIG", "SECRETLSIG", "SECRETPOT", "SECRETN", "203.0.113.7"] {
            assert!(!sanitized.contains(secret), "leaked {secret} in {sanitized}");
        }

        // ...and the parameters that explain a 403 are still readable.
        for kept in ["expire=1790000000", "itag=140", "c=WEB_REMIX", "cver=1.0", "clen=4844302"] {
            assert!(sanitized.contains(kept), "dropped {kept} from {sanitized}");
        }

        // Withheld values report their length, which is how a present-but-truncated signature is
        // told apart from a missing one.
        assert!(sanitized.contains("sig=[9ch]"), "{sanitized}");
        assert!(sanitized.contains("https://rr6---sn-2uja.googlevideo.com/videoplayback?"));
    }

    #[test]
    fn sanitize_log_url_rejects_unparseable_input() {
        assert_eq!(sanitize_log_url("not a url"), "[redacted-url]");
    }

    #[test]
    fn error_cause_chain_walks_the_full_source_chain() {
        #[derive(Debug)]
        struct Wrapped(&'static str, Option<Box<dyn std::error::Error>>);
        impl std::fmt::Display for Wrapped {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                write!(f, "{}", self.0)
            }
        }
        impl std::error::Error for Wrapped {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                self.1.as_deref()
            }
        }

        let dns_failure = Wrapped("dns error: no such host", None);
        let send_failure = Wrapped(
            "error sending request for url (https://www.youtube.com/iframe_api)",
            Some(Box::new(dns_failure)),
        );

        assert_eq!(
            error_cause_chain(&send_failure),
            "error sending request for url (https://www.youtube.com/iframe_api) -> caused by: dns error: no such host",
            "the underlying DNS/TLS/connection cause must survive, not just reqwest's wrapper text",
        );

        let bare = Wrapped("connection refused", None);
        assert_eq!(error_cause_chain(&bare), "connection refused");
    }

    /// A cookie header carrying just enough for `cookie_account_identity` to fingerprint it.
    fn fake_account_cookie(sapisid: &str) -> String {
        format!("SAPISID={sapisid}; HSID=unrelated")
    }

    #[test]
    fn generate_slot_id_is_32_lowercase_hex_chars_and_not_a_repeat() {
        let a = generate_slot_id();
        let b = generate_slot_id();
        assert_eq!(a.len(), 32, "16 bytes, hex-encoded: {a}");
        assert!(a.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()), "{a}");
        assert_ne!(a, b, "two draws from OsRng landing on the same 128 bits would mean it is broken");
    }

    #[test]
    fn decode_slot_id_bytes_round_trips_what_generate_slot_id_produces() {
        let slot_id = generate_slot_id();
        let decoded = decode_slot_id_bytes(&slot_id);
        let reencoded: String = decoded.iter().map(|byte| format!("{byte:02x}")).collect();
        assert_eq!(reencoded, slot_id, "the macOS data-store id must be a lossless view of the slot id");
    }

    #[test]
    fn login_partition_directory_name_keeps_the_legacy_slot_unsuffixed_and_others_distinct() {
        assert_eq!(login_partition_directory_name(LEGACY_ACCOUNT_SLOT_ID), "youtube-login-webview");
        let a = generate_slot_id();
        let b = generate_slot_id();
        assert_eq!(login_partition_directory_name(&a), format!("youtube-login-webview-{a}"));
        assert_ne!(
            login_partition_directory_name(&a),
            login_partition_directory_name(&b),
            "two stored accounts must never resolve to the same webview partition",
        );
    }

    #[test]
    fn from_legacy_cookie_becomes_one_active_account_pinned_to_the_legacy_slot() {
        let store = YoutubeAccountStore::from_legacy_cookie(
            &fake_account_cookie("alice"),
            LEGACY_ACCOUNT_SLOT_ID.to_string(),
        );
        assert_eq!(store.accounts.len(), 1);
        assert_eq!(store.active_slot_id.as_deref(), Some(LEGACY_ACCOUNT_SLOT_ID));
        assert_eq!(store.active().unwrap().slot_id, LEGACY_ACCOUNT_SLOT_ID);
    }

    #[test]
    fn upsert_new_identity_creates_a_slot_and_reports_the_account_as_changed() {
        let mut store = YoutubeAccountStore::default();
        let (slot_id, changed) =
            store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());
        assert_eq!(slot_id, "candidate-1");
        assert!(changed, "the very first sign-in is always a change from signed-out");
        assert_eq!(store.accounts.len(), 1);
        assert_eq!(store.active_slot_id.as_deref(), Some("candidate-1"));
    }

    #[test]
    fn upsert_same_identity_while_already_active_refreshes_in_place_without_a_duplicate() {
        let mut store = YoutubeAccountStore::default();
        store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());

        // Re-authenticating the same Google account through a brand new candidate partition
        // (a lapsed-session renewal) must find the existing slot, not create a second one.
        let (slot_id, changed) = store.upsert_signed_in_account(
            &fake_account_cookie("alice"),
            "candidate-2-unused".to_string(),
        );
        assert_eq!(slot_id, "candidate-1", "must land back on the original slot, not the throwaway candidate");
        assert!(!changed, "same account, still active: not a change the caller should resync for");
        assert_eq!(store.accounts.len(), 1, "must not create a duplicate slot for the same identity");
    }

    #[test]
    fn upsert_a_second_known_identity_switches_and_reports_changed() {
        let mut store = YoutubeAccountStore::default();
        let (alice_slot, _) =
            store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());
        store.upsert_signed_in_account(&fake_account_cookie("bob"), "candidate-2".to_string());

        // Signing back in as alice (already stored, but not currently active) must switch to
        // her slot and report a change, even though her identity was already known.
        let (slot_id, changed) =
            store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-3-unused".to_string());
        assert_eq!(slot_id, alice_slot);
        assert!(changed, "switching back to a different stored account is a change");
        assert_eq!(store.accounts.len(), 2, "still exactly the two real accounts, no throwaway slots kept");
    }

    #[test]
    fn remove_falls_back_to_another_stored_account_when_the_active_one_is_removed() {
        let mut store = YoutubeAccountStore::default();
        let (alice_slot, _) =
            store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());
        let (bob_slot, _) =
            store.upsert_signed_in_account(&fake_account_cookie("bob"), "candidate-2".to_string());
        assert_eq!(store.active_slot_id.as_deref(), Some(bob_slot.as_str()));

        let (new_active_cookie, existed) = store.remove(&bob_slot);
        assert!(existed);
        assert_eq!(store.accounts.len(), 1);
        assert_eq!(store.active_slot_id.as_deref(), Some(alice_slot.as_str()), "falls back to whoever is left");
        assert_eq!(new_active_cookie.as_deref(), Some(fake_account_cookie("alice").as_str()));
    }

    #[test]
    fn remove_the_last_account_leaves_the_store_cleanly_empty() {
        let mut store = YoutubeAccountStore::default();
        let (slot_id, _) =
            store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());
        let (new_active_cookie, existed) = store.remove(&slot_id);
        assert!(existed);
        assert!(new_active_cookie.is_none());
        assert!(store.active_slot_id.is_none());
        assert!(store.accounts.is_empty());
        assert!(store.active().is_none());
    }

    #[test]
    fn remove_an_unknown_slot_is_a_harmless_no_op() {
        let mut store = YoutubeAccountStore::default();
        store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());
        let before = store.accounts.len();
        let (new_active_cookie, existed) = store.remove("never-stored");
        assert!(!existed);
        assert_eq!(store.accounts.len(), before, "removing a slot that was never there must not disturb the rest");
        assert!(new_active_cookie.is_some(), "the real account is still active throughout");
    }

    #[test]
    fn switch_active_moves_to_a_stored_slot_and_rejects_an_unknown_one_without_side_effects() {
        let mut store = YoutubeAccountStore::default();
        let (alice_slot, _) =
            store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());
        store.upsert_signed_in_account(&fake_account_cookie("bob"), "candidate-2".to_string());

        let cookie = store.switch_active(&alice_slot);
        assert_eq!(cookie.as_deref(), Some(fake_account_cookie("alice").as_str()));
        assert_eq!(store.active_slot_id.as_deref(), Some(alice_slot.as_str()));

        let previously_active = store.active_slot_id.clone();
        assert!(
            store.switch_active("never-stored").is_none(),
            "switching to an account removed elsewhere in the meantime must fail cleanly",
        );
        assert_eq!(store.active_slot_id, previously_active, "a failed switch must not change who is active");
    }

    #[test]
    fn active_self_heals_when_the_recorded_active_slot_no_longer_exists() {
        let mut store = YoutubeAccountStore::default();
        store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());
        // Simulates corrupt/stale state rather than reachable through the public methods.
        store.active_slot_id = Some("does-not-exist".to_string());
        assert!(
            store.active().is_some(),
            "at least one account is stored, so this should read as signed in as *someone*, not signed out",
        );
    }

    #[test]
    fn account_store_round_trips_through_json() {
        let mut store = YoutubeAccountStore::default();
        store.upsert_signed_in_account(&fake_account_cookie("alice"), "candidate-1".to_string());
        let json = serde_json::to_string(&store).unwrap();
        let restored: YoutubeAccountStore = serde_json::from_str(&json).unwrap();
        assert_eq!(restored.active_slot_id, store.active_slot_id);
        assert_eq!(restored.accounts.len(), store.accounts.len());
        assert_eq!(restored.accounts[0].cookie, store.accounts[0].cookie);
    }

    #[test]
    fn a_bare_legacy_cookie_header_is_not_mistaken_for_json_and_vice_versa() {
        // This is the exact discriminator `load_account_store` relies on to tell a pre-existing
        // install's bare cookie header apart from the new JSON shape.
        let legacy_blob = fake_account_cookie("alice");
        assert!(serde_json::from_str::<YoutubeAccountStore>(&legacy_blob).is_err());

        let store = YoutubeAccountStore::from_legacy_cookie(&legacy_blob, LEGACY_ACCOUNT_SLOT_ID.to_string());
        let json_blob = serde_json::to_string(&store).unwrap();
        assert!(serde_json::from_str::<YoutubeAccountStore>(&json_blob).is_ok());
    }

    #[test]
    fn cookie_domain_matches_exact_and_parent_domains() {
        assert!(cookie_domain_matches(
            "music.youtube.com",
            Some("music.youtube.com")
        ));
        assert!(cookie_domain_matches(
            "music.youtube.com",
            Some(".youtube.com")
        ));
        assert!(cookie_domain_matches(
            "music.youtube.com",
            Some("youtube.com")
        ));
    }

    #[test]
    fn cookie_domain_rejects_unrelated_and_partial_domains() {
        assert!(!cookie_domain_matches(
            "music.youtube.com",
            Some("accounts.google.com")
        ));
        assert!(!cookie_domain_matches(
            "music.youtube.com",
            Some("notyoutube.com")
        ));
        assert!(!cookie_domain_matches("music.youtube.com", None));
    }

    /// A decode failure's log line has to be readable whichever way the response was wrong —
    /// binary garbage as hex, an error page as text.
    #[test]
    fn bytes_preview_reads_both_binary_and_text_content() {
        let matroska_start = bytes_preview(&[0x1A, 0x45, 0xDF, 0xA3, 0x00, 0x01]);
        assert!(matroska_start.contains("hex=1a45dfa30001"));

        let error_page = bytes_preview(b"{\"error\":\"forbidden\"}");
        assert!(error_page.contains("text=\"{\\\"error\\\":\\\"forbidden\\\"}\""));

        assert_eq!(bytes_preview(&[]), "0 bytes, starts hex= text=\"\"");
    }

    #[test]
    fn stream_ranges_for_url_uses_single_continuous_stream_for_direct_and_un_po_tokenized_urls() {
        let total = 4_000_000;
        let vr_url = url::Url::parse("https://rr1---sn.googlevideo.com/videoplayback?c=ANDROID_VR&clen=4000000").unwrap();
        let ios_url = url::Url::parse("https://rr1---sn.googlevideo.com/videoplayback?c=IOS&clen=4000000").unwrap();
        let android_url = url::Url::parse("https://rr1---sn.googlevideo.com/videoplayback?c=ANDROID&clen=4000000").unwrap();
        let no_pot_web = url::Url::parse("https://rr1---sn.googlevideo.com/videoplayback?c=WEB_REMIX&clen=4000000").unwrap();
        let pot_web = url::Url::parse("https://rr1---sn.googlevideo.com/videoplayback?c=WEB_REMIX&pot=abc123&clen=4000000").unwrap();

        assert_eq!(stream_ranges_for_url(&vr_url, total), vec![(0, total - 1)]);
        assert_eq!(stream_ranges_for_url(&ios_url, total), vec![(0, total - 1)]);
        assert_eq!(stream_ranges_for_url(&android_url, total), vec![(0, total - 1)]);
        assert_eq!(stream_ranges_for_url(&no_pot_web, total), vec![(0, total - 1)]);
        assert_eq!(stream_ranges_for_url(&pot_web, total), playback_ranges(total));
    }

    #[test]
    fn single_stream_media_buffer_appends_incrementally_and_wakes_reader() {
        let total = 1024;
        let buffer = MediaBufferHandle::new(MediaBuffer::pending(total, 1));
        assert!(buffer.is_waiting_on_network());

        {
            let mut guard = buffer.lock().unwrap();
            guard.append_chunk_bytes(0, &vec![0x11; 128]);
            guard.append_chunk_bytes(0, &vec![0x22; 256]);
            assert_eq!(guard.contiguous_len(), 384);
            assert_eq!(guard.read(126, 129), vec![0x11, 0x11, 0x22, 0x22]);
        }

        let mut reader = BufferReader::new(Arc::clone(&buffer));
        let mut head = [0u8; 4];
        reader.read_exact(&mut head).unwrap();
        assert_eq!(head, [0x11; 4]);

        {
            let mut guard = buffer.lock().unwrap();
            guard.append_chunk_bytes(0, &vec![0x33; total - 384]);
            assert_eq!(guard.contiguous_len(), total);
        }
        assert!(!buffer.is_waiting_on_network());
    }

    #[test]
    fn direct_client_cooldown_retains_failure_until_stream_health_and_orders_oldest_first() {
        let t0 = std::time::Instant::now();
        let mut failures: HashMap<&'static str, std::time::Instant> = HashMap::new();

        // Cooldown recorded for ANDROID_VR when chunk/stream fails.
        record_direct_client_outcome_in_map(&mut failures, "ANDROID_VR", false, t0);
        let (planned, all_cooled) = plan_direct_youtube_clients(&mut failures, t0 + Duration::from_secs(10));
        assert!(!all_cooled);
        assert_eq!(planned, vec!["iOS", "ANDROID", "TV"]);

        // Simulating a JSON resolve returning Some(...) does NOT call outcome(..., true),
        // so ANDROID_VR stays cooled until streaming health clears it.
        assert!(failures.contains_key("ANDROID_VR"));

        // Put remaining clients on cooldown with distinct failure timestamps.
        record_direct_client_outcome_in_map(&mut failures, "TV", false, t0 + Duration::from_secs(5));
        record_direct_client_outcome_in_map(&mut failures, "iOS", false, t0 + Duration::from_secs(15));
        record_direct_client_outcome_in_map(&mut failures, "ANDROID", false, t0 + Duration::from_secs(20));

        let (ordered_cooled, all_cooled_now) =
            plan_direct_youtube_clients(&mut failures, t0 + Duration::from_secs(25));
        assert!(all_cooled_now);
        assert_eq!(ordered_cooled, vec!["ANDROID_VR", "TV", "iOS", "ANDROID"]);

        // Streaming health >= 256 KB clears cooldown.
        assert_eq!(
            direct_client_key_from_url("https://rr1.googlevideo.com/videoplayback?c=IOS&clen=100"),
            Some("iOS")
        );
        record_direct_client_outcome_in_map(&mut failures, "iOS", true, t0 + Duration::from_secs(30));
        let (after_heal, still_all_cooled) =
            plan_direct_youtube_clients(&mut failures, t0 + Duration::from_secs(31));
        assert!(!still_all_cooled);
        assert_eq!(after_heal, vec!["iOS"]);
    }
}
