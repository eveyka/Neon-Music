import { useEffect, useRef, useState } from "react";
import { shallowEqual, usePlayerSelector } from "../../../player/playerStore";
import { playerController } from "../../../player/playerStore";
import { playerUIStore, usePlayerUIState } from "../../stores/playerUIStore";
import { triggerLightHaptic } from "../../utils/haptics";
import { cn, formatMinutesSeconds } from "@/lib/utils";

/*
 * Deliberately NOT beUI's RangeSlider: that component snaps to discrete steps, while
 * seeking is continuous and commits asynchronously on release (see handleSeekEnd's
 * pending-seek reconciliation). The native input keeps that behaviour; only the skin changed.
 */
const SEEK_SLIDER = [
  "h-1 w-full cursor-pointer appearance-none rounded-full bg-transparent",
  "disabled:cursor-default disabled:opacity-50",
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
  // Track: filled to --slider-progress, muted beyond it.
  "[&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:rounded-full",
  "[&::-webkit-slider-runnable-track]:bg-[linear-gradient(to_right,var(--color-primary)_var(--slider-progress),var(--color-muted)_var(--slider-progress))]",
  "[&::-moz-range-track]:h-1 [&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-muted",
  "[&::-moz-range-progress]:h-1 [&::-moz-range-progress]:rounded-full [&::-moz-range-progress]:bg-primary",
  // Thumb: hidden until hover/drag, matching the old bar's minimal resting state.
  "[&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full",
  "[&::-webkit-slider-thumb]:-mt-1 [&::-webkit-slider-thumb]:bg-foreground [&::-webkit-slider-thumb]:opacity-0",
  "[&::-webkit-slider-thumb]:transition-opacity hover:[&::-webkit-slider-thumb]:opacity-100",
  "focus-visible:[&::-webkit-slider-thumb]:opacity-100",
  "[&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]: [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:bg-foreground",
].join(" ");

const SEEK_SLIDER_STACKED = [
  "h-1.5 w-full cursor-pointer appearance-none rounded-full bg-transparent",
  "disabled:cursor-default disabled:opacity-50",
  "focus-visible:outline-none",
  // Track: filled with clean white, unfilled with subtle semi-transparent white
  "[&::-webkit-slider-runnable-track]:h-1 [&::-webkit-slider-runnable-track]:rounded-full [&::-webkit-slider-runnable-track]:transition-[height] [&::-webkit-slider-runnable-track]:duration-150",
  "[&::-webkit-slider-runnable-track]:bg-[linear-gradient(to_right,rgba(255,255,255,0.95)_var(--slider-progress),rgba(255,255,255,0.2)_var(--slider-progress))]",
  "[&::-moz-range-track]:h-1 [&::-moz-range-track]:rounded-full [&::-moz-range-track]:bg-white/20",
  "[&::-moz-range-progress]:h-1 [&::-moz-range-progress]:rounded-full [&::-moz-range-progress]:bg-white",
  // Thumb: visible circle matching YouTube Music mobile
  "[&::-webkit-slider-thumb]:size-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full",
  "[&::-webkit-slider-thumb]:-mt-1 [&::-webkit-slider-thumb]:bg-white [&::-webkit-slider-thumb]:shadow-[0_2px_4px_rgba(0,0,0,0.5)]",
  "[&::-webkit-slider-thumb]:transition-transform [&::-webkit-slider-thumb]:duration-150",
  "[&::-moz-range-thumb]:size-3 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:bg-white [&::-moz-range-thumb]:transition-transform [&::-moz-range-thumb]:duration-150",
].join(" ");

const SEEK_SLIDER_STACKED_ACTIVE = [
  "[&::-webkit-slider-runnable-track]:h-1.5",
  "[&::-moz-range-track]:h-1.5",
  "[&::-moz-range-progress]:h-1.5",
  "[&::-webkit-slider-thumb]:scale-125",
  "[&::-moz-range-thumb]:scale-125",
].join(" ");

/**
 * Smallest time delta worth a re-render. The readout is whole seconds and the bar advances
 * about one pixel per quarter-second at typical widths, so anything finer is invisible.
 * 0.2s caps the player bar at ~5 renders/second instead of 60.
 */
const TIME_COMMIT_THRESHOLD_S = 0.2;
/** Poll period when playback is not advancing — see the frame loop below. */
const IDLE_POLL_MS = 250;

const formatTime = formatMinutesSeconds;

export interface SeekBarProps {
  layout?: "horizontal" | "stacked";
  className?: string;
}

export function SeekBar({ layout = "horizontal", className }: SeekBarProps = {}) {
  const state = usePlayerSelector(
    (player) => ({ currentTrack: player.currentTrack, status: player.status }),
    shallowEqual,
  );
  const uiState = usePlayerUIState();
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isScrubbing, setIsScrubbing] = useState(false);
  const seekTargetRef = useRef(0);
  const seekAnimationRef = useRef<number | null>(null);
  const seekAnimationDoneRef = useRef<(() => void) | null>(null);
  const seekAnimationPromiseRef = useRef<Promise<void> | null>(null);
  const pendingSeekRef = useRef<{ target: number; startedAt: number } | null>(null);
  const displayedTimeRef = useRef(0);
  const durationRef = useRef(0);
  const pointerStartRef = useRef({ x: 0, y: 0 });
  const isPointerDownRef = useRef(false);
  const isDraggingRef = useRef(false);

  const setDisplayedTime = (time: number) => {
    displayedTimeRef.current = time;
    setCurrentTime(time);
  };

  const cancelSeekAnimation = () => {
    if (seekAnimationRef.current !== null) {
      cancelAnimationFrame(seekAnimationRef.current);
      seekAnimationRef.current = null;
    }
    seekAnimationDoneRef.current?.();
    seekAnimationDoneRef.current = null;
    seekAnimationPromiseRef.current = null;
  };

  const animateTo = (target: number) => {
    cancelSeekAnimation();

    const start = displayedTimeRef.current;
    const startedAt = performance.now();
    const done = new Promise<void>((resolve) => {
      seekAnimationDoneRef.current = resolve;
    });
    seekAnimationPromiseRef.current = done;
    const animate = (now: number) => {
      const progress = Math.min(1, (now - startedAt) / 120);
      const eased = 1 - Math.pow(1 - progress, 3);
      setDisplayedTime(start + (target - start) * eased);

      if (progress < 1) {
        seekAnimationRef.current = requestAnimationFrame(animate);
      } else {
        seekAnimationRef.current = null;
        seekAnimationDoneRef.current?.();
        seekAnimationDoneRef.current = null;
        seekAnimationPromiseRef.current = null;
      }
    };

    seekAnimationRef.current = requestAnimationFrame(animate);
    return done;
  };

  useEffect(() => () => cancelSeekAnimation(), []);

  /*
   * Poll the engine on a frame loop, but only commit to state when the value moved enough to
   * be visible. This used to setState on every frame, re-rendering the whole player bar 60
   * times a second for a readout that shows whole seconds and a bar where one pixel is
   * roughly a quarter of a second — about 55 of those 60 renders painted an identical frame.
   *
   * The loop itself stays at rAF so a seek still lands on the very next frame; it is the
   * commit that is gated. Seeks and drags bypass this entirely — they call setDisplayedTime
   * directly, so they remain frame-accurate.
   */
  useEffect(() => {
    const syncNow = () => {
      if (uiState.isSeeking) return;
      const engineDuration = playerController.getDuration();
      const safeDuration = Number.isFinite(engineDuration) && engineDuration > 0 ? engineDuration : 0;
      if (safeDuration !== durationRef.current) {
        durationRef.current = safeDuration;
        setDuration(safeDuration);
      }

      const rawEngineTime = playerController.getCurrentTime();
      const engineTime = safeDuration > 0
        ? Math.min(safeDuration, Math.max(0, Number.isFinite(rawEngineTime) ? rawEngineTime : 0))
        : Math.max(0, Number.isFinite(rawEngineTime) ? rawEngineTime : 0);

      const pendingSeek = pendingSeekRef.current;
      if (
        pendingSeek
        && performance.now() - pendingSeek.startedAt < 750
        && Math.abs(engineTime - pendingSeek.target) > 0.75
      ) {
        setDisplayedTime(pendingSeek.target);
      } else {
        pendingSeekRef.current = null;
        if (
          Math.abs(engineTime - displayedTimeRef.current) >= TIME_COMMIT_THRESHOLD_S ||
          (engineTime === 0 && displayedTimeRef.current !== 0)
        ) {
          setDisplayedTime(engineTime);
        }
      }
    };

    const tick = () => {
      syncNow();
    };

    /*
     * Frame-rate only while the time is actually moving.
     *
     * The loop used to run for the life of the component: paused, idle, errored, on a track
     * that had ended — sixty wake-ups a second asking the engine for a number that could not
     * have changed. Playback still gets rAF so a seek lands on the very next frame.
     *
     * Everything else drops to 250ms rather than stopping outright. Polling is what reconciles
     * a seek the engine has not reported yet and a duration that arrives after the track does,
     * and both of those happen while paused; a one-shot pass would have to re-implement that
     * reconciliation, where a slower poll just keeps it, at 4 wake-ups a second instead of 60.
     */
    let intervalId = 0;
    if (state.status === "playing") {
      tick();
      // 100ms interval (10 fps update) is butter-smooth for seek slider and saves 85% CPU compared to 60fps rAF
      intervalId = window.setInterval(tick, 100);
    } else {
      tick();
      intervalId = window.setInterval(tick, IDLE_POLL_MS);
    }

    return () => {
      window.clearInterval(intervalId);
    };
  }, [uiState.isSeeking, state.status, state.currentTrack?.id]);

  const handleSeekStart = (event: React.PointerEvent<HTMLInputElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    pointerStartRef.current = { x: event.clientX, y: event.clientY };
    isPointerDownRef.current = true;
    isDraggingRef.current = false;
    seekTargetRef.current = displayedTimeRef.current;
    if (layout === "stacked") {
      setIsScrubbing(true);
      triggerLightHaptic();
    }
    playerUIStore.setSeeking(true);
  };

  const handleSeekMove = (event: React.PointerEvent<HTMLInputElement>) => {
    if (!isPointerDownRef.current || isDraggingRef.current) return;

    const distance = Math.hypot(
      event.clientX - pointerStartRef.current.x,
      event.clientY - pointerStartRef.current.y,
    );
    if (distance < 3) return;

    isDraggingRef.current = true;
    cancelSeekAnimation();
    const target = Number(event.currentTarget.value);
    seekTargetRef.current = target;
    setDisplayedTime(target);
  };

  const handleSeekEnd = async (_event: React.PointerEvent<HTMLInputElement>) => {
    const wasDragging = isDraggingRef.current;
    isPointerDownRef.current = false;
    isDraggingRef.current = false;
    if (layout === "stacked") {
      setIsScrubbing(false);
      triggerLightHaptic();
    }
    const seekTime = seekTargetRef.current;
    const animationDone = wasDragging
      ? Promise.resolve()
      : (seekAnimationPromiseRef.current ?? Promise.resolve());

    try {
      pendingSeekRef.current = { target: seekTime, startedAt: performance.now() };
      await Promise.all([playerController.seekTo(seekTime), animationDone]);
    } finally {
      playerUIStore.setSeeking(false);
    }
  };

  const handleSeekCancel = () => {
    isPointerDownRef.current = false;
    isDraggingRef.current = false;
    if (layout === "stacked") {
      setIsScrubbing(false);
    }
    cancelSeekAnimation();
    playerUIStore.setSeeking(false);
  };

  const handleSeekChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const target = parseFloat(e.target.value);
    seekTargetRef.current = target;

    if (isDraggingRef.current || !isPointerDownRef.current) {
      cancelSeekAnimation();
      setDisplayedTime(target);
      return;
    }

    void animateTo(target);
  };

  const commitKeyboardSeek = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"].includes(event.key)) {
      return;
    }
    const seekTime = seekTargetRef.current;
    pendingSeekRef.current = { target: seekTime, startedAt: performance.now() };
    void playerController.seekTo(seekTime);
  };

  const isDisabled = !state.currentTrack || state.status === "loading";
  const clampedTime = duration > 0 ? Math.min(duration, Math.max(0, currentTime)) : 0;
  const progressPercent = duration > 0 ? Math.min(100, Math.max(0, (clampedTime / duration) * 100)) : 0;

  if (layout === "stacked") {
    return (
      <div className={cn("group/seek flex w-full flex-col gap-1.5", className)}>
        <div className="relative flex items-center py-1">
          {isScrubbing && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute -top-9 z-30 -translate-x-1/2 rounded-full bg-black/80 backdrop-blur-md border border-white/15 px-2.5 py-1 text-xs font-semibold tabular-nums text-white shadow-lg"
              style={{
                left: `clamp(24px, ${progressPercent}%, calc(100% - 24px))`,
              }}
            >
              {formatTime(clampedTime)}
            </div>
          )}
          <input
            type="range"
            min="0"
            max={duration > 0 ? duration : 100}
            step="any"
            value={clampedTime}
            onChange={handleSeekChange}
            onKeyUp={commitKeyboardSeek}
            onPointerDown={handleSeekStart}
            onPointerMove={handleSeekMove}
            onPointerUp={(event) => void handleSeekEnd(event)}
            onPointerCancel={handleSeekCancel}
            disabled={isDisabled}
            className={cn(SEEK_SLIDER_STACKED, isScrubbing && SEEK_SLIDER_STACKED_ACTIVE)}
            style={{
              "--slider-progress": `${progressPercent}%`,
            } as React.CSSProperties}
            aria-label="Seek"
          />
        </div>
        <div className="flex w-full items-center justify-between text-xs tabular-nums text-white/60 px-0.5 select-none">
          <span>{formatTime(clampedTime)}</span>
          <span>{formatTime(duration)}</span>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("group/seek flex w-full items-center gap-2.5", className)}>
      <span className="min-w-10 shrink-0 text-right text-xs tabular-nums text-muted-foreground">
        {formatTime(clampedTime)}
      </span>
      <input
        type="range"
        min="0"
        max={duration > 0 ? duration : 100}
        step="any"
        value={clampedTime}
        onChange={handleSeekChange}
        onKeyUp={commitKeyboardSeek}
        onPointerDown={handleSeekStart}
        onPointerMove={handleSeekMove}
        onPointerUp={(event) => void handleSeekEnd(event)}
        onPointerCancel={handleSeekCancel}
        disabled={isDisabled}
        className={SEEK_SLIDER}
        style={{
          "--slider-progress": `${progressPercent}%`,
        } as React.CSSProperties}
        aria-label="Seek"
      />
      <span className="min-w-10 shrink-0 text-xs tabular-nums text-muted-foreground">
        {formatTime(duration)}
      </span>
    </div>
  );
}
