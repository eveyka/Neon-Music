/**
 * The frontend half of the Rust audio engine.
 *
 * Rust owns decoding, output and the clock; this module owns the invoke calls and the cached
 * position that makes them look synchronous. `AudioEngine` calls it and does not know it is
 * talking to another process.
 *
 * Position is pushed rather than polled: Rust emits `native-audio-position` every 250 ms, the
 * same cadence `PlayerController` ticks at. `getCurrentTime()` has to be synchronous — it is
 * read on every progress frame — so it answers from the last event rather than awaiting an
 * `invoke` that could not resolve in time anyway.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { logInternalWarn } from "../internal/logging";
import type { RustAudioSource } from "../datasource/types";

export type { RustAudioSource };

type PositionEvent = {
  trackId: string;
  positionSec: number;
  durationSec: number;
};

type EndedEvent = { trackId: string; streamFailed?: boolean };

export type ResolveStreamEvent = { requestId: string; trackId: string };

export type BackgroundQueueTrackInput = {
  trackId: string;
  title: string;
  artist: string;
  artworkUrl: string | null;
  durationSec: number;
  source: RustAudioSource | null;
};

export type NativeQueueSyncPayload = {
  currentTrackId: string | null;
  tracks: BackgroundQueueTrackInput[];
  repeatMode: string;
  stopAfterTrackId: string | null;
  autoplayEnabled: boolean;
  crossfadeSec?: number;
  clearStaleSources?: boolean;
  knownNativeAdvanceCount?: number;
};

export type BackgroundPlaybackSyncState = {
  currentTrackId: string | null;
  currentTrack?: BackgroundQueueTrackInput | null;
  isPlaying: boolean;
  advanceInFlight?: boolean;
  durationSec: number;
  positionSec: number;
  nativeAdvanceCount: number;
  audioGeneration: number;
  nativeAdvancedTrackIds: string[];
  nativeAdvancedTracks?: BackgroundQueueTrackInput[];
  upcomingTracks?: BackgroundQueueTrackInput[];
};

let positionSec = 0;
let durationSec = 0;
let activeTrackId: string | null = null;
let positionTrackId: string | null = null;
let lastPositionAtMs = 0;
let isClockRunning = false;
let clockRate = 1;
let latestNativeAdvanceCount = 0;
let endedListener: ((streamFailed?: boolean) => void) | null = null;
let syncListener: ((state: BackgroundPlaybackSyncState) => void) | null = null;
let resolveStreamListener: ((event: ResolveStreamEvent) => void) | null = null;
let sleepTimerFiredListener: (() => void) | null = null;
let unlisten: Promise<UnlistenFn[]> | null = null;

/*
 * Subscribed once for the whole process, not once per engine.
 *
 * There is one Rust engine and one set of events, but a `PlayerController` — and therefore an
 * `AudioEngine` — exists per tab. Listeners per engine would each handle every event and the
 * `ended` callback would fire once per open tab, advancing the queue several times on one track
 * end. Which engine owns `ended` is decided by `setEndedListener`, and only the playback owner
 * ever sets it.
 */
function ensureListening(): Promise<UnlistenFn[]> {
  if (!unlisten) {
    unlisten = Promise.all([
      listen<PositionEvent>("native-audio-position", (event) => {
        if (activeTrackId !== null && event.payload.trackId !== activeTrackId) {
          return;
        }
        positionTrackId = event.payload.trackId;
        positionSec = event.payload.positionSec;
        durationSec = event.payload.durationSec;
        lastPositionAtMs = typeof performance !== "undefined" ? performance.now() : Date.now();
        isClockRunning = true;
      }),
      listen<EndedEvent>("native-audio-ended", (event) => {
        if (!activeTrackId || event.payload?.trackId !== activeTrackId) {
          return;
        }
        // Zeroed after, not before: the listener needs the final position to tell a track that
        // finished from a stream that died.
        isClockRunning = false;
        endedListener?.(Boolean(event.payload?.streamFailed));
        activeTrackId = null;
        positionSec = 0;
        positionTrackId = null;
        lastPositionAtMs = 0;
      }),
      listen<BackgroundPlaybackSyncState>("native-audio-sync-state", (event) => {
        const state = event.payload;
        if (!state) return;
        latestNativeAdvanceCount = state.nativeAdvanceCount;
        isClockRunning = Boolean(state.isPlaying);
        if (state.currentTrackId) {
          activeTrackId = state.currentTrackId;
          positionTrackId = state.currentTrackId;
          durationSec = state.durationSec;
          positionSec = state.positionSec;
          lastPositionAtMs = typeof performance !== "undefined" ? performance.now() : Date.now();
        }
        syncListener?.(state);
      }),
      listen<ResolveStreamEvent>("native-resolve-stream", (event) => {
        const payload = event.payload;
        if (!payload?.requestId || !payload?.trackId) return;
        resolveStreamListener?.(payload);
      }),
      listen<void>("native-sleep-timer-fired", () => {
        isClockRunning = false;
        sleepTimerFiredListener?.();
      }),
    ]);
  }
  return unlisten;
}

export function setEndedListener(listener: ((streamFailed?: boolean) => void) | null): void {
  endedListener = listener;
  if (listener) void ensureListening();
}

export function setSyncListener(listener: ((state: BackgroundPlaybackSyncState) => void) | null): void {
  syncListener = listener;
  if (listener) void ensureListening();
}

export function setResolveStreamListener(listener: ((event: ResolveStreamEvent) => void) | null): void {
  resolveStreamListener = listener;
  if (listener) void ensureListening();
}

export function setSleepTimerFiredListener(listener: (() => void) | null): void {
  sleepTimerFiredListener = listener;
  if (listener) void ensureListening();
}

export function setNativeSleepTimer(durationMs: number | null, fadeMs = 10_000): Promise<void> {
  return invoke("native_audio_set_sleep_timer", {
    durationMs: durationMs && durationMs > 0 ? Math.round(durationMs) : null,
    fadeMs: Math.round(Math.max(0, fadeMs)),
  });
}

/**
 * Decodes a track onto a deck. `standby` targets the idle deck, which `transition` later swaps
 * to. Resolves with the duration Rust decoded, or `fallbackDurationSec` when the container
 * declares none.
 */
export async function load(
  trackId: string,
  source: RustAudioSource,
  fallbackDurationSec: number,
  standby = false,
): Promise<number> {
  await ensureListening();
  const previousActiveTrackId = activeTrackId;
  if (!standby) {
    activeTrackId = trackId;
  }
  let duration: number;
  try {
    duration = await invoke<number>("native_audio_load", {
      trackId,
      source,
      durationSec: fallbackDurationSec,
      standby,
    });
  } catch (error) {
    if (!standby && activeTrackId === trackId) {
      activeTrackId = previousActiveTrackId;
    }
    throw error;
  }
  if (!standby) {
    positionTrackId = trackId;
    positionSec = 0;
    durationSec = duration;
    lastPositionAtMs = 0;
    isClockRunning = false;
  }
  return duration;
}

export function play(): Promise<void> {
  isClockRunning = true;
  lastPositionAtMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  return invoke("native_audio_play");
}

export function pause(): Promise<void> {
  positionSec = getCurrentTime();
  isClockRunning = false;
  return invoke("native_audio_pause");
}

export async function stop(clearBackground = false): Promise<void> {
  isClockRunning = false;
  activeTrackId = null;
  positionSec = 0;
  durationSec = 0;
  positionTrackId = null;
  lastPositionAtMs = 0;
  await invoke("native_audio_stop", { clearBackground });
}

export async function seek(seconds: number): Promise<void> {
  // Written through immediately so the progress bar does not snap back to the old position for
  // the up-to-250 ms before Rust's next event confirms the move.
  positionSec = Math.max(0, seconds);
  lastPositionAtMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  await invoke("native_audio_seek", { positionSec: positionSec });
}

export function setVolume(volume: number, muted: boolean): Promise<void> {
  return invoke("native_audio_set_volume", { volume, muted });
}

export function setRate(rate: number): Promise<void> {
  clockRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
  return invoke("native_audio_set_rate", { rate });
}

export type OutputDevice = { id: string; name: string; isDefault: boolean };

/** Devices cpal can currently see. Cheap — does not open a device or touch the audio thread. */
export function listOutputDevices(): Promise<OutputDevice[]> {
  return invoke<OutputDevice[]>("native_audio_list_output_devices");
}

/**
 * Switches the device the engine plays to, by the `id` `listOutputDevices` reported. `null` is
 * the OS default. Clears whatever was loaded if the audio thread was already running — the
 * caller reloads the current track the same way a dead stream recovers elsewhere in this file.
 */
export async function setOutputDevice(id: string | null): Promise<void> {
  activeTrackId = null;
  positionTrackId = null;
  positionSec = 0;
  durationSec = 0;
  await invoke("native_audio_set_output_device", { id });
}

export async function transition(trackId: string, fadeMs: number): Promise<boolean> {
  const swapped = await invoke<boolean>("native_audio_transition", { trackId, fadeMs });
  if (swapped) {
    activeTrackId = trackId;
    positionTrackId = trackId;
    positionSec = 0;
    lastPositionAtMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    isClockRunning = true;
  }
  return swapped;
}

export function hasStandby(trackId: string): Promise<boolean> {
  return invoke<boolean>("native_audio_has_standby", { trackId });
}

export function dropStandby(): Promise<void> {
  return invoke("native_audio_drop_standby");
}

/** Stops and clears the active deck only. See `Command::DropActive` on the Rust side. */
export async function dropActive(): Promise<void> {
  isClockRunning = false;
  activeTrackId = null;
  positionTrackId = null;
  positionSec = 0;
  durationSec = 0;
  lastPositionAtMs = 0;
  await invoke("native_audio_drop_active");
}

/**
 * Drops the audio bodies the local media server is holding.
 *
 * Not strictly a Rust-engine call, but this is its only caller: the media server exists to feed
 * an `<audio>` element, and the Rust engine is the one path that has none. Lives here rather
 * than in a module of its own because one invoke does not need one.
 *
 * Resolves with how many bodies were dropped — zero when the app launched straight into the
 * Rust engine, because the server is lazy and was never started.
 */
export function releaseMediaServer(): Promise<number> {
  return invoke<number>("media_server_release");
}

export function getCurrentTime(): number {
  if (isClockRunning && activeTrackId !== null && lastPositionAtMs > 0) {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const elapsedSec = ((now - lastPositionAtMs) / 1000) * clockRate;
    const interpolated = positionSec + Math.max(0, Math.min(0.35, elapsedSec));
    return durationSec > 0 ? Math.min(durationSec, interpolated) : interpolated;
  }
  return positionSec;
}

export function getDuration(): number {
  return durationSec;
}

/** The track Rust last reported on, so a stale event for a skipped track can be ignored. */
export function getPositionTrackId(): string | null {
  return positionTrackId;
}

/** Records the deck swap on this side, since `transition` produces no load event. */
export function adoptTransitioned(trackId: string, duration: number, posSec = 0): void {
  activeTrackId = trackId;
  positionTrackId = trackId;
  positionSec = posSec;
  durationSec = duration;
  lastPositionAtMs = typeof performance !== "undefined" ? performance.now() : Date.now();
  isClockRunning = true;
}

export function getLatestNativeAdvanceCount(): number {
  return latestNativeAdvanceCount;
}

export function syncBackgroundQueue(payload: NativeQueueSyncPayload): Promise<void> {
  return invoke("native_audio_sync_queue", { payload });
}

export async function beginTransition(trackId?: string | null): Promise<number> {
  const count = await invoke<number>("native_audio_begin_transition", {
    trackId: trackId ?? null,
  });
  latestNativeAdvanceCount = count;
  return count;
}

export async function getBackgroundSyncState(): Promise<BackgroundPlaybackSyncState> {
  const state = await invoke<BackgroundPlaybackSyncState>("native_audio_get_sync_state");
  latestNativeAdvanceCount = state.nativeAdvanceCount;
  return state;
}

export function ackBackgroundSyncState(nativeAdvanceCount: number): Promise<void> {
  return invoke("native_audio_ack_sync_state", { nativeAdvanceCount });
}

export function provideBackgroundStreamSource(
  requestId: string,
  source: BackgroundQueueTrackInput["source"],
): Promise<void> {
  return invoke("native_provide_stream_source", {
    requestId,
    source: source ?? null,
  });
}

export function warn(context: string, error: unknown): void {
  logInternalWarn(context, {
    error: error instanceof Error ? error.message : String(error),
  });
}
