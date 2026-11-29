import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import { DndDiceIcon, PlayActiveIcon } from "@/ui/icons";
import type { Track } from "../../datasource/types";
import { TrackArtwork } from "./TrackArtwork";

type SurprisePhase = "idle" | "shuffling" | "locked";

interface SurpriseMeCardProps {
  tracks: readonly Track[];
  onPlayTrack: (track: Track, queue: readonly Track[]) => void;
  onWarmTrack?: (track: Track) => void;
  className?: string;
}

/** Decelerating step intervals (ms) so the shuffle feels like a real card/dice roll. */
const SHUFFLE_STEP_DELAYS_MS = [75, 80, 90, 100, 115, 135, 160, 195] as const;
const LOCK_REVEAL_DELAY_MS = 380;

function pickDistinctRandomIndex(length: number, excludeIndex: number): number {
  if (length <= 1) return 0;
  let next = Math.floor(Math.random() * length);
  if (next === excludeIndex) {
    next = (next + 1 + Math.floor(Math.random() * (length - 1))) % length;
  }
  return next;
}

export const SurpriseMeCard = memo(function SurpriseMeCard({
  tracks,
  onPlayTrack,
  onWarmTrack,
  className,
}: SurpriseMeCardProps) {
  const prefersReducedMotion = useReducedMotion();
  const [phase, setPhase] = useState<SurprisePhase>("idle");
  const [shuffleStep, setShuffleStep] = useState(0);
  const [activeTrack, setActiveTrack] = useState<Track | null>(null);
  const timersRef = useRef<number[]>([]);

  const clearAllTimers = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  }, []);

  useEffect(() => () => clearAllTimers(), [clearAllTimers]);

  const collageTracks = useMemo(() => {
    if (tracks.length === 0) return [];
    const offset = phase === "shuffling" ? shuffleStep : 0;
    return Array.from({ length: 4 }, (_, idx) => tracks[(idx + offset) % tracks.length]);
  }, [tracks, phase, shuffleStep]);

  const previewThumbs = useMemo(() => tracks.slice(0, 3), [tracks]);

  const handleRoll = useCallback(() => {
    if (tracks.length === 0 || phase !== "idle") return;
    clearAllTimers();

    const winnerIndex = Math.floor(Math.random() * tracks.length);
    const winner = tracks[winnerIndex];
    onWarmTrack?.(winner);

    if (prefersReducedMotion || tracks.length === 1) {
      setActiveTrack(winner);
      setPhase("locked");
      const lockTimer = window.setTimeout(() => {
        setPhase("idle");
        setActiveTrack(null);
        onPlayTrack(winner, tracks);
      }, 220);
      timersRef.current.push(lockTimer);
      return;
    }

    setPhase("shuffling");
    let prevIndex = -1;
    let elapsed = 0;

    SHUFFLE_STEP_DELAYS_MS.forEach((delay, stepIdx) => {
      const idx = pickDistinctRandomIndex(tracks.length, prevIndex);
      prevIndex = idx;
      const stepTrack = tracks[idx];

      const stepTimer = window.setTimeout(() => {
        setShuffleStep(stepIdx + 1);
        setActiveTrack(stepTrack);
      }, elapsed);
      timersRef.current.push(stepTimer);
      elapsed += delay;
    });

    const lockTimer = window.setTimeout(() => {
      setShuffleStep((s) => s + 1);
      setActiveTrack(winner);
      setPhase("locked");
    }, elapsed);
    timersRef.current.push(lockTimer);

    const playTimer = window.setTimeout(() => {
      setPhase("idle");
      setActiveTrack(null);
      setShuffleStep(0);
      onPlayTrack(winner, tracks);
    }, elapsed + LOCK_REVEAL_DELAY_MS);
    timersRef.current.push(playTimer);
  }, [tracks, phase, clearAllTimers, onWarmTrack, prefersReducedMotion, onPlayTrack]);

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
        "select-none cursor-pointer text-left transition-all duration-300",
        "hover:border-white/25 active:scale-[0.98] disabled:cursor-default",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className,
      )}
    >
      {/* 2x2 Multi-song cover collage backdrop */}
      <div className="absolute inset-0 grid grid-cols-2 grid-rows-2 gap-0.5 bg-black">
        {collageTracks.map((track, idx) => (
          <div key={`${idx}-${track.id}`} className="relative size-full overflow-hidden">
            <TrackArtwork
              artworkUrl={track.artworkUrl}
              size={220}
              variant="album"
              className={cn(
                "size-full object-cover transition-all duration-500 ease-out",
                phase === "idle" && "group-hover/surprise:scale-105",
                phase === "shuffling" && "scale-110 brightness-75",
                phase === "locked" && "scale-105 brightness-90",
              )}
            />
          </div>
        ))}
      </div>

      {/* Focused winner artwork crossfade when locked */}
      <AnimatePresence>
        {phase === "locked" && activeTrack && (
          <motion.div
            key={`winner-bg-${activeTrack.id}`}
            initial={{ opacity: 0, scale: 1.08 }}
            animate={{ opacity: 0.45, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.25, ease: "easeOut" }}
            className="pointer-events-none absolute inset-0"
          >
            <TrackArtwork
              artworkUrl={activeTrack.artworkUrl}
              size={360}
              variant="album"
              className="size-full object-cover blur-sm"
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Depth scrims & ambient radial glow */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black via-black/55 to-black/35" />
      <div
        className={cn(
          "pointer-events-none absolute inset-0 transition-opacity duration-300",
          "bg-[radial-gradient(circle_at_50%_48%,rgba(255,255,255,0.16)_0%,transparent_58%)]",
          phase === "idle" ? "opacity-40 group-hover/surprise:opacity-90" : "opacity-100",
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
              <span className="inline-flex items-center gap-1 rounded-full bg-white/15 border border-white/20 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-white backdrop-blur-md">
                <span className="size-1.5 rounded-full bg-primary animate-ping" />
                Shuffling
              </span>
            )}
            {phase === "locked" && (
              <span className="inline-flex items-center gap-1 rounded-full bg-primary px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary-foreground shadow-sm">
                Up Next
              </span>
            )}
          </div>
          <p className="text-xs sm:text-sm text-white/80 font-medium mt-0.5">
            {phase === "shuffling"
              ? "Rolling through your mix…"
              : phase === "locked"
                ? "Selected for you"
                : `${tracks.length} songs ready to shuffle`}
          </p>
        </div>

        {/* Centerpiece: D&D Dice Icon in the middle + Live Shuffling Song Deck */}
        <div className="flex flex-col items-center justify-center gap-3.5 my-auto py-2">
          <div className="relative flex items-center justify-center">
            {/* Orbital pulse ring */}
            <motion.span
              aria-hidden="true"
              animate={
                phase === "shuffling"
                  ? { scale: [1, 1.38, 1], opacity: [0.65, 0, 0.65] }
                  : phase === "locked"
                    ? { scale: 1.28, opacity: 0.7 }
                    : { scale: 1, opacity: 0.25 }
              }
              transition={
                phase === "shuffling"
                  ? { duration: 0.65, repeat: Infinity, ease: "easeInOut" }
                  : { duration: 0.25 }
              }
              className={cn(
                "pointer-events-none absolute size-[76px] rounded-full border",
                phase === "locked" ? "border-primary/80" : "border-white/30",
              )}
            />

            {/* Main D&D Dice Medallion */}
            <motion.div
              animate={
                phase === "shuffling"
                  ? {
                      rotate: shuffleStep * 72,
                      scale: [1, 1.12, 0.95, 1.06],
                    }
                  : phase === "locked"
                    ? { rotate: 0, scale: 1.08 }
                    : { rotate: 0, scale: 1 }
              }
              transition={
                phase === "shuffling"
                  ? { type: "spring", stiffness: 360, damping: 18 }
                  : { type: "spring", stiffness: 320, damping: 22 }
              }
              className={cn(
                "relative flex size-[72px] items-center justify-center rounded-full border backdrop-blur-xl transition-colors duration-200",
                "shadow-[0_10px_30px_rgba(0,0,0,0.55),inset_0_1px_1px_rgba(255,255,255,0.35)]",
                phase === "locked"
                  ? "bg-primary border-primary/80 text-primary-foreground shadow-[0_0_28px_rgba(255,255,255,0.28)]"
                  : "bg-black/45 border-white/30 text-white group-hover/surprise:bg-white/20 group-hover/surprise:border-white/50 group-hover/surprise:scale-105",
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

          {/* Live Shuffling Song Preview Slot */}
          <div className="h-[54px] w-full flex items-center justify-center">
            <AnimatePresence mode="wait" initial={false}>
              {activeTrack ? (
                <motion.div
                  key={`${phase}-${activeTrack.id}`}
                  initial={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.96 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: -10, scale: 0.96 }}
                  transition={{ duration: phase === "locked" ? 0.2 : 0.065, ease: "easeOut" }}
                  className={cn(
                    "w-full flex items-center gap-2.5 rounded-2xl px-2.5 py-1.5 backdrop-blur-xl border shadow-lg",
                    phase === "locked"
                      ? "bg-black/80 border-primary/70 ring-1 ring-primary/40"
                      : "bg-black/65 border-white/15",
                  )}
                >
                  <TrackArtwork
                    artworkUrl={activeTrack.artworkUrl}
                    size={64}
                    variant="album"
                    className="size-10 shrink-0 rounded-lg object-cover ring-1 ring-white/15"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-bold text-white leading-tight">
                      {activeTrack.title}
                    </p>
                    <p className="truncate text-[11px] text-white/70 font-medium mt-0.5">
                      {activeTrack.artist}
                    </p>
                  </div>
                </motion.div>
              ) : (
                <motion.div
                  key="idle-hint"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.15 }}
                  className="inline-flex items-center gap-2 rounded-full bg-black/50 border border-white/15 px-3 py-1.5 backdrop-blur-md shadow-sm transition-colors group-hover/surprise:bg-black/65 group-hover/surprise:border-white/25"
                >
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
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>

        {/* Bottom Footer */}
        <div className="pt-2 border-t border-white/15 flex items-center justify-between gap-2">
          <p className="text-xs italic text-white/90 font-medium truncate">
            YouTube Music • Surprise Mix
          </p>
          <span
            className={cn(
              "rounded-full px-3 py-1 text-[11px] font-bold shadow-sm transition-colors",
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
