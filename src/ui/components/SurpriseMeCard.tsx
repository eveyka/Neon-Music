import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import { PlayActiveIcon, ShuffleActiveIcon } from "@/ui/icons";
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

const REEL_SLOTS = 7;
const REEL_ROW_HEIGHT = 148;
const SHUFFLE_DURATION_MS = 740;
const LOCK_MIN_REVEAL_MS = 380;
const REEL_EASE: [number, number, number, number] = [0.12, 0.98, 0.24, 1];

function shuffleWithWinnerFirst(tracks: readonly Track[], winner: Track): Track[] {
  const rest = tracks.filter((t) => t.id !== winner.id);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [winner, ...rest];
}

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

  // Pick up to 3 distinct covers for the clean fanned album deck in idle state.
  const deckTracks = useMemo(() => {
    if (tracks.length === 0) return [];
    const seen = new Set<string>();
    const unique: Track[] = [];
    for (const t of tracks) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        unique.push(t);
        if (unique.length === 3) break;
      }
    }
    return Array.from({ length: 3 }, (_, idx) => unique[idx % unique.length]);
  }, [tracks]);

  const finishRoll = useCallback(
    (winner: Track) => {
      const shuffledQueue = shuffleWithWinnerFirst(tracks, winner);
      const playPromise = Promise.resolve(onPlayTrack(winner, shuffledQueue));
      const minHoldPromise = new Promise<void>((resolve) => {
        const id = window.setTimeout(resolve, LOCK_MIN_REVEAL_MS);
        timersRef.current.push(id);
      });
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
    },
    [onPlayTrack, tracks],
  );

  const handleShufflePlay = useCallback(() => {
    if (tracks.length === 0 || rollInFlightRef.current) return;
    rollInFlightRef.current = true;
    clearAllTimers();

    const activeId = getPlayerState().currentTrack?.id;
    const { winner, reel } = buildReelSequence(tracks, activeId);

    // Pre-warm audio stream immediately on tap so playback starts cleanly on lock
    onWarmTrack?.(winner);
    setWinnerTrack(winner);
    setReelTracks(reel);

    if (prefersReducedMotion || tracks.length === 1) {
      setPhase("locked");
      finishRoll(winner);
      return;
    }

    setPhase("shuffling");

    const lockTimer = window.setTimeout(() => {
      if (!isMountedRef.current) return;
      setPhase("locked");
      finishRoll(winner);
    }, SHUFFLE_DURATION_MS);
    timersRef.current.push(lockTimer);
  }, [tracks, clearAllTimers, onWarmTrack, prefersReducedMotion, finishRoll]);

  if (tracks.length === 0) return null;

  const isBusy = phase !== "idle";
  const backdropTrack = winnerTrack ?? deckTracks[0];

  return (
    <button
      type="button"
      onClick={handleShufflePlay}
      disabled={isBusy}
      aria-label={`Surprise Me — ${tracks.length} songs ready to shuffle and play`}
      className={cn(
        "group/surprise relative w-[84vw] max-w-[340px] aspect-[4/5] min-h-[340px] shrink-0 snap-center",
        "rounded-3xl overflow-hidden bg-neutral-950 border border-white/[0.1] shadow-2xl",
        "select-none cursor-pointer text-left transition-[transform,border-color] duration-300 ease-out will-change-transform",
        "hover:border-white/[0.24] active:scale-[0.985] disabled:cursor-default",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className,
      )}
    >
      {/* Atmospheric Blurred Cover Backdrop (static blur layer, pure opacity/scale on GPU) */}
      {backdropTrack && (
        <div
          className={cn(
            "pointer-events-none absolute inset-0 transition-[transform,opacity] duration-500 ease-out will-change-transform",
            phase === "idle" && "opacity-45 scale-115 group-hover/surprise:opacity-55 group-hover/surprise:scale-120",
            phase === "shuffling" && "opacity-40 scale-120",
            phase === "locked" && "opacity-65 scale-110",
          )}
        >
          <TrackArtwork
            artworkUrl={backdropTrack.artworkUrl}
            size={360}
            variant="album"
            className="size-full object-cover blur-2xl"
          />
        </div>
      )}

      {/* Frosted Scrims + Subtle Primary Accent Glow */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/95 via-black/65 to-black/45" />
      <div
        className={cn(
          "pointer-events-none absolute inset-0 transition-opacity duration-300",
          "bg-[radial-gradient(circle_at_50%_48%,hsl(var(--primary)/0.22)_0%,transparent_62%)]",
          phase === "idle" ? "opacity-55 group-hover/surprise:opacity-90" : "opacity-100",
        )}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-white/25 to-transparent"
      />

      {/* Foreground Content */}
      <div className="relative size-full p-5 sm:p-6 flex flex-col justify-between">
        {/* Top Header */}
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-white/55">
              Surprise Mix
            </p>
            <h3 className="text-xl sm:text-2xl font-bold tracking-tight text-white leading-tight mt-0.5">
              Surprise Me
            </h3>
          </div>

          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-semibold border backdrop-blur-md transition-colors duration-200 shrink-0",
              phase === "locked"
                ? "bg-primary text-primary-foreground border-primary shadow-sm"
                : phase === "shuffling"
                  ? "bg-white/15 text-white border-white/25"
                  : "bg-white/[0.1] text-white/80 border-white/15",
            )}
          >
            {phase === "shuffling" && (
              <span className="size-1.5 rounded-full bg-primary animate-pulse" />
            )}
            {phase === "shuffling"
              ? "Shuffling"
              : phase === "locked"
                ? "Playing"
                : `${tracks.length} tracks`}
          </span>
        </div>

        {/* Center Stage: Fanned Album Stack (Idle) -> Smooth Slot Reel (Shuffling / Locked) */}
        <div className="relative flex-1 flex items-center justify-center my-2 overflow-hidden">
          <AnimatePresence mode="wait" initial={false}>
            {phase === "idle" ? (
              <motion.div
                key="idle-deck"
                initial={{ opacity: 0, scale: 0.94 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.92 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
                className="relative flex items-center justify-center w-full h-[148px]"
              >
                {/* Left Fanned Card */}
                {deckTracks[1] && (
                  <div
                    className={cn(
                      "absolute size-[104px] sm:size-[112px] rounded-2xl overflow-hidden border border-white/15 shadow-xl bg-neutral-900",
                      "-translate-x-7 -rotate-8 scale-[0.9] opacity-65 transition-transform duration-300 ease-out will-change-transform",
                      "group-hover/surprise:-translate-x-9 group-hover/surprise:-rotate-12 group-hover/surprise:opacity-80",
                    )}
                  >
                    <TrackArtwork
                      artworkUrl={deckTracks[1].artworkUrl}
                      size={160}
                      variant="album"
                      className="size-full object-cover"
                    />
                  </div>
                )}

                {/* Right Fanned Card */}
                {deckTracks[2] && (
                  <div
                    className={cn(
                      "absolute size-[104px] sm:size-[112px] rounded-2xl overflow-hidden border border-white/15 shadow-xl bg-neutral-900",
                      "translate-x-7 rotate-8 scale-[0.9] opacity-65 transition-transform duration-300 ease-out will-change-transform",
                      "group-hover/surprise:translate-x-9 group-hover/surprise:rotate-12 group-hover/surprise:opacity-80",
                    )}
                  >
                    <TrackArtwork
                      artworkUrl={deckTracks[2].artworkUrl}
                      size={160}
                      variant="album"
                      className="size-full object-cover"
                    />
                  </div>
                )}

                {/* Center Hero Card */}
                {deckTracks[0] && (
                  <div
                    className={cn(
                      "relative z-10 size-[118px] sm:size-[126px] rounded-2xl overflow-hidden border border-white/25 shadow-[0_18px_36px_rgba(0,0,0,0.65)] bg-neutral-900",
                      "transition-transform duration-300 ease-out will-change-transform group-hover/surprise:scale-[1.04]",
                    )}
                  >
                    <TrackArtwork
                      artworkUrl={deckTracks[0].artworkUrl}
                      size={200}
                      variant="album"
                      className="size-full object-cover"
                    />
                    <div className="absolute inset-0 bg-black/20 flex items-center justify-center">
                      <div className="size-11 rounded-full bg-black/55 backdrop-blur-md border border-white/25 text-white flex items-center justify-center shadow-lg transition-transform duration-300 group-hover/surprise:scale-110 group-hover/surprise:bg-primary group-hover/surprise:text-primary-foreground group-hover/surprise:border-primary">
                        <ShuffleActiveIcon size={18} />
                      </div>
                    </div>
                  </div>
                )}
              </motion.div>
            ) : (
              <motion.div
                key="shuffle-reel"
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.16, ease: "easeOut" }}
                className="relative w-full h-[148px] overflow-hidden"
              >
                <motion.div
                  initial={{ y: 0 }}
                  animate={{
                    y: -Math.max(0, reelTracks.length - 1) * REEL_ROW_HEIGHT,
                  }}
                  transition={
                    prefersReducedMotion
                      ? { duration: 0.12 }
                      : { duration: SHUFFLE_DURATION_MS / 1000, ease: REEL_EASE }
                  }
                  className="flex flex-col will-change-transform"
                >
                  {reelTracks.map((item, index) => {
                    const isWinnerRow = index === reelTracks.length - 1 && phase === "locked";
                    return (
                      <div
                        key={`${index}-${item.id}`}
                        style={{ height: REEL_ROW_HEIGHT }}
                        className="w-full flex items-center justify-center px-1"
                      >
                        <motion.div
                          animate={isWinnerRow ? { scale: [0.97, 1.02, 1] } : { scale: 1 }}
                          transition={{ duration: 0.28, ease: "easeOut" }}
                          className={cn(
                            "w-full flex items-center gap-3 rounded-2xl p-2.5 border backdrop-blur-md transition-colors duration-200 will-change-transform",
                            isWinnerRow
                              ? "bg-black/70 border-primary/80 shadow-[0_12px_30px_rgba(0,0,0,0.65)]"
                              : "bg-white/[0.08] border-white/15",
                          )}
                        >
                          <TrackArtwork
                            artworkUrl={item.artworkUrl}
                            size={144}
                            variant="album"
                            className="size-[72px] shrink-0 rounded-xl object-cover ring-1 ring-white/15"
                          />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-bold text-white leading-snug">
                              {item.title}
                            </p>
                            <p className="truncate text-xs text-white/70 font-medium mt-1">
                              {item.artist}
                            </p>
                          </div>
                        </motion.div>
                      </div>
                    );
                  })}
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Bottom Footer */}
        <div className="pt-3 border-t border-white/10 flex items-center justify-between gap-3">
          <p className="text-xs text-white/75 font-medium truncate">
            {phase === "shuffling"
              ? "Picking from your taste…"
              : phase === "locked" && winnerTrack
                ? `${winnerTrack.title} • ${winnerTrack.artist}`
                : "Curated from your taste"}
          </p>

          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold shrink-0 transition-colors duration-200",
              phase === "locked"
                ? "bg-white text-black shadow-sm"
                : "bg-primary text-primary-foreground shadow-sm",
            )}
          >
            {phase === "locked" ? (
              <PlayActiveIcon size={12} />
            ) : (
              <ShuffleActiveIcon size={12} className={cn(phase === "shuffling" && "animate-spin")} />
            )}
            <span>
              {phase === "shuffling" ? "Shuffling" : phase === "locked" ? "Playing" : "Shuffle"}
            </span>
          </span>
        </div>
      </div>
    </button>
  );
});
