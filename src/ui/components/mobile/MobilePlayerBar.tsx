import { useEffect, useRef, memo } from "react";
import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import {
  HeartActiveIcon,
  HeartIcon,
  PauseActiveIcon,
  PlayActiveIcon,
  SkipNextIcon,
  SkipPreviousIcon,
} from "@/ui/icons";
import { SpinnerSteps } from "@/components/motion/loader";
import {
  playerController,
  shallowEqual,
  usePlayerSelector,
  useTrackLiked,
} from "../../../player/playerStore";
import { TrackArtwork } from "../TrackArtwork";
import { useTrackContextMenu } from "../TrackContextMenu";
import { useVideoSession, videoSessionManager } from "../../../player/videoSessionManager";
import { triggerLightHaptic } from "../../utils/haptics";

interface MobilePlayerBarProps {
  onOpenNowPlaying: () => void;
  className?: string;
}

// Lightweight isolated progress bar using GPU transform scaleX to prevent layout reflows
const MiniPlayerProgress = memo(function MiniPlayerProgress({
  trackId,
  isPlaying,
}: {
  trackId?: string;
  isPlaying: boolean;
}) {
  const progressRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!trackId) {
      if (progressRef.current) progressRef.current.style.transform = "scaleX(0)";
      return;
    }

    const update = () => {
      const dur = playerController.getDuration();
      const curr = playerController.getCurrentTime();
      if (!progressRef.current) return;
      if (dur > 0) {
        const pct = Math.min(1, Math.max(0, curr / dur));
        progressRef.current.style.transform = `scaleX(${pct})`;
      } else {
        progressRef.current.style.transform = "scaleX(0)";
      }
    };

    let interval: ReturnType<typeof setInterval> | null = null;
    const syncTimer = () => {
      if (interval !== null) {
        clearInterval(interval);
        interval = null;
      }
      if (typeof document !== "undefined" && document.hidden) return;
      update();
      interval = setInterval(update, isPlaying ? 500 : 1000);
    };

    syncTimer();
    document.addEventListener("visibilitychange", syncTimer);
    return () => {
      document.removeEventListener("visibilitychange", syncTimer);
      if (interval !== null) clearInterval(interval);
    };
  }, [trackId, isPlaying]);

  return (
    <div className="h-[2.5px] w-full bg-white/10 overflow-hidden rounded-t-2xl">
      <div
        ref={progressRef}
        className="h-full w-full origin-left bg-gradient-to-r from-red-500 to-rose-400 transition-transform duration-150 ease-linear transform-gpu will-change-transform"
        style={{ transform: "scaleX(0)" }}
      />
    </div>
  );
});

export function MobilePlayerBarInner({ onOpenNowPlaying, className }: MobilePlayerBarProps) {
  const state = usePlayerSelector(
    (player) => ({
      currentTrack: player.currentTrack,
      status: player.status,
    }),
    shallowEqual,
  );
  const { toggleTrackLike } = useTrackContextMenu();

  const touchStateRef = useRef<{
    x: number;
    y: number;
    time: number;
    axis: "none" | "horizontal" | "vertical";
    dx: number;
    hapticFired: boolean;
  } | null>(null);
  const contentRowRef = useRef<HTMLDivElement | null>(null);
  const leftHintRef = useRef<HTMLDivElement | null>(null);
  const rightHintRef = useRef<HTMLDivElement | null>(null);
  const resetTimerRef = useRef<number | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const lastPlayPauseTimeRef = useRef(0);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) window.clearTimeout(resetTimerRef.current);
      if (suppressClickTimerRef.current !== null) window.clearTimeout(suppressClickTimerRef.current);
    };
  }, []);

  const currentTrack = state.currentTrack;
  const isPlaying = state.status === "playing";
  const isLoading = state.status === "loading";

  // Instant reactive hook with 0ms delay across track switches
  const isLiked = useTrackLiked(currentTrack?.id);
  const videoSession = useVideoSession();
  const miniVideoHostRef = useRef<HTMLDivElement | null>(null);
  const showMiniVideo = Boolean(
    currentTrack &&
      videoSession.isVideoMode &&
      videoSession.videoStream?.trackId === currentTrack.id &&
      !videoSession.videoError,
  );

  useEffect(() => {
    if (!showMiniVideo || !miniVideoHostRef.current) {
      videoSessionManager.setMiniHost(null);
      return;
    }
    videoSessionManager.setMiniHost(
      miniVideoHostRef.current,
      "size-full object-cover bg-black pointer-events-none",
    );
    return () => {
      videoSessionManager.setMiniHost(null);
    };
  }, [showMiniVideo, videoSession.videoStream?.url]);

  if (!currentTrack) {
    if (isLoading) {
      return (
        <motion.div
          initial={{ y: 20, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 20, opacity: 0 }}
          className={cn(
            "relative w-full rounded-2xl overflow-hidden bg-popover/95 text-popover-foreground border border-[var(--window-edge)] px-3 py-2.5 shadow-[0_8px_28px_rgba(0,0,0,0.28)] flex items-center justify-between gap-3",
            className,
          )}
        >
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="size-11 rounded-lg bg-muted shrink-0 flex items-center justify-center">
              <SpinnerSteps size={20} className="text-primary" />
            </div>
            <div className="flex flex-col min-w-0 flex-1">
              <span className="truncate text-xs font-semibold text-popover-foreground">Loading song...</span>
              <span className="truncate text-[10px] text-muted-foreground">Preparing stream</span>
            </div>
          </div>
          <div className="flex items-end gap-0.5 h-3.5 pr-2 shrink-0">
            <span className="w-0.5 bg-primary rounded-full animate-bounce h-2 [animation-delay:0ms]" />
            <span className="w-0.5 bg-primary rounded-full animate-bounce h-3.5 [animation-delay:150ms]" />
            <span className="w-0.5 bg-primary rounded-full animate-bounce h-2.5 [animation-delay:300ms]" />
          </div>
        </motion.div>
      );
    }
    return null;
  }

  const handlePlayPause = (e: React.MouseEvent) => {
    e.stopPropagation();
    const now = Date.now();
    if (now - lastPlayPauseTimeRef.current < 400) return;
    lastPlayPauseTimeRef.current = now;
    triggerLightHaptic();
    playerController.togglePlayPause();
  };

  const handleNext = (e: React.MouseEvent) => {
    e.stopPropagation();
    triggerLightHaptic();
    void playerController.skipToNext();
  };

  const handleToggleLike = (e: React.MouseEvent) => {
    e.stopPropagation();
    triggerLightHaptic();
    toggleTrackLike(currentTrack);
  };

  const clearSwipeTimers = () => {
    if (resetTimerRef.current !== null) {
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
  };

  const resetSwipeVisuals = (animate: boolean) => {
    const row = contentRowRef.current;
    if (row) {
      row.style.transition = animate
        ? "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)"
        : "none";
      row.style.transform = "translate3d(0, 0, 0)";
      if (!animate) {
        row.style.willChange = "transform";
      } else {
        resetTimerRef.current = window.setTimeout(() => {
          if (contentRowRef.current) {
            contentRowRef.current.style.willChange = "auto";
          }
          resetTimerRef.current = null;
        }, 210);
      }
    }
    if (leftHintRef.current) {
      leftHintRef.current.style.transition = animate ? "opacity 160ms ease-out, transform 160ms ease-out" : "none";
      leftHintRef.current.style.opacity = "0";
      leftHintRef.current.style.transform = "scale(0.92)";
    }
    if (rightHintRef.current) {
      rightHintRef.current.style.transition = animate ? "opacity 160ms ease-out, transform 160ms ease-out" : "none";
      rightHintRef.current.style.opacity = "0";
      rightHintRef.current.style.transform = "scale(0.92)";
    }
  };

  const armSuppressClick = () => {
    suppressClickRef.current = true;
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
    }
    suppressClickTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressClickTimerRef.current = null;
    }, 350);
  };

  const handleBarClick = () => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    onOpenNowPlaying();
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 0) return;
    clearSwipeTimers();
    touchStateRef.current = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
      time: Date.now(),
      axis: "none",
      dx: 0,
      hapticFired: false,
    };
    if (contentRowRef.current) {
      contentRowRef.current.style.transition = "none";
      contentRowRef.current.style.willChange = "transform";
    }
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    const touchState = touchStateRef.current;
    if (!touchState || e.touches.length === 0) return;

    const deltaX = e.touches[0].clientX - touchState.x;
    const deltaY = e.touches[0].clientY - touchState.y;

    if (touchState.axis === "none") {
      if (Math.abs(deltaX) > 10 && Math.abs(deltaX) > Math.abs(deltaY)) {
        touchState.axis = "horizontal";
      } else if (Math.abs(deltaY) > 10 && Math.abs(deltaY) >= Math.abs(deltaX)) {
        touchState.axis = "vertical";
        return;
      } else {
        return;
      }
    }

    if (touchState.axis !== "horizontal") return;

    // Damp past commit threshold (52px) and clamp strictly to ±72px
    const sign = deltaX < 0 ? -1 : 1;
    const abs = Math.abs(deltaX);
    const dampedAbs = abs <= 52 ? abs : Math.min(72, 52 + (abs - 52) * 0.35);
    const dx = sign * dampedAbs;
    touchState.dx = dx;

    if (dampedAbs >= 48 && !touchState.hapticFired) {
      touchState.hapticFired = true;
      triggerLightHaptic();
    }

    if (contentRowRef.current) {
      contentRowRef.current.style.transform = `translate3d(${dx}px, 0, 0)`;
    }

    const hintOpacity = Math.min(1, Math.max(0, (dampedAbs - 16) / 32));
    const hintScale = dampedAbs >= 48 ? 1.05 : 0.92 + hintOpacity * 0.08;
    if (dx > 0) {
      if (leftHintRef.current) {
        leftHintRef.current.style.transition = "none";
        leftHintRef.current.style.opacity = String(hintOpacity);
        leftHintRef.current.style.transform = `scale(${hintScale})`;
      }
      if (rightHintRef.current) {
        rightHintRef.current.style.transition = "none";
        rightHintRef.current.style.opacity = "0";
      }
    } else if (dx < 0) {
      if (rightHintRef.current) {
        rightHintRef.current.style.transition = "none";
        rightHintRef.current.style.opacity = String(hintOpacity);
        rightHintRef.current.style.transform = `scale(${hintScale})`;
      }
      if (leftHintRef.current) {
        leftHintRef.current.style.transition = "none";
        leftHintRef.current.style.opacity = "0";
      }
    }
  };

  const handleTouchCancel = () => {
    if (!touchStateRef.current) return;
    touchStateRef.current = null;
    resetSwipeVisuals(true);
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    const touchState = touchStateRef.current;
    if (!touchState) return;
    const endTouch = e.changedTouches[0];
    const deltaX = endTouch ? endTouch.clientX - touchState.x : touchState.dx;
    const deltaY = endTouch ? endTouch.clientY - touchState.y : 0;
    const { axis, dx, hapticFired } = touchState;
    touchStateRef.current = null;

    // Swipe up opens Now Playing immediately
    if (axis !== "horizontal" && deltaY < -25 && Math.abs(deltaY) > Math.abs(deltaX)) {
      resetSwipeVisuals(false);
      onOpenNowPlaying();
      return;
    }

    if (axis === "horizontal") {
      armSuppressClick();
      if (Math.abs(dx) >= 52) {
        if (!hapticFired) triggerLightHaptic();
        const isNext = dx < 0;
        const slideOutX = isNext ? -72 : 72;
        if (contentRowRef.current) {
          contentRowRef.current.style.transition = "transform 120ms cubic-bezier(0.22, 1, 0.36, 1)";
          contentRowRef.current.style.transform = `translate3d(${slideOutX}px, 0, 0)`;
        }
        clearSwipeTimers();
        resetTimerRef.current = window.setTimeout(() => {
          if (isNext) {
            void playerController.skipToNext();
          } else {
            void playerController.skipToPrevious();
          }
          resetSwipeVisuals(true);
        }, 120);
        return;
      }
      resetSwipeVisuals(true);
      return;
    }

    resetSwipeVisuals(true);
  };

  return (
    <motion.div
      initial={{ y: 20, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
      onClick={handleBarClick}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchCancel}
      className={cn(
        "relative flex w-full flex-col overflow-hidden rounded-2xl transform-gpu [contain:layout_style_paint]",
        "bg-popover/95 text-popover-foreground border border-[var(--window-edge)]",
        "shadow-[0_12px_32px_rgba(0,0,0,0.38),0_4px_12px_rgba(0,0,0,0.18),inset_0_1px_0_0_var(--window-edge-highlight)]",
        "cursor-pointer select-none active:scale-[0.985] transition-transform duration-75 ease-out",
        className,
      )}
    >
      {/* Lightweight ambient tint (no expensive live blur filter over page scroll) */}
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-primary/[0.04] via-transparent to-primary/[0.08] pointer-events-none" />
      {/* Specular Top Shine */}
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[var(--window-edge-highlight)] to-transparent pointer-events-none" />

      {/* Top Progress Line */}
      <MiniPlayerProgress trackId={currentTrack.id} isPlaying={isPlaying} />

      {/* Swipe Direction Edge Hints + Translating Track Content Row */}
      <div className="relative overflow-hidden">
        {/* Left hint (Prev on right drag) */}
        <div
          ref={leftHintRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-3 z-0 flex items-center gap-1 text-[11px] font-semibold text-popover-foreground/85 opacity-0 origin-left will-change-[opacity,transform]"
        >
          <SkipPreviousIcon size={16} className="fill-current text-current" />
          <span>Prev</span>
        </div>

        {/* Right hint (Next on left drag) */}
        <div
          ref={rightHintRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-3 z-0 flex items-center gap-1 text-[11px] font-semibold text-popover-foreground/85 opacity-0 origin-right will-change-[opacity,transform]"
        >
          <span>Next</span>
          <SkipNextIcon size={16} className="fill-current text-current" />
        </div>

        {/* Structured Content Row */}
        <div
          ref={contentRowRef}
          className="relative z-10 flex items-center gap-2.5 px-2.5 py-1.5 transform-gpu"
        >
        {/* Track Artwork / Live Mini Video Thumbnail */}
        <div
          className={cn(
            "relative h-11 shrink-0 overflow-hidden rounded-xl shadow-md border border-border/60 bg-muted transition-[width] duration-200",
            showMiniVideo ? "w-[72px]" : "w-11",
          )}
        >
          <TrackArtwork
            artworkUrl={currentTrack.artworkUrl}
            size={48}
            loading="eager"
            className="size-full object-cover"
          />
          {showMiniVideo && (
            <div
              ref={miniVideoHostRef}
              className={cn(
                "absolute inset-0 size-full transition-opacity duration-200",
                videoSession.videoFrameReady ? "opacity-100" : "opacity-0",
              )}
            />
          )}
          {isLoading && (
            <div className="absolute inset-0 bg-black/55 flex items-center justify-center">
              <SpinnerSteps size={18} className="text-primary" />
            </div>
          )}
        </div>

          {/* Title & Artist - Cleanly Structured */}
          <div className="flex min-w-0 flex-1 flex-col justify-center overflow-hidden">
            <span className="truncate text-sm font-semibold tracking-tight text-popover-foreground leading-tight">
              {currentTrack.title || "Unknown Track"}
            </span>
            <span className="truncate text-xs font-normal text-muted-foreground leading-normal mt-0.5">
              {currentTrack.artist || "Unknown Artist"}
            </span>
          </div>

          {/* Action Icons */}
          <div className="flex items-center gap-1.5 shrink-0">
            {/* Like button */}
            <button
              type="button"
              onClick={handleToggleLike}
              onTouchStart={(e) => e.stopPropagation()}
              onTouchMove={(e) => e.stopPropagation()}
              onTouchEnd={(e) => e.stopPropagation()}
              className="flex size-10 items-center justify-center rounded-full text-muted-foreground hover:text-popover-foreground active:scale-[0.94] active:opacity-80 transition-[transform,opacity,color] touch-manipulation"
              aria-label={isLiked ? "Unlike track" : "Like track"}
            >
              {isLiked ? (
                <HeartActiveIcon size={20} className="text-red-500 scale-105" />
              ) : (
                <HeartIcon size={20} />
              )}
            </button>

            {/* Play / Pause Button */}
            <button
              type="button"
              onClick={handlePlayPause}
              onTouchStart={(e) => e.stopPropagation()}
              onTouchMove={(e) => e.stopPropagation()}
              onTouchEnd={(e) => e.stopPropagation()}
              className="flex size-10 items-center justify-center rounded-full text-popover-foreground hover:opacity-80 active:scale-90 active:opacity-80 transition-[transform,opacity] touch-manipulation"
              aria-label={isPlaying ? "Pause" : "Play"}
            >
              {isLoading ? (
                <SpinnerSteps size={20} className="text-popover-foreground" />
              ) : isPlaying ? (
                <PauseActiveIcon size={24} className="fill-current text-current" />
              ) : (
                <PlayActiveIcon size={24} className="fill-current text-current translate-x-0.5" />
              )}
            </button>

            {/* Next Track Button */}
            <button
              type="button"
              onClick={handleNext}
              onTouchStart={(e) => e.stopPropagation()}
              onTouchMove={(e) => e.stopPropagation()}
              onTouchEnd={(e) => e.stopPropagation()}
              className="flex size-10 items-center justify-center rounded-full text-popover-foreground/85 hover:text-popover-foreground active:scale-90 active:opacity-80 transition-[transform,opacity] touch-manipulation"
              aria-label="Next track"
            >
              <SkipNextIcon size={22} className="fill-current text-current" />
            </button>
          </div>
        </div>
      </div>
      </motion.div>
  );
}

export const MobilePlayerBar = memo(MobilePlayerBarInner);
