import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  hydrateLocalJsonSetting,
  readLocalJsonSetting,
  writeLocalJsonSetting,
} from "../../internal/durableLocalSetting";
import { logInternalWarn } from "../../internal/logging";
import { playerController } from "../../player/playerStore";
import { usesRustAudioEngine } from "./audioEngine";

export type AudioEffectPresetId = "normal" | "slowed-reverb" | "lofi" | "nightcore" | "custom";

export interface AudioEffectsSettings {
  preset: AudioEffectPresetId;
  speed: number;
  reverbEnabled: boolean;
  reverbMix: number;
  roomSize: number;
  damping: number;
}

export const AUDIO_EFFECT_PRESETS: ReadonlyArray<{
  id: Exclude<AudioEffectPresetId, "custom">;
  label: string;
  settings: AudioEffectsSettings;
}> = [
  {
    id: "normal",
    label: "Normal",
    settings: {
      preset: "normal",
      speed: 1.0,
      reverbEnabled: false,
      reverbMix: 0,
      roomSize: 0.7,
      damping: 0.45,
    },
  },
  {
    id: "slowed-reverb",
    label: "Slowed + Reverb",
    settings: {
      preset: "slowed-reverb",
      speed: 0.85,
      reverbEnabled: true,
      reverbMix: 0.32,
      roomSize: 0.78,
      damping: 0.45,
    },
  },
  {
    id: "lofi",
    label: "Lofi",
    settings: {
      preset: "lofi",
      speed: 0.92,
      reverbEnabled: true,
      reverbMix: 0.18,
      roomSize: 0.62,
      damping: 0.6,
    },
  },
  {
    id: "nightcore",
    label: "Nightcore",
    settings: {
      preset: "nightcore",
      speed: 1.2,
      reverbEnabled: false,
      reverbMix: 0,
      roomSize: 0.7,
      damping: 0.45,
    },
  },
];

export const DEFAULT_AUDIO_EFFECTS: AudioEffectsSettings = AUDIO_EFFECT_PRESETS[0].settings;

const STORAGE_KEY = "audio-effects-v1";
const CHANGE_EVENT = "audio-effects-change";

let cached: AudioEffectsSettings | null = null;

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function normalize(value: AudioEffectsSettings): AudioEffectsSettings {
  return {
    preset: value.preset,
    speed: Math.round(clamp(value.speed, 0.5, 2.0, 1.0) * 100) / 100,
    reverbEnabled: Boolean(value.reverbEnabled),
    reverbMix: clamp(value.reverbMix, 0, 0.65, 0),
    roomSize: clamp(value.roomSize, 0.2, 0.92, 0.7),
    damping: clamp(value.damping, 0.1, 0.9, 0.45),
  };
}

function isAudioEffectsSettings(value: unknown): value is AudioEffectsSettings {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as AudioEffectsSettings;
  return (
    typeof candidate.speed === "number" &&
    typeof candidate.reverbEnabled === "boolean" &&
    typeof candidate.reverbMix === "number" &&
    typeof candidate.roomSize === "number"
  );
}

function pushToEngine(settings: AudioEffectsSettings): void {
  playerController.setPlaybackRate(settings.speed);
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (!inTauri || !usesRustAudioEngine()) return;
  void invoke("native_audio_set_reverb", {
    enabled: settings.reverbEnabled && settings.reverbMix > 0.001,
    mix: settings.reverbMix,
    roomSize: settings.roomSize,
    damping: settings.damping,
  }).catch((error: unknown) => {
    logInternalWarn("Reverb push failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

function readSettings(): AudioEffectsSettings {
  if (cached === null) {
    const raw = readLocalJsonSetting<AudioEffectsSettings>(STORAGE_KEY, isAudioEffectsSettings);
    cached = raw ? normalize({ ...DEFAULT_AUDIO_EFFECTS, ...raw }) : DEFAULT_AUDIO_EFFECTS;
  }
  return cached;
}

export function getAudioEffects(): AudioEffectsSettings {
  return readSettings();
}

export function setAudioEffects(next: Partial<AudioEffectsSettings>): void {
  const current = readSettings();
  const merged = normalize({
    ...current,
    ...next,
    preset: next.preset ?? "custom",
  });
  cached = merged;
  writeLocalJsonSetting(STORAGE_KEY, merged);
  pushToEngine(merged);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function applyAudioEffectPreset(presetId: Exclude<AudioEffectPresetId, "custom">): void {
  const match = AUDIO_EFFECT_PRESETS.find((entry) => entry.id === presetId);
  if (!match) return;
  const normalized = normalize(match.settings);
  cached = normalized;
  writeLocalJsonSetting(STORAGE_KEY, normalized);
  pushToEngine(normalized);
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function resetAudioEffects(): void {
  applyAudioEffectPreset("normal");
}

function subscribe(callback: () => void) {
  window.addEventListener(CHANGE_EVENT, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(CHANGE_EVENT, callback);
    window.removeEventListener("storage", callback);
  };
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", () => {
    cached = null;
  });
}

export async function hydrateAudioEffects(): Promise<void> {
  await hydrateLocalJsonSetting<AudioEffectsSettings>(STORAGE_KEY, isAudioEffectsSettings);
  cached = null;
  pushToEngine(readSettings());
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useAudioEffects(): AudioEffectsSettings {
  return useSyncExternalStore(subscribe, readSettings, () => DEFAULT_AUDIO_EFFECTS);
}
