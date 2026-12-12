import { useEffect, useRef, memo } from "react";
import { motion } from "motion/react";
import { cn } from "@/lib/utils";
import {
  HeartActiveIcon,
  HeartIcon,
  PauseActiveIcon,
  PlayActiveIcon,
  SkipNextIcon,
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

  const touchStartRef = useRef<{ x: number; y: number; time: number } | null>(null);
  const lastPlayPauseTimeRef = useRef(0);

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
            "relative w-full rounded-2xl overflow-hidden bg-[#18181b]/95 border border-white/10 px-3 py-2.5 shadow-[0_8px_32px_rgba(0,0,0,0.6)] flex items-center justify-between gap-3",
            className,
          )}
        >
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="size-11 rounded-lg bg-white/10 shrink-0 flex items-center justify-center">
              <SpinnerSteps size={20} className="text-primary" />
            </div>
            <div className="flex flex-col min-w-0 flex-1">
              <span className="truncate text-xs font-semibold text-white">Loading song...</span>
              <span className="truncate text-[10px] text-white/50">Preparing stream</span>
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

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartRef.current = {
      x: e.touches[0].clientX,
      y: e.touches[0].clientY,
      time: Date.now(),
    };
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (!touchStartRef.current) return;
    const deltaX = e.changedTouches[0].clientX - touchStartRef.current.x;
    const deltaY = e.changedTouches[0].clientY - touchStartRef.current.y;
    const duration = Date.now() - touchStartRef.current.time;
    touchStartRef.current = null;

    // Swipe up opens Now Playing immediately
    if (deltaY < -25 && Math.abs(deltaY) > Math.abs(deltaX)) {
      onOpenNowPlaying();
      return;
    }

    // Horizontal swipe for skip tracks
    if (Math.abs(deltaX) > 50 && Math.abs(deltaX) > Math.abs(deltaY) && duration < 500) {
      triggerLightHaptic();
      if (deltaX < 0) {
        void playerController.skipToNext();
      } else {
        void playerController.skipToPrevious();
      }
    }
  };

  return (
    <motion.div
      initial={{ y: 20, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
      onClick={onOpenNowPlaying}
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
      className={cn(
        "relative flex w-full flex-col overflow-hidden rounded-2xl transform-gpu [contain:layout_style_paint]",
        "bg-[#16161b]/95 border border-white/[0.14]",
        "shadow-[0_12px_32px_rgba(0,0,0,0.75),inset_0_1px_0_0_rgba(255,255,255,0.16)]",
        "cursor-pointer select-none active:scale-[0.985] transition-transform duration-100 ease-out",
        className,
      )}
    >
      {/* Lightweight ambient tint (no expensive live blur filter over page scroll) */}
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-white/[0.06] via-transparent to-primary/[0.08] pointer-events-none" />
      {/* Specular Top Shine */}
      <div className="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/25 to-transparent pointer-events-none" />

      {/* Top Progress Line */}
      <MiniPlayerProgress trackId={currentTrack.id} isPlaying={isPlaying} />

      {/* Structured Content Row */}
      <div className="flex items-center gap-3 px-2.5 py-1.5">
        {/* Track Artwork / Live Mini Video Thumbnail */}
        <div
          className={cn(
            "relative h-11 shrink-0 overflow-hidden rounded-xl shadow-md border border-white/15 bg-black transition-[width] duration-200",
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
            <span className="truncate text-sm font-semibold tracking-tight text-white leading-tight">
              {currentTrack.title || "Unknown Track"}
            </span>
            <span className="truncate text-xs font-normal text-white/60 leading-normal mt-0.5">
              {currentTrack.artist || "Unknown Artist"}
            </span>
          </div>

          {/* Action Icons */}
          <div className="flex items-center gap-1 shrink-0">
            {/* Cast / Like button */}
            <button
              type="button"
              onClick={handleToggleLike}
              onTouchStart={(e) => e.stopPropagation()}
              onTouchEnd={(e) => e.stopPropagation()}
              className="flex size-9 items-center justify-center text-white/70 hover:text-white active:scale-[0.98] active:opacity-80 transition-[transform,opacity,color]"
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
              onTouchEnd={(e) => e.stopPropagation()}
              className="flex size-10 items-center justify-center text-white hover:text-white/80 active:scale-90 active:opacity-80 transition-[transform,opacity]"
              aria-label={isPlaying ? "Pause" : "Play"}
            >
              {isLoading ? (
                <SpinnerSteps size={20} className="text-white" />
              ) : isPlaying ? (
                <PauseActiveIcon size={24} className="fill-white text-white" />
              ) : (
                <PlayActiveIcon size={24} className="fill-white text-white translate-x-0.5" />
              )}
            </button>

            {/* Next Track Button */}
            <button
              type="button"
              onClick={handleNext}
              onTouchStart={(e) => e.stopPropagation()}
              onTouchEnd={(e) => e.stopPropagation()}
              className="flex size-9 items-center justify-center text-white/80 hover:text-white active:scale-90 active:opacity-80 transition-[transform,opacity]"
              aria-label="Next track"
            >
              <SkipNextIcon size={22} className="fill-white text-white" />
            </button>
          </div>
        </div>
      </motion.div>
  );
}

export const MobilePlayerBar = memo(MobilePlayerBarInner);
