import { isMobileDevice } from "../platform";

/** Triggers a subtle 8ms haptic tap on supported mobile devices without throwing on desktop. */
export function triggerLightHaptic(): void {
  if (!isMobileDevice) return;
  try {
    navigator.vibrate?.(8);
  } catch {
    // Ignore unsupported or permission-blocked vibration calls.
  }
}
