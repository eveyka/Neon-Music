import {
  memo,
  useCallback,
  useRef,
  type ComponentPropsWithoutRef,
  type MouseEvent,
  type ReactNode,
  type TouchEvent,
} from "react";
import { cn } from "@/lib/utils";
import { propsEqualIgnoringHandlers } from "../../internal/propsEqual";
import { Tooltip } from "@/components/motion/tooltip";
import { CheckActiveIcon, CheckIcon, DislikeActiveIcon, DislikeIcon, DownloadIcon, HeartActiveIcon, HeartIcon, ListIcon, MenuDotsIcon, PlaylistAddIcon, PlayActiveIcon } from "@/ui/icons";
import { Loader, MusicVisualizer } from "@/components/motion/loader";
import {
  getOfflineStatus,
  queueDownload,
  removeDownload,
  useOfflineSelector,
} from "../../player/offlineStore";
import type { Track, TrackRating } from "../../datasource/types";
import { libraryController, playerController, useLibrarySelector, useTrackLiked } from "../../player/playerStore";
import { isMobileDevice } from "../platform";
import { triggerLightHaptic } from "../utils/haptics";
import { useTrackContextMenu } from "./TrackContextMenu";
import { ArtistLinks } from "./ArtistLinks";
import { TrackArtwork } from "./TrackArtwork";

/**
 * Anything else a caller needs on the underlying button — the playlist page attaches
 * pointer handlers and a data attribute here for drag-reorder. `onClick` and `onContextMenu`
 * are owned by this component, so they are excluded to keep one source of truth.
 */
type PassthroughButtonProps = Omit<
  ComponentPropsWithoutRef<"button">,
  "onClick" | "onContextMenu" | "onSelect" | "children" | "className" | "type"
>;

interface TrackRowProps extends PassthroughButtonProps {
  track: Track;
  /** Zero-based; rendered as the 1-based position. */
  index: number;
  /** This is the track the player is on, whether or not it is currently advancing. */
  isCurrent: boolean;
  /** Current *and* actually playing — drives the level meter over the static glyph. */
  isPlaying: boolean;
  onSelect: (event: MouseEvent<HTMLElement>) => void;
  onContextMenu?: (event: MouseEvent<HTMLElement>) => void;
  /** Shows a quick "add to playlist" affordance on hover. Omit to hide it. */
  onQuickAdd?: () => void;
  /** Shows a quick "add to queue" affordance on hover. Omit to hide it. */
  onQuickAddToQueue?: () => void;
  /** Shows a download-for-offline toggle. Omit on rows where it makes no sense. */
  showDownload?: boolean;
  /** Shows like/dislike. Omit where a rating makes no sense, e.g. local-only lists. */
  showRating?: boolean;
  /** Part of a multi-selection. Swaps the index column for a checkbox. */
  isSelected?: boolean;
  /** True while any row in the list is selected, so every row shows its checkbox. */
  isSelectionActive?: boolean;
  onToggleSelected?: () => void;
  /** Album pages repeat one cover on every row, so they opt out. */
  showArtwork?: boolean;
  /**
   * Shows the album as its own column, between the title and the trailing actions.
   *
   * Off by default and off inside an album: every row would repeat the page's own title. It is
   * for the mixed lists — playlists, search, history — where the album is the fact that tells
   * two versions of the same song apart.
   */
  showAlbum?: boolean;
  /** Hides the artist whose page we are already on. */
  suppressArtistId?: string;
  /** Right-aligned extras — play counts, durations, remove buttons. */
  trailing?: ReactNode;
  className?: string;
  /** Rendered inside the row: drag indicators and the like. */
  children?: ReactNode;
  /** Hides the row number (#1, #2…) while keeping the play/visualizer slot. */
  hideIndex?: boolean;
  /** Whether the artist name link is clickable inside the row (default: true). */
  interactiveArtist?: boolean;
}

/**
 * Download-for-offline toggle.
 *
 * Unlike the other hover actions this one stays visible once a track is downloaded — that is
 * state you need to see without hovering, the same reasoning as the queue's stop marker.
 */
function DownloadAction({ track }: { track: Track }) {
  // Subscribing to specific track status rather than whole offline state keeps download churn
  // from re-rendering the whole 500-row list while downloads stream.
  const status = useOfflineSelector((_s) => getOfflineStatus(track.id));
  const isDownloading = status === "downloading";
  const progress = useOfflineSelector((s) => (s.downloadingId === track.id ? s.progress : null));

  if (track.source === "local") return null;

  const label = status === "ready"
    ? `Remove ${track.title} from downloads`
    : `Download ${track.title}`;

  return (
    <Tooltip content={status === "ready" ? "Downloaded — click to remove" : "Download"}>
      <span
        role="button"
        tabIndex={0}
        aria-label={label}
        aria-pressed={status === "ready"}
        className={cn(
          "grid shrink-0 place-items-center rounded-full transition",
          // The percent readout needs more room than a glyph, so the slot widens only while
          // it is showing rather than reserving the space on every row forever.
          isDownloading ? "h-8 w-12" : "size-8",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          status === "ready"
            ? "text-primary opacity-100"
            : "hidden md:grid text-muted-foreground opacity-0 hover:bg-background hover:text-foreground group-hover/row:opacity-100 focus:opacity-100",
          (status === "queued" || status === "downloading") && "grid opacity-100",
          status === "failed" && "grid text-destructive opacity-100",
        )}
        onClick={(event) => {
          event.stopPropagation();
          if (status === "ready") void removeDownload(track.id);
          else queueDownload(track);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          if (status === "ready") void removeDownload(track.id);
          else queueDownload(track);
        }}
      >
        {isDownloading ? (
          /* Fed by the real byte count streamed from Rust. When the response has no
             Content-Length the store reports null and this falls back to the sweeping
             animation, which is honest about not knowing. */
          <Loader
            variant="percent"
            size={18}
            value={progress ?? undefined}
            label={`Downloading ${track.title}`}
          />
        ) : status === "queued" ? (
          <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
        ) : status === "ready" ? (
          <CheckActiveIcon size={16} aria-hidden="true" />
        ) : (
          <DownloadIcon size={16} aria-hidden="true" />
        )}
      </span>
    </Tooltip>
  );
}

/**
 * A hover action inside the row.
 *
 * A span with role="button" rather than a <button>: the row itself is a button, and nesting
 * one inside another is invalid and gets flattened by the parser. The click must not fall
 * through either, or "add to queue" would also start the song playing.
 */
function QuickAction({
  label,
  tooltip,
  onActivate,
  children,
}: {
  label: string;
  tooltip: string;
  onActivate: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip content={tooltip}>
      <span
        role="button"
        tabIndex={0}
        aria-label={label}
        className={cn(
          "grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground",
          "opacity-0 transition hover:bg-background hover:text-foreground",
          "group-hover/row:opacity-100 focus:opacity-100",
          "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        )}
        onClick={(event) => {
          event.stopPropagation();
          onActivate();
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          onActivate();
        }}
      >
        {children}
      </span>
    </Tooltip>
  );
}

/**
 * Like and dislike, as a pair.
 *
 * Shown together rather than as one cycling control: a rating has three states, and a single
 * button that walks like → dislike → none makes the user guess where they are in the cycle.
 * Two buttons say what they will do and which one is active.
 *
 * The active one stays visible when set — hiding a rating until hover would mean you cannot see
 * what you rated without hunting for it — while the inactive one appears on hover like the
 * other row actions.
 */
function RatingActions({ track }: { track: Track }) {
  const { rateTrack } = useTrackContextMenu();
  const rating = useLibrarySelector(() => libraryController.getTrackRating(track.id));
  const isPending = useLibrarySelector((s) => s.pendingLikeTrackIds.has(track.id));

  // Local files have no YouTube rating to set, and a signed-out session has nowhere to put one.
  if (track.source === "local") return null;

  const button = (target: Exclude<TrackRating, "none">, icon: ReactNode, label: string) => {
    const isActive = rating === target;
    return (
      <Tooltip content={isActive ? `Undo ${label.toLowerCase()}` : label}>
        <span
          role="button"
          tabIndex={0}
          aria-label={isActive ? `Undo ${label.toLowerCase()} for ${track.title}` : `${label} ${track.title}`}
          aria-pressed={isActive}
          aria-busy={isPending}
          className={cn(
            "grid size-8 shrink-0 place-items-center rounded-full transition",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            isPending && "pointer-events-none opacity-50",
            isActive
              ? "text-primary opacity-100"
              : "hidden md:grid text-muted-foreground opacity-0 hover:bg-background hover:text-foreground group-hover/row:opacity-100 focus:opacity-100",
          )}
          onClick={(event) => {
            event.stopPropagation();
            // Pressing the active rating clears it, which is the only way back to neutral.
            void rateTrack(track, isActive ? "none" : target);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault();
            event.stopPropagation();
            void rateTrack(track, isActive ? "none" : target);
          }}
        >
          {icon}
        </span>
      </Tooltip>
    );
  };

  return (
    <span className="flex shrink-0 items-center">
      {button(
        "like",
        rating === "like" ? <HeartActiveIcon size={17} /> : <HeartIcon size={17} />,
        "Like",
      )}
      {button(
        "dislike",
        rating === "dislike" ? <DislikeActiveIcon size={17} /> : <DislikeIcon size={17} />,
        "Dislike",
      )}
    </span>
  );
}

/**
 * One track in a list, shared by the playlist, album and artist pages.
 *
 * Those three had drifted into three different rows — only one showed artwork, only one
 * showed what was playing, and each styled its title differently. Sharing them means the
 * now-playing treatment is defined once and cannot fall out of sync again.
 *
 * Memoised on purpose. The lists subscribe to player state so they can mark the current
 * track, which re-renders the list on every track change; without this, a 500-row playlist
 * would rebuild every row to repaint two of them.
 *
 * The memo only started working when the handlers stopped being compared. Every call site
 * passes inline arrows — `onSelect={(e) => playSong(track, index, e)}` and four more — so all
 * five differed on every render and the default comparison never once returned true. The
 * handlers are now invoked through a ref refreshed on each render, which makes their identity
 * irrelevant: they only ever fire from events, long after the render that supplied them.
 *
 * `trailing` and `children` are still compared, and a call site passing fresh JSX for either
 * will still re-render its rows. That is honest — those are content, not callbacks.
 */
/**
 * The explicit-content stamp.
 *
 * A muted square rather than the brand accent: it is a content warning, not a feature, and
 * in red it would read as the app drawing attention to the song rather than labelling it.
 * The letter is decorative — the accessible name is the full word, since "E" read aloud on
 * its own means nothing.
 */
function ExplicitBadge() {
  return (
    <span
      title="Explicit"
      aria-label="Explicit"
      role="img"
      className="grid size-[15px] shrink-0 place-items-center rounded-[3px] bg-muted-foreground/85 text-[10px] font-bold leading-none text-background"
    >
      <span aria-hidden="true">E</span>
    </span>
  );
}

/** Shared by the always-on slot and the hover affordance, so the two cannot drift apart. */
function SelectionCheckbox({
  title,
  isSelected,
  onToggle,
}: {
  title: string;
  isSelected: boolean;
  onToggle: () => void;
}) {
  return (
    <span
      role="checkbox"
      aria-checked={isSelected}
      tabIndex={0}
      aria-label={`Select ${title}`}
      className={cn(
        "grid size-6 shrink-0 place-items-center rounded-md border transition-colors",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        isSelected
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border text-transparent hover:border-muted-foreground",
      )}
      onClick={(event) => {
        // Without this the row's own click handler also fires and starts playback.
        event.stopPropagation();
        onToggle();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        event.stopPropagation();
        onToggle();
      }}
    >
      <CheckIcon size={14} aria-hidden="true" />
    </span>
  );
}

export const TrackRow = memo(function TrackRow({
  track,
  index,
  isCurrent,
  isPlaying,
  onSelect,
  onContextMenu,
  onQuickAdd,
  onQuickAddToQueue,
  showDownload = false,
  showRating = false,
  isSelected = false,
  isSelectionActive = false,
  onToggleSelected,
  showArtwork = true,
  showAlbum = false,
  suppressArtistId,
  trailing,
  className,
  children,
  hideIndex = false,
  interactiveArtist = true,
  ...buttonProps
}: TrackRowProps) {
  /*
   * The handlers, read at call time instead of captured at render time.
   *
   * This is what lets `trackRowPropsEqual` ignore their identity: the wrappers below never
   * change, but always reach the newest closure, so a row that skipped a render still acts on
   * current state when you click it.
   */
  // Stable across renders (the provider memoizes it), so reading it here costs the memo nothing.
  const { openAlbumForTrack, toggleTrackLike } = useTrackContextMenu();
  const isLiked = useTrackLiked(isMobileDevice ? track.id : undefined);
  const handlersRef = useRef({
    onSelect,
    onContextMenu,
    onQuickAdd,
    onQuickAddToQueue,
    onToggleSelected,
    toggleTrackLike,
  });
  handlersRef.current = {
    onSelect,
    onContextMenu,
    onQuickAdd,
    onQuickAddToQueue,
    onToggleSelected,
    toggleTrackLike,
  };

  // Mobile horizontal swipe refs (zero React re-renders during touchmove)
  const rowSurfaceRef = useRef<HTMLDivElement | null>(null);
  const leftActionRef = useRef<HTMLDivElement | null>(null);
  const rightActionRef = useRef<HTMLDivElement | null>(null);
  const touchStartXRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);
  const currentOffsetRef = useRef<number>(0);
  const isHorizontalSwipeRef = useRef<boolean | null>(null);
  const swipeHapticFiredRef = useRef<boolean>(false);
  const suppressClickRef = useRef<boolean>(false);

  const resetSwipeState = useCallback((animate: boolean) => {
    const surface = rowSurfaceRef.current;
    if (surface) {
      surface.style.transition = animate
        ? "transform 220ms cubic-bezier(0.22, 1, 0.36, 1)"
        : "none";
      surface.style.transform = "translate3d(0, 0, 0)";
      surface.style.backgroundColor = "";
      surface.style.willChange = animate ? "auto" : "transform";
    }
    if (leftActionRef.current) {
      leftActionRef.current.style.transition = animate ? "opacity 160ms ease-out" : "none";
      leftActionRef.current.style.opacity = "0";
    }
    if (rightActionRef.current) {
      rightActionRef.current.style.transition = animate ? "opacity 160ms ease-out" : "none";
      rightActionRef.current.style.opacity = "0";
    }
  }, []);

  const handleRowTouchStart = useCallback(
    (e: TouchEvent<HTMLDivElement>) => {
      playerController.warmTrack(track);
      if (!isMobileDevice || isSelectionActive || e.touches.length === 0) return;
      touchStartXRef.current = e.touches[0].clientX;
      touchStartYRef.current = e.touches[0].clientY;
      currentOffsetRef.current = 0;
      isHorizontalSwipeRef.current = null;
      swipeHapticFiredRef.current = false;
      if (rowSurfaceRef.current) {
        rowSurfaceRef.current.style.transition = "none";
        rowSurfaceRef.current.style.willChange = "transform";
      }
    },
    [track, isSelectionActive],
  );

  const handleRowTouchMove = useCallback((e: TouchEvent<HTMLDivElement>) => {
    if (!isMobileDevice || touchStartXRef.current === null || touchStartYRef.current === null) return;
    if (e.touches.length === 0) return;

    const deltaX = e.touches[0].clientX - touchStartXRef.current;
    const deltaY = e.touches[0].clientY - touchStartYRef.current;

    if (isHorizontalSwipeRef.current === null) {
      if (Math.abs(deltaX) > 10 && Math.abs(deltaX) > Math.abs(deltaY) + 4) {
        isHorizontalSwipeRef.current = true;
        if (rowSurfaceRef.current) {
          rowSurfaceRef.current.style.backgroundColor = "#111116";
        }
      } else if (Math.abs(deltaY) > 8) {
        isHorizontalSwipeRef.current = false;
        return;
      } else {
        return;
      }
    }

    if (isHorizontalSwipeRef.current !== true) return;

    // Damp past 64px threshold and clamp strictly to ±96px
    const sign = deltaX < 0 ? -1 : 1;
    const abs = Math.abs(deltaX);
    const dampedAbs = abs <= 64 ? abs : Math.min(96, 64 + (abs - 64) * 0.35);
    const clamped = sign * dampedAbs;
    currentOffsetRef.current = clamped;

    if (dampedAbs >= 64 && !swipeHapticFiredRef.current) {
      swipeHapticFiredRef.current = true;
      triggerLightHaptic();
    }

    if (rowSurfaceRef.current) {
      rowSurfaceRef.current.style.transform = `translate3d(${clamped}px, 0, 0)`;
    }

    if (clamped > 0) {
      if (leftActionRef.current) {
        leftActionRef.current.style.transition = "none";
        leftActionRef.current.style.opacity = String(Math.min(1, Math.max(0.15, clamped / 64)));
      }
      if (rightActionRef.current) {
        rightActionRef.current.style.transition = "none";
        rightActionRef.current.style.opacity = "0";
      }
    } else if (clamped < 0) {
      if (rightActionRef.current) {
        rightActionRef.current.style.transition = "none";
        rightActionRef.current.style.opacity = String(Math.min(1, Math.max(0.15, Math.abs(clamped) / 64)));
      }
      if (leftActionRef.current) {
        leftActionRef.current.style.transition = "none";
        leftActionRef.current.style.opacity = "0";
      }
    }
  }, []);

  const handleRowTouchEnd = useCallback(() => {
    if (!isMobileDevice || touchStartXRef.current === null) return;
    const offset = currentOffsetRef.current;
    const isHorizontal = isHorizontalSwipeRef.current;
    const hapticFired = swipeHapticFiredRef.current;

    touchStartXRef.current = null;
    touchStartYRef.current = null;
    currentOffsetRef.current = 0;
    isHorizontalSwipeRef.current = null;
    swipeHapticFiredRef.current = false;

    if (isHorizontal) {
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 350);

      if (offset >= 64) {
        if (!hapticFired) triggerLightHaptic();
        playerController.playNext(track);
      } else if (offset <= -64) {
        if (!hapticFired) triggerLightHaptic();
        void handlersRef.current.toggleTrackLike(track);
      }
    }

    resetSwipeState(true);
  }, [track, resetSwipeState]);

  const handleRowTouchCancel = useCallback(() => {
    if (!isMobileDevice || touchStartXRef.current === null) return;
    touchStartXRef.current = null;
    touchStartYRef.current = null;
    currentOffsetRef.current = 0;
    isHorizontalSwipeRef.current = null;
    swipeHapticFiredRef.current = false;
    resetSwipeState(true);
  }, [resetSwipeState]);

  const lastSelectTimeRef = useRef(0);
  const handleSelect = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      const now = Date.now();
      if (now - lastSelectTimeRef.current < 450) return;
      lastSelectTimeRef.current = now;
      handlersRef.current.onSelect(event);
    },
    [],
  );
  const handleContextMenu = useCallback(
    (event: MouseEvent<HTMLElement>) => handlersRef.current.onContextMenu?.(event),
    [],
  );
  const handleQuickAdd = useCallback(() => handlersRef.current.onQuickAdd?.(), []);
  const handleQuickAddToQueue = useCallback(
    () => handlersRef.current.onQuickAddToQueue?.(),
    [],
  );
  const handleToggleSelected = useCallback(() => handlersRef.current.onToggleSelected?.(), []);

  /* Whether this list does multi-select at all. Browse and search rows do not pass a handler,
     and must keep their play-on-hover glyph rather than gain a checkbox that does nothing. */
  const canSelect = Boolean(onToggleSelected);

  const rowContent = (
    <>
      {children}

      {/* While a selection is open the index column becomes a checkbox. It replaces the
          number rather than sitting beside it so the row width never changes — a list that
          reflows the moment you select something is unusable for range-selecting. */}
      {isSelectionActive && canSelect ? (
        <SelectionCheckbox
          title={track.title}
          isSelected={isSelected}
          onToggle={handleToggleSelected}
        />
      ) : !hideIndex ? (
        /* The position number is only useful until you have decided to act on the row, so it
            gives way to a play glyph on hover — and to a level meter once this row is the one
            playing. All three share the slot, so the row never reflows between states. */
        <span className="relative w-6 sm:w-7 shrink-0 text-center text-xs font-semibold tabular-nums text-muted-foreground/75">
          {/* Number */}
          <span
            className={cn(
              "transition-opacity",
              isCurrent ? "opacity-0" : "group-hover/row:opacity-0",
            )}
          >
            {index + 1}
          </span>

          {/*
            On a list that supports multi-select, hover offers the checkbox instead of the play
            glyph.
          */}
          {!isCurrent && canSelect && (
            <span className="absolute inset-0 grid place-items-center opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100">
              <SelectionCheckbox
                title={track.title}
                isSelected={isSelected}
                onToggle={handleToggleSelected}
              />
            </span>
          )}

          {!isCurrent && !canSelect && (
            <PlayActiveIcon
              size={14}
              className="absolute inset-0 m-auto opacity-0 transition-opacity group-hover/row:opacity-100"
              aria-hidden="true"
            />
          )}

          {isCurrent && (
            <span className="absolute inset-0 flex items-center justify-center text-primary" aria-hidden="true">
              {isPlaying ? (
                <MusicVisualizer
                  bars={4}
                  className="[--music-gap:2px] [--music-height:13px] [--music-width:17px]"
                />
              ) : (
                <PlayActiveIcon size={14} className="text-primary fill-primary" />
              )}
            </span>
          )}
        </span>
      ) : null}

      {showArtwork ? (
        <div className="relative size-11 sm:size-12 shrink-0 overflow-hidden rounded-[10px] sm:rounded-xl ring-1 ring-white/10 shadow-xs">
          <TrackArtwork
            className="size-full object-cover"
            size={48}
            artworkUrl={track.artworkUrl}
            iconSize={20}
          />
          {hideIndex && isCurrent && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/60">
              {isPlaying ? (
                <MusicVisualizer
                  bars={3}
                  className="[--music-gap:2px] [--music-height:12px] [--music-width:14px]"
                />
              ) : (
                <PlayActiveIcon size={16} className="text-white fill-white" />
              )}
            </div>
          )}
        </div>
      ) : null}

      <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
        {/*
          The badge sits beside the title rather than inside it: as a sibling it keeps its
          own width while `truncate` eats the title, so a long name shortens instead of
          pushing the stamp out of the row.
        */}
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "truncate text-sm sm:text-[15px] font-semibold leading-snug",
              isCurrent ? "text-primary font-bold" : "text-foreground",
            )}
          >
            {track.title}
          </span>
          {track.isExplicit && <ExplicitBadge />}
        </span>
        <ArtistLinks
          className="truncate text-xs text-muted-foreground/80 font-medium leading-none"
          artists={track.artists}
          fallback={track.artist}
          suppressArtistId={suppressArtistId}
          interactive={interactiveArtist}
        />
      </span>

      {/*
        Album column. Hidden below `lg` rather than allowed to shrink: at narrow widths it
        would win space from the title, which is the one thing every row needs to stay
        readable. `basis-0` keeps it from claiming more than its share of a wide row.
      */}
      {showAlbum && (
        <span className="hidden min-w-0 flex-1 basis-0 truncate text-xs text-muted-foreground lg:block">
          {track.album
            ? (openAlbumForTrack && track.source !== "local" ? (
              /*
                A span with role="link", not an anchor or a button: the row itself is a
                <button>, and nesting interactive elements is invalid markup that the parser
                flattens. Same treatment ArtistLinks gives artist names, and the pointerdown
                has to stop too or the row's drag-reorder claims the gesture.
              */
              <span
                role="link"
                tabIndex={0}
                className="cursor-pointer rounded-sm underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onPointerDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  openAlbumForTrack(track);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  openAlbumForTrack(track);
                }}
              >
                {track.album}
              </span>
            ) : track.album)
            : ""}
        </span>
      )}

      {/* Trailing action icons group: Heart, Download, Quick actions, Trailing content, 3 dots menu */}
      <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
        {showRating && <RatingActions track={track} />}
        {showDownload && <DownloadAction track={track} />}

        {(onQuickAddToQueue || onQuickAdd) && (
          <span className="hidden md:flex shrink-0 items-center gap-0.5">
            {onQuickAddToQueue && (
              <QuickAction
                label={`Add ${track.title} to the queue`}
                tooltip="Add to queue"
                onActivate={handleQuickAddToQueue}
              >
                <ListIcon size={17} aria-hidden="true" />
              </QuickAction>
            )}
            {onQuickAdd && (
              <QuickAction
                label={`Add ${track.title} to a playlist`}
                tooltip="Add to playlist"
                onActivate={handleQuickAdd}
              >
                <PlaylistAddIcon size={17} aria-hidden="true" />
              </QuickAction>
            )}
          </span>
        )}

        {trailing}

        {/* Touch-friendly More options button on mobile */}
        {onContextMenu && (
          <span
            role="button"
            tabIndex={0}
            aria-label={`More options for ${track.title}`}
            className="flex size-8.5 shrink-0 items-center justify-center rounded-full text-muted-foreground/80 transition-all hover:text-foreground active:scale-90 active:bg-white/15 hover:bg-white/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:hidden"
            onClick={(event) => {
              event.stopPropagation();
              handleContextMenu(event);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              handleContextMenu({
                preventDefault: () => {},
                stopPropagation: () => {},
                clientX: Math.round(rect.left + rect.width / 2),
                clientY: Math.round(rect.bottom),
                currentTarget: event.currentTarget,
              } as unknown as MouseEvent<HTMLElement>);
            }}
          >
            <MenuDotsIcon size={16} aria-hidden="true" className="rotate-90" />
          </span>
        )}
      </div>

      {/* Announced to screen readers only; the meter above is decorative. */}
      {isCurrent ? (
        <span className="sr-only">{isPlaying ? "Now playing" : "Paused"}</span>
      ) : null}
    </>
  );

  const rowClassName = cn(
    "group/row relative flex w-full cursor-pointer items-center gap-2.5 sm:gap-3 px-3 py-2 sm:px-3.5 sm:py-2.5 text-left rounded-xl sm:rounded-2xl",
    !isMobileDevice && "[content-visibility:auto] [contain-intrinsic-size:auto_58px]",
    "border transition-[transform,opacity,background-color,border-color] duration-100 ease-out active:scale-[0.985] active:opacity-85 focus-visible:outline-none focus-visible:ring-2",
    "focus-visible:ring-inset focus-visible:ring-ring select-none shadow-xs",
    isCurrent
      ? "bg-primary/[0.10] border-primary/35 shadow-[0_4px_16px_rgba(255,40,70,0.12)] ring-1 ring-primary/20"
      : isSelected
        ? "bg-primary/[0.15] border-primary/40 shadow-sm"
        : "bg-white/[0.035] border-white/[0.06] hover:bg-white/[0.07] hover:border-white/[0.12]",
    className,
  );

  if (!isMobileDevice) {
    return (
      <div
        {...(buttonProps as React.HTMLAttributes<HTMLDivElement>)}
        role="button"
        tabIndex={0}
        onClick={handleSelect}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          handleSelect(event as unknown as MouseEvent<HTMLElement>);
        }}
        onMouseEnter={() => playerController.warmTrack(track)}
        onTouchStart={() => playerController.warmTrack(track)}
        onContextMenu={onContextMenu ? handleContextMenu : undefined}
        aria-current={isCurrent ? "true" : undefined}
        className={rowClassName}
      >
        {rowContent}
      </div>
    );
  }

  return (
    <div className="relative overflow-hidden rounded-xl sm:rounded-2xl touch-pan-y [content-visibility:auto] [contain-intrinsic-size:auto_58px]">
      {/* Swipe Right Action Strip: Play Next */}
      <div
        ref={leftActionRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 left-0 flex w-28 items-center justify-start gap-1.5 bg-emerald-600/95 pl-3.5 text-xs font-semibold text-white opacity-0"
      >
        <ListIcon size={17} />
        <span>Play Next</span>
      </div>

      {/* Swipe Left Action Strip: Like / Unlike */}
      <div
        ref={rightActionRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-y-0 right-0 flex w-28 items-center justify-end gap-1.5 bg-rose-600/95 pr-3.5 text-xs font-semibold text-white opacity-0"
      >
        <span>{isLiked ? "Unlike" : "Like"}</span>
        {isLiked ? <HeartActiveIcon size={17} /> : <HeartIcon size={17} />}
      </div>

      <div
        {...(buttonProps as React.HTMLAttributes<HTMLDivElement>)}
        ref={rowSurfaceRef}
        role="button"
        tabIndex={0}
        onClick={handleSelect}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          handleSelect(event as unknown as MouseEvent<HTMLElement>);
        }}
        onMouseEnter={() => playerController.warmTrack(track)}
        onTouchStart={handleRowTouchStart}
        onTouchMove={handleRowTouchMove}
        onTouchEnd={handleRowTouchEnd}
        onTouchCancel={handleRowTouchCancel}
        onContextMenu={onContextMenu ? handleContextMenu : undefined}
        aria-current={isCurrent ? "true" : undefined}
        className={cn(rowClassName, "relative z-10 transform-gpu")}
      >
        {rowContent}
      </div>
    </div>
  );
}, propsEqualIgnoringHandlers);
