import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  hydrateLocalBooleanSetting,
  readLocalBooleanSetting,
  writeLocalBooleanSetting,
} from "../../internal/durableLocalSetting";
import { logInternalWarn } from "../../internal/logging";

const STORAGE_KEY = "audio-loudness-normalization-v1";
const CHANGE_EVENT = "audio-loudness-normalization-change";

let cached: boolean | null = null;

function push(enabled: boolean): void {
  void invoke("native_audio_set_normalization", { enabled }).catch((error: unknown) => {
    logInternalWarn("Loudness normalization push failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}

export function isLoudnessNormalizationEnabled(): boolean {
  if (cached === null) {
    cached = readLocalBooleanSetting(STORAGE_KEY, true);
  }
  return cached;
}

export function setLoudnessNormalizationEnabled(enabled: boolean): void {
  cached = enabled;
  writeLocalBooleanSetting(STORAGE_KEY, enabled, CHANGE_EVENT);
  push(enabled);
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

export async function hydrateLoudnessNormalization(): Promise<void> {
  await hydrateLocalBooleanSetting(STORAGE_KEY, true, CHANGE_EVENT);
  cached = null;
  push(isLoudnessNormalizationEnabled());
}

export function useLoudnessNormalization(): boolean {
  return useSyncExternalStore(subscribe, isLoudnessNormalizationEnabled, () => true);
}
