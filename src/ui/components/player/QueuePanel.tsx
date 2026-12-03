import { memo, useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { Tooltip } from "@/components/motion/tooltip";
import {
  CheckIcon,
  ClockIcon,
  DiceIcon,
  PauseIcon,
  PlaylistAddIcon,
  ShuffleActiveIcon,
  ShuffleIcon,
  TrashIcon,
} from "@/ui/icons";
import { Loader, MusicVisualizer } from "@/components/motion/loader";
import { libraryController } from "../../../player/playerStore";
import { logInternalError } from "../../../internal/logging";
import type { Track } from "../../../datasource/types";
import {
  playerController,
  shallowEqual,
  usePlayerSelector,
  usePlayerSessionSelector,
} from "../../../player/playerStore";
import type { PlayerSession } from "../../../player/PlayerController";
import {
  toggleQueuePanelCollapsed,
  useQueuePanelCollapsed,
} from "../../settings/queuePanel";
import { ArtistLinks } from "../ArtistLinks";
import { TrackArtwork } from "../TrackArtwork";
import { SquareAltArrowLeftIcon, SquareAltArrowRightIcon } from "@solar-icons/react/linear";
import { useIsMobile } from "../../hooks/useIsMobile";
import { formatMinutesSeconds } from "@/lib/utils";

interface QueuePanelProps {
  onClose: () => void;
}

/** Pointer travel before a press becomes a drag rather than a click. */
const DRAG_SLOP_PX = 6;
/** Auto-generated tail rows rendered before "Show more" is needed. */
const AUTOMATIC_PAGE_SIZE = 30;

const ICON_BUTTON =
  "flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

type QueueSection = "manual" | "automatic";

/** A queue entry paired with the absolute index the controller needs to act on it. */
interface QueueEntry {
  track: Track;
  /** Index into the whole queue — what removeFromQueueAt / moveQueueTrack expect. */
  absoluteIndex: number;
  /** 1-based position among upcoming tracks, for display. */
  position: number;
  section: QueueSection;
  /**
   * React key. Deliberately not `absoluteIndex`: every entry's absolute index shifts by one
   * the moment the current track advances, which used to give every row in the panel a new
   * key on every single track change — React read that as "all of these are different rows"
   * and remounted the entire list each time a song ended, throwing away images already
   * decoded and any hover/focus state. `track.id` is stable across that shift; the counter
   * only kicks in for the same track queued twice, which `track.id` alone can't disambiguate.
   */
  key: string;
}

/** Sums across the sections in place; spreading them into one array copied every upcoming track. */
function formatRemaining(...sections: QueueEntry[][]): string | null {
  let seconds = 0;
  for (const section of sections) {
    for (const { track } of section) {
      // One missing duration makes the total a lie, so don't show one at all.
      if (!track.durationSec) return null;
      seconds += track.durationSec;
    }
  }
  if (seconds === 0) return null;

  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  return hours > 0 ? `${hours} hr ${minutes} min` : `${minutes} min`;
}

/**
 * One row of the queue.
 *
 * Memoised because an auto-queue is routinely 25+ tracks and the panel re-renders on every
 * player emit — including once per track change. Every prop here is a primitive or a stable
 * reference, so the comparison actually holds.
 */
const QueueRow = memo(function QueueRow({
  entry,
  collapsed,
  isMobile = false,
  isDragged,
  dragTargetPosition,
  isStopAfter,
  isGenerating,
  dropEdge,
  onPlay,
  onRemove,
  onStopAfter,
  onGenerateAfter,
  onPointerDown,
}: {
  entry: QueueEntry;
  collapsed: boolean;
  isMobile?: boolean;
  isDragged: boolean;
  /** Live destination 1-based position shown on the floating dragged card. */
  dragTargetPosition: number | null;
  /** Playback stops once this entry finishes. */
  isStopAfter: boolean;
  isGenerating: boolean;
  dropEdge: "before" | "after" | null;
  onPlay: (absoluteIndex: number) => void;
  onRemove: (absoluteIndex: number) => void;
  onStopAfter: (absoluteIndex: number) => void;
  onGenerateAfter: (absoluteIndex: number) => void;
  onPointerDown: (
    event: React.PointerEvent<HTMLButtonElement>,
    absoluteIndex: number,
    section: QueueSection,
  ) => void;
}) {
  const { track, absoluteIndex, position, section } = entry;

  const row = (
    <div
      data-queue-index={absoluteIndex}
      data-queue-section={section}
      className={cn(
        "group/queue-item relative flex items-center rounded-xl",
        // Dragged card tracks the pointer 1:1 without lag; non-dragged rows smoothly part
        // via --slot-shift to open a clear insertion gap at the drop position.
        isDragged
          ? "z-30 bg-card/95 backdrop-blur-md ring-1 ring-primary/60 shadow-[0_14px_34px_rgba(0,0,0,0.55),0_0_20px_rgba(255,0,51,0.18)] scale-[1.02] [transform:translateY(var(--drag-translation,0px))]"
          : "[content-visibility:auto] [contain-intrinsic-size:auto_56px] transition-[transform,background-color] duration-150 ease-out hover:bg-card/70 active:bg-card [transform:translateY(var(--slot-shift,0px))]",
        collapsed ? "justify-center" : isMobile ? "gap-2.5 px-3 py-2" : "gap-1",
        // The stop marker has to read without hovering, so it draws a rule under the row —
        // the queue visibly ends here. Suppressed while a drop indicator owns the bottom edge.
        isStopAfter && dropEdge !== "after" && "after:absolute after:inset-x-2 after:-bottom-px after:h-px after:bg-primary/70",
      )}
    >
      {dropEdge !== null && (
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute inset-x-1.5 z-20 flex items-center",
            dropEdge === "before" ? "-top-[2px]" : "-bottom-[2px]",
          )}
        >
          <span className="size-2 shrink-0 rounded-full bg-primary shadow-[0_0_8px_rgba(255,0,51,0.9)]" />
          <span className="h-[2.5px] flex-1 rounded-full bg-primary shadow-[0_0_10px_rgba(255,0,51,0.75)]" />
        </div>
      )}
      <button
        type="button"
        className={cn(
          "flex min-w-0 items-center rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          collapsed ? "p-1.5" : isMobile ? "flex-1 gap-3" : "flex-1 gap-2.5 p-1.5",
        )}
        onPointerDown={(event) => onPointerDown(event, absoluteIndex, section)}
        onClick={() => onPlay(absoluteIndex)}
        aria-label={collapsed ? `Play ${track.title}` : undefined}
      >
        {/* The cover carries the position and the play affordance so the row needs no
            separate number column — that is what buys back the width when collapsed. */}
        <span className="relative shrink-0">
          <TrackArtwork
            className={cn(
              "rounded-lg object-cover",
              isMobile ? "size-11 ring-1 ring-white/10" : (collapsed ? "size-11 rounded" : "size-10 rounded"),
            )}
            size={isMobile ? 120 : (collapsed ? 44 : 40)}
            artworkUrl={track.artworkUrl}
            iconSize={isMobile ? 20 : (collapsed ? 20 : 18)}
          />
          <span
            className={cn(
              "absolute inset-0 grid place-items-center rounded-lg bg-background/70 text-[11px] font-semibold tabular-nums text-foreground",
              /*
               * The blur is applied on hover, not hidden by the opacity. `backdrop-filter` is
               * what forces an element onto its own compositor layer, and this badge is
               * mounted on every row in the queue — at `opacity-0` it showed nothing while
               * still asking for a layer per row.
               */
              isMobile
                ? "opacity-0"
                : "opacity-0 transition-opacity group-hover/queue-item:opacity-100 group-hover/queue-item:backdrop-blur-[2px]",
            )}
            aria-hidden="true"
          >
            {position}
          </span>
        </span>

        {!collapsed && (
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-sm font-medium text-foreground">{track.title}</span>
            <ArtistLinks
              className="truncate text-xs text-muted-foreground"
              artists={track.artists}
              fallback={track.artist}
            />
          </span>
        )}
      </button>

      {!collapsed && isDragged && dragTargetPosition !== null ? (
        <span className="mr-2 shrink-0 rounded-full bg-primary/20 px-2 py-0.5 text-[11px] font-semibold tabular-nums text-primary ring-1 ring-primary/40">
          {dragTargetPosition === 1 ? "Next" : `#${dragTargetPosition}`}
        </span>
      ) : !collapsed && isMobile && track.durationSec ? (
        <span className="mr-1 shrink-0 text-xs tabular-nums text-muted-foreground">
          {formatMinutesSeconds(track.durationSec)}
        </span>
      ) : null}

      {!collapsed && (
        <span
          className={cn(
            "mr-1 flex shrink-0 items-center transition-opacity",
            // The stop marker stays visible unhovered — it is state, not an affordance.
            isStopAfter
              ? "opacity-100"
              : isMobile
                ? "opacity-60 hover:opacity-100 focus-within:opacity-100"
                : "opacity-0 focus-within:opacity-100 group-hover/queue-item:opacity-100",
          )}
        >
          <Tooltip content={isStopAfter ? "Don't end queue here" : "End queue after this"}>
            <button
              type="button"
              className={cn(ICON_BUTTON, isStopAfter && "text-primary")}
              onClick={() => onStopAfter(absoluteIndex)}
              aria-pressed={isStopAfter}
            >
              <PauseIcon size={15} aria-hidden="true" />
              <span className="sr-only">
                {isStopAfter ? "Don't end queue here" : "End queue after this"}
              </span>
            </button>
          </Tooltip>
          <Tooltip content="Generate a new queue from here">
            <button
              type="button"
              className={cn(ICON_BUTTON, isGenerating && "text-primary")}
              disabled={isGenerating}
              onClick={() => onGenerateAfter(absoluteIndex)}
            >
              <DiceIcon
                size={15}
                aria-hidden="true"
                className={isGenerating ? "motion-safe:animate-spin" : undefined}
              />
              <span className="sr-only">Generate a new queue from here</span>
            </button>
          </Tooltip>
          <Tooltip content="Remove from queue">
            <button
              type="button"
              className={cn(ICON_BUTTON, "hover:text-primary")}
              onClick={() => onRemove(absoluteIndex)}
            >
              <TrashIcon size={15} aria-hidden="true" />
              <span className="sr-only">{`Remove ${track.title} from queue`}</span>
            </button>
          </Tooltip>
        </span>
      )}
    </div>
  );

  // Collapsed hides the title, so the tooltip is the only way to read the row. Expanded
  // already shows everything, and a tooltip on every row would be noise.
  if (!collapsed) return row;
  return (
    <Tooltip
      side="left"
      content={
        <span className="flex flex-col">
          <span className="font-medium">{track.title}</span>
          <span className="text-muted-foreground">{track.artist}</span>
        </span>
      }
    >
      {row}
    </Tooltip>
  );
});

const EMPTY_QUEUE: Track[] = [];

/*
 * `exportSession()` rebuilds the queue window with `.slice()` on every player emit — including
 * ones that never touch the queue, like a volume drag firing dozens of times a gesture — so a
 * plain read of `session.queue` gets a new array identity far more often than the queue itself
 * changes. Comparing by track identity (not the wrapping array) is what lets
 * `usePlayerSessionSelector` hand back the previous, still-equal snapshot on those emits.
 */
function selectQueueSlice(session: PlayerSession | null) {
  return {
    queue: session?.queue ?? EMPTY_QUEUE,
    queueIndex: session?.queueIndex ?? -1,
    manualQueueLength: session?.manualQueueLength ?? 0,
    stopAfterQueueIndex: session?.stopAfterQueueIndex ?? null,
    queueWindowStart: session?.queueWindowStart ?? 0,
    queueContext: session?.queueContext ?? null,
    isPlaylistMode: session?.isPlaylistMode ?? false,
  };
}

function queueSliceEqual(
  a: ReturnType<typeof selectQueueSlice>,
  b: ReturnType<typeof selectQueueSlice>,
) {
  return a.queueIndex === b.queueIndex
    && a.manualQueueLength === b.manualQueueLength
    && a.stopAfterQueueIndex === b.stopAfterQueueIndex
    && a.queueWindowStart === b.queueWindowStart
    && a.queueContext?.title === b.queueContext?.title
    && a.isPlaylistMode === b.isPlaylistMode
    && a.queue.length === b.queue.length
    && a.queue.every((track, index) => track === b.queue[index]);
}

/**
 * Reveals more of the auto-generated tail, a page at a time.
 *
 * Collapsed has no room for "Show 30 more", so it shrinks to a plain "+N" chip — the count
 * still reads on its own, and the full sentence is one tooltip away.
 */
function ShowMoreQueueButton({
  collapsed,
  remaining,
  onClick,
}: {
  collapsed: boolean;
  remaining: number;
  onClick: () => void;
}) {
  const label = `Show ${Math.min(AUTOMATIC_PAGE_SIZE, remaining)} more`;
  const button = (
    <button
      type="button"
      onClick={onClick}
      aria-label={collapsed ? label : undefined}
      className={cn(
        "shrink-0 rounded-full text-muted-foreground transition-colors hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        collapsed
          ? "mx-auto flex size-7 items-center justify-center text-sm"
          : "mt-0.5 px-3 py-1.5 text-left text-xs font-medium",
      )}
    >
      {collapsed ? "+" : label}
    </button>
  );
  return collapsed ? (
    <Tooltip side="left" content={label}>
      {button}
    </Tooltip>
  ) : (
    button
  );
}

export function QueuePanel({ onClose }: QueuePanelProps) {
  const panelRef = useRef<HTMLElement>(null);
  const draggedElementRef = useRef<HTMLElement | null>(null);
  const captureElementRef = useRef<HTMLElement | null>(null);
  const pointerDragRef = useRef<{
    pointerId: number;
    sourceIndex: number;
    section: QueueSection;
    startX: number;
    startY: number;
    startScrollTop: number;
    rowHeight: number;
    sourceSlot: number;
    slots: Array<{
      index: number;
      centerY: number;
      el: HTMLElement;
    }>;
    isDragging: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    index: number;
    insertAfter: boolean;
    targetPosition: number | null;
  } | null>(null);
  /*
   * The drop target is read inside a window listener that must not be torn down and rebuilt
   * on every pointermove — that is what the previous version did, since dropTarget was in the
   * effect's dependency list. The ref carries the value; the state only drives the paint.
   */
  const dropTargetRef = useRef(dropTarget);
  dropTargetRef.current = dropTarget;

  const isMobile = useIsMobile();
  const rawCollapsed = useQueuePanelCollapsed();
  const collapsed = isMobile ? false : rawCollapsed;
  const { queue, queueIndex, manualQueueLength, stopAfterQueueIndex, queueWindowStart, queueContext } =
    usePlayerSessionSelector(selectQueueSlice, queueSliceEqual);
  // `stopAfterQueueIndex` comes off the session window-relative, like `queueIndex`; rebased once
  // here so every comparison against `entry.absoluteIndex` (already absolute) lines up.
  const stopAfterAbsoluteIndex = stopAfterQueueIndex === null
    ? null
    : stopAfterQueueIndex + queueWindowStart;
  const playerState = usePlayerSelector(
    (player) => ({ currentTrack: player.currentTrack, status: player.status }),
    shallowEqual,
  );
  const currentTrack = playerState.currentTrack;
  const isPlaying = playerState.status === "playing";
  // Generating hits the network, so the row it was started from shows it is working.
  const [generatingIndex, setGeneratingIndex] = useState<number | null>(null);
  /* null = idle, string = the draft name being edited. */
  const [saveDraft, setSaveDraft] = useState<string | null>(null);
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  /*
   * The auto-generated tail can run up to 100 tracks (`PERSISTED_QUEUE_AHEAD`), and rendering
   * every one of them the moment the panel opens is exactly the "shows all songs at once" cost
   * — a hundred rows of artwork, truncated titles and hover affordances nobody is looking at
   * yet. Manual picks stay uncapped: that section is a handful of tracks by nature, not a
   * generated tail. "Show more" over a virtualiser: reordering drags read live DOM nodes
   * (`querySelectorAll("[data-queue-index]")`, `elementsFromPoint`), and a virtualiser that
   * only mounts what's on screen would have nothing to find a drop target on below the fold.
   */
  const [visibleAutomaticCount, setVisibleAutomaticCount] = useState(AUTOMATIC_PAGE_SIZE);

  /*
   * One flat pass over the upcoming tracks, tagged with everything a row needs. The old panel
   * sliced the queue three times and then recomputed the same absolute index inline at four
   * different call sites, each with its own `upcomingStartIndex + manualQueueLength + index`
   * arithmetic — which is exactly the sort of thing that drifts out of sync.
   */
  const { manual, automatic } = useMemo(() => {
    const start = Math.max(queueIndex + 1, 0);
    const manualEntries: QueueEntry[] = [];
    const automaticEntries: QueueEntry[] = [];
    // How many times each track id has been seen so far, so the same song queued twice still
    // gets two distinct keys.
    const seen = new Map<string, number>();

    for (let offset = 0; start + offset < queue.length; offset += 1) {
      const track = queue[start + offset];
      const occurrence = seen.get(track.id) ?? 0;
      seen.set(track.id, occurrence + 1);

      const entry: QueueEntry = {
        track,
        absoluteIndex: queueWindowStart + start + offset,
        position: offset + 1,
        section: offset < manualQueueLength ? "manual" : "automatic",
        key: occurrence === 0 ? track.id : `${track.id}:${occurrence}`,
      };
      (entry.section === "manual" ? manualEntries : automaticEntries).push(entry);
    }

    return { manual: manualEntries, automatic: automaticEntries };
  }, [manualQueueLength, queue, queueIndex, queueWindowStart]);

  const upcomingCount = manual.length + automatic.length;
  /*
   * Summed over the two lists in place rather than by spreading them into a third.
   *
   * `manual` and `automatic` are rebuilt whenever the queue array identity changes — which is
   * on every session export, not only when the queue actually changes — so this ran a full
   * copy plus a pass over every upcoming track far more often than the contents moved.
   */
  const remaining = useMemo(
    () => formatRemaining(manual, automatic),
    [automatic, manual],
  );

  const handleRemove = (absoluteIndex: number) => {
    playerController.removeFromQueueAt(absoluteIndex);
  };

  /*
   * Saves what is *upcoming* plus the track playing now — the queue as you see it. Tracks
   * already behind the playhead are history, and silently including them would produce a
   * playlist that does not match the panel it was made from.
   */
  const handleSaveQueue = async () => {
    if (saveDraft === null || saveState === "saving") return;
    const title = saveDraft.trim();
    if (!title) return;

    const trackIds = [
      ...(currentTrack ? [currentTrack.id] : []),
      ...manual.map((entry) => entry.track.id),
      ...automatic.map((entry) => entry.track.id),
    ].filter((id) => !id.startsWith("local:"));

    setSaveState("saving");
    try {
      await libraryController.createPlaylist(title, { trackIds });
      setSaveDraft(null);
      setSaveState("saved");
      window.setTimeout(() => setSaveState("idle"), 2000);
    } catch (error) {
      logInternalError("QueuePanel.saveQueueAsPlaylist failed", error);
      setSaveState("idle");
    }
  };

  const handleStopAfter = (absoluteIndex: number) => {
    playerController.setStopAfterQueueIndex(absoluteIndex);
  };

  const handleGenerateAfter = async (absoluteIndex: number) => {
    setGeneratingIndex(absoluteIndex);
    try {
      await playerController.generateQueueAfter(absoluteIndex);
    } finally {
      setGeneratingIndex(null);
    }
  };

  const handlePlay = (absoluteIndex: number) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    void playerController.playQueueTrackAt(absoluteIndex);
  };

  useEffect(() => {
    const clearSlotShifts = (slots?: Array<{ el: HTMLElement }>) => {
      if (!slots) return;
      for (const slot of slots) {
        slot.el.style.removeProperty("--slot-shift");
      }
    };

    const handlePointerMove = (event: PointerEvent) => {
      const drag = pointerDragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;

      if (!drag.isDragging) {
        const distance = Math.hypot(
          event.clientX - drag.startX,
          event.clientY - drag.startY,
        );
        if (distance < DRAG_SLOP_PX) return;
        drag.isDragging = true;

        // Snapshot untransformed row positions once when drag starts so hit-testing
        // never jitters while surrounding rows smoothly animate out of the way.
        const allSectionEls = Array.from(
          panelRef.current?.querySelectorAll<HTMLElement>("[data-queue-index]") ?? [],
        ).filter((item) => item.dataset.queueSection === drag.section);

        const startScrollTop = panelRef.current?.scrollTop ?? 0;
        drag.startScrollTop = startScrollTop;
        drag.slots = allSectionEls.map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            index: Number(el.dataset.queueIndex),
            centerY: rect.top + rect.height / 2,
            el,
          };
        });
        drag.sourceSlot = drag.slots.findIndex((s) => s.index === drag.sourceIndex);
        const sourceRect = draggedElementRef.current?.getBoundingClientRect();
        drag.rowHeight = sourceRect?.height ?? 56;
        setDraggedIndex(drag.sourceIndex);
      }

      event.preventDefault();
      const scrollDelta = (panelRef.current?.scrollTop ?? drag.startScrollTop) - drag.startScrollTop;
      const translationY = event.clientY - drag.startY + scrollDelta;
      draggedElementRef.current?.style.setProperty(
        "--drag-translation",
        `${translationY}px`,
      );

      const { slots, sourceSlot, rowHeight } = drag;
      if (slots.length <= 1 || sourceSlot < 0) {
        setDropTarget(null);
        return;
      }

      // Compute insertion slot in [0..slots.length] against static row centers.
      const pointerY = event.clientY + scrollDelta;
      let insertAt = slots.length;
      for (let i = 0; i < slots.length; i += 1) {
        if (pointerY < slots[i].centerY) {
          insertAt = i;
          break;
        }
      }

      // Apply smooth --slot-shift to rows between sourceSlot and insertAt so the
      // exact insertion gap visibly opens up.
      for (let i = 0; i < slots.length; i += 1) {
        if (i === sourceSlot) continue;
        let shift = 0;
        if (insertAt < sourceSlot && i >= insertAt && i < sourceSlot) {
          shift = rowHeight;
        } else if (insertAt > sourceSlot + 1 && i > sourceSlot && i < insertAt) {
          shift = -rowHeight;
        }
        if (shift === 0) {
          slots[i].el.style.removeProperty("--slot-shift");
        } else {
          slots[i].el.style.setProperty("--slot-shift", `${shift}px`);
        }
      }

      if (insertAt === sourceSlot || insertAt === sourceSlot + 1) {
        if (dropTargetRef.current !== null) setDropTarget(null);
        return;
      }

      const targetIndex = insertAt < sourceSlot
        ? slots[insertAt].index
        : slots[insertAt - 1].index;
      const insertAfter = insertAt > sourceSlot + 1;
      const firstPos = Number(slots[0].el.dataset.queueIndex) - queueWindowStart - Math.max(queueIndex + 1, 0) + 1;
      const targetPosition = Math.max(1, firstPos + (insertAfter ? insertAt - 1 : insertAt));

      const current = dropTargetRef.current;
      if (
        current?.index === targetIndex
        && current.insertAfter === insertAfter
        && current.targetPosition === targetPosition
      ) {
        return;
      }
      setDropTarget({ index: targetIndex, insertAfter, targetPosition });
    };

    const handlePointerUp = (event: PointerEvent) => {
      const drag = pointerDragRef.current;
      if (!drag || event.pointerId !== drag.pointerId) return;

      const drop = dropTargetRef.current;
      if (drag.isDragging && drop && drop.index !== drag.sourceIndex) {
        playerController.moveQueueTrack(drag.sourceIndex, drop.index, drop.insertAfter);
        suppressClickRef.current = true;
        window.setTimeout(() => {
          suppressClickRef.current = false;
        }, 0);
      }

      clearSlotShifts(drag.slots);
      pointerDragRef.current = null;
      draggedElementRef.current?.style.removeProperty("--drag-translation");
      draggedElementRef.current?.style.removeProperty("will-change");
      captureElementRef.current?.releasePointerCapture?.(event.pointerId);
      draggedElementRef.current = null;
      captureElementRef.current = null;
      setDraggedIndex(null);
      setDropTarget(null);
    };

    window.addEventListener("pointermove", handlePointerMove, { passive: false });
    window.addEventListener("pointerup", handlePointerUp);
    window.addEventListener("pointercancel", handlePointerUp);
    return () => {
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
      window.removeEventListener("pointercancel", handlePointerUp);
    };
  }, [queueIndex, queueWindowStart]);

  const handleTrackPointerDown = (
    event: React.PointerEvent<HTMLButtonElement>,
    absoluteIndex: number,
    section: QueueSection,
  ) => {
    if (event.button !== 0) return;
    const trackItem = event.currentTarget.closest<HTMLElement>("[data-queue-index]");
    if (!trackItem) return;

    pointerDragRef.current = {
      pointerId: event.pointerId,
      sourceIndex: absoluteIndex,
      section,
      startX: event.clientX,
      startY: event.clientY,
      startScrollTop: panelRef.current?.scrollTop ?? 0,
      rowHeight: trackItem.getBoundingClientRect().height || 56,
      sourceSlot: -1,
      slots: [],
      isDragging: false,
    };
    draggedElementRef.current = trackItem;
    captureElementRef.current = event.currentTarget;
    trackItem.style.setProperty("will-change", "transform");
  };

  const renderRows = (entries: QueueEntry[]) =>
    entries.map((entry) => (
      <QueueRow
        key={entry.key}
        entry={entry}
        collapsed={collapsed}
        isMobile={isMobile}
        isDragged={draggedIndex === entry.absoluteIndex}
        dragTargetPosition={
          draggedIndex === entry.absoluteIndex
            ? (dropTarget?.targetPosition ?? entry.position)
            : null
        }
        isStopAfter={stopAfterAbsoluteIndex === entry.absoluteIndex}
        isGenerating={generatingIndex === entry.absoluteIndex}
        dropEdge={
          dropTarget?.index === entry.absoluteIndex
            ? (dropTarget.insertAfter ? "after" : "before")
            : null
        }
        onPlay={handlePlay}
        onRemove={handleRemove}
        onStopAfter={handleStopAfter}
        onGenerateAfter={(index) => void handleGenerateAfter(index)}
        onPointerDown={handleTrackPointerDown}
      />
    ));

  const sectionLabel = (label: string, count: number) =>
    collapsed ? (
      // A hairline instead of a heading: at 76px a word would either truncate or wrap.
      <span
        className="mx-auto my-1.5 h-px w-6 rounded-full bg-border"
        role="separator"
        aria-label={label}
      />
    ) : (
      <div className={cn("flex items-baseline justify-between gap-2 pb-1.5 pt-2.5", isMobile ? "px-4" : "px-2 pb-1.5 pt-1")}>
        <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground/80">
          {label}
        </span>
        <span className="text-[11px] font-medium tabular-nums text-muted-foreground">{count}</span>
      </div>
    );

  return (
    <aside
      ref={panelRef}
      className={cn(
        "flex h-full flex-col overflow-y-auto overscroll-contain",
        // Dragging over rows must not select text or get hijacked by touch scrolling.
        draggedIndex !== null && "select-none touch-none",
      )}
      aria-label="Queue"
    >
      <header
        className={cn(
          "sticky top-0 z-10 flex shrink-0 items-center gap-1",
          isMobile
            ? "bg-background/95 px-4 py-3 backdrop-blur-xl border-b border-white/5 shadow-sm"
            : cn("bg-card", collapsed ? "flex-col px-2 py-2" : "px-3 py-2.5"),
        )}
      >
        {!isMobile && (
          <Tooltip
            side={collapsed ? "left" : "bottom"}
            content={collapsed ? "Expand queue" : "Collapse queue"}
          >
            <button type="button" className={ICON_BUTTON} onClick={toggleQueuePanelCollapsed}>
              {collapsed ? (
                <SquareAltArrowLeftIcon size={22} aria-hidden="true" />
              ) : (
                <SquareAltArrowRightIcon size={22} aria-hidden="true" />
              )}
              <span className="sr-only">{collapsed ? "Expand queue" : "Collapse queue"}</span>
            </button>
          </Tooltip>
        )}

        {!collapsed && (
          <div className="flex min-w-0 flex-1 flex-col">
            <h2 className={cn("font-bold text-foreground truncate", isMobile ? "text-base" : "text-sm font-semibold")}>
              {queueContext?.title
                ? (queueContext.type === "radio" ? queueContext.title : `Playing from ${queueContext.title}`)
                : "Up next"}
            </h2>
            <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
              <span>{upcomingCount === 0 ? "Nothing queued" : `${upcomingCount} songs`}</span>
              {remaining && (
                <>
                  <span className="text-muted-foreground/40">•</span>
                  <ClockIcon size={12} aria-hidden="true" />
                  <span>{remaining}</span>
                </>
              )}
            </p>
          </div>
        )}

        {!collapsed && upcomingCount > 0 && (
          <div className="flex items-center gap-1">
            <Tooltip content="Shuffle what's next">
              <button
                type="button"
                className={cn(ICON_BUTTON, isMobile && "size-8 text-foreground/80 hover:bg-white/10 active:scale-95")}
                onClick={() => playerController.shuffleUpcomingQueue()}
              >
                <ShuffleIcon size={isMobile ? 18 : 16} aria-hidden="true" />
                <span className="sr-only">Shuffle what's next</span>
              </button>
            </Tooltip>
            <Tooltip content="Shuffle the whole playlist">
              <button
                type="button"
                className={cn(ICON_BUTTON, isMobile && "size-8 text-foreground/80 hover:bg-white/10 active:scale-95")}
                onClick={() => playerController.shuffleEntirePlaylist()}
              >
                <ShuffleActiveIcon size={isMobile ? 18 : 16} aria-hidden="true" />
                <span className="sr-only">Shuffle the whole playlist</span>
              </button>
            </Tooltip>
            <Tooltip content="Save the queue as a playlist">
              <button
                type="button"
                className={cn(
                  ICON_BUTTON,
                  isMobile && "size-8 hover:bg-white/10 active:scale-95",
                  saveState === "saved" && "text-primary",
                )}
                onClick={() => setSaveDraft((draft) => (draft === null ? "My queue" : null))}
                aria-expanded={saveDraft !== null}
              >
                {saveState === "saving" ? (
                  <Loader variant="spinner" size={16} />
                ) : saveState === "saved" ? (
                  <CheckIcon size={17} aria-hidden="true" />
                ) : (
                  <PlaylistAddIcon size={17} aria-hidden="true" />
                )}
                <span className="sr-only">Save the queue as a playlist</span>
              </button>
            </Tooltip>
            <Tooltip content="Clear the queue">
              <button
                type="button"
                className={cn(ICON_BUTTON, isMobile && "size-8 hover:bg-white/10 active:scale-95", "hover:text-primary")}
                onClick={() => playerController.clearUpcomingQueue()}
              >
                <TrashIcon size={isMobile ? 18 : 16} aria-hidden="true" />
                <span className="sr-only">Clear the queue</span>
              </button>
            </Tooltip>
          </div>
        )}
      </header>

      {/* Opens under the header so the queue it is about stays in view. */}
      {!collapsed && saveDraft !== null && (
        <div className="mx-2 mb-1 flex shrink-0 flex-col gap-2 rounded-xl bg-card p-2">
          <input
            autoFocus
            value={saveDraft}
            onChange={(event) => setSaveDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void handleSaveQueue();
              if (event.key === "Escape") setSaveDraft(null);
            }}
            aria-label="New playlist name"
            className="w-full min-w-0 rounded-lg bg-background px-2.5 py-1.5 text-sm text-foreground outline-none focus:ring-1 focus:ring-inset focus:ring-border"
          />
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {upcomingCount + (currentTrack ? 1 : 0)} songs
            </span>
            <div className="flex gap-1.5">
              <button
                type="button"
                className="rounded-full px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => setSaveDraft(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saveState === "saving" || !saveDraft.trim()}
                className="rounded-full bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-transform hover:scale-[1.02] active:scale-95 disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => void handleSaveQueue()}
              >
                {saveState === "saving" ? "Saving..." : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* The track playing right now, pinned above the list. Without it the panel opens on a
          list of songs with no anchor — you can see what is next but not what it follows. */}
      {currentTrack && (
        <div
          className={cn(
            "flex shrink-0 items-center transition-colors",
            isMobile
              ? "mx-4 my-2.5 gap-3.5 rounded-2xl bg-white/[0.06] p-3 border border-white/10 shadow-lg backdrop-blur-md"
              : cn(
                  "rounded bg-primary/5",
                  collapsed ? "mx-2 mb-1 justify-center p-1.5" : "mx-2 mb-1 gap-2.5 p-2",
                ),
          )}
        >
          <span className="relative shrink-0">
            <TrackArtwork
              className={cn(
                "rounded-xl shadow-md object-cover",
                isMobile
                  ? "size-14 ring-1 ring-white/20"
                  : (collapsed ? "size-11 rounded" : "size-10 rounded ring-1 ring-primary/60"),
              )}
              size={isMobile ? 120 : (collapsed ? 44 : 40)}
              artworkUrl={currentTrack.artworkUrl}
              iconSize={isMobile ? 24 : (collapsed ? 20 : 18)}
            />
            {isPlaying && (
              <span
                className="absolute inset-0 grid place-items-center rounded-xl bg-background/60 backdrop-blur-[2px]"
                aria-hidden="true"
              >
                <MusicVisualizer
                  bars={4}
                  className="[--music-gap:2px] [--music-height:16px] [--music-width:20px]"
                />
              </span>
            )}
          </span>

          {!collapsed && (
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-[10px] font-bold uppercase tracking-widest text-primary">
                {isPlaying ? "Now Playing" : "Paused"}
              </span>
              <span className={cn("truncate font-semibold text-foreground", isMobile ? "text-base" : "text-sm font-medium")}>
                {currentTrack.title}
              </span>
              <ArtistLinks
                className={cn("truncate text-muted-foreground", isMobile ? "text-xs mt-0.5" : "text-xs")}
                artists={currentTrack.artists}
                fallback={currentTrack.artist}
              />
            </span>
          )}
        </div>
      )}

      {upcomingCount === 0 ? (
        collapsed ? null : (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <p className="text-sm font-medium text-muted-foreground">
              Nothing queued
            </p>
            <p className="mt-1 text-xs text-muted-foreground/60">
              Songs you add with &ldquo;Play next&rdquo; will appear here.
            </p>
          </div>
        )
      ) : (
        <div className={cn("flex flex-col gap-1", isMobile ? "px-2 pb-24" : (collapsed ? "px-1.5 pb-2" : "px-2 pb-2"))}>
          {manual.length > 0 && (
            <>
              {sectionLabel("Added by you", manual.length)}
              {renderRows(manual)}
            </>
          )}
          {automatic.length > 0 && (
            <>
              {manual.length > 0 && sectionLabel(
                queueContext?.title
                  ? (queueContext.type === "radio" ? "Up next" : `From ${queueContext.title}`)
                  : "Up next",
                automatic.length,
              )}
              {renderRows(automatic.slice(0, visibleAutomaticCount))}
              {automatic.length > visibleAutomaticCount && (
                <ShowMoreQueueButton
                  collapsed={collapsed}
                  remaining={automatic.length - visibleAutomaticCount}
                  onClick={() =>
                    setVisibleAutomaticCount((count) => count + AUTOMATIC_PAGE_SIZE)}
                />
              )}
            </>
          )}
        </div>
      )}

      {!isMobile && !collapsed && (
        <button
          type="button"
          className="mx-2 mb-2 mt-auto shrink-0 rounded py-1.5 text-xs text-muted-foreground transition-colors hover:bg-card hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          onClick={onClose}
        >
          Hide queue
        </button>
      )}
    </aside>
  );
}
