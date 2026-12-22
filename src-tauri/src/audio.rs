/*!
 * Native decode and output.
 *
 * symphonia decodes, cpal plays, rodio wires the two together and resamples to whatever the
 * output device wants. This exists to replace the hidden `youtube.com` IFrame — a whole
 * subframe process, roughly 90 MB — and the `<audio>` element behind it.
 *
 * Two sinks stand in for the two IFrame decks. The next track is decoded and appended to the
 * standby sink while the current one is still playing, so a handover is a volume ramp between
 * two live sinks rather than a stop followed by a load. That is what makes gapless and
 * crossfade work here, which they never did on the `<audio>` path.
 *
 * Everything runs on one owned thread behind a channel. cpal's stream handle is not `Send` on
 * every backend and Tauri state must be, so nothing but the `Sender` leaves this module. The
 * same thread runs the position tick out of its own `recv_timeout`, rather than a second thread
 * contending for the same state.
 */

use std::io::{self, Read, Seek, SeekFrom};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rodio::stream::{DeviceSinkBuilder, MixerDeviceSink};
use rodio::{DeviceTrait, Player, Source};
use serde::Serialize;
use symphonia::core::io::MediaSource;
use tauri::{AppHandle, Emitter};

use crate::MediaBufferHandle;

/// How often position is reported and the end of a track is checked for.
///
/// Matches `TRANSITION_TICK_MS` in `PlayerController`, which is what consumes it — a faster
/// feed would be redundant, a slower one would make the progress bar visibly step.
const TICK: Duration = Duration::from_millis(250);

/// Ramp granularity during a crossfade. 50 steps a second is well below what the ear resolves
/// as stepping, and the thread is otherwise idle.
const FADE_STEP: Duration = Duration::from_millis(20);

/// How long a decoder read waits for bytes that have not landed yet before giving up.
const READ_TIMEOUT: Duration = Duration::from_secs(35);

/// A decoded stream ready to be handed to a deck. rodio resamples it to the device's rate.
pub(crate) type BoxedSource = Box<dyn Source + Send>;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PositionEvent {
    track_id: String,
    position_sec: f64,
    duration_sec: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct EndedEvent {
    track_id: String,
    stream_failed: bool,
}

/**
 * A `Read + Seek` view over a body that is still downloading.
 *
 * This is what lets the first sample play before the last byte arrives: the decoder reads the
 * container header out of the head chunk while the rest is still in flight. `MediaBuffer` only
 * reports its contiguous prefix, so a read never sees a hole — it waits on a condvar until one fills.
 *
 * ponytail: the wait happens on rodio's mixing thread, so a connection that falls behind
 * playback is an audible stall rather than a dropped track. Move decoding onto its own thread
 * behind a bounded channel if that ever shows up in practice; with a 128 KiB head chunk and a
 * ~160 kbps stream there is a large margin.
 */
pub(crate) struct BufferReader {
    buffer: Arc<MediaBufferHandle>,
    position: usize,
}

impl BufferReader {
    pub(crate) fn new(buffer: Arc<MediaBufferHandle>) -> Self {
        Self { buffer, position: 0 }
    }
}

impl Read for BufferReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }

        let deadline = Instant::now() + READ_TIMEOUT;
        let mut guard = self
            .buffer
            .lock()
            .map_err(|_| io::Error::other("audio buffer lock poisoned"))?;
        loop {
            let available = guard.contiguous_len();
            let total = guard.total;
            let failed = guard.failed;

            if self.position >= total {
                return Ok(0);
            }
            if available > self.position {
                let end = (self.position + out.len()).min(available).min(total) - 1;
                let bytes = guard.read(self.position, end);
                drop(guard);
                if bytes.is_empty() {
                    return Ok(0);
                }
                out[..bytes.len()].copy_from_slice(&bytes);
                self.position += bytes.len();
                return Ok(bytes.len());
            }
            /*
             * A failed download reports EOF rather than an error. The decoder then finishes the
             * frames it already has and the track ends early, which is a truncated song instead
             * of a dead sink that never reports `ended` and hangs the queue.
             */
            if failed {
                return Ok(0);
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                drop(guard);
                self.buffer.mark_failed();
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "timed out waiting for audio bytes",
                ));
            }
            let (next_guard, _) = self
                .buffer
                .wait_timeout(guard, remaining)
                .map_err(|_| io::Error::other("audio buffer lock poisoned"))?;
            guard = next_guard;
        }
    }
}

/**
 * Seekable and self-describing, so symphonia can probe a container it is still downloading.
 *
 * `byte_len` comes from the URL's own `clen` rather than from what has arrived — the demuxer
 * uses it to locate the tail of a Matroska file, and answering with the current fill would
 * point it at the middle of the download.
 */
impl MediaSource for BufferReader {
    fn is_seekable(&self) -> bool {
        true
    }

    fn byte_len(&self) -> Option<u64> {
        self.buffer
            .lock()
            .ok()
            .map(|guard| guard.total as u64)
    }
}

impl Seek for BufferReader {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        let total = self
            .buffer
            .lock()
            .map_err(|_| io::Error::other("audio buffer lock poisoned"))
            .map(|guard| guard.total)?;
        let target = match from {
            SeekFrom::Start(offset) => offset as i64,
            SeekFrom::Current(delta) => self.position as i64 + delta,
            SeekFrom::End(delta) => total as i64 + delta,
        };
        if target < 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "seek before the start of the audio body",
            ));
        }
        /*
         * Seeking past what has arrived is allowed and does not wait. The next `read` is where
         * the wait belongs — symphonia probes by seeking around the container, and blocking on
         * a seek it may never read from would stall a load for no reason.
         */
        self.position = (target as usize).min(total);
        Ok(self.position as u64)
    }
}

/**
 * Whether the bytes behind a deck are still arriving.
 *
 * A deck is loaded as soon as the decoder can read the container header, which is the head of
 * the first chunk — the rest of the file is still downloading behind it. When that download
 * fails there is nothing about the deck itself that looks wrong: it holds a real source with a
 * real duration, and it will play the seconds it has and then simply stop.
 *
 * A closure rather than a field, because what "still arriving" means belongs to whoever opened
 * the reader. `lib.rs` builds one over the `MediaBuffer` for streams; offline and local files
 * have no such failure mode and pass `None`.
 */
pub(crate) type DeckHealth = Arc<dyn Fn() -> bool + Send + Sync>;
pub(crate) type DeckNetworkWait = Arc<dyn Fn() -> bool + Send + Sync>;
pub(crate) type DeckPromote = Arc<dyn Fn() + Send + Sync>;

/// Computes a linear gain factor from YouTube's `loudnessDb` (relative to -14 LUFS).
/// Positive values mean louder than target and are attenuated fully; negative values
/// are gently boosted up to ~+3.2 dB so soft limiting protects peaks.
pub(crate) fn compute_loudness_gain(loudness_db: Option<f32>) -> f32 {
    match loudness_db {
        Some(db) if db.is_finite() => 10_f32.powf(-db / 20.0).clamp(0.25, 1.45),
        _ => 1.0,
    }
}

struct Deck {
    sink: Player,
    track_id: Option<String>,
    duration_sec: f64,
    loudness_gain: f32,
    health: Option<DeckHealth>,
    waiting_on_network: Option<DeckNetworkWait>,
    on_promote: Option<DeckPromote>,
}

impl Deck {
    fn empty(sink: Player) -> Self {
        Self {
            sink,
            track_id: None,
            duration_sec: 0.0,
            loudness_gain: 1.0,
            health: None,
            waiting_on_network: None,
            on_promote: None,
        }
    }

    fn clear(&mut self) {
        self.sink.stop();
        self.track_id = None;
        self.duration_sec = 0.0;
        self.loudness_gain = 1.0;
        self.health = None;
        self.waiting_on_network = None;
        self.on_promote = None;
    }

    /// False only when a probe exists and says the source is broken. No probe means healthy.
    fn is_healthy(&self) -> bool {
        self.health.as_ref().is_none_or(|probe| probe())
    }

    /// True while a stream buffer is still downloading from the network.
    fn is_waiting_on_network(&self) -> bool {
        self.waiting_on_network.as_ref().is_some_and(|probe| probe())
    }
}

/// An in-progress crossfade. Held so the tick can advance it a step at a time instead of the
/// command loop sleeping through it and starving position events.
struct Fade {
    started_at: Instant,
    paused_at: Option<Instant>,
    duration: Duration,
    /// The deck being faded out — already the standby by the time this exists.
    outgoing: usize,
}

/// A preload request held while a crossfade is still using the standby deck for the outgoing track.
struct PendingStandby {
    track_id: String,
    source: BoxedSource,
    duration: f64,
    loudness_gain: f32,
    health: Option<DeckHealth>,
    waiting_on_network: Option<DeckNetworkWait>,
    on_promote: Option<DeckPromote>,
    reply: Sender<Result<f64, String>>,
}

pub(crate) enum Command {
    Load {
        track_id: String,
        source: BoxedSource,
        /// The provider's own duration, used when the container does not declare one — Opus in
        /// WebM usually does not, and a zero duration would break preload timing upstream.
        fallback_duration_sec: f64,
        decoded_duration_sec: Option<f64>,
        loudness_db: Option<f32>,
        standby: bool,
        /// See `DeckHealth`. `None` for sources that cannot fail mid-playback.
        health: Option<DeckHealth>,
        waiting_on_network: Option<DeckNetworkWait>,
        on_promote: Option<DeckPromote>,
        reply: Sender<Result<f64, String>>,
    },
    Play(Sender<Result<(), String>>),
    Pause,
    Stop,
    Seek {
        seconds: f64,
        reply: Sender<Result<(), String>>,
    },
    Volume {
        volume: f32,
        muted: bool,
    },
    SetNormalization(bool),
    SetSleepTimer {
        duration_ms: Option<u64>,
        fade_ms: u64,
    },
    Rate(f32),
    /// Reopens the stream on a different device, `None` for the OS default. Both decks are lost
    /// with the old stream — the caller reloads whatever was playing, the same way a track
    /// recovers from a dead connection elsewhere in this pipeline.
    SetOutputDevice {
        id: Option<String>,
        reply: Sender<Result<(), String>>,
    },
    Transition {
        track_id: String,
        fade_ms: u64,
        reply: Sender<bool>,
    },
    /// Whether `track_id` is sitting decoded on the standby deck.
    HasStandby {
        track_id: String,
        reply: Sender<bool>,
    },
    DropStandby,
    /// Stops and clears the active deck only, leaving the standby deck untouched.
    ///
    /// The narrow counterpart to `DropStandby`, and the one a cancelled *load* needs: `Stop`
    /// clears both decks, which is right for an actual stop but wrong for a skip that lands
    /// mid-load — it discarded whatever the standby was decoding for the track the skip was
    /// heading towards, so a preload could never survive a second click arriving before the
    /// first one finished.
    DropActive,
    QueryPosition(Sender<f64>),
    QueryDuration(Sender<f64>),
}

/// The handle held as Tauri state. Cheap to clone, trivially `Send + Sync`.
pub(crate) struct NativeAudio {
    sender: Mutex<Option<Sender<Command>>>,
    app: AppHandle,
    /// Which device the next lazy thread start should open. Only consulted at startup — a
    /// change after that goes through `Command::SetOutputDevice` instead, via `set_output_device`.
    pending_device: Mutex<Option<String>>,
}

impl NativeAudio {
    pub(crate) fn new(app: AppHandle) -> Self {
        Self { sender: Mutex::new(None), app, pending_device: Mutex::new(None) }
    }

    fn spawn_thread(&self, slot: &mut Option<Sender<Command>>) -> Result<Sender<Command>, String> {
        let (tx, rx) = mpsc::channel();
        let (ready_tx, ready_rx) = mpsc::channel();
        let app = self.app.clone();
        let device = self
            .pending_device
            .lock()
            .map_err(|_| "native audio lock poisoned".to_string())?
            .clone();
        std::thread::Builder::new()
            .name("neno-audio".into())
            .spawn(move || run(app, rx, ready_tx, device))
            .map_err(|error| format!("audio thread failed to start: {error}"))?;

        ready_rx
            .recv()
            .map_err(|_| "audio thread stopped before it was ready".to_string())??;
        *slot = Some(tx.clone());
        Ok(tx)
    }

    /**
     * Starts the audio thread on first use.
     *
     * Deliberately lazy: opening an output device claims a real handle from the OS mixer, and a
     * user on the IFrame engine should never pay for one. A failure here is what a machine with
     * no working audio device reports, so it is surfaced rather than swallowed.
     */
    pub(crate) fn send(&self, command: Command) -> Result<(), String> {
        let mut slot = self
            .sender
            .lock()
            .map_err(|_| "native audio lock poisoned".to_string())?;

        let sender = match slot.as_ref() {
            Some(s) => s.clone(),
            None => self.spawn_thread(&mut slot)?,
        };

        match sender.send(command) {
            Ok(()) => Ok(()),
            Err(mpsc::SendError(retry_cmd)) => {
                // Audio thread has terminated or panicked. Re-spawn and retry once.
                *slot = None;
                let fresh = self.spawn_thread(&mut slot)?;
                fresh
                    .send(retry_cmd)
                    .map_err(|_| "audio thread is gone".to_string())
            }
        }
    }

    /**
     * Sets which output device the engine writes to, `None` for the OS default.
     *
     * Before the thread exists this only records the preference for the next lazy start — it
     * does not claim a device handle early, the same laziness `send` documents above. Once the
     * thread is running, `pending_device` is never looked at again, so a change from here on
     * hot-swaps the live stream instead.
     */
    pub(crate) fn set_output_device(&self, id: Option<String>) -> Result<(), String> {
        let sender = {
            let slot = self
                .sender
                .lock()
                .map_err(|_| "native audio lock poisoned".to_string())?;

            let Some(sender) = slot.as_ref().cloned() else {
                *self
                    .pending_device
                    .lock()
                    .map_err(|_| "native audio lock poisoned".to_string())? = id;
                return Ok(());
            };
            sender
        };

        let (tx, rx) = mpsc::channel();
        if sender.send(Command::SetOutputDevice { id: id.clone(), reply: tx }).is_err() {
            // Audio thread has died; re-spawn and retry
            let mut slot = self
                .sender
                .lock()
                .map_err(|_| "native audio lock poisoned".to_string())?;
            *slot = None;
            let fresh = self.spawn_thread(&mut slot)?;
            let (tx2, rx2) = mpsc::channel();
            fresh
                .send(Command::SetOutputDevice { id, reply: tx2 })
                .map_err(|_| "audio thread is gone".to_string())?;
            return rx2.recv().map_err(|_| "audio thread dropped the request".to_string())?;
        }
        rx.recv().map_err(|_| "audio thread dropped the request".to_string())?
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioOutputDevice {
    /// `DeviceId::to_string()` — opaque, and the only part of this that round-trips through
    /// `open_device_sink`. A device's name is not guaranteed unique or stable across a
    /// reconnect on every backend; its id is what cpal documents as surviving both.
    id: String,
    name: String,
    is_default: bool,
}

/**
 * Enumerates cpal output devices.
 *
 * Pure enumeration, not routed through the audio thread — it never opens a device, so an
 * IFrame-only user never pays for one just to see the dropdown, and it works before the thread
 * has ever started.
 */
pub(crate) fn list_output_devices() -> Result<Vec<AudioOutputDevice>, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        return Ok(Vec::new());
    }

    // When a sound server owns the hardware, its own sink list is the truth about what's
    // actually plugged in (it already does jack-sensing); raw ALSA per-card enumeration below
    // can't tell a live port from an empty one and duplicates what the server already presents.
    #[cfg(target_os = "linux")]
    if let Some(sinks) = pipewire_sinks() {
        return Ok(sinks);
    }

    use rodio::cpal::traits::HostTrait;

    let host = rodio::cpal::default_host();
    let default_id = host.default_output_device().and_then(|device| device.id().ok());
    let devices = host
        .output_devices()
        .map_err(|error| format!("failed to list audio output devices: {error}"))?;

    Ok(devices
        .filter_map(|device| {
            let id = device.id().ok()?;
            let id_string = id.to_string();
            #[cfg(target_os = "linux")]
            if is_alsa_plugin_noise(&id_string) {
                return None;
            }
            let name = device.description().ok()?.name().to_string();
            let is_default = default_id.as_ref() == Some(&id);
            Some(AudioOutputDevice { id: id_string, name, is_default })
        })
        .collect())
}

/// ALSA registers dozens of generic "type" PCMs — rate converters, plugin wrappers, and
/// per-card surround/iec958 variants most cards don't actually support — globally in
/// alsa.conf regardless of what hardware is plugged in, and cpal's hint enumeration surfaces
/// every one of them. On top of that, cpal's physical-device probe re-adds every card as raw
/// `hw:`/`plughw:` entries, duplicating the friendly `sysdefault:`/`hdmi:` hints for the same
/// hardware. This keeps only the handful of genuinely distinct, selectable outputs (default,
/// pulse/pipewire, and each card's sysdefault:/typed hint) and drops the rest.
///
/// ponytail: excluding `hw`/`plughw` outright assumes every card also gets a friendly hint
/// (true for the stock alsa.conf `sysdefault` auto-config). A card with no such hint would
/// become unselectable — if that surfaces, add it back only when its CARD= has no other entry.
#[cfg(target_os = "linux")]
fn is_alsa_plugin_noise(id: &str) -> bool {
    const NOISY_TYPES: &[&str] = &[
        "null", "jack", "oss", "speex", "speexrate", "lavrate", "samplerate", "upmix", "vdownmix",
        "surround21", "surround40", "surround41", "surround50", "surround51", "surround71",
        "iec958", "spdif", "usbstream", "dmix", "dsnoop", "front", "rear", "center_lfe", "side",
        "modem", "phoneline", "shm", "tee", "file", "empty", "rate", "route", "mulaw", "alaw",
        "adpcm", "plug", "multi", "ladspa", "asym", "hw", "plughw",
    ];
    let type_name = id.split(':').next().unwrap_or(id);
    NOISY_TYPES.contains(&type_name)
}

#[cfg(all(test, target_os = "linux"))]
mod alsa_device_filter_tests {
    use super::is_alsa_plugin_noise;

    #[test]
    fn drops_alsa_plugin_and_virtual_types() {
        assert!(is_alsa_plugin_noise("null"));
        assert!(is_alsa_plugin_noise("surround51:CARD=PCH,DEV=0"));
        assert!(is_alsa_plugin_noise("iec958:CARD=PCH,DEV=0"));
        assert!(is_alsa_plugin_noise("usbstream:CARD=Device"));
        assert!(is_alsa_plugin_noise("front:CARD=PCH,DEV=0"));
        // Raw hw:/plughw: duplicate the friendly sysdefault:/hdmi: hints for the same card.
        assert!(is_alsa_plugin_noise("hw:CARD=PCH,DEV=0"));
        assert!(is_alsa_plugin_noise("plughw:CARD=PCH,DEV=0"));
    }

    #[test]
    fn keeps_genuinely_selectable_outputs() {
        assert!(!is_alsa_plugin_noise("default"));
        assert!(!is_alsa_plugin_noise("pulse"));
        assert!(!is_alsa_plugin_noise("pipewire"));
        assert!(!is_alsa_plugin_noise("sysdefault:CARD=PCH"));
        assert!(!is_alsa_plugin_noise("hdmi:CARD=HDMI,DEV=0"));
    }
}

/// Prefix marking an id as a PipeWire/PulseAudio sink name rather than a cpal `DeviceId` — the
/// two live in different namespaces and `open_device_sink` needs to tell them apart.
#[cfg(target_os = "linux")]
const PIPEWIRE_SINK_ID_PREFIX: &str = "pipewire-sink:";

/// Sink list from `pactl`, when a sound server is running. `None` means no server (or `pactl`
/// missing) — falls back to raw ALSA enumeration.
#[cfg(target_os = "linux")]
fn pipewire_sinks() -> Option<Vec<AudioOutputDevice>> {
    let output = std::process::Command::new("pactl")
        .args(["-f", "json", "list", "sinks"])
        .output()
        .ok()?;
    let sinks = serde_json::from_slice::<serde_json::Value>(&output.stdout).ok()?;
    let sinks = sinks.as_array().filter(|sinks| !sinks.is_empty())?;

    let default_name = std::process::Command::new("pactl")
        .arg("get-default-sink")
        .output()
        .ok()
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string());

    Some(
        sinks
            .iter()
            .filter_map(|sink| {
                let name = sink.get("name")?.as_str()?;
                let description = sink.get("description").and_then(|d| d.as_str()).unwrap_or(name);
                Some(AudioOutputDevice {
                    id: format!("{PIPEWIRE_SINK_ID_PREFIX}{name}"),
                    name: description.to_string(),
                    is_default: default_name.as_deref() == Some(name),
                })
            })
            .collect(),
    )
}

/// Steers our own stream to `sink_name` after it's already open on whatever the server picked.
/// The ALSA "pulse"/"pipewire" virtual device cpal opens can't target a specific sink by name —
/// that's a sound-server-level move, done here via `pactl` rather than at open time.
///
/// A failure here is never fatal: the stream keeps playing on the server's chosen sink, same as
/// before the user picked a different one, which is a smaller surprise than losing audio.
#[cfg(target_os = "linux")]
fn move_our_stream_to_pipewire_sink(sink_name: &str) {
    // ponytail: bounded retry rather than a proper "client registered" signal — PipeWire needs
    // a moment after the stream opens before our sink-input shows up in its graph.
    for attempt in 0..10 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(50));
        }
        let Some(sink_input_id) = our_sink_input_id() else { continue };
        let moved = std::process::Command::new("pactl")
            .args(["move-sink-input", &sink_input_id.to_string(), sink_name])
            .status()
            .is_ok_and(|status| status.success());
        if moved {
            return;
        }
    }
    eprintln!(
        "[internal][tauri][warn] failed to move audio stream to pipewire sink sink={sink_name}"
    );
}

/// The freshest sink-input whose client name is ours — cpal opens a brand new PipeWire client
/// on every device switch, so the highest index among ours is the one that was just opened.
#[cfg(target_os = "linux")]
fn our_sink_input_id() -> Option<u64> {
    let output = std::process::Command::new("pactl")
        .args(["-f", "json", "list", "sink-inputs"])
        .output()
        .ok()?;
    let inputs = serde_json::from_slice::<serde_json::Value>(&output.stdout).ok()?;
    inputs
        .as_array()?
        .iter()
        .filter(|input| {
            input
                .get("properties")
                .and_then(|props| props.get("application.name"))
                .and_then(|name| name.as_str())
                .is_some_and(|name| name.contains(env!("CARGO_PKG_NAME")))
        })
        .filter_map(|input| input.get("index")?.as_u64())
        .max()
}

/**
 * Opens the sink for `id`, or the OS default when `id` is `None`.
 *
 * A device id that no longer resolves — unplugged, a saved choice from a machine that changed
 * underneath it — falls back to the default rather than refusing outright. The alternative is a
 * stored preference from weeks ago turning into silence the user has to notice and go fix in
 * settings, which is a worse failure than picking a device for them.
 */
fn open_default_sink_with_retry() -> Result<MixerDeviceSink, String> {
    let mut last_err = String::new();
    // Up to 5 attempts: 0ms, 150ms, 300ms, 450ms, 600ms total delay = ~1.5s window
    // This allows Android / OS audio routing to finish transitioning (e.g. bluetooth disconnect/connect, call ends)
    for attempt in 0..5 {
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            #[cfg(target_os = "android")]
            {
                use rodio::cpal::traits::HostTrait;
                let target_rate = std::num::NonZero::new(
                    crate::android_output_sample_rate().unwrap_or(48_000),
                )
                .expect("sample rate non-zero");
                let stereo = std::num::NonZero::new(2).expect("channels non-zero");
                if let Some(device) = rodio::cpal::default_host().default_output_device() {
                    if let Ok(builder) = DeviceSinkBuilder::from_device(device) {
                        if let Ok(stream) = builder
                            .with_sample_rate(target_rate)
                            .with_channels(stereo)
                            .with_sample_format(rodio::cpal::SampleFormat::F32)
                            .with_buffer_size(rodio::cpal::BufferSize::Fixed(4096))
                            .open_stream()
                        {
                            return Ok(stream);
                        }
                    }
                }
            }
            DeviceSinkBuilder::open_default_sink()
        }));
        match res {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(error)) => {
                last_err = format!("{error}");
            }
            Err(_) => {
                last_err = "audio hardware initialization panicked".to_string();
            }
        }
        if attempt < 4 {
            std::thread::sleep(std::time::Duration::from_millis(150 * (attempt as u64 + 1)));
        }
    }
    Err(format!("no audio output device: {last_err}"))
}

fn open_device_sink(id: Option<&str>) -> Result<MixerDeviceSink, String> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = id;
        return open_default_sink_with_retry();
    }

    #[cfg(target_os = "linux")]
    if let Some(sink_name) = id.and_then(|id| id.strip_prefix(PIPEWIRE_SINK_ID_PREFIX)) {
        let stream = open_default_sink_with_retry()
            .map_err(|error| format!("no audio output device: {error}"))?;
        move_our_stream_to_pipewire_sink(sink_name);
        return Ok(stream);
    }

    let device = id.and_then(|id| {
        let device = find_output_device(id);
        if device.is_none() {
            eprintln!(
                "[internal][tauri][warn] native_audio output device not found, using default id={}",
                id
            );
        }
        device
    });

    match device {
        Some(device) => {
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                DeviceSinkBuilder::from_device(device).and_then(DeviceSinkBuilder::open_stream)
            }));
            match res {
                Ok(Ok(stream)) => Ok(stream),
                Ok(Err(error)) => {
                    eprintln!(
                        "[internal][tauri][warn] failed to open requested device ({error}), falling back to default"
                    );
                    open_default_sink_with_retry()
                }
                Err(_) => open_default_sink_with_retry(),
            }
        }
        None => open_default_sink_with_retry(),
    }
}

fn find_output_device(id: &str) -> Option<rodio::Device> {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = id;
        return None;
    }

    use rodio::cpal::traits::HostTrait;

    let id: rodio::cpal::DeviceId = id.parse().ok()?;
    rodio::cpal::default_host().device_by_id(&id)
}

/// Sends a command and waits for its reply, mapping a dead thread to an error rather than a
/// hang. Every reply channel in `Command` is a one-shot, so a single `recv` is the whole
/// protocol.
pub(crate) fn request<T>(
    state: &NativeAudio,
    build: impl FnOnce(Sender<T>) -> Command,
) -> Result<T, String> {
    let (tx, rx) = mpsc::channel();
    state.send(build(tx))?;
    rx.recv()
        .map_err(|_| "audio thread dropped the request".to_string())
}

fn run(
    app: AppHandle,
    rx: Receiver<Command>,
    ready: Sender<Result<(), String>>,
    initial_device: Option<String>,
) {
    let stream = match open_device_sink(initial_device.as_deref()) {
        Ok(stream) => stream,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    let decks = [
        Deck::empty(Player::connect_new(stream.mixer())),
        Deck::empty(Player::connect_new(stream.mixer())),
    ];
    for deck in &decks {
        deck.sink.pause();
    }

    let mut engine = Engine {
        app,
        _stream: Some(stream),
        decks,
        active: 0,
        volume: 1.0,
        muted: false,
        normalization_enabled: true,
        sleep_deadline: None,
        sleep_fade: Duration::from_secs(10),
        rate: 1.0,
        playing: false,
        fade: None,
        pending_standby: None,
        last_pos_ms: 0,
        stalled_ticks: 0,
        last_stall_recovery_at: None,
    };

    if ready.send(Ok(())).is_err() {
        return;
    }

    let mut next_tick = Instant::now() + TICK;
    loop {
        let now = Instant::now();
        let until_tick = next_tick.saturating_duration_since(now);
        // A fade needs finer steps than the position tick, so whichever is due first wins.
        let timeout = if engine.fade.is_some() { until_tick.min(FADE_STEP) } else { until_tick };

        match rx.recv_timeout(timeout) {
            Ok(command) => {
                if engine.handle(command) {
                    return;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            // Every sender is gone, which only happens at shutdown.
            Err(RecvTimeoutError::Disconnected) => return,
        }

        engine.advance_fade();
        if Instant::now() >= next_tick {
            engine.tick();
            next_tick = Instant::now() + TICK;
        }
    }
}

struct Engine {
    app: AppHandle,
    /// Dropping this closes the output device, so it outlives every deck connected to it.
    _stream: Option<MixerDeviceSink>,
    decks: [Deck; 2],
    active: usize,
    volume: f32,
    muted: bool,
    normalization_enabled: bool,
    sleep_deadline: Option<Instant>,
    sleep_fade: Duration,
    rate: f32,
    playing: bool,
    fade: Option<Fade>,
    pending_standby: Option<PendingStandby>,
    last_pos_ms: u64,
    stalled_ticks: u16,
    #[cfg_attr(not(target_os = "android"), allow(dead_code))]
    last_stall_recovery_at: Option<Instant>,
}

impl Engine {
    fn standby(&self) -> usize {
        1 - self.active
    }

    fn output_volume(&self) -> f32 {
        if self.muted {
            0.0
        } else {
            self.volume
        }
    }

    fn sleep_volume_scale(&self) -> f32 {
        let Some(deadline) = self.sleep_deadline else {
            return 1.0;
        };
        let now = Instant::now();
        if now >= deadline {
            return 0.0;
        }
        let fade_secs = self.sleep_fade.as_secs_f32();
        if fade_secs <= 0.0 {
            return 1.0;
        }
        let remaining = deadline.duration_since(now).as_secs_f32();
        if remaining >= fade_secs {
            return 1.0;
        }
        let t = (remaining / fade_secs).clamp(0.0, 1.0);
        // Smoothstep ramp 1.0 -> 0.0
        t * t * (3.0 - 2.0 * t)
    }

    fn deck_output_volume(&self, deck_index: usize) -> f32 {
        let norm_gain = if self.normalization_enabled {
            self.decks[deck_index].loudness_gain
        } else {
            1.0
        };
        self.output_volume() * norm_gain * self.sleep_volume_scale()
    }

    fn clear_pending_standby(&mut self) {
        if let Some(pending) = self.pending_standby.take() {
            let _ = pending
                .reply
                .send(Err("standby load cancelled".to_string()));
        }
    }

    fn ensure_stream(&mut self) -> Result<(), String> {
        if self._stream.is_some() {
            return Ok(());
        }
        let stream = open_device_sink(None)?;
        let decks = [
            Deck::empty(Player::connect_new(stream.mixer())),
            Deck::empty(Player::connect_new(stream.mixer())),
        ];
        for deck in &decks {
            deck.sink.pause();
        }
        self._stream = Some(stream);
        self.decks = decks;
        self.active = 0;
        self.playing = false;
        Ok(())
    }

    fn apply_pending_standby(&mut self) {
        if let Some(pending) = self.pending_standby.take() {
            let standby = self.standby();
            let rate = self.rate;
            let deck = &mut self.decks[standby];
            deck.sink.stop();
            deck.sink.pause();
            deck.sink.set_volume(0.0);
            deck.sink.set_speed(rate);
            deck.sink.append(pending.source);
            deck.track_id = Some(pending.track_id);
            deck.duration_sec = pending.duration;
            deck.loudness_gain = pending.loudness_gain;
            deck.health = pending.health;
            deck.waiting_on_network = pending.waiting_on_network;
            deck.on_promote = pending.on_promote;
            let _ = pending.reply.send(Ok(pending.duration));
        }
    }

    /// Returns true when the thread should stop.
    fn handle(&mut self, command: Command) -> bool {
        match command {
            Command::Load {
                track_id,
                source,
                fallback_duration_sec,
                decoded_duration_sec,
                loudness_db,
                standby,
                health,
                waiting_on_network,
                on_promote,
                reply,
            } => {
                if let Err(error) = self.ensure_stream() {
                    let _ = reply.send(Err(error));
                    return false;
                }
                let duration = decoded_duration_sec
                    .filter(|value| *value > 0.0)
                    .unwrap_or(fallback_duration_sec)
                    .max(0.0);
                let loudness_gain = compute_loudness_gain(loudness_db);

                /*
                 * The standby deck is actively playing the outgoing track during a crossfade.
                 * Loading onto it now would stop the outgoing track mid-fade and clear it when
                 * the fade finishes. Hold the request until the crossfade closes, then load it.
                 */
                if standby && self.fade.is_some() {
                    self.clear_pending_standby();
                    self.pending_standby = Some(PendingStandby {
                        track_id,
                        source,
                        duration,
                        loudness_gain,
                        health,
                        waiting_on_network,
                        on_promote,
                        reply,
                    });
                    return false;
                }

                let index = if standby { self.standby() } else { self.active };
                if !standby {
                    // A fade against a deck that is being reloaded would ramp a track that is
                    // no longer there.
                    self.cancel_fade();
                }

                let rate = self.rate;
                let norm_enabled = self.normalization_enabled;
                let base_vol = self.output_volume() * self.sleep_volume_scale();
                let volume = if standby {
                    0.0
                } else {
                    base_vol * (if norm_enabled { loudness_gain } else { 1.0 })
                };

                let deck = &mut self.decks[index];
                deck.sink.stop();
                deck.sink.pause();
                deck.sink.set_volume(volume);
                deck.sink.set_speed(rate);
                deck.sink.append(source);
                deck.track_id = Some(track_id);
                deck.duration_sec = duration;
                deck.loudness_gain = loudness_gain;
                deck.health = health;
                deck.waiting_on_network = waiting_on_network;
                deck.on_promote = on_promote;

                if !standby {
                    self.playing = false;
                    self.stalled_ticks = 0;
                    self.last_pos_ms = 0;
                }
                let _ = reply.send(Ok(duration));
            }
            Command::Play(reply) => {
                if self._stream.is_none() {
                    let _ = reply.send(Err("no active audio output device".to_string()));
                    return false;
                }
                /*
                 * A crossfade already started this deck and owns its volume. The player calls
                 * `play` right after a transition to take the claim, and writing full volume
                 * here would jump the ramp to its end for the rest of the fade window.
                 */
                let volume = self.fade.is_none().then(|| self.deck_output_volume(self.active));
                let deck = &mut self.decks[self.active];
                if deck.track_id.is_none() {
                    let _ = reply.send(Err("no track is loaded".to_string()));
                    return false;
                }
                if let Some(volume) = volume {
                    deck.sink.set_volume(volume);
                }
                deck.sink.play();
                if let Some(fade) = &mut self.fade {
                    if let Some(paused_at) = fade.paused_at.take() {
                        fade.started_at += paused_at.elapsed();
                    }
                    self.decks[fade.outgoing].sink.play();
                }
                self.playing = true;
                self.stalled_ticks = 0;
                let _ = reply.send(Ok(()));
            }
            Command::Pause => {
                self.decks[self.active].sink.pause();
                if let Some(fade) = &mut self.fade {
                    if fade.paused_at.is_none() {
                        fade.paused_at = Some(Instant::now());
                    }
                    self.decks[fade.outgoing].sink.pause();
                }
                self.playing = false;
            }
            Command::Stop => {
                self.clear_pending_standby();
                self.cancel_fade();
                for deck in &mut self.decks {
                    deck.clear();
                }
                self.playing = false;
            }
            Command::Seek { seconds, reply } => {
                let target = Duration::from_secs_f64(seconds.max(0.0));
                self.stalled_ticks = 0;
                let result = self.decks[self.active].sink.try_seek(target).map_err(|error| {
                    eprintln!("[internal][tauri][warn] native audio seek failed: {error}");
                    format!("native audio seek failed: {error}")
                });
                let _ = reply.send(result);
            }
            Command::Volume { volume, muted } => {
                self.volume = volume.clamp(0.0, 1.0);
                self.muted = muted;
                // A fade owns both volumes until it finishes; writing here would jump the ramp.
                if self.fade.is_none() {
                    let vol = self.deck_output_volume(self.active);
                    self.decks[self.active].sink.set_volume(vol);
                }
            }
            Command::SetNormalization(enabled) => {
                self.normalization_enabled = enabled;
                if self.fade.is_none() {
                    let vol = self.deck_output_volume(self.active);
                    self.decks[self.active].sink.set_volume(vol);
                }
            }
            Command::SetSleepTimer { duration_ms, fade_ms } => {
                match duration_ms {
                    Some(ms) if ms > 0 => {
                        self.sleep_deadline = Some(Instant::now() + Duration::from_millis(ms));
                        self.sleep_fade = Duration::from_millis(fade_ms);
                    }
                    _ => {
                        self.sleep_deadline = None;
                    }
                }
                if self.fade.is_none() {
                    let vol = self.deck_output_volume(self.active);
                    self.decks[self.active].sink.set_volume(vol);
                }
            }
            Command::Rate(rate) => {
                self.rate = rate.clamp(0.25, 4.0);
                for deck in &self.decks {
                    deck.sink.set_speed(self.rate);
                }
            }
            Command::Transition { track_id, fade_ms, reply } => {
                if let Some(pending) = &self.pending_standby {
                    if pending.track_id == track_id {
                        self.apply_pending_standby();
                    }
                }
                let standby = self.standby();
                if self.decks[standby].track_id.as_deref() != Some(track_id.as_str()) {
                    let _ = reply.send(false);
                    return false;
                }
                /*
                 * Checked again here, not only in `HasStandby`.
                 *
                 * The download can fail in the gap between the caller asking and the caller
                 * swapping, and this is the last point where refusing is free — past it the
                 * outgoing deck has been cleared and there is nothing to fall back to.
                 */
                if !self.decks[standby].is_healthy() {
                    eprintln!(
                        "[internal][tauri][warn] native_audio transition refused, download failed track_id={}",
                        track_id
                    );
                    self.decks[standby].clear();
                    let _ = reply.send(false);
                    return false;
                }

                self.cancel_fade();
                if let Some(promote) = self.decks[standby].on_promote.take() {
                    promote();
                }
                let target = self.deck_output_volume(standby);
                let outgoing = self.active;
                self.active = standby;
                self.playing = true;
                self.stalled_ticks = 0;
                self.last_pos_ms = 0;

                if fade_ms == 0 {
                    // Instant background/gapless handover: never start at 0.0 volume so a throttled
                    // or stalled frame cannot leave the incoming sink silent while state says playing.
                    self.decks[standby].sink.set_volume(target);
                    self.decks[standby].sink.set_speed(self.rate);
                    self.decks[standby].sink.play();
                    self.decks[outgoing].clear();
                    self.fade = None;
                } else {
                    self.decks[standby].sink.set_volume(0.0);
                    self.decks[standby].sink.set_speed(self.rate);
                    self.decks[standby].sink.play();
                    self.fade = Some(Fade {
                        started_at: Instant::now(),
                        paused_at: None,
                        duration: Duration::from_millis(fade_ms),
                        outgoing,
                    });
                }
                let _ = reply.send(true);
            }
            Command::HasStandby { track_id, reply } => {
                let standby = self.standby();
                let is_loaded = self.decks[standby].track_id.as_deref() == Some(track_id.as_str());
                let is_pending = self.pending_standby.as_ref().map(|p| p.track_id.as_str()) == Some(track_id.as_str());
                let matched = is_loaded || is_pending;
                /*
                 * A preloaded deck whose download died is worse than no preload at all: the
                 * caller would skip stream resolution, hand over gaplessly, and play the few
                 * seconds that did arrive. Reporting it as absent sends the caller down the
                 * normal load path, which resolves a fresh URL.
                 */
                if is_loaded && !self.decks[standby].is_healthy() {
                    eprintln!(
                        "[internal][tauri][warn] native_audio standby discarded, download failed track_id={}",
                        track_id
                    );
                    self.decks[standby].clear();
                    let _ = reply.send(false);
                    return false;
                }
                let _ = reply.send(matched);
            }
            Command::DropStandby => {
                self.clear_pending_standby();
                if self.fade.is_none() {
                    let standby = self.standby();
                    self.decks[standby].clear();
                }
            }
            Command::DropActive => {
                // A fade reads the active deck's volume every tick; cancel it first, or the
                // next tick would ramp a deck that was just cleared.
                self.cancel_fade();
                self.decks[self.active].clear();
                self.playing = false;
            }
            Command::QueryPosition(reply) => {
                let pos = if self.decks[self.active].track_id.is_some() {
                    self.decks[self.active].sink.get_pos().as_secs_f64()
                } else {
                    0.0
                };
                let _ = reply.send(pos);
            }
            Command::QueryDuration(reply) => {
                let dur = if self.decks[self.active].track_id.is_some() {
                    self.decks[self.active].duration_sec
                } else {
                    0.0
                };
                let _ = reply.send(dur);
            }
            Command::SetOutputDevice { id, reply } => {
                // Cancel any in-progress crossfade
                self.clear_pending_standby();
                self.fade = None;
                for deck in &mut self.decks {
                    deck.clear();
                }
                self.playing = false;
                // CRUCIAL: Explicitly drop the old stream FIRST so Android AAudio/AudioTrack releases
                // the hardware output endpoint before we request a new one!
                drop(self._stream.take());

                match open_device_sink(id.as_deref()) {
                    Ok(stream) => {
                        let decks = [
                            Deck::empty(Player::connect_new(stream.mixer())),
                            Deck::empty(Player::connect_new(stream.mixer())),
                        ];
                        for deck in &decks {
                            deck.sink.pause();
                        }
                        self._stream = Some(stream);
                        self.decks = decks;
                        self.active = 0;
                        self.stalled_ticks = 0;
                        self.last_pos_ms = 0;
                        let _ = reply.send(Ok(()));
                    }
                    Err(error) => {
                        // Recover onto the OS default sink instead of leaving `_stream` None.
                        if id.is_some() {
                            if let Ok(fallback_stream) = open_device_sink(None) {
                                let decks = [
                                    Deck::empty(Player::connect_new(fallback_stream.mixer())),
                                    Deck::empty(Player::connect_new(fallback_stream.mixer())),
                                ];
                                for deck in &decks {
                                    deck.sink.pause();
                                }
                                self._stream = Some(fallback_stream);
                                self.decks = decks;
                                self.active = 0;
                            }
                        }
                        let _ = reply.send(Err(error));
                    }
                }
            }
        }
        false
    }

    fn cancel_fade(&mut self) {
        if let Some(fade) = self.fade.take() {
            let volume = self.deck_output_volume(self.active);
            self.decks[self.active].sink.set_volume(volume);
            self.decks[fade.outgoing].clear();
            self.apply_pending_standby();
        }
    }

    /// Moves an in-progress crossfade one step, and finishes it when the window closes.
    fn advance_fade(&mut self) {
        if !self.playing {
            return;
        }
        let Some(fade) = &self.fade else { return };
        if fade.paused_at.is_some() {
            return;
        }
        let progress = (fade.started_at.elapsed().as_secs_f32()
            / fade.duration.as_secs_f32().max(f32::EPSILON))
        .clamp(0.0, 1.0);
        let outgoing = fade.outgoing;
        let outgoing_target = self.deck_output_volume(outgoing);
        let active_target = self.deck_output_volume(self.active);

        /*
         * Equal-power rather than linear. Two linear ramps crossing at half volume sum to an
         * audible dip in the middle, because loudness is not proportional to amplitude; the
         * sine/cosine pair holds perceived level constant across the transition.
         */
        self.decks[outgoing]
            .sink
            .set_volume(outgoing_target * (progress * std::f32::consts::FRAC_PI_2).cos());
        self.decks[self.active]
            .sink
            .set_volume(active_target * (progress * std::f32::consts::FRAC_PI_2).sin());

        if progress >= 1.0 {
            self.fade = None;
            self.decks[outgoing].clear();
            self.decks[self.active].sink.set_volume(active_target);
            self.apply_pending_standby();
        }
    }

    fn tick(&mut self) {
        let index = self.active;

        // Native background sleep timer: runs on the audio thread even while Android WebView is frozen.
        if let Some(deadline) = self.sleep_deadline {
            let now = Instant::now();
            if now >= deadline {
                let pos_sec = if self.decks[index].track_id.is_some() {
                    self.decks[index].sink.get_pos().as_secs_f64()
                } else {
                    0.0
                };
                self.sleep_deadline = None;
                self.cancel_fade();
                self.decks[self.active].sink.pause();
                self.playing = false;
                self.stalled_ticks = 0;
                // Restore full deck volume so the next manual play never starts silent.
                let restored_vol = self.deck_output_volume(self.active);
                self.decks[self.active].sink.set_volume(restored_vol);
                crate::background_queue::on_native_sleep_timer_fired(&self.app, pos_sec);
                let _ = self.app.emit("native-sleep-timer-fired", ());
                return;
            }
            if self.playing && self.fade.is_none() && self.decks[index].track_id.is_some() {
                let vol = self.deck_output_volume(index);
                self.decks[index].sink.set_volume(vol);
            }
        }

        let Some(track_id) = self.decks[index].track_id.clone() else {
            self.stalled_ticks = 0;
            return;
        };

        /*
         * An empty sink means the decoder ran out, which is the only end-of-track signal there
         * is. Suppressed mid-fade: the outgoing deck emptying there is the transition working,
         * not the new track finishing.
         */
        if self.playing && self.fade.is_none() && self.decks[index].sink.empty() {
            let pos_sec = self.decks[index].sink.get_pos().as_secs_f64();
            let duration_sec = self.decks[index].duration_sec;
            let stream_failed = !self.decks[index].is_healthy();
            self.decks[index].clear();
            self.playing = false;
            self.stalled_ticks = 0;
            self.last_pos_ms = 0;
            let _ = self.app.emit(
                "native-audio-ended",
                EndedEvent { track_id: track_id.clone(), stream_failed },
            );
            crate::background_queue::on_native_track_ended(
                self.app.clone(),
                track_id,
                pos_sec,
                duration_sec,
                stream_failed,
            );
            return;
        }

        if !self.playing {
            self.stalled_ticks = 0;
            return;
        }
        if self.fade.is_none() {
            if self.decks[index].sink.is_paused() {
                eprintln!(
                    "[internal][tauri][warn] native_audio sink unexpectedly paused while playing=true track_id={}, auto-resuming",
                    track_id
                );
                let vol = self.deck_output_volume(index);
                self.decks[index].sink.set_volume(vol);
                self.decks[index].sink.play();
            } else if !self.muted && self.sleep_deadline.is_none() && self.decks[index].sink.volume() <= 0.0001 {
                let vol = self.deck_output_volume(index);
                self.decks[index].sink.set_volume(vol);
            }
        }
        let pos_sec = self.decks[index].sink.get_pos().as_secs_f64();
        let pos_ms = (pos_sec * 1000.0) as u64;
        if pos_ms != self.last_pos_ms {
            self.last_pos_ms = pos_ms;
            self.stalled_ticks = 0;
        } else if self.fade.is_none()
            && self.decks[index].is_healthy()
            && !self.decks[index].sink.empty()
            && !(pos_ms > 0 && self.decks[index].is_waiting_on_network())
        {
            self.stalled_ticks = self.stalled_ticks.saturating_add(1);
            #[cfg(target_os = "android")]
            {
                // Stalls right at 0:00 after Command::Play indicate a dead AAudio sink; recover
                // after ~2s (8 ticks) instead of waiting 6s (24 ticks) like mid-track stalls.
                let stall_threshold = if pos_ms == 0 { 8 } else { 24 };
                if self.stalled_ticks >= stall_threshold {
                    self.stalled_ticks = 0;
                    let cooldown_ok = self
                        .last_stall_recovery_at
                        .is_none_or(|t| t.elapsed() >= Duration::from_secs(20));
                    if cooldown_ok {
                        self.last_stall_recovery_at = Some(Instant::now());
                        eprintln!(
                            "[internal][tauri][warn] native_audio stalled track_id={} pos_ms={}, refreshing output device",
                            track_id, pos_ms
                        );
                        if crate::background_queue::is_android_app_in_foreground() {
                            notify_android_media_command("audioDeviceChanged");
                        } else {
                            let app_clone = self.app.clone();
                            tauri::async_runtime::spawn(async move {
                                crate::background_queue::handle_native_media_command(
                                    &app_clone,
                                    "audioDeviceChanged",
                                )
                                .await;
                            });
                        }
                    }
                }
            }
        } else {
            self.stalled_ticks = 0;
        }
        #[cfg(target_os = "android")]
        if self.playing && self.fade.is_none() && self.decks[index].duration_sec > 0.0 {
            crate::background_queue::maybe_ensure_background_prewarm(
                self.app.clone(),
                track_id.clone(),
                pos_sec,
            );
            crate::background_queue::maybe_trigger_native_crossfade(
                self.app.clone(),
                track_id.clone(),
                pos_sec,
                self.decks[index].duration_sec,
            );
        }
        let _ = self.app.emit(
            "native-audio-position",
            PositionEvent {
                track_id,
                position_sec: pos_sec,
                duration_sec: self.decks[index].duration_sec,
            },
        );
    }
}

#[cfg(target_os = "android")]
pub(crate) fn notify_android_media_command(command: &str) {
    unsafe {
        let ctx = ndk_context::android_context();
        let vm_ptr = ctx.vm();
        if vm_ptr.is_null() {
            return;
        }
        let vm = match jni::JavaVM::from_raw(vm_ptr as *mut jni::sys::JavaVM) {
            Ok(v) => v,
            Err(_) => return,
        };
        let Ok(mut env) = vm.attach_current_thread() else {
            return;
        };
        let _ = env.with_local_frame(16, |env| -> jni::errors::Result<()> {
            if !ctx.context().is_null() {
                let context_obj = std::mem::ManuallyDrop::new(jni::objects::JObject::from_raw(
                    ctx.context() as jni::sys::jobject,
                ));
                crate::android_cache_classes(env, &*context_obj);
            }
            let Some(cls_ref) = crate::android_main_activity_class() else {
                return Ok(());
            };
            let main_activity_class =
                std::mem::ManuallyDrop::new(jni::objects::JClass::from_raw(cls_ref.as_raw()));
            let inst_res = env.get_static_field(
                &*main_activity_class,
                "instance",
                "Lcom/neno/desktop/MainActivity;",
            );
            match inst_res.and_then(|v| v.l()) {
                Ok(instance_obj) if !instance_obj.is_null() => {
                    if let Ok(cmd_str) = env.new_string(command) {
                        if env
                            .call_method(
                                &instance_obj,
                                "dispatchMediaControl",
                                "(Ljava/lang/String;)V",
                                &[(&cmd_str).into()],
                            )
                            .is_err()
                        {
                            crate::android_clear_exception(env);
                        }
                    } else {
                        crate::android_clear_exception(env);
                    }
                }
                Ok(_) => {}
                Err(_) => {
                    crate::android_clear_exception(env);
                }
            }
            Ok(())
        });
        crate::android_clear_exception(&mut env);
    }
}

#[cfg(test)]
mod tests {
    use super::compute_loudness_gain;

    #[test]
    fn compute_loudness_gain_clamps_and_handles_missing_or_nan() {
        assert_eq!(compute_loudness_gain(None), 1.0);
        assert_eq!(compute_loudness_gain(Some(f32::NAN)), 1.0);
        assert_eq!(compute_loudness_gain(Some(f32::INFINITY)), 1.0);
        assert!((compute_loudness_gain(Some(0.0)) - 1.0).abs() < 1e-5);

        // +10 dB louder -> 10^(-0.5) ≈ 0.3162, within [0.25, 1.45]
        let loud = compute_loudness_gain(Some(10.0));
        assert!((loud - 10_f32.powf(-10.0 / 20.0)).abs() < 1e-5);
        assert!(loud >= 0.25 && loud < 0.5);

        // Extreme +20 dB clamps at 0.25
        assert_eq!(compute_loudness_gain(Some(20.0)), 0.25);

        // -10 dB quieter -> raw 3.16x clamps gently at 1.45 (~+3.2 dB)
        assert_eq!(compute_loudness_gain(Some(-10.0)), 1.45);
    }
}

