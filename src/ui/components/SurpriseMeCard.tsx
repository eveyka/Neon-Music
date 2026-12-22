import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import { PlayActiveIcon, ShuffleActiveIcon } from "@/ui/icons";
import { getVideoArtworkFallback } from "../../datasource/youtube/artwork";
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

const REEL_SLOTS = 9;
const REEL_ROW_HEIGHT = 204;
const SHUFFLE_DURATION_MS = 780;
const LOCK_SETTLE_BEFORE_PLAY_MS = 150;
const LOCK_MIN_REVEAL_MS = 420;
const REEL_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

function triggerHaptic(pattern: number | number[]): void {
  try {
    if (typeof navigator !== "undefined") {
      navigator.vibrate?.(pattern);
    }
  } catch {
    // Ignore unsupported or blocked vibration calls
  }
}

function getTrackPosterUrl(track: Track): string | undefined {
  const raw = track.artworkUrl?.trim();
  if (raw) return raw;
  return getVideoArtworkFallback(track.id);
}

function shuffleArray<T>(items: readonly T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function shuffleWithWinnerFirst(tracks: readonly Track[], winner: Track): Track[] {
  return [winner, ...shuffleArray(tracks.filter((t) => t.id !== winner.id))];
}

function buildReelSequence(
  tracks: readonly Track[],
  excludeTrackId: string | undefined,
  recentWinnerIds: Set<string>,
): { winner: Track; reel: Track[] } {
  const nonActive =
    tracks.length > 1 && excludeTrackId
      ? tracks.filter((t) => t.id !== excludeTrackId)
      : [...tracks];
  let unseen = nonActive.filter((t) => !recentWinnerIds.has(t.id));
  if (unseen.length === 0) {
    recentWinnerIds.clear();
    unseen = nonActive.length > 0 ? nonActive : [...tracks];
  }
  const winner = unseen[Math.floor(Math.random() * unseen.length)];
  recentWinnerIds.add(winner.id);

  const fillers = shuffleArray(tracks.filter((t) => t.id !== winner.id));
  const reel: Track[] = [];
  for (let i = 0; i < REEL_SLOTS - 1; i++) {
    if (fillers.length > 0) {
      reel.push(fillers[i % fillers.length]);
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
  const reelSettledRef = useRef(false);
  const recentWinnerIdsRef = useRef<Set<string>>(new Set());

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

  // Pick up to 3 distinct covers (preferring tracks with valid artwork) for the idle deck.
  const deckTracks = useMemo(() => {
    if (tracks.length === 0) return [];
    const seen = new Set<string>();
    const unique: Track[] = [];
    const withArt = tracks.filter((t) => Boolean(getTrackPosterUrl(t)));
    const source = withArt.length > 0 ? [...withArt, ...tracks] : tracks;

    for (const t of source) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        unique.push(t);
        if (unique.length === 3) break;
      }
    }
    return Array.from({ length: 3 }, (_, idx) => unique[idx % unique.length]);
  }, [tracks]);

  const finishRollAfterSettle = useCallback(
    (winner: Track, immediate = false) => {
      const shuffledQueue = shuffleWithWinnerFirst(tracks, winner);
      const settleDelay = immediate ? 0 : LOCK_SETTLE_BEFORE_PLAY_MS;

      const playTimer = window.setTimeout(() => {
        if (!isMountedRef.current) return;
        const playPromise = (async () => {
          await onPlayTrack(winner, shuffledQueue);
        })().catch(() => {});
        const minHoldPromise = new Promise<void>((resolve) => {
          const id = window.setTimeout(resolve, LOCK_MIN_REVEAL_MS);
          timersRef.current.push(id);
        });
        const maxHoldPromise = new Promise<void>((resolve) => {
          const id = window.setTimeout(resolve, 950);
          timersRef.current.push(id);
        });

        void Promise.all([minHoldPromise, Promise.race([playPromise, maxHoldPromise])]).finally(() => {
          rollInFlightRef.current = false;
          if (!isMountedRef.current) return;
          setPhase("idle");
          setWinnerTrack(null);
          setReelTracks([]);
        });
      }, settleDelay);
      timersRef.current.push(playTimer);
    },
    [onPlayTrack, tracks],
  );

  const handleReelAnimationComplete = useCallback(() => {
    if (reelSettledRef.current || !isMountedRef.current || !winnerTrack) return;
    reelSettledRef.current = true;
    clearAllTimers();
    triggerHaptic([12, 24, 16]);
    setPhase("locked");
    finishRollAfterSettle(winnerTrack, false);
  }, [clearAllTimers, finishRollAfterSettle, winnerTrack]);

  const handleShufflePlay = useCallback(() => {
    if (tracks.length === 0 || rollInFlightRef.current) return;
    rollInFlightRef.current = true;
    reelSettledRef.current = false;
    clearAllTimers();
    triggerHaptic(10);

    const activeId = getPlayerState().currentTrack?.id;
    const { winner, reel } = buildReelSequence(tracks, activeId, recentWinnerIdsRef.current);

    // Pre-warm audio stream immediately on tap so playback starts smoothly after animation
    onWarmTrack?.(winner);
    setWinnerTrack(winner);
    setReelTracks(reel);

    if (prefersReducedMotion || tracks.length === 1) {
      reelSettledRef.current = true;
      triggerHaptic([12, 24, 16]);
      setPhase("locked");
      finishRollAfterSettle(winner, true);
      return;
    }

    setPhase("shuffling");

    // Safety fallback in case motion's onAnimationComplete is interrupted
    const fallbackTimer = window.setTimeout(() => {
      if (reelSettledRef.current || !isMountedRef.current) return;
      reelSettledRef.current = true;
      triggerHaptic([12, 24, 16]);
      setPhase("locked");
      finishRollAfterSettle(winner, false);
    }, SHUFFLE_DURATION_MS + 120);
    timersRef.current.push(fallbackTimer);
  }, [tracks, clearAllTimers, onWarmTrack, prefersReducedMotion, finishRollAfterSettle]);

  if (tracks.length === 0) return null;

  const isBusy = phase !== "idle";
  const backdropTrack = winnerTrack ?? deckTracks[0];
  const backdropPoster = backdropTrack ? getTrackPosterUrl(backdropTrack) : undefined;

  return (
    <button
      type="button"
      onClick={handleShufflePlay}
      disabled={isBusy}
      aria-label={`Surprise Me — ${tracks.length} songs ready to shuffle and play`}
      className={cn(
        "group/surprise relative w-[84vw] max-w-[340px] aspect-[4/5] min-h-[340px] shrink-0 snap-center",
        "rounded-3xl overflow-hidden bg-card border shadow-lg",
        phase === "locked"
          ? "border-primary/60 shadow-[0_20px_50px_rgba(0,0,0,0.28)]"
          : "border-border/70 hover:border-border",
        "select-none cursor-pointer text-left transition-transform duration-300 ease-out will-change-transform",
        "active:scale-[0.985] disabled:cursor-default",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className,
      )}
    >
      {/* Ambient Cross-Fading Blurred Cover Backdrop (GPU opacity + transform only) */}
      <AnimatePresence initial={false}>
        {backdropTrack && (
          <motion.div
            key={backdropTrack.id}
            initial={{ opacity: 0, scale: 1.18 }}
            animate={{
              opacity: phase === "locked" ? 0.78 : phase === "shuffling" ? 0.48 : 0.55,
              scale: phase === "locked" ? 1.1 : phase === "shuffling" ? 1.2 : 1.15,
            }}
            exit={{ opacity: 0, transition: { duration: 0.3, ease: "easeOut" } }}
            transition={{ duration: 0.4, ease: "easeOut" }}
            className="pointer-events-none absolute inset-0 will-change-transform"
          >
            <TrackArtwork
              artworkUrl={backdropPoster}
              size={360}
              loading="eager"
              retryOnError
              variant="album"
              className="size-full object-cover blur-2xl"
            />
          </motion.div>
        )}
      </AnimatePresence>

      {/* Theme-Adaptive Vignette Scrim + Radial Primary Spotlight + Top 1px Specular Highlight */}
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-background/95 via-background/55 to-background/35" />
      <div
        className={cn(
          "pointer-events-none absolute inset-0 transition-opacity duration-500 will-change-[opacity]",
          "bg-[radial-gradient(circle_at_50%_48%,hsl(var(--primary)/0.22)_0%,transparent_64%)]",
          phase === "idle" ? "opacity-55 group-hover/surprise:opacity-95" : "opacity-100",
        )}
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-[var(--window-edge-highlight)] to-transparent"
      />

      {/* Foreground Content */}
      <div className="relative size-full p-4 sm:p-5 flex flex-col justify-between">
        {/* Top Header */}
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
              Surprise Mix
            </p>
            <h3 className="text-xl sm:text-2xl font-black tracking-tight text-foreground leading-tight mt-0.5">
              Surprise Me
            </h3>
          </div>

          <span
            className={cn(
              "inline-flex items-center justify-center rounded-full px-2.5 py-1 text-[11px] font-semibold border backdrop-blur-md shrink-0 overflow-hidden",
              phase === "locked"
                ? "bg-primary text-primary-foreground border-primary shadow-md"
                : phase === "shuffling"
                  ? "bg-foreground/10 text-foreground border-border"
                  : "bg-foreground/[0.07] text-foreground/80 border-border/60",
            )}
          >
            <AnimatePresence mode="wait" initial={false}>
              <motion.span
                key={phase}
                initial={{ opacity: 0, y: 4, scale: 0.94 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: -4, scale: 0.94 }}
                transition={{ duration: 0.16, ease: "easeOut" }}
                className="inline-flex items-center gap-1.5 will-change-transform"
              >
                {phase === "shuffling" && (
                  <span className="size-1.5 rounded-full bg-primary animate-pulse" />
                )}
                {phase === "locked" && (
                  <span aria-hidden="true" className="inline-flex items-end gap-[2px] h-2.5">
                    {[0, 1, 2].map((bar) => (
                      <motion.span
                        key={bar}
                        animate={
                          prefersReducedMotion
                            ? { scaleY: 0.8 }
                            : { scaleY: [0.35, 1, 0.45, 0.9, 0.35] }
                        }
                        transition={{
                          duration: 0.68,
                          repeat: Infinity,
                          delay: bar * 0.14,
                          ease: "easeInOut",
                        }}
                        className="w-[2px] h-full rounded-full bg-current origin-bottom will-change-transform"
                      />
                    ))}
                  </span>
                )}
                <span>
                  {phase === "shuffling"
                    ? "Picking…"
                    : phase === "locked"
                      ? "Playing"
                      : `${tracks.length} tracks`}
                </span>
              </motion.span>
            </AnimatePresence>
          </span>
        </div>

        {/* Center Stage: Upgraded 3D Fanned Deck (Idle) <-> Spotlight Lens Reel (Shuffling/Locked) */}
        <div className="relative flex-1 min-h-[204px] my-1 overflow-hidden">
          <AnimatePresence initial={false}>
            {phase === "idle" ? (
              <motion.div
                key="idle-deck"
                initial={{ opacity: 0, scale: 0.96 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.94, transition: { duration: 0.14, ease: "easeOut" } }}
                transition={{ duration: 0.24, ease: "easeOut" }}
                className="absolute inset-0 flex items-center justify-center will-change-transform"
              >
                {/* Left Fanned Card */}
                {deckTracks[1] && (
                  <div
                    className={cn(
                      "absolute size-[138px] sm:size-[152px] rounded-2xl overflow-hidden border border-white/15 ring-1 ring-inset ring-white/15 shadow-xl bg-neutral-900",
                      "-translate-x-10 sm:-translate-x-12 -rotate-9 scale-[0.9] opacity-75 transition-[transform,opacity] duration-300 ease-out will-change-transform",
                      "group-hover/surprise:-translate-x-13 sm:group-hover/surprise:-translate-x-15 group-hover/surprise:-rotate-12 group-hover/surprise:opacity-90",
                    )}
                  >
                    <TrackArtwork
                      artworkUrl={getTrackPosterUrl(deckTracks[1])}
                      size={200}
                      loading="eager"
                      retryOnError
                      variant="album"
                      className="size-full object-cover"
                    />
                    <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/50 via-transparent to-transparent" />
                  </div>
                )}

                {/* Right Fanned Card */}
                {deckTracks[2] && (
                  <div
                    className={cn(
                      "absolute size-[138px] sm:size-[152px] rounded-2xl overflow-hidden border border-white/15 ring-1 ring-inset ring-white/15 shadow-xl bg-neutral-900",
                      "translate-x-10 sm:translate-x-12 rotate-9 scale-[0.9] opacity-75 transition-[transform,opacity] duration-300 ease-out will-change-transform",
                      "group-hover/surprise:translate-x-13 sm:group-hover/surprise:translate-x-15 group-hover/surprise:rotate-12 group-hover/surprise:opacity-90",
                    )}
                  >
                    <TrackArtwork
                      artworkUrl={getTrackPosterUrl(deckTracks[2])}
                      size={200}
                      loading="eager"
                      retryOnError
                      variant="album"
                      className="size-full object-cover"
                    />
                    <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/50 via-transparent to-transparent" />
                  </div>
                )}

                {/* Center Hero Song Card */}
                {deckTracks[0] && (
                  <div
                    className={cn(
                      "relative z-10 size-[164px] sm:size-[180px] rounded-2xl overflow-hidden border border-white/25 ring-1 ring-inset ring-white/20 shadow-[0_20px_44px_rgba(0,0,0,0.75)] bg-neutral-900",
                      "transition-transform duration-300 ease-out will-change-transform group-hover/surprise:scale-[1.04]",
                    )}
                  >
                    <TrackArtwork
                      artworkUrl={getTrackPosterUrl(deckTracks[0])}
                      size={240}
                      loading="eager"
                      retryOnError
                      variant="album"
                      className="size-full object-cover"
                    />
                    <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent" />
                    <div className="absolute inset-0 flex items-center justify-center">
                      <div className="size-12 rounded-full bg-black/55 backdrop-blur-md border border-white/30 ring-1 ring-inset ring-white/20 text-white flex items-center justify-center shadow-xl transition-transform duration-300 ease-out will-change-transform group-hover/surprise:scale-110 group-active/surprise:scale-95 group-hover/surprise:bg-primary group-hover/surprise:text-primary-foreground group-hover/surprise:border-primary">
                        <ShuffleActiveIcon size={20} />
                      </div>
                    </div>
                    <div className="absolute inset-x-2 bottom-2">
                      <div className="rounded-xl bg-black/65 ring-1 ring-inset ring-white/15 px-2.5 py-1 text-center">
                        <p className="truncate text-[11px] font-semibold text-white leading-tight">
                          {deckTracks[0].title}
                        </p>
                        <p className="truncate text-[10px] text-white/70 leading-tight mt-0.5">
                          {deckTracks[0].artist}
                        </p>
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
                exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.16, ease: "easeOut" } }}
                transition={{ duration: 0.18, ease: "easeOut" }}
                style={{ height: REEL_ROW_HEIGHT }}
                className="absolute inset-x-0 top-1/2 -translate-y-1/2 overflow-hidden [mask-image:linear-gradient(to_bottom,transparent_0%,black_10%,black_90%,transparent_100%)] will-change-transform"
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
                  onAnimationComplete={handleReelAnimationComplete}
                  className="flex flex-col will-change-transform"
                >
                  {reelTracks.map((item, index) => {
                    const isWinnerRow = index === reelTracks.length - 1 && phase === "locked";
                    return (
                      <div
                        key={`${index}-${item.id}`}
                        style={{ height: REEL_ROW_HEIGHT }}
                        className="w-full flex items-center justify-center px-0.5"
                      >
                        <motion.div
                          animate={isWinnerRow ? { scale: [0.97, 1.025, 1] } : { scale: 1 }}
                          transition={
                            isWinnerRow
                              ? { type: "spring", stiffness: 360, damping: 22 }
                              : { duration: 0.15 }
                          }
                          className={cn(
                            "w-full h-[184px] flex items-center gap-3.5 rounded-2xl p-3 sm:p-3.5 border will-change-transform",
                            isWinnerRow
                              ? "bg-black/88 border-primary/80 shadow-[0_16px_36px_rgba(0,0,0,0.75)]"
                              : "bg-neutral-900/88 border-white/15",
                          )}
                        >
                          <div className="relative size-[120px] sm:size-[132px] shrink-0 rounded-xl overflow-hidden ring-1 ring-white/20 shadow-lg bg-neutral-900">
                            <TrackArtwork
                              artworkUrl={getTrackPosterUrl(item)}
                              size={200}
                              loading="eager"
                              retryOnError
                              variant="album"
                              className="size-full object-cover"
                            />
                          </div>
                          <div className="min-w-0 flex-1 flex flex-col justify-center gap-1.5">
                            {isWinnerRow && (
                              <span className="inline-flex w-fit items-center gap-1 rounded-full bg-primary/20 border border-primary/40 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-primary">
                                Selected
                              </span>
                            )}
                            <p className="line-clamp-2 text-base sm:text-[17px] font-bold text-white leading-snug">
                              {item.title}
                            </p>
                            <p className="truncate text-xs sm:text-sm text-white/75 font-medium">
                              {item.artist}
                            </p>
                          </div>
                        </motion.div>
                      </div>
                    );
                  })}
                </motion.div>

                {/* Center Spotlight Focus Lens + Left/Right Indicator Notches */}
                <div
                  aria-hidden="true"
                  className={cn(
                    "pointer-events-none absolute inset-x-0.5 top-1/2 -translate-y-1/2 h-[184px] rounded-2xl border transition-opacity duration-200 will-change-[opacity]",
                    phase === "locked"
                      ? "border-primary/70 shadow-[0_0_24px_hsl(var(--primary)/0.28)] opacity-100"
                      : "border-primary/50 shadow-[0_0_18px_hsl(var(--primary)/0.2)] opacity-90",
                  )}
                >
                  <span className="absolute -left-0.5 top-1/2 -translate-y-1/2 h-6 w-1 rounded-full bg-primary shadow-[0_0_8px_hsl(var(--primary)/0.85)]" />
                  <span className="absolute -right-0.5 top-1/2 -translate-y-1/2 h-6 w-1 rounded-full bg-primary shadow-[0_0_8px_hsl(var(--primary)/0.85)]" />
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Bottom Footer */}
        <div className="pt-2.5 border-t border-border/60 flex items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground font-medium truncate">
            {phase === "shuffling"
              ? "Picking from your taste…"
              : phase === "locked" && winnerTrack
                ? `${winnerTrack.title} • ${winnerTrack.artist}`
                : "Tap to spin & play"}
          </p>

          <span
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold shrink-0 transition-colors duration-200",
              phase === "locked"
                ? "bg-foreground text-background shadow-sm"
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
