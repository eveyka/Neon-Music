import type { DataSource, StreamData } from "../datasource/DataSource";
import type { Lyrics, Track } from "../datasource/types";
import { logInternalDebug, logInternalError, logInternalInfo, logInternalWarn } from "../internal/logging";
import { isPrematureEnd } from "./prematureEnd";
import { AudioEngine, isEmbedRestrictedPlaybackError } from "./AudioEngine";
import { Queue } from "./Queue";
import { NavigationCoalescer } from "./navigationCoalescer";
import { recordPlay } from "./playHistory";
import { computeQueueWindow } from "./queueWindow";
import { getOfflineTrack, isTrackDownloaded } from "./offlineStore";
import { hasPreloadDeck } from "./preloadDeck";
import { getAudioEngineMode, usesRustAudioEngine } from "../ui/settings/audioEngine";
import { isMobileDevice } from "../ui/platform";
import {
  ackBackgroundSyncState,
  beginTransition,
  getBackgroundSyncState,
  getLatestNativeAdvanceCount,
  provideBackgroundStreamSource,
  setNativeSleepTimer,
  setOutputDevice,
  syncBackgroundQueue,
  type BackgroundPlaybackSyncState,
  type BackgroundQueueTrackInput,
} from "./rustAudio";
import { DiscordRpcService } from "./DiscordRPC";
import { buildTrackShareUrl } from "../ui/links";

const QUEUE_BUFFER_AHEAD = 20;
const BACKGROUND_QUEUE_BUFFER_AHEAD = 8;
const BACKGROUND_PREWARM_MIN_READY = 5;
const STREAM_BUFFER_TTL_MS = 20 * 60 * 1000;
const STREAM_BUFFER_MAX_ENTRIES = 40;
const BUFFER_STEP_DELAY_MS = 1400;

function inTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
import {
  MAX_CROSSFADE_SEC,
  readPlaybackSettings,
  savePlaybackSettings,
  type PlaybackSettings,
} from "./playbackSettings";

/**
 * How the queue advances. Repeat only — shuffle is a separate, independent flag.
 *
 * They used to share one enum, which made them mutually exclusive: turning on repeat-all
 * silently restored the queue to its original order, so "shuffle this playlist on loop" — the
 * single most common combination — was unreachable.
 */
export type PlaybackOrderMode = "in-order" | "repeat-one" | "repeat-all";

/** How often playback position is checked for an upcoming transition. */
const TRANSITION_TICK_MS = 250;

/**
 * How early the next track is cued.
 *
 * 50 seconds allows ample headroom for mobile network latency, YouTube stream token resolution,
 * and decoding initial audio packets onto the Rust standby deck so crossfades trigger 100%
 * systematically on every track.
 */
const PRELOAD_LEAD_SEC = 60;

/**
 * How often a play in progress is reported to the provider's history.
 *
 * Matches what YouTube's own player does. The interval is the point, not the value: reported
 * watch time has to grow with real elapsed time or it is discarded — a single ping claiming a
 * whole track was heard is accepted and counted as nothing.
 */
const SCROBBLE_TICK_MS = 30_000;
/** How long after the last volume change the settings are written. See setVolume. */
const PLAYBACK_SETTINGS_PERSIST_MS = 400;
/**
 * How much of a track may be left when it ends before that counts as a failure rather than a
 * finish. Generous, because the only thing on the other side of it is a needless reload.
 *
 * Raised from 5 → 10 s: mobile networks (especially 4G handoffs) can stall for several seconds
 * and a 5-second window was tight enough that a slow-to-drain buffer looked like a stream
 * failure, triggering an unnecessary reload or skip on every other track.
 */
const PREMATURE_END_TOLERANCE_SEC = 10;

export type PlayerStatus = "idle" | "loading" | "playing" | "paused" | "error";

export interface PlayerState {
  status: PlayerStatus;
  currentTrack: Track | null;
  history: Track[];
  error: string | null;
  playbackOrderMode: PlaybackOrderMode;
  /** Independent of playbackOrderMode: shuffle and repeat compose freely. */
  shuffleEnabled: boolean;
  volume: number;
  muted: boolean;
}

export interface PlayerSession {
  currentTrack: Track | null;
  history: Track[];
  queue: Track[];
  queueIndex: number;
  manualQueueLength?: number;
  /** Index into `queue` after which playback stops, or null. Deliberately not persisted. */
  stopAfterQueueIndex?: number | null;
  /**
   * How far `queue` is offset from the live, unwindowed queue the controller's index-taking
   * methods (`playQueueTrackAt`, `removeFromQueueAt`, ...) operate on. Deliberately not
   * persisted-meaningful: after a restore the live queue *is* the persisted slice, so the
   * offset resets to 0.
   */
  queueWindowStart?: number;
  status: "playing" | "paused" | "idle";
  positionSec: number;
  volume: number;
  muted: boolean;
  autoplayEnabled: boolean;
  playbackOrderMode: PlaybackOrderMode;
  shuffleEnabled?: boolean;
  isPlaylistMode?: boolean;
  queueContext?: QueueContext | null;
}

export interface QueueContext {
  type: "album" | "artist" | "playlist" | "radio" | "mix" | "custom";
  title: string;
  id?: string;
}

type Listener = () => void;
const DISCORD_ASSET_URL_LIMIT = 256;
/** How long the sleep timer spends fading out before it pauses. */
const SLEEP_FADE_MS = 20_000;

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return String(error);
}

/** A session saved before shuffle split out stored it as the order mode. */
function wasLegacyShuffleMode(mode: unknown): boolean {
  return mode === "shuffle";
}

function normalizePlaybackOrderMode(mode: unknown): PlaybackOrderMode {
  if (mode === "repeat-one") return "repeat-one";
  if (mode === "repeat-all") return "repeat-all";
  return "in-order";
}

function getYouTubeMusicTrackUrl(track: Track): string | undefined {
  if (track.source !== "youtube" || !track.id) return undefined;
  return buildTrackShareUrl(track);
}

function getYouTubeMusicArtistUrl(track: Track): string | undefined {
  if (track.source !== "youtube") return undefined;

  const artistId = track.artists?.find((artist) => artist.id)?.id;
  if (!artistId) return undefined;

  const encodedId = encodeURIComponent(artistId);
  return artistId.startsWith("UC")
    ? `https://music.youtube.com/channel/${encodedId}`
    : `https://music.youtube.com/browse/${encodedId}`;
}

function getYouTubeMusicAlbumUrl(track: Track): string | undefined {
  if (track.source !== "youtube" || !track.album) return undefined;

  const query = `${track.album} ${track.artist}`.trim();
  if (!query) return undefined;

  return `https://music.youtube.com/search?q=${encodeURIComponent(query)}`;
}

function getDiscordArtworkUrl(track: Track): string | undefined {
  // For YouTube tracks, always prefer the i.ytimg.com thumbnail URL since
  // Google CDN URLs (lh3.googleusercontent.com, yt3.ggpht.com) are frequently
  // blocked by Discord's image fetcher due to hotlink protection.
  if (track.source === "youtube" && /^[A-Za-z0-9_-]{11}$/.test(track.id)) {
    return `https://i.ytimg.com/vi/${track.id}/hqdefault.jpg`;
  }

  // For non-YouTube tracks, use the artwork URL directly if available and within limits
  if (track.artworkUrl && track.artworkUrl.length <= DISCORD_ASSET_URL_LIMIT) {
    return track.artworkUrl;
  }

  return track.artworkUrl;
}

/**
 * How many played tracks stay in memory, per tab.
 *
 * Everything past this was retained for nothing: `exportSession` persists the last 100, and the
 * deepest read is the last 20 (recommendation filtering). Uncapped it also meant copying the
 * whole array on every track change, so a long session got slower as well as larger. Double the
 * persisted count, so a restored session is never truncated by this.
 */
const MAX_PLAYBACK_HISTORY = 200;

export interface ExternalPlaybackClock {
  trackId: string;
  getCurrentTime: () => number;
  getDuration: () => number;
  seekTo: (timeSec: number) => void;
}

export class PlayerController {
  private readonly audioEngine = new AudioEngine();
  private readonly queue = new Queue();
  private readonly listeners = new Set<Listener>();
  private loadedTrackId: string | null = null;
  private isTabActive = true;
  private playTrackRequestId = 0;
  private autoplayEnabled = true;
  private handlingTrackEnd = false;
  private handlingTrackEndSince = 0;
  /** The track already reloaded once after ending early, so a second failure gives up. */
  private prematureEndTrackId: string | null = null;
  private pendingSeekTime: number | null = null;
  private lastValidPlaybackPositionSec = 0;
  private recoveryPromise: Promise<void> | null = null;
  private needsAudioRouteRefresh = false;
  private backgroundVideoAudioTrackId: string | null = null;
  private activeStreamData: { trackId: string; data: StreamData } | null = null;
  private externalClock: ExternalPlaybackClock | null = null;
  private radioQueueRequestId = 0;
  /*
   * "End queue on this song": the queue entry after which playback stops.
   *
   * Held by reference, not by index or id. Indices shift on every removal and reorder, and an
   * id is ambiguous when the same song sits in the queue twice — but Queue splices the very
   * objects it was handed, so the reference stays pinned to the entry the user actually
   * clicked. It is dropped on restore, since JSON round-tripping breaks identity.
   */
  private stopAfterTrack: Track | null = null;
  /** Wall-clock ms at which the sleep timer fires, or null when it is off. */
  private sleepTimerDeadline: number | null = null;
  private sleepTimerId: number | null = null;
  /** Fade the last few seconds, so sleep does not end on an abrupt cut. */
  private sleepFadeId: number | null = null;
  private sleepRestoreVolume: number | null = null;
  /** Coalesces a burst of skip forward/back clicks — see `NavigationCoalescer`. */
  private readonly navigationCoalescer = new NavigationCoalescer();
  private playbackOrderMode: PlaybackOrderMode = "in-order";
  private shuffleEnabled = false;
  private isPlaylistMode = false;
  private queueContext: QueueContext | null = null;
  /** Audio resolved ahead of time for the next track, claimed by `ensureTrackLoaded`. */
  private warmedStream: { trackId: string; data: StreamData } | null = null;
  private warmingStream = false;
  private warmingTrackId: string | null = null;
  /** Audio resolved on hover/intent so desktop/mobile hover pre-warming never clobbers queue pre-warming. */
  private hoverWarmedStream: { trackId: string; data: StreamData } | null = null;
  private warmingHoverTrackId: string | null = null;
  private warmedTrackMetadata = new Map<string, Track>();
  private warmFailedTracks = new Map<string, number>();
  private crossfadeSec = 0;
  private gaplessEnabled = true;
  private transitionTimerId: number | null = null;
  private scrobbleTimerId: number | null = null;
  private playbackSettingsTimerId: ReturnType<typeof setTimeout> | null = null;
  private transitioning = false;
  private lastPlayTrackId: string | null = null;
  private lastPlayTrackTime = 0;
  /** Tracks the last Discord RPC snapshot so we only send IPC when something actually changed. */
  private discordLastEmittedKey: string | null = null;
  /** Sliding cache of pre-resolved streams pushed to Rust's native background queue. */
  private resolvedStreamBuffer = new Map<string, { data: StreamData; cachedAt: number }>();
  private bufferResolveRunId = 0;
  private bufferResolveInFlight = false;
  private queueSyncTimerId: number | null = null;
  private lastKnownNativeAdvanceCount = 0;
  private syncBackgroundInFlight: Promise<void> | null = null;
  private foregroundLoadInFlight = false;
  private userPlaySeq = 0;
  private lastUserPlayAt = 0;
  private lastUserPlayNativeAdvanceCount = -1;

  private isForegroundInteractive(): boolean {
    const bridge = (globalThis as unknown as {
      AndroidMediaBridge?: { isAppInForeground?: () => boolean };
    }).AndroidMediaBridge;
    if (typeof bridge?.isAppInForeground === "function") {
      try {
        return bridge.isAppInForeground();
      } catch {
        // fall through
      }
    }
    return typeof document === "undefined" || !document.hidden;
  }

  private state: PlayerState = {
    status: "idle",
    currentTrack: null,
    history: [],
    error: null,
    playbackOrderMode: "in-order",
    shuffleEnabled: false,
    volume: 1,
    muted: false,
  };

  constructor(private readonly dataSource: DataSource) {
    this.applyPlaybackSettings(readPlaybackSettings(), false);
    this.audioEngine.setOnEnded((isNaturalEnd = false) => {
      void this.handleTrackEnded(isNaturalEnd);
    });
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getState(): PlayerState {
    return this.state;
  }

  /** See `queueWindow.ts` — the slice, and the indices rebased onto it. */
  private exportQueueWindow(): Pick<
    PlayerSession,
    "queue" | "queueIndex" | "manualQueueLength" | "stopAfterQueueIndex" | "queueWindowStart"
  > {
    const all = this.queue.all;
    const window = computeQueueWindow(
      all.length,
      this.queue.currentIndex,
      this.stopAfterTrack ? all.indexOf(this.stopAfterTrack) : -1,
    );

    return {
      queue: all.slice(window.from, window.to),
      queueIndex: window.queueIndex,
      manualQueueLength: this.queue.queuedManually,
      stopAfterQueueIndex: window.stopAfterQueueIndex,
      queueWindowStart: window.from,
    };
  }

  exportSession(): PlayerSession {
    return {
      currentTrack: this.state.currentTrack,
      history: this.state.history.slice(-100),
      ...this.exportQueueWindow(),
      status: this.state.currentTrack
        ? (this.state.status === "playing" ? "playing" : "paused")
        : "idle",
      positionSec: this.loadedTrackId
        ? this.audioEngine.getCurrentTime()
        : (this.pendingSeekTime ?? 0),
      volume: this.audioEngine.getVolume(),
      muted: this.audioEngine.isMuted(),
      autoplayEnabled: this.autoplayEnabled,
      playbackOrderMode: this.playbackOrderMode,
      shuffleEnabled: this.shuffleEnabled,
      isPlaylistMode: this.isPlaylistMode,
      queueContext: this.queueContext,
    };
  }

  restoreSession(session: PlayerSession): void {
    this.playTrackRequestId += 1;
    const restoreRequestId = this.playTrackRequestId;
    this.audioEngine.stop(true);
    this.loadedTrackId = null;
    this.queueContext = session.queueContext ?? null;
    this.queue.set(
      [...session.queue],
      session.queueIndex,
      session.manualQueueLength ?? 0,
    );
    this.stopAfterTrack = null;
    this.autoplayEnabled = session.autoplayEnabled;
    this.pendingSeekTime = Math.max(0, session.positionSec);
    this.audioEngine.setVolume(session.volume);
    this.audioEngine.setMuted(session.muted);
    this.playbackOrderMode = normalizePlaybackOrderMode(session.playbackOrderMode);
    /*
     * A session written before the split stored shuffle as the order mode. Reading it back as
     * the flag keeps the setting the user chose instead of silently turning shuffle off on the
     * first launch after an update.
     */
    this.shuffleEnabled =
      session.shuffleEnabled ?? wasLegacyShuffleMode(session.playbackOrderMode);
    this.isPlaylistMode = session.isPlaylistMode ?? false;
    this.state = {
      status: session.currentTrack ? session.status : "idle",
      currentTrack: session.currentTrack,
      history: session.history,
      error: null,
      playbackOrderMode: this.playbackOrderMode,
      shuffleEnabled: this.shuffleEnabled,
      volume: this.audioEngine.getVolume(),
      muted: this.audioEngine.isMuted(),
    };
    this.emit();
    if (session.currentTrack) {
      void this.refreshRestoredTrackMetadata(session.currentTrack, restoreRequestId);
    }
  }

  applyPlaybackSettings(settings: PlaybackSettings, persist = true): void {
    this.audioEngine.setVolume(settings.volume);
    this.audioEngine.setMuted(settings.muted);
    if (settings.playbackRate !== undefined) {
      this.audioEngine.setPlaybackRate(settings.playbackRate);
    }
    /*
     * Absent means "leave alone", not "reset".
     *
     * Callers pass partial settings — the volume slider sends only volume and mute — so
     * defaulting the missing fields here would silently turn crossfading off every time
     * somebody touched the volume.
     */
    const prevCrossfadeSec = this.crossfadeSec;
    if (settings.crossfadeSec !== undefined) {
      this.crossfadeSec = Math.min(MAX_CROSSFADE_SEC, Math.max(0, settings.crossfadeSec));
    }
    if (settings.gaplessEnabled !== undefined) {
      this.gaplessEnabled = settings.gaplessEnabled;
    }
    this.state = {
      ...this.state,
      volume: this.audioEngine.getVolume(),
      muted: this.audioEngine.isMuted(),
    };
    if (persist) {
      savePlaybackSettings(this.currentPlaybackSettings());
    }
    if (this.crossfadeSec !== prevCrossfadeSec) {
      this.scheduleRustQueueSync(true);
    }
    this.syncTransitionTicker();
  }

  async loadTrack(track: Track): Promise<void> {
    logInternalInfo("PlayerController.loadTrack start", { trackId: track.id });
    this.pendingSeekTime = null;
    this.setState({ status: "loading", error: null });
    try {
      this.loadedTrackId = null;
      this.backgroundVideoAudioTrackId = null;
      this.setState({
        currentTrack: track,
        history: this.appendHistory(track),
        status: "loading",
        error: null,
      });
      await this.ensureTrackLoaded(track);
      this.setState({ status: "paused", error: null });
      logInternalInfo("PlayerController.loadTrack success", {
        trackId: track.id,
        title: track.title,
      });
    } catch (error) {
      this.setError(error);
    }
  }

  async playTrackById(
    videoId: string,
    playbackQueue?: readonly Track[],
    autoplayWhenQueueEnds = true,
    shufflePlaylist = false,
    queueContext?: QueueContext,
    internalOptions?: {
      bypassDebounce?: boolean;
      allowCrossfade?: boolean;
      expectedNativeAdvanceCount?: number;
      initialTrack?: Track;
    },
  ): Promise<boolean> {
    const expectedAdvance = internalOptions?.expectedNativeAdvanceCount;
    if (
      expectedAdvance !== undefined &&
      inTauriRuntime() &&
      getLatestNativeAdvanceCount() !== expectedAdvance
    ) {
      logInternalInfo("PlayerController.playTrackById aborted; Rust already advanced natively", {
        videoId,
      });
      return false;
    }
    const now = Date.now();
    // Prevent duplicate calls for the same track within 450ms (e.g. touch + synthetic click),
    // but allow internal auto-advance, repeat-one, and recovery reloads through immediately.
    if (
      !internalOptions?.bypassDebounce &&
      this.lastPlayTrackId === videoId &&
      now - this.lastPlayTrackTime < 450 &&
      (this.state.status === "loading" || this.state.status === "playing")
    ) {
      logInternalInfo("PlayerController.playTrackById debounced duplicate call for same track", { videoId });
      return true;
    }
    this.lastPlayTrackId = videoId;
    this.lastPlayTrackTime = now;

    const queuedTrack = playbackQueue?.find((item) => item.id === videoId)
      ?? this.queue.all.find((item) => item.id === videoId);
    const isDownloaded = isTrackDownloaded(videoId);
    const offlineTrack = getOfflineTrack(videoId);
    const knownTrack = queuedTrack
      ?? internalOptions?.initialTrack
      ?? offlineTrack
      ?? this.warmedTrackMetadata.get(videoId);

    const isPreloaded =
      !(this.needsAudioRouteRefresh && usesRustAudioEngine()) &&
      this.audioEngine.hasPreloaded(videoId);
    const isForegroundPlay = expectedAdvance === undefined;
    const userPlaySeq = isForegroundPlay ? ++this.userPlaySeq : this.userPlaySeq;
    if (isForegroundPlay) {
      this.foregroundLoadInFlight = true;
      this.lastUserPlayAt = now;
      this.lastUserPlayNativeAdvanceCount = getLatestNativeAdvanceCount();
    }
    // Update the UI immediately on click with the known track metadata so the player bar
    // and active row respond in the next frame rather than waiting for stop/IPC/network calls.
    if (knownTrack) {
      this.warmedTrackMetadata.set(videoId, knownTrack);
      this.setState({
        currentTrack: knownTrack,
        status: isPreloaded ? "playing" : "loading",
        error: null,
        shuffleEnabled: this.shuffleEnabled,
      });
    } else {
      this.setState({
        status: isPreloaded ? "playing" : "loading",
        error: null,
        shuffleEnabled: this.shuffleEnabled,
      });
    }

    // Close out whatever was playing first: this is the funnel every track change goes
    // through, so it catches a natural end and a skip with the same one call.
    this.finishPlayReport();
    if (
      expectedAdvance === undefined &&
      this.isTabActive &&
      inTauriRuntime() &&
      usesRustAudioEngine()
    ) {
      void beginTransition(videoId).catch(() => {});
    }
    const requestId = ++this.playTrackRequestId;
    logInternalInfo("PlayerController.playTrackById start", { videoId });
    /*
     * Stopping tears down the standby deck along with everything else, which would throw away
     * the very thing that makes the next track start instantly. When the track being asked for
     * is the one already cued, the transition in ensureTrackLoaded takes over the handover.
     */
    if (!isPreloaded) {
      this.audioEngine.stop();
      this.audioEngine.silenceCompetingPlayback();
    }
    this.loadedTrackId = null;
    this.backgroundVideoAudioTrackId = null;
    this.externalClock = null;
    this.pendingSeekTime = null;
    this.lastValidPlaybackPositionSec = 0;
    try {
      if (this.needsAudioRouteRefresh && usesRustAudioEngine() && !isPreloaded) {
        this.needsAudioRouteRefresh = false;
        try {
          await setOutputDevice(null);
        } catch (err) {
          logInternalWarn("PlayerController.playTrackById setOutputDevice refresh failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (requestId !== this.playTrackRequestId) return false;
      }
      if (queueContext !== undefined) {
        this.queueContext = queueContext;
      } else if (playbackQueue && playbackQueue.length > 1) {
        this.queueContext = { type: "playlist", title: "Queue" };
      }

      if (playbackQueue?.length) {
        const startIndex = playbackQueue.findIndex((track) => track.id === videoId);
        this.queue.set([...playbackQueue], startIndex >= 0 ? startIndex : 0);
        this.autoplayEnabled = autoplayWhenQueueEnds;
        this.isPlaylistMode = Boolean(playbackQueue && playbackQueue.length > 1);
        if (shufflePlaylist && this.isPlaylistMode) {
          this.shuffleEnabled = true;
          this.queue.shuffleAll(this.queue.queuedManually);
        } else if (this.shuffleEnabled && this.queue.all.length > 1) {
          this.queue.shuffleRemaining(this.queue.queuedManually);
        }
      }

      const mergeWithQueued = (fetched: Track): Track => (queuedTrack
        ? {
          ...fetched,
          ...queuedTrack,
          durationSec: fetched.durationSec ?? queuedTrack.durationSec,
          artworkUrl: queuedTrack.artworkUrl ?? fetched.artworkUrl,
          artists: queuedTrack.artists ?? fetched.artists,
        }
        : fetched);

      /*
       * Metadata is fetched *alongside* the audio, not before it.
       *
       * A row that was clicked in a list already carries its title, artist, artwork and
       * duration — everything the player bar shows. Awaiting `getTrack` before touching the
       * audio spent a full round trip re-fetching what was already on screen, and it did so
       * before stream resolution could even begin, so two serial round trips stood between the
       * click and the first byte. Playing from what we have collapses that to one, and the
       * refresh lands a moment later with anything the row was missing.
       *
       * Only a track we know nothing about still has to wait.
       */
      let track: Track;
      if (queuedTrack?.source === "local") {
        track = queuedTrack;
      } else if (isDownloaded && (offlineTrack || knownTrack)) {
        // Track is downloaded locally: use offline metadata directly with zero network requests
        track = mergeWithQueued(offlineTrack ?? knownTrack!);
      } else if (knownTrack) {
        track = mergeWithQueued(knownTrack);
        void this.dataSource.getTrack(videoId)
          .then((fetched) => {
            // A skip during the refresh makes this answer belong to a track nobody is on.
            if (requestId !== this.playTrackRequestId) return;
            this.setState({ currentTrack: mergeWithQueued(fetched) });
          })
          .catch((error) => {
            // Playback is already under way on the known copy; this is a missing refresh, not
            // a failure — offline is the ordinary case.
            logInternalWarn("PlayerController.playTrackById metadata refresh failed", {
              videoId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
      } else {
        track = mergeWithQueued(await this.dataSource.getTrack(videoId));
      }
      if (requestId !== this.playTrackRequestId) return false;

      // When a single track is explicitly played without a queue (e.g. clicking a card in Speed Dial,
      // Search results, Home picks), seed a new queue with this track so upcoming recommendations match it.
      let isNewQueueSeed = false;
      if (!playbackQueue?.length) {
        const isCurrent = this.queue.current?.id === track.id;
        if (!isCurrent) {
          const existingIndex = this.queue.all.findIndex((t) => t.id === track.id);
          if (existingIndex >= 0) {
            this.queue.select(existingIndex);
          } else {
            this.isPlaylistMode = false;
            this.autoplayEnabled = true;
            this.queue.set([track], 0);
            isNewQueueSeed = true;
            this.queueContext = queueContext ?? { type: "radio", title: `${track.title} Radio` };
          }
        }
      }

      this.loadedTrackId = null;
      this.setState({
        currentTrack: track,
        history: this.appendHistory(track),
        status: isPreloaded ? "playing" : "loading",
        error: null,
        playbackOrderMode: this.playbackOrderMode,
        shuffleEnabled: this.shuffleEnabled,
      });
      if (this.autoplayEnabled && !this.isPlaylistMode) {
        this.refillAutomaticQueue(isNewQueueSeed);
      }
      await this.ensureTrackLoaded(
        track,
        requestId,
        internalOptions?.allowCrossfade ?? false,
        expectedAdvance,
      );
      if (
        expectedAdvance !== undefined &&
        inTauriRuntime() &&
        getLatestNativeAdvanceCount() !== expectedAdvance
      ) {
        return false;
      }
      if (requestId !== this.playTrackRequestId) return false;

      // When the track was preloaded and successfully swapped in ensureTrackLoaded,
      // the deck is already playing smoothly. Calling playLoadedTrack() is only needed for cold loads.
      const alreadyPlayingAfterPreloadSwap = isPreloaded && this.loadedTrackId === track.id;
      let playbackStarted = true;
      if (!alreadyPlayingAfterPreloadSwap) {
        try {
          playbackStarted = await this.playLoadedTrack();
        } catch (playError) {
          logInternalWarn("PlayerController.playTrackById initial playLoadedTrack threw, recovering audio route", {
            trackId: track.id,
            error: getErrorMessage(playError),
          });
          playbackStarted = false;
        }
        if (!playbackStarted && requestId === this.playTrackRequestId) {
          logInternalWarn("PlayerController.playTrackById playLoadedTrack failed, refreshing audio route and reloading", {
            trackId: track.id,
          });
          this.loadedTrackId = null;
          this.audioEngine.stop();
          if (usesRustAudioEngine()) {
            try {
              await setOutputDevice(null);
            } catch {
              // ignore
            }
          }
          if (requestId !== this.playTrackRequestId) return false;
          await this.ensureTrackLoaded(track, requestId, false, expectedAdvance);
          if (requestId !== this.playTrackRequestId) return false;
          playbackStarted = await this.playLoadedTrack();
        }
      }
      if (!playbackStarted) {
        if (requestId !== this.playTrackRequestId) return false;
        this.setState({ status: "paused", error: null });
        return false;
      }
      if (requestId !== this.playTrackRequestId) return false;

      this.setState({ status: "playing", error: null });
      logInternalInfo("PlayerController.playTrackById success", {
        trackId: track.id,
        title: track.title,
      });

      // Warm the next track after playback and initial UI transitions settle,
      // so background loading does not compete with active playback startup or animations.
      // Note: requestIdleCallback and setTimeout are heavily throttled/paused by Chromium when
      // the WebView is hidden/backgrounded, so warm directly when backgrounded.
      const isVisible = typeof document === "undefined" || document.visibilityState === "visible";
      if (!this.isTabActive || !isVisible) {
        this.warmNextTrack();
      } else {
        const warmDelay = this.crossfadeSec > 0 ? Math.max(3000, this.crossfadeSec * 1000 + 500) : 3000;
        globalThis.setTimeout(() => {
          if (this.state.status === "playing" && this.loadedTrackId === track.id) {
            if (typeof requestIdleCallback !== "undefined") {
              requestIdleCallback(() => {
                if (this.state.status === "playing" && this.loadedTrackId === track.id) {
                  this.warmNextTrack();
                  this.dataSource.preResolveVideoId?.(track);
                }
              }, { timeout: 2000 });
            } else {
              this.warmNextTrack();
              this.dataSource.preResolveVideoId?.(track);
            }
          }
        }, warmDelay);
      }
      this.scheduleRustQueueSync(true);
      this.scheduleUpcomingQueueBuffer(true);

      return true;
    } catch (error) {
      if (requestId !== this.playTrackRequestId) return false;
      this.setError(error);
      return false;
    } finally {
      if (isForegroundPlay && this.userPlaySeq === userPlaySeq) {
        this.foregroundLoadInFlight = false;
      }
    }
  }

  async play(): Promise<void> {
    const userPlaySeq = ++this.userPlaySeq;
    this.foregroundLoadInFlight = true;
    this.lastUserPlayAt = Date.now();
    this.lastUserPlayNativeAdvanceCount = getLatestNativeAdvanceCount();
    try {
      if (this.recoveryPromise) {
        logInternalInfo("PlayerController.play awaiting in-flight audio recovery");
        await this.recoveryPromise.catch(() => { });
      }
      const activeExternal = this.externalClock;
      if (activeExternal && activeExternal.trackId === this.state.currentTrack?.id) {
        this.setState({ status: "playing", error: null });
        return;
      }
      logInternalInfo("PlayerController.play start", {
        currentStatus: this.state.status,
        currentTrackId: this.state.currentTrack?.id ?? null,
      });
      let track = this.state.currentTrack;
      if (!track) {
        logInternalWarn("PlayerController.play no current track, loading fallback");

        if (this.loadedTrackId && this.loadedTrackId) {
          // Try to reload the last played track
          track = (isTrackDownloaded(this.loadedTrackId) ? getOfflineTrack(this.loadedTrackId) : null)
            ?? await this.dataSource.getTrack(this.loadedTrackId);
          this.setState({ currentTrack: track, status: "paused", error: null });
        }
      }

      if (!track) {
        throw new Error("No track available to play.");
      }

      if (this.needsAudioRouteRefresh && usesRustAudioEngine()) {
        this.needsAudioRouteRefresh = false;
        logInternalInfo("PlayerController.play refreshing invalidated audio route before resuming", {
          trackId: track.id,
        });
        try {
          await setOutputDevice(null);
        } catch (err) {
          logInternalWarn("PlayerController.play setOutputDevice refresh failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
        this.loadedTrackId = null;
        this.audioEngine.stop();
      }

      const isResumingLoadedTrack = this.loadedTrackId === track.id && this.audioEngine.isDeckLoaded(track.id);
      if (!isResumingLoadedTrack && this.pendingSeekTime === null && this.lastValidPlaybackPositionSec > 0) {
        this.pendingSeekTime = this.lastValidPlaybackPositionSec;
      }
      if (isResumingLoadedTrack && this.state.status !== "error") {
        // Optimistically flip to playing on tap frame so controls & visualizers respond at 0ms
        this.setState({ status: "playing", error: null });
      } else if (!isResumingLoadedTrack || this.state.status === "error") {
        this.setState({ status: "loading", error: null });
      }

      await this.ensureTrackLoaded(track);
      this.isTabActive = true;
      if (this.isTabActive || this.audioEngine.usesRustAudio()) {
        let playbackStarted: boolean;
        try {
          playbackStarted = await this.playLoadedTrack();
        } catch (playError) {
          logInternalWarn("PlayerController.play playLoadedTrack threw, attempting recovery reload", {
            error: playError instanceof Error ? playError.message : String(playError),
            trackId: track.id,
          });
          const currentPos = this.getCurrentTime();
          this.loadedTrackId = null;
          this.audioEngine.stop();
          try {
            await setOutputDevice(null);
          } catch {
            // ignore
          }
          await this.ensureTrackLoaded(track);
          if (currentPos > 0) {
            this.audioEngine.seekTo(currentPos);
          }
          playbackStarted = await this.playLoadedTrack();
        }

        if (!playbackStarted && isResumingLoadedTrack) {
          // If resuming a loaded track failed to start (e.g. audio device disconnected/corrupted while paused or during call),
          // force-recover by refreshing the output device and reloading the track.
          logInternalWarn("PlayerController.play resume failed, force recovering audio device and track", {
            trackId: track.id,
          });
          const currentPos = this.getCurrentTime();
          this.loadedTrackId = null;
          this.audioEngine.stop();
          try {
            await setOutputDevice(null);
          } catch {
            // ignore
          }
          await this.ensureTrackLoaded(track);
          if (currentPos > 0) {
            this.audioEngine.seekTo(currentPos);
          }
          playbackStarted = await this.playLoadedTrack();
        }

        if (isResumingLoadedTrack && playbackStarted && this.state.status !== "playing") {
          this.setState({ status: "playing", error: null });
        }
        if (!playbackStarted) {
          // If playback failed to start at seek position, retry THIS SAME TRACK from 0:00 (1st se play kro)
          logInternalWarn("PlayerController.play seek playback failed, retrying same track from 0:00");
          this.loadedTrackId = null;
          this.pendingSeekTime = null;
          this.lastValidPlaybackPositionSec = 0;
          this.audioEngine.stop();
          try {
            await setOutputDevice(null);
          } catch {
            // ignore
          }
          await this.ensureTrackLoaded(track);
          playbackStarted = await this.playLoadedTrack();
          if (playbackStarted) {
            this.setState({ status: "playing", error: null });
            return;
          }
          this.setState({ status: "paused", error: null });
          return;
        }
        if (!isResumingLoadedTrack) {
          this.setState({ status: "playing", error: null });
        }
      } else {
        this.setState({ status: "paused", error: null });
      }

      logInternalInfo("PlayerController.play success", { trackId: track.id });
    } catch (error) {
      this.setError(error);
    } finally {
      if (this.userPlaySeq === userPlaySeq) {
        this.foregroundLoadInFlight = false;
      }
    }
  }

  async pause(): Promise<void> {
    const pos = this.getCurrentTime();
    if (pos > 0.5) {
      this.lastValidPlaybackPositionSec = pos;
    }
    const activeExternal = this.externalClock;
    if (activeExternal && activeExternal.trackId === this.state.currentTrack?.id) {
      this.setState({ status: "paused", error: null });
      return;
    }
    logInternalInfo("PlayerController.pause start", {
      currentStatus: this.state.status,
      currentTrackId: this.state.currentTrack?.id ?? null,
      savedPosition: this.lastValidPlaybackPositionSec,
    });
    try {
      this.setState({ status: "paused", error: null });
      this.audioEngine.pause();
      logInternalInfo("PlayerController.pause success");
    } catch (error) {
      this.setError(error);
    }
  }

  async togglePlayPause(): Promise<void> {
    logInternalDebug("PlayerController.togglePlayPause", { currentStatus: this.state.status });
    if (this.state.status === "playing") {
      await this.pause();
      return;
    }

    await this.play();
  }

  private lastSkipNextTime = 0;
  private lastSkipPrevTime = 0;

  async skipToNext(): Promise<void> {
    const now = Date.now();
    if (now - this.lastSkipNextTime < 350) return;
    this.lastSkipNextTime = now;
    this.cancelLoadingPlayback();
    return this.runNavigation(() => this.skipToNextNow());
  }

  getPlaybackOrderMode(): PlaybackOrderMode {
    return this.playbackOrderMode;
  }

  setPlaybackOrderMode(mode: PlaybackOrderMode): void {
    this.playbackOrderMode = mode;
    this.setState({ playbackOrderMode: mode });
    this.warmNextTrack();
    this.scheduleRustQueueSync(true);
    this.scheduleUpcomingQueueBuffer(true);
  }

  isShuffleEnabled(): boolean {
    return this.shuffleEnabled;
  }

  /**
   * Turns shuffle on or off, reordering what has not played yet across any active queue
   * (playlist, album, home carousel, or radio).
   *
   * Only the *remaining* queue is touched — history stays as it happened, and hand-queued
   * tracks keep their position, because someone who explicitly said "play this next" did not
   * ask for it to be moved. Turning shuffle off restores the collection's original order rather
   * than leaving the shuffled arrangement frozen in place.
   */
  setShuffleEnabled(enabled: boolean): void {
    this.shuffleEnabled = enabled;

    if (this.queue.all.length > 1) {
      if (!enabled) {
        if (this.queue.canRestoreOriginalOrder) {
          this.queue.restoreOriginalOrder(this.queue.queuedManually);
        }
      } else if (!this.queue.canRestoreOriginalOrder) {
        if (this.queue.remainingAutomatic > 1) {
          this.queue.shuffleRemaining(this.queue.queuedManually);
        } else if (this.isPlaylistMode) {
          this.queue.shuffleAll(this.queue.queuedManually);
        }
      }
    }

    logInternalInfo("PlayerController.setShuffleEnabled", {
      enabled,
      isPlaylistMode: this.isPlaylistMode,
      queueLength: this.queue.all.length,
    });
    this.setState({ shuffleEnabled: enabled });
    this.warmNextTrack();
    this.scheduleRustQueueSync(true);
    this.scheduleUpcomingQueueBuffer(true);
  }

  toggleShuffle(): void {
    this.setShuffleEnabled(!this.shuffleEnabled);
  }

  /**
   * Walks the repeat states: off → all → one → off.
   *
   * Three states in a fixed cycle, the convention every player shares, and short enough that
   * you can get back to where you were without wondering how many presses are left. Shuffle is
   * no longer in this loop — it has its own button and composes with any of these.
   */
  cyclePlaybackOrderMode(): void {
    const nextMode: PlaybackOrderMode = this.playbackOrderMode === "in-order"
      ? "repeat-all"
      : this.playbackOrderMode === "repeat-all"
        ? "repeat-one"
        : "in-order";
    this.setPlaybackOrderMode(nextMode);
  }

  addToQueue(track: Track): void {
    this.queue.add(track);
    this.emit();
    this.warmNextTrack();
    this.scheduleRustQueueSync(false);
    this.scheduleUpcomingQueueBuffer();
    logInternalInfo("PlayerController.addToQueue", {
      trackId: track.id,
      title: track.title,
    });
  }

  playNext(track: Track): void {
    this.queue.playNext(track);
    this.emit();
    this.warmNextTrack();
    this.scheduleRustQueueSync(false);
    this.scheduleUpcomingQueueBuffer();
    logInternalInfo("PlayerController.playNext", {
      trackId: track.id,
      title: track.title,
    });
  }

  removeFromQueueAt(index: number): void {
    this.queue.removeAt(index);
    this.emit();
    this.scheduleRustQueueSync(false);
    logInternalInfo("PlayerController.removeFromQueueAt", { index });
  }

  async playQueueTrackAt(index: number): Promise<boolean> {
    const track = this.queue.select(index);
    if (!track) return false;
    this.emit();
    return this.playTrackById(track.id);
  }

  setPlaybackRate(rate: number): void {
    this.audioEngine.setPlaybackRate(rate);
    savePlaybackSettings(this.currentPlaybackSettings());
    this.emit();
  }

  getPlaybackRate(): number {
    return this.audioEngine.getPlaybackRate();
  }

  /**
   * Pauses playback after `minutes`, or cancels a running timer when passed null.
   *
   * The last stretch fades the volume down rather than cutting out mid-bar, and the volume is
   * restored afterwards so the next session does not start silent — the usual way a naive
   * sleep timer ruins the following morning.
   */
  setSleepTimer(minutes: number | null): void {
    const useNativeTimer = inTauriRuntime() && usesRustAudioEngine();
    this.clearSleepTimer(false);
    if (minutes === null || minutes <= 0) {
      if (useNativeTimer) {
        void setNativeSleepTimer(null, 0).catch(() => {});
      }
      this.emit();
      return;
    }

    const durationMs = minutes * 60_000;
    this.sleepTimerDeadline = Date.now() + durationMs;

    if (useNativeTimer) {
      void setNativeSleepTimer(durationMs, SLEEP_FADE_MS).catch(() => {});
      logInternalInfo("PlayerController.setSleepTimer (native)", { minutes });
      this.emit();
      return;
    }

    if (durationMs > SLEEP_FADE_MS) {
      this.sleepFadeId = globalThis.setTimeout(() => {
        const restoreVolume = this.audioEngine.getVolume();
        this.sleepRestoreVolume = restoreVolume;
        const startedAt = Date.now();
        const step = () => {
          if (this.sleepTimerDeadline === null) return;
          const progress = Math.min(1, (Date.now() - startedAt) / SLEEP_FADE_MS);
          this.audioEngine.setVolume(restoreVolume * (1 - progress));
          if (progress < 1) {
            this.sleepFadeId = globalThis.setTimeout(step, 250) as unknown as number;
          }
        };
        step();
      }, durationMs - SLEEP_FADE_MS) as unknown as number;
    }

    this.sleepTimerId = globalThis.setTimeout(() => {
      void this.pause();
      this.clearSleepTimer(false);
      logInternalInfo("PlayerController.sleepTimer fired");
      this.emit();
    }, durationMs) as unknown as number;

    logInternalInfo("PlayerController.setSleepTimer", { minutes });
    this.emit();
  }

  handleNativeSleepTimerFired(): void {
    this.clearSleepTimer(false);
    if (this.state.status === "playing" || this.state.status === "loading") {
      this.setState({ status: "paused" });
    } else {
      this.emit();
    }
    logInternalInfo("PlayerController.sleepTimer fired (native)");
  }

  /** Remaining milliseconds, or null when no timer is running. */
  getSleepTimerRemainingMs(): number | null {
    if (this.sleepTimerDeadline === null) return null;
    return Math.max(0, this.sleepTimerDeadline - Date.now());
  }

  private clearSleepTimer(notifyNative = true): void {
    if (this.sleepTimerId !== null) globalThis.clearTimeout(this.sleepTimerId);
    if (this.sleepFadeId !== null) globalThis.clearTimeout(this.sleepFadeId);
    this.sleepTimerId = null;
    this.sleepFadeId = null;
    this.sleepTimerDeadline = null;
    if (this.sleepRestoreVolume !== null) {
      this.audioEngine.setVolume(this.sleepRestoreVolume);
      this.sleepRestoreVolume = null;
    }
    if (notifyNative && inTauriRuntime() && usesRustAudioEngine()) {
      void setNativeSleepTimer(null, 0).catch(() => {});
    }
  }

  /** Queues a whole album or playlist behind whatever is already hand-picked. */
  addTracksToQueue(tracks: Track[]): void {
    if (tracks.length === 0) return;
    this.queue.addMany(tracks);
    this.emit();
    this.scheduleRustQueueSync(false);
    logInternalInfo("PlayerController.addTracksToQueue", { count: tracks.length });
  }

  /** Pass null to clear. Playback stops once the track at `index` finishes. */
  setStopAfterQueueIndex(index: number | null): void {
    const next = index === null ? null : this.queue.all[index] ?? null;
    // Clicking the marked song again clears it, so one control both sets and unsets.
    this.stopAfterTrack = next === this.stopAfterTrack ? null : next;
    this.emit();
    this.scheduleRustQueueSync(false);
    logInternalInfo("PlayerController.setStopAfterQueueIndex", {
      index,
      armed: Boolean(this.stopAfterTrack),
    });
  }

  /** Replaces everything after this queue entry with a station seeded from it. */
  async generateQueueAfter(index: number): Promise<boolean> {
    const seed = this.queue.all[index];
    if (!seed || !this.dataSource.getRecommendations) return false;

    const recommendations = await this.getVariedRecommendations(seed);
    if (recommendations.length === 0) return false;

    this.queue.replaceAfter(index, recommendations);
    // The queue is no longer "this playlist, in order", so the end-of-playlist handoff to
    // recommendations no longer applies — this *is* that handoff.
    this.isPlaylistMode = false;
    this.autoplayEnabled = true;
    this.emit();
    this.scheduleRustQueueSync(true);
    this.scheduleUpcomingQueueBuffer(true);
    logInternalInfo("PlayerController.generateQueueAfter", {
      seedTrackId: seed.id,
      count: recommendations.length,
    });
    return true;
  }

  /** Shuffles only the automatic tail; hand-picked "play next" entries keep their order. */
  shuffleUpcomingQueue(): void {
    this.queue.shuffleRemaining(this.queue.queuedManually);
    this.emit();
    this.scheduleRustQueueSync(true);
    this.scheduleUpcomingQueueBuffer(true);
    logInternalInfo("PlayerController.shuffleUpcomingQueue");
  }

  /** Shuffles the whole source playlist around the current track, played songs included. */
  shuffleEntirePlaylist(): void {
    this.queue.shuffleAll(this.queue.queuedManually);
    this.emit();
    this.scheduleRustQueueSync(true);
    this.scheduleUpcomingQueueBuffer(true);
    logInternalInfo("PlayerController.shuffleEntirePlaylist");
  }

  clearUpcomingQueue(): void {
    this.queue.clearUpcoming();
    this.emit();
    this.scheduleRustQueueSync(false);
    logInternalInfo("PlayerController.clearUpcomingQueue");
  }

  moveQueueTrack(sourceIndex: number, targetIndex: number, insertAfter: boolean): void {
    this.queue.move(sourceIndex, targetIndex, insertAfter);
    this.emit();
    this.scheduleRustQueueSync(false);
    logInternalInfo("PlayerController.moveQueueTrack", {
      sourceIndex,
      targetIndex,
      insertAfter,
    });
  }

  private async skipToNextNow(): Promise<void> {
    const shouldResume = this.shouldResumeAfterNavigation();
    const nextTrack = this.queue.next(false);
    if (
      (!nextTrack || nextTrack.id === this.state.currentTrack?.id)
      && this.playbackOrderMode === "repeat-all"
      && this.queue.all.length > 0
    ) {
      if (this.shuffleEnabled) {
        this.queue.shuffleForLoop();
      } else {
        this.queue.select(0);
      }
      const loopedTrack = this.queue.current;
      if (loopedTrack) {
        if (shouldResume) {
          await this.playTrackById(loopedTrack.id, undefined, undefined, undefined, undefined, { bypassDebounce: true });
        } else {
          await this.loadTrack(loopedTrack);
        }
        return;
      }
    }
    if (
      (!nextTrack || nextTrack.id === this.state.currentTrack?.id)
      && this.autoplayEnabled
      && this.state.currentTrack
    ) {
      const queueEndTrack = await this.loadQueueEndRecommendations(this.state.currentTrack);
      if (queueEndTrack) {
        if (shouldResume) {
          await this.playTrackById(queueEndTrack.id, undefined, undefined, undefined, undefined, { bypassDebounce: true });
        } else {
          await this.loadTrack(queueEndTrack);
        }
        return;
      }
      const radioTrack = await this.loadRadioQueue(this.state.currentTrack);
      if (radioTrack) {
        if (shouldResume) {
          await this.playTrackById(radioTrack.id, undefined, undefined, undefined, undefined, { bypassDebounce: true });
        } else {
          await this.loadTrack(radioTrack);
        }
      }
      return;
    }
    logInternalInfo("PlayerController.skipToNext", {
      currentTrackId: this.state.currentTrack?.id ?? null,
      nextTrackId: nextTrack?.id ?? null,
    });
    if (!nextTrack || nextTrack.id === this.state.currentTrack?.id) return;
    if (shouldResume) {
      await this.playTrackById(nextTrack.id);
    } else {
      await this.loadTrack(nextTrack);
      this.refillAutomaticQueue();
    }
  }

  /**
   * Tells a track that finished apart from a stream that died, and reloads the second kind.
   *
   * The engine reports "ended" for both, and the queue cannot see the difference — so a track
   * whose audio ran out after eight seconds looked exactly like a three-minute song finishing,
   * and playback advanced. That is the "plays for a few seconds then skips" symptom, and the
   * cause is upstream: googlevideo refuses individual byte ranges often enough that a deck
   * preloaded minutes earlier can end up holding only its first chunk (`fill_media_buffer` in
   * lib.rs logs `chunk N failed`, falls back to a whole-file fetch, and gives up if that is
   * refused too). Nothing invalidated the deck, so the gapless swap handed over to a few
   * seconds of audio.
   *
   * Reloading rather than skipping, because the track was never the problem — the signed URL
   * behind it was. Clearing `loadedTrackId` puts `ensureTrackLoaded` back through stream
   * resolution for a fresh one, and by this point the exhausted deck is no longer the standby,
   * so nothing hands the same bytes back.
   *
   * Deliberately not specific to a 403: it measures the outcome, so it also covers a dropped
   * connection, a truncated body, and whatever the next upstream change breaks.
   */
  private async recoverFromPrematureEnd(
    endedSnapshot?: { positionSec: number; durationSec: number; streamFailed?: boolean } | null,
  ): Promise<boolean> {
    const track = this.state.currentTrack;
    if (!track) return false;

    /*
     * The snapshot, not the live getters. `ended` clears the engine's track id before the
     * callback runs, so by the time this is reached `getDuration()` answers 0 and every
     * premature end looked like a finish — which is why this guard was silent the first time.
     */
    const ended = endedSnapshot ?? this.audioEngine.takeEndedPlayback();
    const duration = ended?.durationSec ?? this.audioEngine.getDuration();
    const position = ended?.positionSec ?? this.audioEngine.getCurrentTime();
    const streamFailed = Boolean(ended?.streamFailed);

    if (!isPrematureEnd({
      durationSec: duration,
      positionSec: position,
      crossfadeSec: this.crossfadeSec,
      toleranceSec: PREMATURE_END_TOLERANCE_SEC,
      streamFailed,
    })) {
      // A track that reached its end clears the marker: the next failure gets its own retry.
      this.prematureEndTrackId = null;
      return false;
    }

    /*
     * One retry. If a freshly resolved URL dies in the same place the track itself is the
     * problem, and looping on it is worse for the listener than moving to the next one.
     */
    if (this.prematureEndTrackId === track.id) {
      logInternalWarn("PlayerController.prematureEnd retry failed, advancing", {
        trackId: track.id,
        positionSec: Math.round(position),
        durationSec: Math.round(duration),
        streamFailed,
      });
      this.prematureEndTrackId = null;
      return false;
    }

    this.prematureEndTrackId = track.id;
    logInternalWarn("PlayerController.prematureEnd reloading", {
      trackId: track.id,
      positionSec: Math.round(position),
      durationSec: Math.round(duration),
      streamFailed,
    });

    /*
     * Clear every cached copy of this track's URL (warmed, hover-warmed, active,
     * sliding resolvedStreamBuffer, and DataSource streamUrlCache) before retrying so
     * ensureTrackLoaded never replays the exact broken URL that just died.
     */
    this.invalidateCachedTrackStream(track.id);

    await this.playTrackById(track.id, undefined, undefined, undefined, undefined, {
      bypassDebounce: true,
      initialTrack: track,
    });
    if (position > 0 && this.loadedTrackId === track.id) {
      try {
        await this.seekTo(position);
      } catch (seekErr) {
        logInternalWarn("PlayerController.recoverFromPrematureEnd seek failed, playing from 0:00", {
          error: seekErr instanceof Error ? seekErr.message : String(seekErr),
        });
      }
    }
    return true;
  }

  /** Forgets a pre-resolved stream whose URL has proven dead, so the next load re-resolves. */
  private discardWarmedStream(trackId: string): void {
    if (this.warmedStream?.trackId === trackId) this.warmedStream = null;
    if (this.hoverWarmedStream?.trackId === trackId) this.hoverWarmedStream = null;
  }

  /** Clears every cached stream entry for `trackId` so retries always fetch a fresh URL. */
  private invalidateCachedTrackStream(trackId: string): void {
    this.discardWarmedStream(trackId);
    if (this.activeStreamData?.trackId === trackId) this.activeStreamData = null;
    this.resolvedStreamBuffer.delete(trackId);
    this.dataSource.invalidateStreamUrl?.(trackId);
  }

  /** Clears all cached stream URLs across the queue after long idle / sleep / network change. */
  invalidateAllStreamCaches(): void {
    this.warmedStream = null;
    this.hoverWarmedStream = null;
    this.activeStreamData = null;
    this.resolvedStreamBuffer.clear();
    this.warmFailedTracks.clear();
    this.bufferResolveRunId += 1;
    this.bufferResolveInFlight = false;
    this.flushRustQueueSync(true);
  }

  markAudioRouteNeedsRefresh(): void {
    this.needsAudioRouteRefresh = true;
  }

  /**
   * Recovers audio playback when the hardware audio output route changes
   * (e.g. Bluetooth headphones connected or disconnected, wired headset plugged in/out).
   */
  async handleAudioOutputDeviceChanged(): Promise<void> {
    if (!usesRustAudioEngine()) return;
    if (this.recoveryPromise) return this.recoveryPromise;

    // If currently loading a track, mark route refresh for after load rather than interrupting!
    if (this.state.status === "loading") {
      this.needsAudioRouteRefresh = true;
      logInternalInfo("PlayerController.handleAudioOutputDeviceChanged deferred while track is actively loading");
      return;
    }

    const run = async () => {
      try {
        if (inTauriRuntime() && usesRustAudioEngine()) {
          await this.syncWithNativeBackgroundState().catch(() => {});
        }
        logInternalInfo("PlayerController.handleAudioOutputDeviceChanged refreshing audio output route");

        const track = this.state.currentTrack;
        const wasPlaying = this.state.status === "playing";
        const position = this.lastValidPlaybackPositionSec > 0 ? this.lastValidPlaybackPositionSec : this.getCurrentTime();

        this.needsAudioRouteRefresh = false;

        try {
          await setOutputDevice(null);
        } catch (err) {
          logInternalWarn("PlayerController.handleAudioOutputDeviceChanged setOutputDevice failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }

        this.loadedTrackId = null;
        this.audioEngine.stop();
        this.pendingSeekTime = position > 0 ? position : null;

        if (!track || !wasPlaying) {
          return;
        }

        const attemptLoadAndPlay = async (seekPos: number | null) => {
          this.loadedTrackId = null;
          this.pendingSeekTime = seekPos;
          await this.ensureTrackLoaded(track);
          if (seekPos && seekPos > 0) {
            try {
              this.audioEngine.seekTo(seekPos);
            } catch {
              // ignore seek error
            }
          }
          const started = await this.playLoadedTrack();
          if (!started) {
            throw new Error("playLoadedTrack returned false on new audio route");
          }
        };

        try {
          await attemptLoadAndPlay(position > 0 ? position : null);
          this.setState({ status: "playing", error: null });
        } catch (firstErr) {
          logInternalWarn("PlayerController.handleAudioOutputDeviceChanged reload failed, retrying fresh from 0:00", {
            error: firstErr instanceof Error ? firstErr.message : String(firstErr),
          });
          try {
            this.discardWarmedStream(track.id);
            if (this.activeStreamData?.trackId === track.id) this.activeStreamData = null;
            this.dataSource.invalidateStreamUrl?.(track.id);
            this.audioEngine.stop();
            await attemptLoadAndPlay(null);
            this.setState({ status: "playing", error: null });
          } catch (retryErr) {
            logInternalWarn("PlayerController.handleAudioOutputDeviceChanged retry failed", {
              error: retryErr instanceof Error ? retryErr.message : String(retryErr),
            });
            this.needsAudioRouteRefresh = true;
            this.setState({ status: "paused", error: null });
          }
        }
      } finally {
        this.recoveryPromise = null;
      }
    };

    this.recoveryPromise = run();
    return this.recoveryPromise;
  }

  /**
   * Resumes playback after a phone call has ended without skipping to another track.
   * First tries resuming from the saved position; if that fails or errors, cleanly restarts
   * THIS SAME TRACK from the beginning (0:00) so playback is preserved without crashing or jumping tracks.
   */
  async resumeAfterCall(positionSec: number): Promise<void> {
    const track = this.state.currentTrack;
    if (!track) return;

    if (this.recoveryPromise) return this.recoveryPromise;

    const resumePos = positionSec > 0
      ? positionSec
      : (this.lastValidPlaybackPositionSec > 0 ? this.lastValidPlaybackPositionSec : this.getCurrentTime());

    logInternalInfo("PlayerController.resumeAfterCall", {
      positionSec,
      resumePos,
      currentTrackId: track.id,
    });

    const run = async () => {
      this.needsAudioRouteRefresh = false;

      try {
        if (usesRustAudioEngine()) {
          // ALWAYS refresh the hardware audio sink on mobile/Android after a phone call!
          // During an active phone call, Android Telecom HAL takes over the hardware audio stream,
          // invalidating/disconnecting any open AAudio/Oboe streams. Calling setOutputDevice(null)
          // cleanly drops the disconnected stream and binds a fresh output endpoint.
          try {
            await setOutputDevice(null);
          } catch (err) {
            logInternalWarn("PlayerController.resumeAfterCall setOutputDevice failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          }

          this.loadedTrackId = null;
          this.audioEngine.stop();

          let started = false;

          // 1st Attempt: If we had a valid position > 2 seconds, try resuming at that position
          if (resumePos > 2) {
            try {
              this.pendingSeekTime = resumePos;
              if (this.activeStreamData?.trackId === track.id) {
                const cached = this.activeStreamData.data;
                await this.audioEngine.loadTrack(
                  track.id,
                  cached.bytes,
                  cached.mimeType,
                  cached.sourceUrl,
                  cached.rustSource,
                  track.durationSec,
                );
                this.loadedTrackId = track.id;
                try {
                  this.audioEngine.seekTo(resumePos);
                } catch {
                  // ignore seek failure
                }
              } else {
                await this.ensureTrackLoaded(track);
                try {
                  this.audioEngine.seekTo(resumePos);
                } catch {
                  // ignore seek failure
                }
              }
              started = await this.playLoadedTrack();
              if (started) {
                this.setState({ status: "playing", error: null });
              }
            } catch (resumeErr) {
              logInternalWarn("PlayerController.resumeAfterCall resume at timestamp failed, retrying fresh from 0:00", {
                error: resumeErr instanceof Error ? resumeErr.message : String(resumeErr),
              });
            }
          }

          // 2nd Attempt: Invalidate potentially expired signed URL from before the call and play fresh from 0:00
          if (!started) {
            logInternalInfo("PlayerController.resumeAfterCall playing track fresh from beginning (0:00)");
            this.loadedTrackId = null;
            this.pendingSeekTime = null;
            this.lastValidPlaybackPositionSec = 0;
            this.discardWarmedStream(track.id);
            if (this.activeStreamData?.trackId === track.id) this.activeStreamData = null;
            this.dataSource.invalidateStreamUrl?.(track.id);
            this.audioEngine.stop();
            try {
              await setOutputDevice(null);
            } catch {
              // ignore
            }
            await this.ensureTrackLoaded(track);
            started = await this.playLoadedTrack();
            if (started) {
              this.setState({ status: "playing", error: null });
            } else {
              this.needsAudioRouteRefresh = true;
              this.setState({ status: "paused", error: null });
            }
          }
        } else {
          // Web audio / iframe mode
          await this.play();
        }
      } catch (finalError) {
        logInternalWarn("PlayerController.resumeAfterCall failed", {
          error: finalError instanceof Error ? finalError.message : String(finalError),
        });
        this.needsAudioRouteRefresh = true;
        this.setState({ status: "paused", error: null });
      } finally {
        this.recoveryPromise = null;
      }
    };

    this.recoveryPromise = run();
    return this.recoveryPromise;
  }

  private async handleTrackEnded(
    forceNaturalEnd = false,
    endedSnapshot?: { positionSec: number; durationSec: number; streamFailed?: boolean } | null,
  ): Promise<void> {
    /*
     * `isTabActive` is intentionally NOT checked here.
     *
     * Background playback on Android: when the screen locks or the app is minimised,
     * `isTabActive` goes false but the Rust audio engine keeps decoding and emitting
     * `native-audio-ended`. Without this change, `handleTrackEnded` would return
     * immediately and the queue would only advance the moment the user opened the app
     * — which is exactly the "play on app-open" symptom that was reported.
     *
     * The Rust `play()` path is a native IPC invoke that has no browser user-gesture
     * restriction, so starting the next track while backgrounded is safe there.
     * The `<audio>`/IFrame paths remain guarded further down in `playTrackById` so
     * they do not fire a `.play()` call that Android WebView would refuse.
     */
    if (this.handlingTrackEnd) {
      // Safety valve: if a previous track-end transition hung on a stalled network/IPC call
      // in background for >35s, allow a new transition instead of deadlocking auto-next forever.
      if (Date.now() - this.handlingTrackEndSince < 35_000) return;
      logInternalWarn("PlayerController.handleTrackEnded resetting stale handlingTrackEnd lock");
    }

    // When screen is OFF or app is backgrounded on Rust audio, Rust's BackgroundQueueManager
    // owns ALL natural track-end transitions natively so throttled WebView JS cannot stall after 10+ tracks.
    if (
      !this.externalClock &&
      inTauriRuntime() &&
      usesRustAudioEngine() &&
      this.audioEngine.usesRustAudio() &&
      !this.isForegroundInteractive()
    ) {
      await new Promise<void>((resolve) => {
        globalThis.setTimeout(resolve, 350);
      });
      const sync = await getBackgroundSyncState().catch(() => null);
      if (sync) {
        await this.syncWithNativeBackgroundState(sync);
      }
      return;
    }

    this.handlingTrackEnd = true;
    this.handlingTrackEndSince = Date.now();

    let expectedNativeAdvanceCount: number | undefined;
    if (
      this.isTabActive &&
      inTauriRuntime() &&
      usesRustAudioEngine() &&
      (this.isForegroundInteractive() || forceNaturalEnd)
    ) {
      expectedNativeAdvanceCount = await beginTransition(
        this.state.currentTrack?.id ?? null,
      ).catch(() => getLatestNativeAdvanceCount());
      if (
        expectedNativeAdvanceCount !== undefined &&
        expectedNativeAdvanceCount > this.lastKnownNativeAdvanceCount
      ) {
        this.handlingTrackEnd = false;
        await this.syncWithNativeBackgroundState();
        return;
      }
    }

    try {
      // Before every other branch: a stream that died is not an end, so it must not trigger
      // repeat-one, consume the stop-after marker, or advance the queue.
      // If forceNaturalEnd is true (invoked via native bridge or background keepalive),
      // we bypass premature end recovery because the track has genuinely finished decoding in Rust.
      if (!forceNaturalEnd && (await this.recoverFromPrematureEnd(endedSnapshot))) return;
      if (forceNaturalEnd) {
        this.prematureEndTrackId = null;
      }

      if (this.playbackOrderMode === "repeat-one" && this.state.currentTrack) {
        await this.playTrackById(
          this.state.currentTrack.id,
          undefined,
          undefined,
          undefined,
          undefined,
          { bypassDebounce: true, expectedNativeAdvanceCount },
        );
        return;
      }

      // Checked before the queue advances, so `current` is still the track that just ended.
      // The marker is one-shot: stopping is what it was for, and leaving it armed would stop
      // playback again the next time this entry came round.
      if (this.stopAfterTrack && this.queue.current === this.stopAfterTrack) {
        logInternalInfo("PlayerController.stopAfterTrack reached", {
          trackId: this.stopAfterTrack.id,
        });
        this.stopAfterTrack = null;
        await this.pause();
        return;
      }

      const nextTrack = this.queue.next(false);

      if (nextTrack && nextTrack.id !== this.state.currentTrack?.id) {
        let started = false;
        try {
          started = await this.playTrackById(
            nextTrack.id,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              bypassDebounce: true,
              allowCrossfade: forceNaturalEnd,
              expectedNativeAdvanceCount,
            },
          );
        } catch (err) {
          logInternalWarn("PlayerController.handleTrackEnded nextTrack failed", {
            trackId: nextTrack.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        if (started) return;
        if (
          expectedNativeAdvanceCount !== undefined &&
          inTauriRuntime() &&
          getLatestNativeAdvanceCount() !== expectedNativeAdvanceCount
        ) {
          await this.syncWithNativeBackgroundState();
          return;
        }

        const fallbackTrack = this.queue.next(false);
        if (fallbackTrack && fallbackTrack.id !== nextTrack.id) {
          logInternalWarn("PlayerController.handleTrackEnded advancing past failed track", {
            failedTrackId: nextTrack.id,
            fallbackTrackId: fallbackTrack.id,
          });
          await this.playTrackById(
            fallbackTrack.id,
            undefined,
            undefined,
            undefined,
            undefined,
            { bypassDebounce: true, allowCrossfade: false, expectedNativeAdvanceCount },
          );
        }
        return;
      }

      /*
       * Looping is decided here rather than by passing `wrap` to Queue.next, because it only
       * applies at the *end* of the collection — everywhere else next() already advances
       * normally. Without this the queue falls through to recommendations and the album
       * quietly turns into a radio station.
       */
      if (this.playbackOrderMode === "repeat-all" && this.queue.all.length > 0) {
        /*
         * Reshuffled on each lap when shuffle is on. Looping a shuffled queue back to index 0
         * would otherwise replay the same "random" order forever, which is the one thing a
         * listener notices immediately and reads as shuffle being broken.
         */
        if (this.shuffleEnabled) {
          this.queue.shuffleForLoop();
        } else {
          this.queue.select(0);
        }

        const firstTrack = this.queue.current;
        if (firstTrack) {
          logInternalInfo("PlayerController.handleTrackEnded looping queue", {
            trackCount: this.queue.all.length,
            reshuffled: this.shuffleEnabled,
          });
          await this.playTrackById(
            firstTrack.id,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              bypassDebounce: true,
              allowCrossfade: forceNaturalEnd,
              expectedNativeAdvanceCount,
            },
          );
          return;
        }
      }

      if (!this.autoplayEnabled) {
        this.setState({ status: "paused" });
        return;
      }

      const seed = this.state.currentTrack;
      if (seed) {
        const queueEndTrack = await this.loadQueueEndRecommendations(seed);
        if (queueEndTrack) {
          await this.playTrackById(
            queueEndTrack.id,
            undefined,
            undefined,
            undefined,
            undefined,
            {
              bypassDebounce: true,
              allowCrossfade: forceNaturalEnd,
              expectedNativeAdvanceCount,
            },
          );
          return;
        }
      }

      if (!seed || !this.dataSource.getRecommendations) {
        this.setState({ status: "paused" });
        return;
      }

      const recommendations = await this.getVariedRecommendations(seed);
      if (recommendations.length === 0) {
        this.setState({ status: "paused" });
        return;
      }

      this.queue.set(recommendations, 0);
      await this.playTrackById(
        recommendations[0].id,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          bypassDebounce: true,
          allowCrossfade: forceNaturalEnd,
          expectedNativeAdvanceCount,
        },
      );
    } catch (error) {
      this.setError(error);
    } finally {
      this.handlingTrackEnd = false;
    }
  }

  /**
   * Tops up the automatic (radio) portion of the queue when it runs low.
   *
   * `forceRefresh` is passed through to `primeRadioQueue` and ultimately to the data source.
   * It should be `true` whenever the user has explicitly selected a track to play, so the
   * very first batch of recommendations always comes from a fresh YouTube Music API call
   * rather than a stale cache from a previous session.
   */
  private refillAutomaticQueue(forceRefresh = false): void {
    if (!forceRefresh && this.queue.remainingAutomatic >= 5) return;

    if (this.isPlaylistMode) {
      return;
    }

    if (this.autoplayEnabled && this.state.currentTrack) {
      void this.primeRadioQueue(this.state.currentTrack, this.playTrackRequestId, forceRefresh);
    }
  }

  private async loadQueueEndRecommendations(seed: Track): Promise<Track | null> {
    if (!this.isPlaylistMode || !this.dataSource.getRecommendations) return null;

    let recommendations: Track[];
    try {
      recommendations = await this.getVariedRecommendations(seed);
    } catch (error) {
      logInternalWarn("PlayerController.loadQueueEndRecommendations failed", {
        seedTrackId: seed.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }

    if (recommendations.length === 0) return null;

    this.isPlaylistMode = false;
    this.autoplayEnabled = true;
    this.queueContext = { type: "radio", title: `${seed.title} Radio` };
    this.queue.set(recommendations, 0);
    logInternalInfo("PlayerController.loadQueueEndRecommendations", {
      seedTrackId: seed.id,
      nextTrackId: recommendations[0].id,
      recommendationCount: recommendations.length,
    });
    return recommendations[0];
  }

  /**
   * Fetches YouTube Music "Up Next" recommendations for `seed`.
   *
   * `forceRefresh` is forwarded to the data source: when `true`, the cache is bypassed and a
   * fresh network request is made. Pass it as `true` whenever the user has explicitly chosen
   * to play a particular track, so the radio queue behind it always reflects YouTube Music's
   * current algorithmic suggestion for that track.
   */
  private async getVariedRecommendations(seed: Track, forceRefresh = false): Promise<Track[]> {
    const recommendations = await this.dataSource.getRecommendations?.(seed, undefined, forceRefresh) ?? [];
    if (recommendations.length === 0) return [];
    // Preserve YouTube Music's exact algorithmic "Up Next" / Radio queue order
    return recommendations.slice(0, 50);
  }

  /**
   * Fetches recommendations for `seed` and fills the automatic (radio) portion of the queue.
   *
   * `forceRefresh` is forwarded through to the data source so that an explicit user-initiated
   * play always fetches fresh "Up Next" data from YouTube Music rather than serving a cached
   * list that may belong to an earlier session or a different device state.
   */
  private async primeRadioQueue(seed: Track, playRequestId: number, forceRefresh = false): Promise<void> {
    const requestId = ++this.radioQueueRequestId;
    let recommendations: Track[];
    try {
      recommendations = await this.getVariedRecommendations(seed, forceRefresh);
    } catch (error) {
      logInternalWarn("PlayerController.primeRadioQueue failed", {
        seedTrackId: seed.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    if (
      requestId !== this.radioQueueRequestId
      || playRequestId !== this.playTrackRequestId
      || this.state.currentTrack?.id !== seed.id
      || recommendations.length === 0
    ) {
      return;
    }

    if (forceRefresh || this.queue.remainingAutomatic === 0) {
      this.queue.replaceAutomaticUpcoming(recommendations);
    } else {
      this.queue.appendAutomaticTracks(recommendations);
    }
    if (this.shuffleEnabled && this.queue.remainingAutomatic > 1) {
      this.queue.shuffleRemaining(this.queue.queuedManually);
    }
    logInternalInfo("PlayerController.primeRadioQueue success", {
      seedTrackId: seed.id,
      trackCount: recommendations.length,
      forceRefresh,
    });
    this.emit();
    // Warm the newly added next track and push upcoming tracks to Rust immediately
    this.warmNextTrack();
    this.scheduleRustQueueSync(true);
    this.scheduleUpcomingQueueBuffer(true);
  }

  private async refreshRestoredTrackMetadata(track: Track, restoreRequestId: number): Promise<void> {
    if (track.source === "local" || isTrackDownloaded(track.id)) return;
    let freshTrack: Track;
    try {
      freshTrack = await this.dataSource.getTrack(track.id);
    } catch (error) {
      logInternalWarn("PlayerController.refreshRestoredTrackMetadata failed", {
        trackId: track.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    if (
      restoreRequestId !== this.playTrackRequestId
      || this.state.currentTrack?.id !== track.id
    ) {
      return;
    }

    const currentTrack = this.state.currentTrack;
    const refreshedTrack: Track = {
      ...freshTrack,
      ...currentTrack,
      durationSec: freshTrack.durationSec ?? currentTrack.durationSec,
      artworkUrl: freshTrack.artworkUrl ?? currentTrack.artworkUrl,
      artists: freshTrack.artists ?? currentTrack.artists,
    };

    if (
      refreshedTrack.artworkUrl === currentTrack.artworkUrl
      && refreshedTrack.durationSec === currentTrack.durationSec
      && refreshedTrack.artists === currentTrack.artists
    ) {
      return;
    }

    this.setState({ currentTrack: refreshedTrack });
  }

  private async loadRadioQueue(seed: Track): Promise<Track | null> {
    const requestId = ++this.radioQueueRequestId;
    let recommendations: Track[];
    try {
      recommendations = await this.getVariedRecommendations(seed);
    } catch (error) {
      logInternalWarn("PlayerController.loadRadioQueue failed", {
        seedTrackId: seed.id,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    if (
      requestId !== this.radioQueueRequestId
      || this.state.currentTrack?.id !== seed.id
      || recommendations.length === 0
    ) {
      return null;
    }

    this.queue.set([seed, ...recommendations], 0);
    return this.queue.next(false);
  }

  private async ensureTrackLoaded(
    track: Track,
    requestId = this.playTrackRequestId,
    allowCrossfade = false,
    expectedNativeAdvanceCount?: number,
  ): Promise<void> {
    logInternalDebug("PlayerController.ensureTrackLoaded start", {
      trackId: track.id,
      loadedTrackId: this.loadedTrackId,
    });

    if (
      expectedNativeAdvanceCount !== undefined &&
      inTauriRuntime() &&
      getLatestNativeAdvanceCount() !== expectedNativeAdvanceCount
    ) {
      return;
    }

    if (
      this.pendingSeekTime !== null &&
      track.durationSec &&
      track.durationSec > 10 &&
      this.pendingSeekTime >= track.durationSec - 5
    ) {
      this.pendingSeekTime = null;
    }

    if (this.loadedTrackId === track.id && this.audioEngine.isDeckLoaded(track.id)) {
      logInternalDebug("PlayerController.ensureTrackLoaded already loaded", {
        trackId: track.id,
      });
      return;
    }

    try {
      const startedAt = performance.now();
      /*
       * The next track was cued on the standby deck while this one was still playing, so the
       * handover is a volume ramp between two live players — no load, and no silence between
       * them. A zero-length fade is the gapless case and swaps in the same tick.
       */
      if (this.usesPreloadDeck(track) && this.audioEngine.hasPreloaded(track.id)) {
        if (
          expectedNativeAdvanceCount !== undefined &&
          inTauriRuntime() &&
          getLatestNativeAdvanceCount() !== expectedNativeAdvanceCount
        ) {
          return;
        }
        const remainingSec = Math.max(0, this.audioEngine.getDuration() - this.audioEngine.getCurrentTime());
        const fadeMs = allowCrossfade && this.crossfadeSec > 0
          ? Math.round(Math.min(this.crossfadeSec * 1000, Math.max(1200, remainingSec * 1000)))
          : 0;
        const swapped = await this.audioEngine.transitionToPreloaded(
          track.id,
          fadeMs,
        );
        if (requestId !== this.playTrackRequestId) return;
        if (swapped) {
          this.loadedTrackId = track.id;
          this.pendingSeekTime = null;
          // The deck already holds these bytes, so the slot is stale rather than useful.
          this.claimWarmedStream(track.id);
          logInternalInfo("PlayerController.ensureTrackLoaded preloaded deck", {
            trackId: track.id,
            crossfadeSec: this.crossfadeSec,
            durationMs: Math.round(performance.now() - startedAt),
          });
          /*
           * Warming has to continue from here too, or the chain stops after one transition:
           * this branch returns before the ordinary load path's call, so the deck that just
           * became active would have nothing queued behind it and the next track would load
           * from cold — the first gapless handover would also be the last.
           */
          if (fadeMs > 0) {
            globalThis.setTimeout(() => {
              if (this.state.status === "playing" && this.loadedTrackId === track.id) {
                this.warmNextTrack();
              }
            }, fadeMs + 300);
          } else {
            this.warmNextTrack();
          }
          this.beginPlayReport(track);
          return;
        }
        /*
         * The swap was refused, which means Rust found the deck's download dead. The warmed
         * slot was resolved in the same breath as that deck and holds the same signed URL, so
         * the load below has to re-resolve rather than replay the URL that just failed.
         */
        this.discardWarmedStream(track.id);
        logInternalWarn("PlayerController.preloadedDeck refused, re-resolving", {
          trackId: track.id,
        });
      }

      if (track.source === "local") {
        const audioData = await this.dataSource.getStreamData?.(track);
        if (requestId !== this.playTrackRequestId) return;
        if (!audioData) {
          throw new Error("The data source does not support local audio playback.");
        }
        await this.audioEngine.loadNativeFallback(
          track.id,
          audioData.bytes,
          audioData.mimeType,
          audioData.sourceUrl,
          audioData.rustSource,
          track.durationSec,
        );
        if (requestId !== this.playTrackRequestId) return;
        this.loadedTrackId = track.id;
        this.activeStreamData = { trackId: track.id, data: audioData };
        if (this.pendingSeekTime !== null) {
          this.audioEngine.seekTo(this.pendingSeekTime);
          this.pendingSeekTime = null;
        }
        logInternalInfo("PlayerController.ensureTrackLoaded local success", {
          trackId: track.id,
          durationMs: Math.round(performance.now() - startedAt),
        });
        /*
         * Warm from here too, or a local playlist never gets a second track onto the standby
         * deck and every gapless handover it should have had is a gap instead. This branch used
         * to return before the call below because nothing on the local path could be warmed —
         * the Rust decks changed that.
         */
        this.warmNextTrack();
        return;
      }
      /*
       * A downloaded track always takes the native path.
       *
       * shouldUseNativeAudio() is false everywhere because the *download* path can answer 403
       * for remote streams — but a file already on disk has no download and no 403 to hit.
       * Without this the iframe player is used for every YouTube track, which needs the
       * network, so downloads were unplayable offline and getStreamData's offline branch was
       * never reached at all.
       */
      const isDownloaded = isTrackDownloaded(track.id);
      const useNativeAudio = this.audioEngine.usesNativeAudio() || this.audioEngine.usesRustAudio() || isDownloaded;
      /*
       * A warmed track skips the whole resolve-and-download round trip, which is the entire
       * wait a listener feels when they press next. Claimed rather than read: it is one slot,
       * and holding it after use would keep a stale URL alive for a track already playing.
       */
      const warmed = this.claimWarmedStream(track.id) ?? this.getBufferedStream(track.id);

      /*
       * Multi-tiered systematic engine cascade:
       * 1. Attempt the user's selected engine (default: Rust engine).
       * 2. If Rust fails on mobile or desktop, gracefully cascade to Native HTMLAudio.
       * 3. If Native HTMLAudio fails or is embed-only, cascade to YouTube IFrame player.
       * 4. If YouTube IFrame player fails (e.g. error 101/150 embed restriction), cascade to Rust/Native.
       * Playback is resilient across mobile (Android) and desktop, preventing dead playback states.
       */
      const engineMode = getAudioEngineMode();
      const isRustMode = engineMode === "rust";
      const isNativeMode = engineMode === "native";

      try {
        // If downloaded, never use an online remote stream
        const validWarmed = isDownloaded && warmed?.rustSource?.kind === "stream" ? undefined : warmed;
        let audioData = useNativeAudio
          ? validWarmed ?? await this.dataSource.getStreamData?.(track)
          : undefined;
        if (requestId !== this.playTrackRequestId) return;
        if (useNativeAudio && !audioData) {
          throw new Error("The data source does not support native audio playback.");
        }

        if (isDownloaded && audioData) {
          await this.audioEngine.loadNativeFallback(
            track.id,
            audioData.bytes,
            audioData.mimeType,
            audioData.sourceUrl,
            audioData.rustSource,
            track.durationSec,
          );
          if (requestId !== this.playTrackRequestId) return;
          this.activeStreamData = { trackId: track.id, data: audioData };
        } else {
          try {
            if (
              expectedNativeAdvanceCount !== undefined &&
              inTauriRuntime() &&
              getLatestNativeAdvanceCount() !== expectedNativeAdvanceCount
            ) {
              return;
            }
            if (audioData) {
              this.storeBufferedStream(track.id, audioData);
            }
            await this.audioEngine.loadTrack(
              track.id,
              audioData?.bytes,
              audioData?.mimeType,
              audioData?.sourceUrl,
              audioData?.rustSource,
              track.durationSec,
            );
            if (requestId !== this.playTrackRequestId) return;
            if (audioData) {
              this.activeStreamData = { trackId: track.id, data: audioData };
              this.scheduleRustQueueSync(true);
            }
          } catch (loadErr) {
            if (requestId !== this.playTrackRequestId) return;
            // Always invalidate cached URL and retry Rust once with a fresh stream before cascading
            // to HTMLAudio or IFrame fallback (critical when cached URL expires or socket stalls in background).
            if (useNativeAudio && this.dataSource.getStreamData) {
              logInternalWarn("PlayerController.ensureTrackLoaded stream failed, retrying fresh", {
                trackId: track.id,
                wasWarmed: Boolean(validWarmed),
              });
              this.invalidateCachedTrackStream(track.id);
              audioData = await this.dataSource.getStreamData(track);
              if (requestId !== this.playTrackRequestId) return;
              if (
                expectedNativeAdvanceCount !== undefined &&
                inTauriRuntime() &&
                getLatestNativeAdvanceCount() !== expectedNativeAdvanceCount
              ) {
                return;
              }
              if (audioData) {
                this.storeBufferedStream(track.id, audioData);
              }
              await this.audioEngine.loadTrack(
                track.id,
                audioData?.bytes,
                audioData?.mimeType,
                audioData?.sourceUrl,
                audioData?.rustSource,
                track.durationSec,
              );
              if (requestId !== this.playTrackRequestId) return;
              if (audioData) {
                this.activeStreamData = { trackId: track.id, data: audioData };
                this.scheduleRustQueueSync(true);
              }
            } else {
              throw loadErr;
            }
          }
        }
      } catch (error) {
        if (requestId !== this.playTrackRequestId) return;
        logInternalWarn("PlayerController.ensureTrackLoaded primary engine failed", {
          trackId: track.id,
          engineMode,
          error: getErrorMessage(error),
        });

        if (isDownloaded) {
          // A downloaded track MUST NOT use network or fallback to YouTube iframe!
          // Try local HTMLAudio via offline_audio_source:
          try {
            logInternalWarn("PlayerController.ensureTrackLoaded offline fallback via HTMLAudio", {
              trackId: track.id,
            });
            const nativeSource = this.dataSource.getNativeStreamData
              ? await this.dataSource.getNativeStreamData(track)
              : await this.dataSource.getStreamData?.(track);
            if (requestId !== this.playTrackRequestId) return;
            if (nativeSource?.sourceUrl || nativeSource?.bytes) {
              await this.audioEngine.loadHtmlAudioFallback(
                track.id,
                nativeSource.sourceUrl,
                nativeSource.bytes,
                nativeSource.mimeType,
              );
              if (requestId !== this.playTrackRequestId) return;
              this.loadedTrackId = track.id;
              if (this.pendingSeekTime !== null) {
                this.audioEngine.seekTo(this.pendingSeekTime);
                this.pendingSeekTime = null;
              }
              this.warmNextTrack();
              return;
            }
          } catch (offlineErr) {
            logInternalWarn("PlayerController.ensureTrackLoaded offline HTMLAudio fallback failed", {
              trackId: track.id,
              error: getErrorMessage(offlineErr),
            });
          }
          throw error;
        }

        // 1. If Rust engine failed on an online track, cascade to Native HTMLAudio
        if (isRustMode && !isDownloaded) {
          try {
            logInternalWarn("PlayerController.ensureTrackLoaded cascading to Native HTMLAudio fallback", {
              trackId: track.id,
            });
            const nativeSource = this.dataSource.getNativeStreamData
              ? await this.dataSource.getNativeStreamData(track)
              : await this.dataSource.getStreamData?.(track);

            if (nativeSource?.sourceUrl || nativeSource?.bytes) {
              await this.audioEngine.loadHtmlAudioFallback(
                track.id,
                nativeSource.sourceUrl,
                nativeSource.bytes,
                nativeSource.mimeType,
              );
              this.loadedTrackId = track.id;
              if (this.pendingSeekTime !== null) {
                this.audioEngine.seekTo(this.pendingSeekTime);
                this.pendingSeekTime = null;
              }
              logInternalInfo("PlayerController.ensureTrackLoaded HTMLAudio fallback success", {
                trackId: track.id,
                durationMs: Math.round(performance.now() - startedAt),
              });
              this.warmNextTrack();
              return;
            }
          } catch (nativeErr) {
            logInternalWarn("PlayerController.ensureTrackLoaded Native HTMLAudio fallback failed", {
              trackId: track.id,
              error: getErrorMessage(nativeErr),
            });
          }
        }

        // 2. If Native HTMLAudio mode failed, cascade to Rust audio
        if (isNativeMode && !isDownloaded && this.dataSource.getRustStreamData) {
          try {
            logInternalWarn("PlayerController.ensureTrackLoaded cascading to Rust audio fallback", {
              trackId: track.id,
            });
            const rustData = await this.dataSource.getRustStreamData(track);
            if (rustData?.rustSource) {
              await this.audioEngine.loadTrack(
                track.id,
                undefined,
                undefined,
                undefined,
                rustData.rustSource,
                track.durationSec,
              );
              this.loadedTrackId = track.id;
              if (this.pendingSeekTime !== null) {
                this.audioEngine.seekTo(this.pendingSeekTime);
                this.pendingSeekTime = null;
              }
              logInternalInfo("PlayerController.ensureTrackLoaded Rust audio fallback success", {
                trackId: track.id,
                durationMs: Math.round(performance.now() - startedAt),
              });
              this.warmNextTrack();
              return;
            }
          } catch (rustErr) {
            logInternalWarn("PlayerController.ensureTrackLoaded Rust audio fallback failed", {
              trackId: track.id,
              error: getErrorMessage(rustErr),
            });
          }
        }

        // 3. Fallback to YouTube IFrame player (safety net across desktop and mobile)
        if (!isDownloaded) {
          try {
            logInternalWarn("PlayerController.ensureTrackLoaded cascading to YouTube player fallback", {
              trackId: track.id,
              error: getErrorMessage(error),
            });
            await this.audioEngine.loadIframeFallback(track.id);
            if (requestId !== this.playTrackRequestId) return;
            this.loadedTrackId = track.id;
            if (this.pendingSeekTime !== null) {
              this.audioEngine.seekTo(this.pendingSeekTime);
              this.pendingSeekTime = null;
            }
            logInternalInfo("PlayerController.ensureTrackLoaded YouTube player fallback success", {
              trackId: track.id,
              durationMs: Math.round(performance.now() - startedAt),
            });
            this.warmNextTrack();
            return;
          } catch (iframeErr) {
            if (requestId !== this.playTrackRequestId) return;
            logInternalWarn("PlayerController.ensureTrackLoaded YouTube player fallback failed", {
              trackId: track.id,
              error: getErrorMessage(iframeErr),
            });
          }
        }

        // 4. If embed restriction occurred on IFrame mode, try Native or Rust stream
        if (!useNativeAudio && !isDownloaded && isEmbedRestrictedPlaybackError(error)) {
          const nativeAudioData = this.dataSource.getNativeStreamData
            ? await this.dataSource.getNativeStreamData(track).catch(() => null)
            : await this.dataSource.getStreamData?.(track).catch(() => null);
          if (requestId !== this.playTrackRequestId) return;
          if (nativeAudioData) {
            logInternalWarn("PlayerController.ensureTrackLoaded embed failure recovering with native stream", {
              trackId: track.id,
            });
            await this.audioEngine.loadNativeFallback(
              track.id,
              nativeAudioData.bytes,
              nativeAudioData.mimeType,
              nativeAudioData.sourceUrl,
              nativeAudioData.rustSource,
              track.durationSec,
            );
            if (requestId !== this.playTrackRequestId) return;
            this.loadedTrackId = track.id;
            if (this.pendingSeekTime !== null) {
              this.audioEngine.seekTo(this.pendingSeekTime);
              this.pendingSeekTime = null;
            }
            this.warmNextTrack();
            return;
          }
        }

        throw error;
      }

      if (requestId !== this.playTrackRequestId) return;
      this.loadedTrackId = track.id;
      if (this.pendingSeekTime !== null) {
        this.audioEngine.seekTo(this.pendingSeekTime);
        this.pendingSeekTime = null;
      }
      logInternalInfo("PlayerController.ensureTrackLoaded success", {
        trackId: track.id,
        durationMs: Math.round(performance.now() - startedAt),
        warmed: Boolean(warmed),
      });
      // Start on the next one immediately rather than near the end of this track: a skip lands
      // whenever the listener decides it does, not only in the last few seconds.
      this.warmNextTrack();
      this.beginPlayReport(track);
    } catch (error) {
      logInternalError("PlayerController.ensureTrackLoaded failed", error, {
        trackId: track.id,
      });
      const detail = getErrorMessage(error);
      if (track.source === "local" || this.audioEngine.usesNativeAudio() || this.audioEngine.usesRustAudio()) {
        throw new Error(`Unable to load audio data for playback. ${detail}`);
      }
      throw new Error(`Unable to load YouTube player for playback. ${detail}`);
    }
  }

  private async playLoadedTrack(): Promise<boolean> {
    return this.audioEngine.play();
  }

  private setState(partial: Partial<PlayerState>) {
    logInternalDebug("PlayerController.setState", {
      previousStatus: this.state.status,
      nextStatus: partial.status ?? this.state.status,
      hasError: Boolean(partial.error),
      trackId: partial.currentTrack?.id ?? this.state.currentTrack?.id ?? null,
    });
    this.state = { ...this.state, ...partial };
    this.syncTransitionTicker();
    this.syncScrobbleTicker();
    this.emit();
  }

  /**
   * The next track, only when it is knowable without asking the network.
   *
   * Radio continuations and queue-end recommendations are deliberately excluded: they are
   * fetched at the moment the queue runs out, so there is nothing to preload and nothing to
   * crossfade into. Repeat-one is excluded because the "next" track is the current one, and
   * handing the deck to itself is not a transition.
   */
  private peekNextTrack(): Track | null {
    if (this.playbackOrderMode === "repeat-one") return null;

    let next = this.queue.all[this.queue.currentIndex + 1] ?? null;
    if (!next && this.playbackOrderMode === "repeat-all" && this.queue.all.length > 0) {
      next = this.queue.all[0] ?? null;
    }
    if (!next || next.id === this.state.currentTrack?.id) return null;
    return next;
  }

  /**
   * Warms whatever the next track will need: its metadata always, its audio on the native engine.
   *
   * The native engine has no standby deck, so without this every skip pays for a PO token, an
   * InnerTube `player` call and a whole-file download before the first sample — seconds of
   * silence after a button press. One slot is enough: it is only ever the track after the one
   * playing, and the media server holds three.
   *
   * Failures are swallowed on purpose. This is an optimisation; if it does not land,
   * `ensureTrackLoaded` fetches normally and the listener waits exactly as long as before.
   */
  /**
   * Warms whatever the next track will need: its metadata always, its audio on the native engine.
   *
   * The native engine has no standby deck, so without this every skip pays for a PO token, an
   * InnerTube `player` call and a whole-file download before the first sample — seconds of
   * silence after a button press. One slot is enough: it is only ever the track after the one
   * playing, and the media server holds three.
   *
   * Failures are swallowed on purpose. This is an optimisation; if it does not land,
   * `ensureTrackLoaded` fetches normally and the listener waits exactly as long as before.
   */
  private warmNextTrack(): void {
    const next = this.peekNextTrack();
    if (!next) return;

    const failedAt = this.warmFailedTracks.get(next.id);
    if (failedAt !== undefined && Date.now() - failedAt < 60_000) return;

    // Only pre-fetch metadata when the queued track is missing basic display info;
    // playTrackById already refreshes metadata non-blocking in the background.
    if (next.source === "youtube" && !isTrackDownloaded(next.id) && (!next.title || !next.artist)) {
      void this.dataSource.getTrack(next.id).catch(() => {
        // Best effort. `playTrackById` still fetches it for real, and reports its own failure.
      });
    }

    if (!this.audioEngine.usesNativeAudio() && !this.audioEngine.usesRustAudio()) return;
    if (!this.dataSource.getStreamData) return;
    if (this.warmingStream && this.warmingTrackId === next.id) return;

    const bufferedNext = this.getBufferedStream(next.id);
    if (bufferedNext && this.warmedStream?.trackId !== next.id) {
      this.warmedStream = { trackId: next.id, data: bufferedNext };
    }

    if (this.warmedStream?.trackId === next.id) {
      if (this.audioEngine.usesRustAudio() && !this.audioEngine.hasPreloaded(next.id) && !this.audioEngine.isUsingHtmlAudio()) {
        if (this.warmedStream.data.rustSource) {
          void this.audioEngine.preloadRustTrack(next.id, this.warmedStream.data.rustSource, next.durationSec ?? 0)
            .catch(() => {
              if (this.warmedStream?.data.sourceUrl || this.warmedStream?.data.bytes) {
                void this.audioEngine.preloadNativeAudio(
                  next.id,
                  this.warmedStream.data.sourceUrl,
                  this.warmedStream.data.bytes,
                  this.warmedStream.data.mimeType,
                ).catch(() => { });
              }
            });
          return;
        }
      }
      if (!this.audioEngine.hasPreloaded(next.id)) {
        if (this.warmedStream.data.sourceUrl || this.warmedStream.data.bytes) {
          void this.audioEngine.preloadNativeAudio(
            next.id,
            this.warmedStream.data.sourceUrl,
            this.warmedStream.data.bytes,
            this.warmedStream.data.mimeType,
          ).catch(() => { });
        }
      }
      return;
    }

    const getStreamData = this.dataSource.getStreamData.bind(this.dataSource);
    this.warmingStream = true;
    this.warmingTrackId = next.id;
    const warmingTimeout = setTimeout(() => {
      this.warmingStream = false;
      this.warmingTrackId = null;
    }, 25000);

    void getStreamData(next)
      .then(async (data) => {
        this.warmedStream = { trackId: next.id, data };
        this.storeBufferedStream(next.id, data);
        this.scheduleRustQueueSync(true);
        logInternalDebug("PlayerController.warmNextTrack audio ready", { trackId: next.id });

        if (data.rustSource && this.audioEngine.usesRustAudio() && !this.audioEngine.isUsingHtmlAudio()) {
          try {
            await this.audioEngine.preloadRustTrack(next.id, data.rustSource, next.durationSec ?? 0);
            return;
          } catch (rustErr) {
            logInternalWarn("PlayerController.warmNextTrack rust preload failed, falling back to native preload", {
              trackId: next.id,
              error: rustErr instanceof Error ? rustErr.message : String(rustErr),
            });
          }
        }

        if (data.sourceUrl || data.bytes) {
          await this.audioEngine.preloadNativeAudio(
            next.id,
            data.sourceUrl,
            data.bytes,
            data.mimeType,
          );
        }
      })
      .catch((error) => {
        this.warmedStream = null;
        if (this.warmFailedTracks.size >= 50) {
          const oldest = this.warmFailedTracks.keys().next().value;
          if (oldest !== undefined) this.warmFailedTracks.delete(oldest);
        }
        this.warmFailedTracks.set(next.id, Date.now());
        logInternalWarn("PlayerController.warmNextTrack audio failed", {
          trackId: next.id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        clearTimeout(warmingTimeout);
        this.warmingStream = false;
        this.warmingTrackId = null;
      });
  }

  /**
   * Explicit ticker callable from background keepalive on mobile (Android)
   * to ensure gapless transitions and timers stay active when the screen is off.
   */
  tickTransition(): void {
    this.onTransitionTick();
  }

  /**
   * Explicitly invoked from the Android background keepalive tick (window.__neno_background_tick)
   * to ensure queue auto-advance occurs even if Tauri's native-audio-ended event was deferred.
   */
  checkBackgroundTrackEnded(): void {
    if (this.state.status !== "playing" || this.handlingTrackEnd || this.transitioning) return;
    if (this.externalClock && this.externalClock.trackId === this.state.currentTrack?.id) {
      const extDur = this.externalClock.getDuration();
      const extPos = this.externalClock.getCurrentTime();
      if (extDur > 0 && extPos >= Math.max(0, extDur - 0.25)) {
        void this.handleTrackEnded(true, { positionSec: extPos, durationSec: extDur });
      }
      return;
    }
    const next = this.peekNextTrack();
    if (
      next
      && this.usesPreloadDeck(next)
      && !this.audioEngine.hasPreloaded(next.id)
      && (!this.warmingStream || this.warmingTrackId !== next.id)
      && this.warmingTrackId !== next.id
    ) {
      this.warmNextTrack();
    }
    if (this.audioEngine.usesRustAudio()) {
      // Rust audio.rs owns genuine sink.empty() track-end detection and background auto-next;
      // firing early based on estimated duration while backgrounded would race native transitions.
      return;
    }
    const ended = this.audioEngine.takeEndedPlayback();
    if (ended) {
      logInternalInfo("PlayerController.checkBackgroundTrackEnded detected ended snapshot, advancing", ended);
      void this.handleTrackEnded(false, ended);
      return;
    }
    const duration =
      this.audioEngine.getDuration() || (this.state.currentTrack?.durationSec ?? 0);
    const position = this.audioEngine.getCurrentTime();
    if (duration > 0 && position >= Math.max(0, duration - 0.15)) {
      logInternalInfo("PlayerController.checkBackgroundTrackEnded auto-advancing queue in background", {
        position,
        duration,
      });
      void this.handleTrackEnded(false, { positionSec: position, durationSec: duration });
    }
  }

  /**
   * Triggered directly by the native Android media control bridge when track playback completes.
   */
  handleTrackEndedViaBridge(): void {
    if (this.handlingTrackEnd) return;
    const ended = this.audioEngine.takeEndedPlayback();
    if (!ended && this.loadedTrackId === null) {
      return;
    }
    logInternalInfo("PlayerController.handleTrackEndedViaBridge executing");
    void this.handleTrackEnded(false, ended);
  }

  /**
   * Pre-warms a specific track on user interaction (hover/touch) so playback starts instantly when clicked.
   *
   * Stored in `hoverWarmedStream` separately from the queue's standby deck so hovering over a card
   * never evicts or races the preloaded Up Next track in the Rust standby deck.
   */
  warmTrack(track: Track, options?: { force?: boolean }): void {
    this.warmedTrackMetadata.set(track.id, track);
    if (this.warmedTrackMetadata.size > 16) {
      const oldestKey = this.warmedTrackMetadata.keys().next().value;
      if (oldestKey) this.warmedTrackMetadata.delete(oldestKey);
    }
    // On mobile touchscreens, touchStart fires on every scroll gesture; avoid saturating
    // BotGuard/network with speculative stream resolves unless explicitly forced.
    if (isMobileDevice && !options?.force) return;
    if (!this.dataSource.getStreamData) return;
    if (!options?.force && this.state.status === "loading") return;
    const failedAt = this.warmFailedTracks.get(track.id);
    if (!options?.force && failedAt !== undefined && Date.now() - failedAt < 60_000) return;
    if (track.source === "local" || isTrackDownloaded(track.id)) return;
    if (!this.audioEngine.usesNativeAudio() && !this.audioEngine.usesRustAudio()) return;
    if (this.warmedStream?.trackId === track.id || this.hoverWarmedStream?.trackId === track.id) return;
    if (this.warmingHoverTrackId === track.id) return;

    this.warmingHoverTrackId = track.id;
    void this.dataSource.getStreamData(track)
      .then((data) => {
        if (this.warmingHoverTrackId === track.id) {
          this.hoverWarmedStream = { trackId: track.id, data };
        }
      })
      .catch(() => { /* best-effort */ })
      .finally(() => {
        if (this.warmingHoverTrackId === track.id) {
          this.warmingHoverTrackId = null;
        }
      });
  }

  /**
   * Takes the warmed stream if it is for this track, and leaves it alone if it is not.
   *
   * It used to empty the slot either way, which was fine while warming only began after the
   * current track had loaded. Now that a warm starts *alongside* that load, the slot often
   * holds the next track while this one is still being claimed — and discarding it there threw
   * away the very thing the early start exists to produce.
   */
  private claimWarmedStream(trackId: string): StreamData | undefined {
    if (this.warmedStream?.trackId === trackId) {
      const { data } = this.warmedStream;
      this.warmedStream = null;
      return data;
    }
    if (this.hoverWarmedStream?.trackId === trackId) {
      const { data } = this.hoverWarmedStream;
      this.hoverWarmedStream = null;
      return data;
    }
    return undefined;
  }

  /** Whether a track can be handed to a standby deck rather than loaded on the spot. */
  private usesPreloadDeck(track: Track): boolean {
    return hasPreloadDeck(getAudioEngineMode(), {
      isLocal: track.source === "local",
      isDownloaded: isTrackDownloaded(track.id),
    });
  }

  /**
   * Starts reporting a play, when the provider and the engine both allow it.
   *
   * Gated on native playback because the IFrame embed reports its own plays — pinging as well
   * would count every track twice. Local files have no provider history to report to.
   */
  private beginPlayReport(track: Track): void {
    if (
      (!this.audioEngine.usesNativeAudio() && !this.audioEngine.usesRustAudio())
      || track.source === "local"
      || isTrackDownloaded(track.id)
    ) return;
    void this.dataSource.beginPlayReport?.(track);
  }

  /** Reports the final position of the outgoing play, if one is open. */
  private finishPlayReport(): void {
    const track = this.state.currentTrack;
    if (!track || track.source === "local" || isTrackDownloaded(track.id)) return;
    void this.dataSource.updatePlayReport?.(track, this.audioEngine.getCurrentTime(), true);
  }

  private syncScrobbleTicker(): void {
    const wanted = this.state.status === "playing"
      && this.isTabActive
      && (this.audioEngine.usesNativeAudio() || this.audioEngine.usesRustAudio());

    if (wanted === (this.scrobbleTimerId !== null)) return;

    if (!wanted) {
      if (this.scrobbleTimerId !== null) globalThis.clearInterval(this.scrobbleTimerId);
      this.scrobbleTimerId = null;
      return;
    }

    this.scrobbleTimerId = globalThis.setInterval(() => {
      const track = this.state.currentTrack;
      if (!track || this.state.status !== "playing" || track.source === "local" || isTrackDownloaded(track.id)) return;
      void this.dataSource.updatePlayReport?.(track, this.audioEngine.getCurrentTime(), false);
    }, SCROBBLE_TICK_MS);
  }

  private syncTransitionTicker(): void {
    /*
     * `isTabActive` is intentionally NOT gating the transition ticker.
     *
     * Gapless and crossfade preloading rely on this interval to detect when the
     * active track is within PRELOAD_LEAD_SEC of its end and warm the next deck.
     * Stopping it when the app is backgrounded meant the preload that would have
     * made the track-end transition seamless never ran — leaving a silent gap (or
     * no transition at all) whenever a track finished while the screen was off.
     *
     * setInterval keeps firing in the background on Android (throttled, but not
     * stopped), so the tick cost is negligible and the preload still arrives before
     * the track ends in the overwhelming majority of cases.
     */
    const wanted = this.state.status === "playing"
      && (this.gaplessEnabled || this.crossfadeSec > 0);

    if (wanted === (this.transitionTimerId !== null)) return;

    if (!wanted) {
      if (this.transitionTimerId !== null) globalThis.clearInterval(this.transitionTimerId);
      this.transitionTimerId = null;
      return;
    }
    this.transitionTimerId = globalThis.setInterval(
      () => this.onTransitionTick(),
      TRANSITION_TICK_MS,
    );
  }

  /**
   * Preloads the next track, and starts the crossfade when one is configured.
   *
   * Gapless needs no trigger of its own: the track is allowed to end normally and
   * ensureTrackLoaded finds the deck already cued, so nothing of the outro is lost. Crossfade
   * is the only case that has to interrupt, because overlapping two tracks means starting the
   * second one before the first has finished.
   */
  private onTransitionTick(): void {
    if (this.transitioning || this.audioEngine.isCrossfading() || this.state.status !== "playing") return;
    if (
      !this.externalClock &&
      inTauriRuntime() &&
      usesRustAudioEngine() &&
      this.audioEngine.usesRustAudio() &&
      !this.isForegroundInteractive()
    ) {
      return;
    }
    if (this.stopAfterTrack && this.queue.current === this.stopAfterTrack) return;

    const duration = this.audioEngine.getDuration();
    const remaining = duration - this.audioEngine.getCurrentTime();
    if (!(duration > 0) || !Number.isFinite(remaining) || remaining <= 0) return;

    let next = this.peekNextTrack();
    if (!next && this.autoplayEnabled && this.state.currentTrack) {
      this.refillAutomaticQueue(false);
      next = this.peekNextTrack();
    }
    if (!next || !this.usesPreloadDeck(next)) return;

    const preloadThreshold = Math.max(PRELOAD_LEAD_SEC, this.crossfadeSec + 35);
    if (remaining <= preloadThreshold) {
      if (this.audioEngine.usesRustAudio() || this.audioEngine.isUsingHtmlAudio()) {
        if (!this.audioEngine.hasPreloaded(next.id) && (!this.warmingStream || this.warmingTrackId !== next.id)) {
          this.warmNextTrack();
        }
      } else {
        this.audioEngine.preloadNext(next.id);
      }
    }

    if (this.crossfadeSec <= 0 || remaining > this.crossfadeSec) return;

    // If we've entered the crossfade window but the next track isn't ready yet,
    // trigger warm immediately so it cues as fast as possible.
    if (!this.audioEngine.hasPreloaded(next.id)) {
      if (!this.warmingStream || this.warmingTrackId !== next.id) {
        this.warmNextTrack();
      }
      return;
    }

    logInternalInfo("PlayerController.crossfade starting", {
      fromTrackId: this.state.currentTrack?.id ?? null,
      toTrackId: next.id,
      crossfadeSec: this.crossfadeSec,
      remainingSec: remaining,
    });
    this.transitioning = true;
    void this.handleTrackEnded(true).finally(() => {
      this.transitioning = false;
    });
  }

  private appendHistory(track: Track): Track[] {
    // The timestamped log is what the History page reads; this array stays untouched because
    // skip-back and recommendation filtering both walk it.
    recordPlay(track);

    if (this.state.history[this.state.history.length - 1]?.id === track.id) {
      return this.state.history;
    }
    return [...this.state.history, track].slice(-MAX_PLAYBACK_HISTORY);
  }

  private setError(error: unknown) {
    logInternalError("PlayerController operation failed", error, {
      status: this.state.status,
      trackId: this.state.currentTrack?.id,
    });
    const detail = getErrorMessage(error);

    const isYtError2 = detail.includes("YouTube player error 2");
    const isEmbedRestricted = detail.includes("101") || detail.includes("150");

    let friendly = detail && detail !== "[object Object]"
      ? detail
      : "Playback failed. Check internal logs for details.";

    if (isYtError2) {
      friendly = "Track stream unplayable on this device.";
    } else if (isEmbedRestricted) {
      friendly = "Track playback restricted by owner.";
    }

    this.setState({
      status: "error",
      error: friendly,
      // Preserve currentTrack to prevent reversion to hardcoded track
      currentTrack: this.state.currentTrack,
    });
  }

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }

    this.scheduleRustQueueSync(false);

    // Update Discord RPC presence only when the track or play-state actually changed.
    // emit() fires on every volume drag, seek tick, and state transition — calling the
    // full IPC round-trip each time added measurable overhead on mobile.
    const track = this.state.currentTrack;
    const key = track
      ? `${track.id}:${this.state.status}`
      : `null:${this.state.status}`;
    if (key !== this.discordLastEmittedKey) {
      this.discordLastEmittedKey = key;
      this.updateDiscordPresence();
    }
  }

  private getBufferedStream(trackId: string): StreamData | undefined {
    const entry = this.resolvedStreamBuffer.get(trackId);
    if (!entry) return undefined;
    if (Date.now() - entry.cachedAt > STREAM_BUFFER_TTL_MS) {
      this.resolvedStreamBuffer.delete(trackId);
      return undefined;
    }
    return entry.data;
  }

  private storeBufferedStream(trackId: string, data: StreamData): void {
    this.resolvedStreamBuffer.delete(trackId);
    this.resolvedStreamBuffer.set(trackId, { data, cachedAt: Date.now() });
    while (this.resolvedStreamBuffer.size > STREAM_BUFFER_MAX_ENTRIES) {
      const oldestKey = this.resolvedStreamBuffer.keys().next().value;
      if (oldestKey === undefined) break;
      this.resolvedStreamBuffer.delete(oldestKey);
    }
  }

  private buildQueueTrackSource(track: Track): BackgroundQueueTrackInput["source"] {
    if (isTrackDownloaded(track.id)) {
      return { kind: "offline", trackId: track.id, mimeType: "audio/mp4" };
    }
    if (this.activeStreamData?.trackId === track.id && this.activeStreamData.data.rustSource) {
      return this.activeStreamData.data.rustSource;
    }
    if (this.warmedStream?.trackId === track.id && this.warmedStream.data.rustSource) {
      return this.warmedStream.data.rustSource;
    }
    const buffered = this.getBufferedStream(track.id);
    if (buffered?.rustSource) {
      return buffered.rustSource;
    }
    return null;
  }

  private scheduleRustQueueSync(immediate: boolean): void {
    if (!this.isTabActive || !inTauriRuntime() || !usesRustAudioEngine()) return;
    if (immediate) {
      if (this.queueSyncTimerId !== null) {
        globalThis.clearTimeout(this.queueSyncTimerId);
        this.queueSyncTimerId = null;
      }
      this.flushRustQueueSync();
      return;
    }
    if (this.queueSyncTimerId !== null) return;
    this.queueSyncTimerId = globalThis.setTimeout(() => {
      this.queueSyncTimerId = null;
      this.flushRustQueueSync();
    }, 150) as unknown as number;
  }

  private flushRustQueueSync(clearStaleSources = false): void {
    if (!this.isTabActive || !inTauriRuntime() || !usesRustAudioEngine()) return;
    const all = this.queue.all;
    const curIdx = this.queue.currentIndex >= 0 ? this.queue.currentIndex : 0;
    const start = Math.max(0, curIdx - 5);
    const end = Math.min(all.length, curIdx + 60);
    const slice = all.slice(start, end);
    const tracks: BackgroundQueueTrackInput[] = slice.map((t) => {
      const builtSource = this.buildQueueTrackSource(t);
      return {
        trackId: t.id,
        title: t.title ?? "Unknown Track",
        artist: t.artist ?? "Unknown Artist",
        artworkUrl: t.artworkUrl ?? null,
        durationSec: t.durationSec ?? 0,
        source:
          clearStaleSources && builtSource?.kind === "stream"
            ? null
            : builtSource,
      };
    });
    void syncBackgroundQueue({
      currentTrackId: this.state.currentTrack?.id ?? null,
      tracks,
      repeatMode: this.playbackOrderMode,
      stopAfterTrackId: this.stopAfterTrack?.id ?? null,
      autoplayEnabled: this.autoplayEnabled,
      crossfadeSec: this.crossfadeSec,
      clearStaleSources,
      knownNativeAdvanceCount: this.lastKnownNativeAdvanceCount,
    }).catch(() => {});
  }

  private getUpcomingQueueCandidates(lookaheadLimit: number): Track[] {
    const all = this.queue.all;
    if (all.length === 0) return [];
    const curIdx = this.queue.currentIndex >= 0 ? this.queue.currentIndex : 0;
    const candidates: Track[] = [];
    const maxLookahead = Math.min(Math.max(1, lookaheadLimit), all.length);
    for (let offset = 1; offset <= maxLookahead; offset++) {
      const idx = curIdx + offset;
      if (idx < all.length) {
        candidates.push(all[idx]);
      } else if (this.playbackOrderMode === "repeat-all" && all.length > 0) {
        candidates.push(all[idx % all.length]);
      } else {
        break;
      }
    }
    return candidates;
  }

  prewarmUpcomingOnBackground(): void {
    if (
      !this.isTabActive ||
      !inTauriRuntime() ||
      !usesRustAudioEngine() ||
      this.state.status !== "playing" ||
      !this.dataSource.getStreamData
    ) {
      return;
    }
    const candidates = this.getUpcomingQueueCandidates(BACKGROUND_QUEUE_BUFFER_AHEAD);
    if (candidates.length === 0) return;
    const readyCount = candidates.filter((track) => this.buildQueueTrackSource(track) !== null).length;
    const requiredReady = Math.min(BACKGROUND_PREWARM_MIN_READY, candidates.length);
    if (readyCount < requiredReady) {
      this.scheduleUpcomingQueueBuffer(true, BACKGROUND_QUEUE_BUFFER_AHEAD);
    }
    this.flushRustQueueSync();
  }

  private scheduleUpcomingQueueBuffer(
    forceRestart = false,
    lookaheadLimit = QUEUE_BUFFER_AHEAD,
  ): void {
    if (
      !this.isTabActive ||
      !inTauriRuntime() ||
      !usesRustAudioEngine() ||
      this.state.status !== "playing" ||
      !this.dataSource.getStreamData
    ) {
      return;
    }
    if (this.bufferResolveInFlight && !forceRestart) return;
    const runId = ++this.bufferResolveRunId;
    const getStreamData = this.dataSource.getStreamData.bind(this.dataSource);
    this.bufferResolveInFlight = true;

    void (async () => {
      try {
        const candidates = this.getUpcomingQueueCandidates(lookaheadLimit);
        if (candidates.length === 0) return;

        let resolvedCount = 0;
        for (const candidate of candidates) {
          if (runId !== this.bufferResolveRunId || !this.isTabActive) return;
          if (this.state.status !== "playing") return;
          if (isTrackDownloaded(candidate.id)) continue;
          const failedAt = this.warmFailedTracks.get(candidate.id);
          if (failedAt !== undefined && Date.now() - failedAt < 60_000) continue;
          if (
            this.warmedStream?.trackId === candidate.id ||
            this.getBufferedStream(candidate.id)
          ) {
            continue;
          }

          try {
            const data = await getStreamData(candidate);
            if (runId !== this.bufferResolveRunId || !this.isTabActive) return;
            this.storeBufferedStream(candidate.id, data);
            this.flushRustQueueSync();
            resolvedCount += 1;
          } catch {
            // Best effort: Rust can still fall back directly if needed.
          }

          const stepDelay = resolvedCount < BACKGROUND_QUEUE_BUFFER_AHEAD ? 150 : BUFFER_STEP_DELAY_MS;
          await new Promise<void>((resolve) => {
            globalThis.setTimeout(resolve, stepDelay);
          });
        }
      } finally {
        if (runId === this.bufferResolveRunId) {
          this.bufferResolveInFlight = false;
        }
      }
    })();
  }

  private toFrontendTrack(bg: BackgroundQueueTrackInput): Track {
    const isLocal =
      bg.trackId.startsWith("local:") ||
      bg.trackId.includes("/") ||
      bg.trackId.includes("\\");
    return {
      id: bg.trackId,
      title: bg.title || "Unknown Track",
      artist: bg.artist || "Unknown Artist",
      artworkUrl: bg.artworkUrl ?? undefined,
      durationSec: bg.durationSec > 0 ? bg.durationSec : undefined,
      source: isLocal ? "local" : "youtube",
    };
  }

  async syncWithNativeBackgroundState(overrideState?: BackgroundPlaybackSyncState): Promise<void> {
    if (!this.isTabActive || !inTauriRuntime() || !usesRustAudioEngine()) return;
    if (this.externalClock) return;
    if (this.syncBackgroundInFlight && !overrideState) {
      return this.syncBackgroundInFlight;
    }

    const run = async () => {
      if (
        !overrideState &&
        (this.foregroundLoadInFlight || this.state.status === "loading")
      ) {
        logInternalInfo("PlayerController.syncWithNativeBackgroundState skipped while foreground load is active");
        return;
      }

      const sync = overrideState ?? (await getBackgroundSyncState().catch(() => null));
      if (!sync || !sync.currentTrackId) return;

      const targetStatus: PlayerStatus = sync.isPlaying
        ? "playing"
        : sync.advanceInFlight
          ? "loading"
          : "paused";
      const trackChanged = sync.currentTrackId !== this.state.currentTrack?.id;
      const advanceBumped = sync.nativeAdvanceCount > this.lastKnownNativeAdvanceCount;
      const statusChanged =
        !sync.advanceInFlight &&
        targetStatus !== this.state.status &&
        (this.state.status === "playing" ||
          this.state.status === "paused" ||
          this.state.status === "loading");

      if (
        !overrideState &&
        !advanceBumped &&
        (this.foregroundLoadInFlight ||
          this.state.status === "loading" ||
          (this.lastUserPlayNativeAdvanceCount >= 0 &&
            sync.nativeAdvanceCount <= this.lastUserPlayNativeAdvanceCount &&
            Date.now() - this.lastUserPlayAt < 15000))
      ) {
        logInternalInfo("PlayerController.syncWithNativeBackgroundState skipped stale background snapshot", {
          syncTrackId: sync.currentTrackId,
          currentTrackId: this.state.currentTrack?.id ?? null,
          status: this.state.status,
        });
        return;
      }

      if (!advanceBumped && !trackChanged && !statusChanged) {
        return;
      }

      const bgAdvancedMap = new Map<string, Track>();
      for (const bg of sync.nativeAdvancedTracks ?? []) {
        bgAdvancedMap.set(bg.trackId, this.toFrontendTrack(bg));
      }

      let updatedHistory = this.state.history;
      for (const advancedId of sync.nativeAdvancedTrackIds) {
        const advancedTrack =
          this.queue.all.find((t) => t.id === advancedId) ??
          updatedHistory.find((t) => t.id === advancedId) ??
          bgAdvancedMap.get(advancedId);
        if (advancedTrack) {
          recordPlay(advancedTrack);
          if (updatedHistory[updatedHistory.length - 1]?.id !== advancedTrack.id) {
            updatedHistory = [...updatedHistory, advancedTrack].slice(-MAX_PLAYBACK_HISTORY);
          }
        }
      }

      const bgCurrent =
        sync.currentTrack && sync.currentTrack.trackId === sync.currentTrackId
          ? this.toFrontendTrack(sync.currentTrack)
          : bgAdvancedMap.get(sync.currentTrackId);

      let qIdx = this.queue.all.findIndex((t) => t.id === sync.currentTrackId);
      let track =
        (qIdx >= 0 ? this.queue.all[qIdx] : undefined) ??
        updatedHistory.find((t) => t.id === sync.currentTrackId) ??
        (this.state.currentTrack?.id === sync.currentTrackId ? this.state.currentTrack : undefined) ??
        bgCurrent;

      if (!track) {
        track = await this.dataSource.getTrack(sync.currentTrackId).catch(() => undefined);
      }
      if (!track) return;

      // Keep JS queue synchronized with any tracks Rust's native radio discovered in background
      // BEFORE flushing queue sync back to Rust (so we never overwrite Rust's upcoming radio tracks).
      const toMerge: Track[] = [];
      const existingIds = new Set(this.queue.all.map((t) => t.id));
      if (!existingIds.has(track.id)) {
        toMerge.push(track);
        existingIds.add(track.id);
      }
      for (const up of sync.upcomingTracks ?? []) {
        if (!existingIds.has(up.trackId)) {
          toMerge.push(this.toFrontendTrack(up));
          existingIds.add(up.trackId);
        }
      }
      if (toMerge.length > 0) {
        this.queue.appendAutomaticTracks(toMerge);
        qIdx = this.queue.all.findIndex((t) => t.id === sync.currentTrackId);
      }
      if (qIdx >= 0) {
        this.queue.select(qIdx);
      }

      this.lastKnownNativeAdvanceCount = sync.nativeAdvanceCount;
      this.playTrackRequestId += 1;
      this.handlingTrackEnd = false;
      this.transitioning = false;
      this.loadedTrackId = track.id;
      this.backgroundVideoAudioTrackId = null;
      this.pendingSeekTime = null;
      this.lastValidPlaybackPositionSec = sync.positionSec;
      const effectiveDuration =
        sync.durationSec > 0 ? sync.durationSec : track.durationSec || 0;
      if (effectiveDuration > 0 && (!track.durationSec || track.durationSec <= 0)) {
        track = { ...track, durationSec: effectiveDuration };
      }
      this.audioEngine.adoptRustBackgroundTrack(
        track.id,
        effectiveDuration,
        sync.positionSec,
      );

      if (updatedHistory[updatedHistory.length - 1]?.id !== track.id) {
        updatedHistory = [...updatedHistory, track].slice(-MAX_PLAYBACK_HISTORY);
      }

      this.setState({
        currentTrack: track,
        history: updatedHistory,
        status: targetStatus,
        error: null,
      });

      if (trackChanged && !track.artworkUrl && track.source === "youtube") {
        const expectedTrackId = track.id;
        void this.dataSource
          .getTrack(expectedTrackId)
          .then((fresh) => {
            if (this.state.currentTrack?.id === expectedTrackId) {
              this.setState({ currentTrack: { ...track, ...fresh } });
            }
          })
          .catch(() => {});
      }

      void ackBackgroundSyncState(sync.nativeAdvanceCount).catch(() => {});
      const isForeground = this.isForegroundInteractive();
      if (isForeground) {
        this.warmNextTrack();
      }
      this.scheduleUpcomingQueueBuffer(
        false,
        isForeground ? QUEUE_BUFFER_AHEAD : BACKGROUND_QUEUE_BUFFER_AHEAD,
      );
      this.scheduleRustQueueSync(true);
    };

    if (overrideState) {
      return run();
    }
    const promise = run().finally(() => {
      if (this.syncBackgroundInFlight === promise) {
        this.syncBackgroundInFlight = null;
      }
    });
    this.syncBackgroundInFlight = promise;
    return promise;
  }

  async handleNativeResolveStream(req: { requestId: string; trackId: string }): Promise<void> {
    const { requestId, trackId } = req;
    if (!this.isTabActive || !this.dataSource.getStreamData) {
      await provideBackgroundStreamSource(requestId, null).catch(() => {});
      return;
    }

    try {
      const track =
        this.queue.all.find((t) => t.id === trackId) ??
        this.state.history.find((t) => t.id === trackId) ??
        ({ id: trackId, title: "", artist: "", source: "youtube" } as Track);

      this.invalidateCachedTrackStream(trackId);
      const data = await this.dataSource.getStreamData(track);
      this.storeBufferedStream(trackId, data);
      await provideBackgroundStreamSource(requestId, data.rustSource ?? null);
    } catch {
      await provideBackgroundStreamSource(requestId, null).catch(() => {});
    }
  }

  private updateDiscordPresence() {
    const currentTrack = this.state.currentTrack;
    logInternalDebug("updateDiscordPresence", { status: this.state.status, hasTrack: !!currentTrack });

    // Clear presence if idle or error
    if (this.state.status === "idle" || this.state.status === "error" || !currentTrack) {
      logInternalDebug("Discord.clearPresence", {});
      void DiscordRpcService.clearPresence();
      return;
    }

    // Update presence with current track info
    if (this.state.status === "playing" || this.state.status === "paused") {
      const currentTime = this.loadedTrackId === currentTrack.id
        ? this.audioEngine.getCurrentTime()
        : (this.pendingSeekTime ?? 0);

      logInternalDebug("Discord.updatePresence", {
        title: currentTrack.title,
        artist: currentTrack.artist,
        status: this.state.status,
      });

      void DiscordRpcService.updatePresence({
        title: currentTrack.title,
        artist: currentTrack.artist,
        album: currentTrack.album ?? "",
        artworkUrl: getDiscordArtworkUrl(currentTrack),
        songUrl: getYouTubeMusicTrackUrl(currentTrack),
        artistUrl: getYouTubeMusicArtistUrl(currentTrack),
        albumUrl: getYouTubeMusicAlbumUrl(currentTrack),
        duration: Math.floor(currentTrack.durationSec ?? 0),
        currentTime: Math.floor(Math.max(0, currentTime)),
        isPlaying: this.state.status === "playing",
      });
    }
  }

  async seekTo(time: number): Promise<void> {
    const activeExternal = this.externalClock;
    if (activeExternal && activeExternal.trackId === this.state.currentTrack?.id) {
      const extDur = activeExternal.getDuration();
      const clamped = extDur > 0 ? Math.min(Math.max(0, time), extDur) : Math.max(0, time);
      this.lastValidPlaybackPositionSec = clamped;
      activeExternal.seekTo(clamped);
      this.emit();
      return;
    }

    const seekTime = Math.max(0, time);
    this.lastValidPlaybackPositionSec = seekTime;
    logInternalInfo("PlayerController.seekTo", { time: seekTime, loadedTrackId: this.loadedTrackId, currentTrackId: this.state.currentTrack?.id });

    const currentTrack = this.state.currentTrack;
    if (!currentTrack) {
      logInternalWarn("PlayerController.seekTo no current track");
      return;
    }

    if (this.loadedTrackId !== currentTrack.id) {
      logInternalInfo("PlayerController.seekTo track not loaded, loading...", { trackId: currentTrack.id });
      this.pendingSeekTime = seekTime;
      try {
        await this.ensureTrackLoaded(currentTrack);
      } catch (error) {
        this.setError(error);
      }
      this.emit();
      return;
    }

    logInternalInfo("PlayerController.seekTo track already loaded, seeking...");
    try {
      this.audioEngine.seekTo(seekTime);
    } catch (err) {
      logInternalWarn("PlayerController.seekTo failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.emit();
  }

  /**
   * The one write path that is driven by a drag rather than a click.
   *
   * No log line and no synchronous persist: this is called once per pointer move of the volume
   * slider, and both of those were being paid a hundred times a second for a gesture whose only
   * meaningful moment is where it ends.
   */
  async setVolume(level: number, muted = level <= 0): Promise<void> {
    this.audioEngine.setVolume(level);
    this.audioEngine.setMuted(muted);
    this.setState({
      volume: this.audioEngine.getVolume(),
      muted: this.audioEngine.isMuted(),
    });
    this.persistPlaybackSettingsSoon();
  }

  /**
   * Every persisted playback setting, read from the live engine and controller.
   *
   * `savePlaybackSettings` fills an absent field with its *default* rather than leaving the
   * stored value alone, so a partial object is a silent reset. Three of the four call sites
   * passed `{ volume, muted }` and nothing else — which meant that nudging the volume wrote
   * playbackRate 1, crossfade 0 and gapless true over whatever the listener had chosen.
   */
  private currentPlaybackSettings(): PlaybackSettings {
    return {
      volume: this.state.volume,
      muted: this.state.muted,
      playbackRate: this.audioEngine.getPlaybackRate(),
      crossfadeSec: this.crossfadeSec,
      gaplessEnabled: this.gaplessEnabled,
    };
  }

  /**
   * Persist after the gesture settles.
   *
   * A save is a `JSON.stringify`, a `localStorage` write and a Tauri IPC hop to the durable
   * store. Trailing rather than leading, because the value that matters is the one the slider
   * is released on. `dispose` flushes, so a pending write cannot be lost to a tab closing.
   */
  private persistPlaybackSettingsSoon(): void {
    if (this.playbackSettingsTimerId !== null) {
      globalThis.clearTimeout(this.playbackSettingsTimerId);
    }
    this.playbackSettingsTimerId = globalThis.setTimeout(() => {
      this.playbackSettingsTimerId = null;
      savePlaybackSettings(this.currentPlaybackSettings());
    }, PLAYBACK_SETTINGS_PERSIST_MS);
  }

  private flushPlaybackSettings(): void {
    if (this.playbackSettingsTimerId === null) return;
    globalThis.clearTimeout(this.playbackSettingsTimerId);
    this.playbackSettingsTimerId = null;
    savePlaybackSettings(this.currentPlaybackSettings());
  }

  async skipToPrevious(): Promise<void> {
    const now = Date.now();
    if (now - this.lastSkipPrevTime < 350) return;
    this.lastSkipPrevTime = now;
    this.cancelLoadingPlayback();
    return this.runNavigation(() => this.skipToPreviousNow());
  }

  private async skipToPreviousNow(): Promise<void> {
    const shouldResume = this.shouldResumeAfterNavigation();
    let previousTrack = this.queue.prev(false);
    if (!previousTrack || previousTrack.id === this.state.currentTrack?.id) {
      let currentHistoryIndex = -1;
      for (let index = this.state.history.length - 1; index >= 0; index -= 1) {
        if (this.state.history[index].id === this.state.currentTrack?.id) {
          currentHistoryIndex = index;
          break;
        }
      }
      previousTrack = currentHistoryIndex > 0
        ? this.state.history[currentHistoryIndex - 1]
        : null;
    }
    logInternalInfo("PlayerController.skipToPrevious", {
      currentTrackId: this.state.currentTrack?.id ?? null,
      previousTrackId: previousTrack?.id ?? null,
    });
    if (!previousTrack || previousTrack.id === this.state.currentTrack?.id) return;
    if (shouldResume) {
      await this.playTrackById(previousTrack.id);
    } else {
      await this.loadTrack(previousTrack);
    }
  }

  /**
   * Runs a navigation step through the coalescer.
   *
   * `skipToNextNow`/`skipToPreviousNow` call `queue.next`/`queue.prev` as their first step, so a
   * collapsed follow-up always lands on wherever a burst actually left the queue pointer rather
   * than replaying a stale target.
   */
  private runNavigation(operation: () => Promise<void>): Promise<void> {
    return this.navigationCoalescer.run(operation);
  }

  private shouldResumeAfterNavigation(): boolean {
    /*
     * Always resume (play) after navigation, regardless of whether the player was previously
     * playing, loading, or paused.
     *
     * Previously this returned false when status was "paused", which caused skipToNext/Previous
     * to call loadTrack() instead of playTrackById() — so clicking the next song card would
     * load the track in a paused state rather than actually playing it. The user had to then
     * manually press the play button.
     */
    return this.state.status !== "idle" || Boolean(this.state.currentTrack);
  }

  private cancelLoadingPlayback(): void {
    if (this.state.status !== "loading") return;

    this.playTrackRequestId += 1;
    // Not `stop()`: that tears down the standby deck too, which is exactly what is not supposed
    // to happen here — see `abandonActiveLoad`.
    this.audioEngine.abandonActiveLoad();
    this.loadedTrackId = null;
    this.backgroundVideoAudioTrackId = null;
    this.pendingSeekTime = null;
    this.lastValidPlaybackPositionSec = 0;
  }

  suspendForTabSwitch(): void {
    this.isTabActive = false;
    this.syncTransitionTicker();
    this.syncScrobbleTicker();
    if (this.state.status === "playing") {
      this.audioEngine.suspend();
    }
  }

  async resumeFromTabSwitch(): Promise<void> {
    this.isTabActive = true;
    this.syncTransitionTicker();
    this.syncScrobbleTicker();
    if (this.state.status !== "playing" || !this.state.currentTrack) return;

    try {
      await this.ensureTrackLoaded(this.state.currentTrack);
      if (!this.isTabActive) return;
      const playbackStarted = await this.playLoadedTrack();
      if (!playbackStarted) return;
    } catch (error) {
      this.setError(error);
    }
  }

  dispose(): void {
    this.clearSleepTimer();
    this.flushPlaybackSettings();
    this.isTabActive = false;
    this.syncTransitionTicker();
    this.syncScrobbleTicker();
    this.audioEngine.setOnEnded(null);
    this.audioEngine.dispose();
    this.listeners.clear();
  }

  getCurrentTime(): number {
    if (this.externalClock && this.externalClock.trackId === this.state.currentTrack?.id) {
      const extTime = this.externalClock.getCurrentTime();
      if (extTime > 0.5) {
        this.lastValidPlaybackPositionSec = extTime;
      }
      return extTime;
    }
    const time = this.audioEngine.getCurrentTime();
    if (time > 0.5) {
      this.lastValidPlaybackPositionSec = time;
    }
    return time;
  }

  getPlayerSession(): PlayerSession {
    return this.exportSession();
  }

  getDuration(): number {
    if (this.externalClock && this.externalClock.trackId === this.state.currentTrack?.id) {
      return this.externalClock.getDuration() || this.state.currentTrack?.durationSec || 0;
    }
    const engineDur = this.audioEngine.getDuration();
    if (Number.isFinite(engineDur) && engineDur > 0) {
      return engineDur;
    }
    const trackDur = this.state.currentTrack?.durationSec;
    return typeof trackDur === "number" && Number.isFinite(trackDur) && trackDur > 0 ? trackDur : 0;
  }

  getActiveStreamMimeType(): string | undefined {
    const currentId = this.state.currentTrack?.id;
    if (!currentId || this.activeStreamData?.trackId !== currentId) return undefined;
    return this.activeStreamData.data.mimeType;
  }

  getVolume(): number {
    return this.audioEngine.getVolume();
  }

  isMuted(): boolean {
    return this.audioEngine.isMuted();
  }

  async toggleMute(): Promise<void> {
    const nextMuted = !this.audioEngine.isMuted();
    logInternalInfo("PlayerController.toggleMute", { muted: nextMuted });
    this.audioEngine.setMuted(nextMuted);
    this.setState({ muted: this.audioEngine.isMuted() });
    savePlaybackSettings(this.currentPlaybackSettings());
  }

  async getLyrics(track: Track): Promise<Lyrics | null> {
    const decodedDuration = this.getDuration();
    const effectiveTrack =
      (!track.durationSec || track.durationSec <= 0) && decodedDuration > 0 && this.state.currentTrack?.id === track.id
        ? { ...track, durationSec: decodedDuration }
        : track;
    return this.dataSource.getLyrics?.(effectiveTrack) ?? null;
  }

  setTemporaryMute(muted: boolean): void {
    this.audioEngine.setMuted(muted);
    this.setState({ muted: this.audioEngine.isMuted() });
  }

  setExternalPlaybackClock(
    clock: ExternalPlaybackClock | null,
    options?: { resumeTrackId?: string; resumeTimeSec?: number },
  ): void {
    if (clock) {
      this.backgroundVideoAudioTrackId = null;
      this.externalClock = clock;
      this.audioEngine.setMuted(true);
      this.audioEngine.pause();
      this.emit();
      return;
    }

    this.externalClock = null;
    this.audioEngine.setMuted(this.state.muted);

    const resumeTrackId = options?.resumeTrackId;
    if (resumeTrackId) {
      void this.resumeSongFromVideoClock(resumeTrackId, options?.resumeTimeSec);
      return;
    }
    this.emit();
  }

  private async resumeSongFromVideoClock(
    resumeTrackId: string,
    targetSec?: number,
  ): Promise<void> {
    const track = this.state.currentTrack;
    if (!track || track.id !== resumeTrackId) {
      this.emit();
      return;
    }
    const shouldPlay = this.state.status === "playing";
    const safeTarget =
      targetSec !== undefined && Number.isFinite(targetSec) ? Math.max(0, targetSec) : undefined;

    if (this.backgroundVideoAudioTrackId === resumeTrackId) {
      // Background had loaded the Video's own audio stream (`stream.audioRawUrl`), so switching
      // back to Song mode needs to reload the ATV Song track cleanly at `targetSec`.
      this.backgroundVideoAudioTrackId = null;
      this.loadedTrackId = null;
      this.audioEngine.stop();
    }

    const canReuseLoadedDeck =
      this.loadedTrackId === resumeTrackId && this.audioEngine.isDeckLoaded(resumeTrackId);

    if (canReuseLoadedDeck) {
      const songDuration = this.audioEngine.getDuration() || track.durationSec || 0;
      const clamped =
        safeTarget !== undefined
          ? songDuration > 1.5
            ? Math.min(safeTarget, songDuration - 1)
            : safeTarget
          : undefined;
      if (clamped !== undefined) {
        this.lastValidPlaybackPositionSec = clamped;
        await this.audioEngine.seekToAsync(clamped).catch(() => false);
      }
      if (this.state.currentTrack?.id !== resumeTrackId || this.externalClock) return;
      if (shouldPlay) {
        const started = await this.playLoadedTrack().catch(() => false);
        if (started || this.state.currentTrack?.id !== resumeTrackId || this.externalClock) {
          this.emit();
          return;
        }
      } else {
        this.emit();
        return;
      }
    }

    // Reload cleanly if deck wasn't loaded, was swapped in background, or AAudio sink expired while paused
    this.loadedTrackId = null;
    this.pendingSeekTime = safeTarget ?? null;
    try {
      if (usesRustAudioEngine()) {
        await setOutputDevice(null).catch(() => {});
      }
      await this.ensureTrackLoaded(track);
      if (this.state.currentTrack?.id !== resumeTrackId || this.externalClock) return;
      const songDuration = this.audioEngine.getDuration() || track.durationSec || 0;
      if (safeTarget !== undefined && safeTarget > 0.5) {
        const clamped = songDuration > 1.5 ? Math.min(safeTarget, songDuration - 1) : safeTarget;
        this.lastValidPlaybackPositionSec = clamped;
        await this.audioEngine.seekToAsync(clamped).catch(() => false);
      }
      if (shouldPlay && this.state.currentTrack?.id === resumeTrackId && !this.externalClock) {
        await this.playLoadedTrack().catch(() => false);
      }
    } catch {
      // ignore
    }
    this.emit();
  }

  /**
   * Hands a playing Video track's own audio stream (`stream.audioRawUrl`) to Rust when the app
   * moves to the background, so minimized playback continues playing the Video's audio & duration
   * rather than reverting to the ATV Song audio track. Falls back to the Song track on error.
   */
  async handoffVideoAudioToBackground(
    trackId: string,
    source: { url: string; mimeType: string; cookie?: string; contentLength?: number } | null,
    videoDurationSec: number,
    startTimeSec: number,
  ): Promise<void> {
    const track = this.state.currentTrack;
    if (!track || track.id !== trackId) return;

    this.externalClock = null;
    const wasPlaying = this.state.status === "playing";
    const safeStartSec =
      Number.isFinite(startTimeSec) && startTimeSec > 0
        ? videoDurationSec > 1.5
          ? Math.min(startTimeSec, videoDurationSec - 1)
          : startTimeSec
        : 0;
    if (safeStartSec > 0) {
      this.lastValidPlaybackPositionSec = safeStartSec;
    }

    // Fast path: if the Song deck is already loaded in Rust (the common Song -> Video -> Minimize
    // path), resume it directly without any network round-trip while Android is backgrounding.
    if (this.loadedTrackId === trackId && this.audioEngine.isDeckLoaded(trackId)) {
      this.backgroundVideoAudioTrackId = null;
      this.audioEngine.setMuted(this.state.muted);
      this.emit();
      try {
        const songDur = this.audioEngine.getDuration() || track.durationSec || 0;
        const clamped =
          songDur > 1.5 ? Math.min(safeStartSec, songDur - 1) : safeStartSec;
        if (clamped > 0.5) {
          this.lastValidPlaybackPositionSec = clamped;
          await this.audioEngine.seekToAsync(clamped).catch(() => false);
        }
        if (this.state.currentTrack?.id !== trackId || this.externalClock) return;
        if (wasPlaying) {
          const started = await this.playLoadedTrack().catch(() => false);
          if (started) {
            this.scheduleRustQueueSync(true);
            this.scheduleUpcomingQueueBuffer(true);
            this.emit();
            return;
          }
        } else {
          this.emit();
          return;
        }
      } catch {
        // Fall through to full reload below if the paused deck/sink needs recovery
      }
    }

    this.backgroundVideoAudioTrackId = source ? trackId : null;
    this.loadedTrackId = null;
    this.audioEngine.setMuted(this.state.muted);
    if (safeStartSec > 0) {
      this.pendingSeekTime = safeStartSec;
    }
    this.emit();

    try {
      if (!source) {
        throw new Error("No separate video audio stream; using Song audio");
      }
      await this.audioEngine.loadTrack(
        trackId,
        undefined,
        source.mimeType,
        source.url,
        {
          kind: "stream",
          url: source.url,
          mimeType: source.mimeType,
          cookie: source.cookie,
          contentLength: source.contentLength,
        },
        videoDurationSec > 0 ? videoDurationSec : undefined,
      );
      if (this.state.currentTrack?.id !== trackId || this.backgroundVideoAudioTrackId !== trackId) {
        return;
      }
      this.loadedTrackId = trackId;
      this.pendingSeekTime = null;
      this.audioEngine.setMuted(this.state.muted);
      if (safeStartSec > 0.5) {
        this.lastValidPlaybackPositionSec = safeStartSec;
        const seeked = await this.audioEngine.seekToAsync(safeStartSec);
        if (!seeked) {
          throw new Error("Video audio stream could not seek to target offset");
        }
        if (this.state.currentTrack?.id !== trackId || this.backgroundVideoAudioTrackId !== trackId) {
          return;
        }
      }
      if (wasPlaying) {
        const started = await this.playLoadedTrack().catch(() => false);
        if (!started) {
          throw new Error("Video audio stream failed to start output sink");
        }
      }
      this.scheduleRustQueueSync(true);
      this.scheduleUpcomingQueueBuffer(true);
      this.emit();
    } catch (error) {
      if (this.state.currentTrack?.id !== trackId || this.externalClock) {
        return;
      }
      logInternalWarn("PlayerController.handoffVideoAudioToBackground falling back to Song audio", {
        trackId,
        error: error instanceof Error ? error.message : String(error),
      });
      this.backgroundVideoAudioTrackId = null;
      this.loadedTrackId = null;
      try {
        if (usesRustAudioEngine()) {
          await setOutputDevice(null).catch(() => {});
        }
        await this.ensureTrackLoaded(track);
        if (this.state.currentTrack?.id !== trackId || this.externalClock) return;
        this.audioEngine.setMuted(this.state.muted);
        const songDur = this.audioEngine.getDuration() || track.durationSec || 0;
        const clamped =
          songDur > 1.5 ? Math.min(safeStartSec, songDur - 1) : safeStartSec;
        this.pendingSeekTime = null;
        if (clamped > 0.5) {
          this.lastValidPlaybackPositionSec = clamped;
          await this.audioEngine.seekToAsync(clamped).catch(() => false);
        }
        if (wasPlaying && !this.externalClock && this.state.currentTrack?.id === trackId) {
          await this.playLoadedTrack().catch(() => false);
        }
        this.scheduleRustQueueSync(true);
        this.scheduleUpcomingQueueBuffer(true);
      } catch {
        // leave recovery to standard playback retry
      }
      this.emit();
    }
  }

  notifyExternalClockChanged(): void {
    if (this.externalClock && this.externalClock.trackId === this.state.currentTrack?.id) {
      this.emit();
    }
  }

  handleVideoEnded(trackId: string): void {
    if (
      this.state.status !== "playing" ||
      this.state.currentTrack?.id !== trackId ||
      this.handlingTrackEnd
    ) {
      return;
    }
    const extDur = this.externalClock?.getDuration() || this.state.currentTrack.durationSec || 0;
    void this.handleTrackEnded(true, { positionSec: extDur, durationSec: extDur });
  }

  async getVideoStreamUrl(
    track: Track,
    preferredQuality?: number,
  ): Promise<{
    url: string;
    mimeType: string;
    rawUrl?: string;
    audioRawUrl?: string;
    audioMimeType?: string;
    audioContentLength?: number;
    cookie?: string;
    quality?: number;
    availableQualities?: number[];
    durationSec?: number;
  } | null> {
    return this.dataSource.getVideoStreamUrl?.(track, preferredQuality) ?? null;
  }
}
