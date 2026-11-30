import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import { DndDiceIcon, PlayActiveIcon } from "@/ui/icons";
import type { Track } from "../../datasource/types";
import { getPlayerState } from "../../player/playerStore";
import { TrackArtwork } from "./TrackArtwork";

type SurprisePhase = "idle" | "shuffling" | "locked";

interface SurpriseMeCardProps {
  tracks: readonly Track[];
  onPlayTrack: (track: Track, queue: readonly Track[]) => Promise<boolean> | void;
  onWarmTrack?: (track: Track) => void;
  className?: string;
}

const REEL_SLOTS = 5;
const REEL_ROW_HEIGHT = 56;
const ROLL_DURATION_MS = 620;
const LOCK_MIN_REVEAL_MS = 320;
const ROLL_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

function buildReelSequence(
  tracks: readonly Track[],
  excludeTrackId?: string,
): { winner: Track; reel: Track[] } {
  const eligible =
    tracks.length > 1 && excludeTrackId
      ? tracks.filter((t) => t.id !== excludeTrackId)
      : tracks;
  const winnerPool = eligible.length > 0 ? eligible : tracks;
  const winner = winnerPool[Math.floor(Math.random() * winnerPool.length)];

  // Pick filler slots without duplicating adjacent items or ending early on winner
  const fillers = tracks.filter((t) => t.id !== winner.id);
  const reel: Track[] = [];
  for (let i = 0; i < REEL_SLOTS - 1; i++) {
    if (fillers.length > 0) {
      reel.push(fillers[(Math.floor(Math.random() * fillers.length) + i) % fillers.length]);
    } else {
      reel.push(winner);
    }
  }
  reel.push(winner);
  return { winner, reel };
}

export const SurpriseMeCard = memo(function SurpriseMeCard({
  tracks,
  onPlayTrack,
  onWarmTrack,
  className,
}: SurpriseMeCardProps) {
  const prefersReducedMotion = useReducedMotion();
  const [phase, setPhase] = useState<SurprisePhase>("idle");
  const [spinDeg, setSpinDeg] = useState(0);
  const [reelTracks, setReelTracks] = useState<Track[]>([]);
  const [winnerTrack, setWinnerTrack] = useState<Track | null>(null);
  const timersRef = useRef<number[]>([]);
  const isMountedRef = useRef(true);
  const rollInFlightRef = useRef(false);

  const clearAllTimers = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      clearAllTimers();
    };
  }, [clearAllTimers]);

  // Static 2x2 collage so the backdrop never unmounts/remounts artworks mid-animation.
  const collageTracks = useMemo(() => {
    if (tracks.length === 0) return [];
    const seen = new Set<string>();
    const unique: Track[] = [];
    for (const t of tracks) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        unique.push(t);
        if (unique.length === 4) break;
      }
    }
    return Array.from({ length: 4 }, (_, idx) => unique[idx % unique.length]);
  }, [tracks]);

  const previewThumbs = useMemo(() => tracks.slice(0, 3), [tracks]);

  const finishRoll = useCallback((winner: Track) => {
    const playPromise = Promise.resolve(onPlayTrack(winner, tracks));
    const minHoldPromise = new Promise<void>((resolve) => {
      const id = window.setTimeout(resolve, LOCK_MIN_REVEAL_MS);
      timersRef.current.push(id);
    });
    // Wait until both the brief reveal and play startup settle (bounded cleanly)
    const maxHoldPromise = new Promise<void>((resolve) => {
      const id = window.setTimeout(resolve, 950);
      timersRef.current.push(id);
    });

    void Promise.all([minHoldPromise, Promise.race([playPromise, maxHoldPromise])]).then(() => {
      if (!isMountedRef.current) return;
      rollInFlightRef.current = false;
      setPhase("idle");
      setWinnerTrack(null);
      setReelTracks([]);
    });
  }, [onPlayTrack, tracks]);

  const handleRoll = useCallback(() => {
    if (tracks.length === 0 || rollInFlightRef.current) return;
    rollInFlightRef.current = true;
    clearAllTimers();

    const activeId = getPlayerState().currentTrack?.id;
    const { winner, reel } = buildReelSequence(tracks, activeId);

    // Pre-warm audio stream & metadata immediately on tap while visuals animate
    onWarmTrack?.(winner);
    setWinnerTrack(winner);
    setReelTracks(reel);

    if (prefersReducedMotion || tracks.length === 1) {
      setPhase("locked");
      finishRoll(winner);
      return;
    }

    setSpinDeg((deg) => deg + 540);
    setPhase("shuffling");

    const lockTimer = window.setTimeout(() => {
      if (!isMountedRef.current) return;
      setPhase("locked");
      finishRoll(winner);
    }, ROLL_DURATION_MS);
    timersRef.current.push(lockTimer);
  }, [tracks, clearAllTimers, onWarmTrack, prefersReducedMotion, finishRoll]);

  if (tracks.length === 0) return null;

  const isBusy = phase !== "idle";

  return (
    <button
      type="button"
      onClick={handleRoll}
      disabled={isBusy}
      aria-label={`Surprise me — ${tracks.length} songs ready to shuffle`}
      className={cn(
        "group/surprise relative w-[84vw] max-w-[340px] aspect-[4/5] min-h-[340px] shrink-0 snap-center",
        "rounded-3xl overflow-hidden bg-neutral-900 border border-white/10 shadow-2xl",
        "select-none cursor-pointer text-left transition-[transform,border-color] duration-300 ease-out will-change-transform",
        "hover:border-white/25 active:scale-[0.98] disabled:cursor-default",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className,
      )}
    >
      {/* Static 2x2 Multi-song cover collage backdrop (transforms only, zero remounts) */}
      <div
        className={cn(
          "absolute inset-0 grid grid-cols-2 grid-rows-2 gap-0.5 bg-black transition-[transform,opacity] duration-500 ease-out will-change-transform",
          phase === "idle" && "scale-100 opacity-95 group-hover/surprise:scale-[1.04]",
          phase === "shuffling" && "scale-[1.08] opacity-70",
          phase === "locked" && "scale-[1.05] opacity-85",
        )}
      >
        {collageTracks.map((track, idx) => (
          <div key={`${idx}-${track.id}`} className="relative size-full overflow-hidden">
            <TrackArtwork
              artworkUrl={track.artworkUrl}
              size={220}
              variant="album"
              className="size-full object-cover"
            />
          </div>
        ))}
      </div>

      {/* Focused winner artwork crossfade when locked (pure opacity + scale, no heavy blur rasterization) */}
      <AnimatePresence>
        {phase === "locked" && winnerTrack && (
          <motion.div
            key={`winner-bg-${winnerTrack.id}`}
            initial={{ opacity: 0, scale: 1.06 }}
            animate={{ opacity: 0.45, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.24, ease: "easeOut" }}
            className="pointer-events-none absolute inset-0 will-change-[transform,opacity]"
          >
            <TrackArtwork
              artworkUrl={winnerTrack.artworkUrl}
              size={360}
              variant="album"
              className="size-full object-cover"
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Depth scrims & ambient radial glow */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black via-black/60 to-black/35" />
      <div
        className={cn(
          "pointer-events-none absolute inset-0 transition-opacity duration-300",
          "bg-[radial-gradient(circle_at_50%_46%,rgba(255,255,255,0.18)_0%,transparent_58%)]",
          phase === "idle" ? "opacity-45 group-hover/surprise:opacity-90" : "opacity-100",
        )}
      />

      {/* Specular top edge */}
      <span
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/30 to-transparent"
        aria-hidden="true"
      />

      {/* Foreground Content */}
      <div className="relative size-full p-5 sm:p-6 flex flex-col justify-between">
        {/* Top Header */}
        <div className="flex flex-col gap-1 drop-shadow-md">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xl sm:text-2xl font-black tracking-tight text-white leading-tight">
              Surprise me
            </h3>
            {phase === "shuffling" && (
              <span className="inline-flex items-center gap-1.5 rounded-full bg-white/15 border border-white/25 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white">
                <span className="size-1.5 rounded-full bg-primary animate-pulse" />
                Rolling
              </span>
            )}
            {phase === "locked" && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary-foreground shadow-sm">
                Playing
              </span>
            )}
          </div>
          <p className="text-xs sm:text-sm text-white/80 font-medium mt-0.5">
            {phase === "shuffling"
              ? "Picking your next track…"
              : phase === "locked"
                ? "Starting right now"
                : `${tracks.length} songs ready to shuffle`}
          </p>
        </div>

        {/* Centerpiece: Smooth GPU Dice Medallion + Vertical Slot-Reel */}
        <div className="flex flex-col items-center justify-center gap-4 my-auto py-2">
          <div className="relative flex items-center justify-center">
            {/* Orbital pulse ring (transform + opacity only) */}
            <motion.span
              aria-hidden="true"
              animate={
                phase === "shuffling"
                  ? { scale: [1, 1.38, 1.05], opacity: [0.55, 0.08, 0.55] }
                  : phase === "locked"
                    ? { scale: 1.24, opacity: 0.75 }
                    : { scale: 1, opacity: 0.25 }
              }
              transition={
                phase === "shuffling"
                  ? { duration: 0.62, ease: "easeInOut" }
                  : { duration: 0.24, ease: "easeOut" }
              }
              className={cn(
                "pointer-events-none absolute size-[78px] rounded-full border will-change-[transform,opacity]",
                phase === "locked" ? "border-primary/80" : "border-white/30",
              )}
            />

            {/* Main D&D Dice Medallion */}
            <motion.div
              animate={{
                rotate: spinDeg,
                scale: phase === "shuffling" ? 1.08 : phase === "locked" ? 1.05 : 1,
              }}
              transition={{
                rotate: { duration: ROLL_DURATION_MS / 1000, ease: ROLL_EASE },
                scale: { type: "spring", stiffness: 360, damping: 24 },
              }}
              className={cn(
                "relative flex size-[72px] items-center justify-center rounded-full border transition-colors duration-200 will-change-transform",
                "shadow-[0_10px_28px_rgba(0,0,0,0.55),inset_0_1px_1px_rgba(255,255,255,0.35)]",
                phase === "locked"
                  ? "bg-primary border-primary/90 text-primary-foreground"
                  : "bg-black/55 border-white/30 text-white group-hover/surprise:bg-white/20 group-hover/surprise:border-white/50 group-hover/surprise:scale-105",
              )}
            >
              {phase === "locked" ? (
                <PlayActiveIcon size={28} />
              ) : (
                <DndDiceIcon
                  size={34}
                  className={cn(
                    "transition-transform duration-300 ease-out",
                    phase === "idle" && "group-hover/surprise:rotate-12",
                  )}
                />
              )}
            </motion.div>
          </div>

          {/* Live Slot-Reel Song Preview Viewport */}
          <div className="h-[56px] w-full flex items-center justify-center overflow-hidden">
            {phase === "idle" ? (
              <div className="inline-flex items-center gap-2 rounded-full bg-black/55 border border-white/15 px-3.5 py-1.5 shadow-sm transition-colors duration-200 group-hover/surprise:bg-black/75 group-hover/surprise:border-white/25">
                <div className="flex -space-x-1.5">
                  {previewThumbs.map((t) => (
                    <TrackArtwork
                      key={t.id}
                      artworkUrl={t.artworkUrl}
                      size={32}
                      variant="album"
                      className="size-4 rounded-full object-cover ring-1 ring-black/80"
                    />
                  ))}
                </div>
                <span className="text-[11px] font-semibold text-white/90 tracking-tight">
                  Tap to roll &amp; shuffle
                </span>
              </div>
            ) : (
              <div className="relative h-[56px] w-full overflow-hidden rounded-2xl">
                <motion.div
                  initial={{ y: 0 }}
                  animate={{
                    y: -Math.max(0, reelTracks.length - 1) * REEL_ROW_HEIGHT,
                  }}
                  transition={
                    prefersReducedMotion
                      ? { duration: 0.12 }
                      : { duration: ROLL_DURATION_MS / 1000, ease: ROLL_EASE }
                  }
                  className="flex flex-col will-change-transform"
                >
                  {reelTracks.map((item, index) => {
                    const isWinnerRow = index === reelTracks.length - 1 && phase === "locked";
                    return (
                      <div
                        key={`${index}-${item.id}`}
                        style={{ height: REEL_ROW_HEIGHT }}
                        className="w-full py-0.5 flex items-center"
                      >
                        <div
                          className={cn(
                            "w-full h-[52px] flex items-center gap-2.5 rounded-2xl px-2.5 border shadow-md transition-colors duration-200",
                            isWinnerRow
                              ? "bg-black/85 border-primary/80 ring-1 ring-primary/40"
                              : "bg-black/70 border-white/15",
                          )}
                        >
                          <TrackArtwork
                            artworkUrl={item.artworkUrl}
                            size={64}
                            variant="album"
                            className="size-9 shrink-0 rounded-lg object-cover ring-1 ring-white/15"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-xs font-bold text-white leading-tight">
                              {item.title}
                            </p>
                            <p className="truncate text-[11px] text-white/75 font-medium mt-0.5">
                              {item.artist}
                            </p>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </motion.div>
              </div>
            )}
          </div>
        </div>

        {/* Bottom Footer */}
        <div className="pt-2 border-t border-white/15 flex items-center justify-between gap-2">
          <p className="text-xs italic text-white/90 font-medium truncate">
            YouTube Music • Surprise Mix
          </p>
          <span
            className={cn(
              "rounded-full px-3 py-1 text-[11px] font-bold shadow-sm transition-colors duration-200",
              phase === "locked"
                ? "bg-white text-black"
                : "bg-primary text-primary-foreground",
            )}
          >
            {phase === "shuffling" ? "Rolling…" : phase === "locked" ? "Playing" : "Roll"}
          </span>
        </div>
      </div>
    </button>
  );
});
