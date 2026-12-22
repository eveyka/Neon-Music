import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { shuffleTracks } from "../../player/shuffleTracks";
import { cn } from "@/lib/utils";
import {
  AlbumActiveIcon,
  CloseIcon,
  HeartActiveIcon,
  HeartIcon,
  ListIcon,
  MusicNoteActiveIcon,
  PlayActiveIcon,
  PlaylistActiveIcon,
  SearchIcon,
  ShuffleIcon,
  UserActiveIcon,
} from "@/ui/icons";
import { SpinnerSteps } from "@/components/motion/loader";
import type {
  Album,
  Artist,
  Playlist,
  SearchCategory,
  SearchResults,
  SearchTopResult,
  Track,
} from "../../datasource/types";
import {
  libraryController,
  useTrackLiked,
  type PlayerControllerActions,
} from "../../player/playerStore";
import { triggerLightHaptic } from "../utils/haptics";
import { useNowPlaying } from "../hooks/useNowPlaying";
import { AlbumCard } from "../components/AlbumCard";
import { ArtistLinks } from "../components/ArtistLinks";
import { TrackArtwork } from "../components/TrackArtwork";
import { TrackRow } from "../components/TrackRow";
import { TrackListSkeleton, AlbumGridSkeleton } from "../components/Skeleton";
import { usePlaylistContextMenu } from "../components/PlaylistContextMenu";
import { useTrackContextMenu } from "../components/TrackContextMenu";
import { useIsMobile } from "../hooks/useIsMobile";

type SelectableItem =
  | { kind: "track"; track: Track }
  | { kind: "artist"; artist: Artist }
  | { kind: "album"; album: Album }
  | { kind: "playlist"; playlist: Playlist };

type SearchScope = "all" | "songs" | "videos" | "artists" | "albums" | "playlists";

const SCOPES: Array<{
  value: SearchScope;
  label: string;
  field: keyof Pick<SearchResults, "artists" | "tracks" | "albums" | "playlists">;
  category?: SearchCategory;
}> = [
  { value: "all", label: "All", field: "tracks" },
  { value: "songs", label: "Songs", field: "tracks", category: "song" },
  { value: "videos", label: "Videos", field: "tracks", category: "video" },
  { value: "artists", label: "Artists", field: "artists", category: "artist" },
  { value: "albums", label: "Albums", field: "albums", category: "album" },
  { value: "playlists", label: "Playlists", field: "playlists", category: "playlist" },
];

const EMPTY_RESULTS: SearchResults = { artists: [], tracks: [], albums: [], playlists: [] };

function selectableKey(item: SelectableItem): string {
  if (item.kind === "track") return `track:${item.track.id}`;
  if (item.kind === "artist") return `artist:${item.artist.id}`;
  if (item.kind === "album") return `album:${item.album.id}`;
  return `playlist:${item.playlist.id}`;
}

function topResultToSelectable(top: SearchTopResult): SelectableItem {
  if (top.kind === "track") return { kind: "track", track: top.item };
  if (top.kind === "artist") return { kind: "artist", artist: top.item };
  if (top.kind === "album") return { kind: "album", album: top.item };
  return { kind: "playlist", playlist: top.item };
}

function buildFlatItems(
  hero: SearchTopResult | null,
  visibleTracks: Track[],
  artists: Artist[],
  albums: Album[],
  playlists: Playlist[],
): SelectableItem[] {
  const items: SelectableItem[] = [];
  if (hero) items.push(topResultToSelectable(hero));
  for (const track of visibleTracks) items.push({ kind: "track", track });
  for (const artist of artists) items.push({ kind: "artist", artist });
  for (const album of albums) items.push({ kind: "album", album });
  for (const playlist of playlists) items.push({ kind: "playlist", playlist });
  return items;
}

const TopResultLikeButton = memo(function TopResultLikeButton({
  track,
  onToggle,
}: {
  track: Track;
  onToggle: (track: Track) => void;
}) {
  const isLiked = useTrackLiked(track.id);
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        triggerLightHaptic();
        onToggle(track);
      }}
      aria-label={isLiked ? `Unlike ${track.title}` : `Like ${track.title}`}
      aria-pressed={isLiked}
      className={cn(
        "flex size-9 items-center justify-center rounded-full border transition-[transform,background-color,color] active:scale-90",
        isLiked
          ? "bg-primary/20 border-primary/40 text-primary"
          : "bg-white/[0.08] border-white/15 text-white/80 hover:bg-white/[0.14] hover:text-white",
      )}
    >
      {isLiked ? <HeartActiveIcon size={17} /> : <HeartIcon size={17} />}
    </button>
  );
});

function ArtistGridSkeleton({ count = 6 }: { count?: number }) {
  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:[grid-template-columns:repeat(auto-fill,minmax(10.5rem,1fr))]">
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className="flex flex-col items-center gap-2.5 rounded-2xl bg-card/25 p-4 border border-border/20 animate-pulse"
        >
          <div
            className="size-24 sm:size-28 rounded-full bg-foreground/10"
            style={{ animationDelay: `${index * 60}ms` }}
          />
          <div
            className="h-4 w-24 rounded-md bg-foreground/10 mt-1"
            style={{ animationDelay: `${index * 60}ms` }}
          />
          <div
            className="h-3 w-16 rounded-md bg-foreground/10"
            style={{ animationDelay: `${index * 60}ms` }}
          />
        </div>
      ))}
    </div>
  );
}

export const SearchResultsPage = memo(function SearchResultsPage({
  query,
  results,
  isLoading,
  playerController,
  onPlayTrack,
  onOpenArtist,
  onOpenAlbum,
  onOpenPlaylist,
  onEditSearch,
  onClearSearch,
}: {
  query: string;
  results: SearchResults;
  isLoading: boolean;
  playerController: PlayerControllerActions;
  onPlayTrack?: (track: Track) => Promise<void> | void;
  onOpenArtist: (artist: Artist) => void;
  onOpenAlbum: (album: Album) => void;
  onOpenPlaylist: (playlist: Playlist) => void;
  onEditSearch?: () => void;
  onClearSearch?: () => void;
}) {
  const isMobile = useIsMobile();
  const { openTrackMenu, openPlaylistPicker, toggleTrackLike } = useTrackContextMenu();
  const { openPlaylistMenu, openAlbumMenu } = usePlaylistContextMenu();
  const [scope, setScope] = useState<SearchScope>("all");

  const { currentTrackId, isPlaying: isCurrentPlaying } = useNowPlaying();

  useEffect(() => setScope("all"), [query]);

  const [deepResults, setDeepResults] = useState<SearchResults | null>(null);
  const [isDeepLoading, setIsDeepLoading] = useState(false);
  const deepCacheRef = useRef<Map<string, SearchResults>>(new Map());

  useEffect(() => {
    const category = SCOPES.find((item) => item.value === scope)?.category;
    if (!category || !query.trim()) {
      setDeepResults(null);
      setIsDeepLoading(false);
      return;
    }

    const cacheKey = `${query.trim().toLowerCase()}:${category}`;
    const cached = deepCacheRef.current.get(cacheKey);
    if (cached) {
      setDeepResults(cached);
      setIsDeepLoading(false);
      return;
    }

    let active = true;
    setIsDeepLoading(true);
    void libraryController
      .searchCategory(query, category, (progressive) => {
        if (!active) return;
        setDeepResults(progressive);
      })
      .then((fetched) => {
        if (!active) return;
        deepCacheRef.current.set(cacheKey, fetched);
        setDeepResults(fetched);
      })
      .catch(() => {
        if (active) setDeepResults(null);
      })
      .finally(() => {
        if (active) setIsDeepLoading(false);
      });

    return () => {
      active = false;
    };
  }, [query, scope]);

  const scopedResults = useMemo<SearchResults>(() => {
    if (scope === "all") return results;

    const source = deepResults ?? results;
    const narrowed: SearchResults = {
      artists: scope === "artists" ? source.artists : [],
      tracks: scope === "songs" || scope === "videos" ? source.tracks : [],
      albums: scope === "albums" ? source.albums : [],
      playlists: scope === "playlists" ? source.playlists : [],
    };
    const total =
      narrowed.artists.length +
      narrowed.tracks.length +
      narrowed.albums.length +
      narrowed.playlists.length;
    return total > 0 || !deepResults
      ? narrowed
      : {
          ...EMPTY_RESULTS,
          artists: scope === "artists" ? results.artists : [],
          tracks: scope === "songs" ? results.tracks : [],
          albums: scope === "albums" ? results.albums : [],
          playlists: scope === "playlists" ? results.playlists : [],
        };
  }, [deepResults, results, scope]);

  // Keep all category filter pills visible so users can lazily search any scope tab.
  const availableScopes = SCOPES;

  const heroResult = useMemo<SearchTopResult | null>(() => {
    if (scope !== "all") return null;
    if (results.topResult) return results.topResult;
    const q = query.trim().toLowerCase();
    const topTrack = results.tracks[0];
    const topArtist = results.artists[0];
    if (topTrack && topTrack.title.trim().toLowerCase() === q) {
      return { kind: "track", item: topTrack };
    }
    if (topArtist && topArtist.name.trim().toLowerCase() === q) {
      return { kind: "artist", item: topArtist };
    }
    if (topTrack) return { kind: "track", item: topTrack };
    if (topArtist) return { kind: "artist", item: topArtist };
    if (results.albums[0]) return { kind: "album", item: results.albums[0] };
    if (results.playlists[0]) return { kind: "playlist", item: results.playlists[0] };
    return null;
  }, [scope, results, query]);

  const totalResultsCount =
    scopedResults.artists.length +
    scopedResults.tracks.length +
    scopedResults.albums.length +
    scopedResults.playlists.length;
  const hasResults = totalResultsCount > 0;

  const playTrack = useCallback(
    (track: Track) => {
      if (onPlayTrack) void onPlayTrack(track);
      else {
        void playerController.playTrackById(track.id, undefined, true, false, undefined, {
          initialTrack: track,
        });
      }
    },
    [onPlayTrack, playerController],
  );

  const playAllSongs = useCallback(() => {
    if (scopedResults.tracks.length === 0) return;
    void playerController.playTrackById(scopedResults.tracks[0].id, scopedResults.tracks);
  }, [playerController, scopedResults.tracks]);

  const shuffleSongs = useCallback(() => {
    if (scopedResults.tracks.length === 0) return;
    const shuffled = shuffleTracks(scopedResults.tracks);
    playerController.setShuffleEnabled(true);
    void playerController.playTrackById(shuffled[0].id, shuffled);
  }, [playerController, scopedResults.tracks]);

  const visibleTracks = useMemo(() => {
    let base = scopedResults.tracks;
    if (scope === "all" && heroResult?.kind === "track") {
      base = base.filter((track) => track.id !== heroResult.item.id);
    }
    if (scope === "all" && base.length > 6) {
      return base.slice(0, 6);
    }
    return base;
  }, [scope, scopedResults.tracks, heroResult]);

  const flatItems = useMemo(
    () =>
      buildFlatItems(
        heroResult,
        visibleTracks,
        scopedResults.artists,
        scopedResults.albums,
        scopedResults.playlists,
      ),
    [heroResult, visibleTracks, scopedResults.artists, scopedResults.albums, scopedResults.playlists],
  );

  const flatIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    flatItems.forEach((item, idx) => {
      const key = selectableKey(item);
      if (!map.has(key)) map.set(key, idx);
    });
    return map;
  }, [flatItems]);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const [isKeyboardNav, setIsKeyboardNav] = useState(false);

  useEffect(() => {
    setSelectedIndex(0);
    setIsKeyboardNav(false);
  }, [results, scope]);

  const selectedIndexRef = useRef(selectedIndex);
  selectedIndexRef.current = selectedIndex;
  const flatItemsRef = useRef(flatItems);
  flatItemsRef.current = flatItems;
  const hasResultsRef = useRef(hasResults);
  hasResultsRef.current = hasResults;
  const resultsRef = useRef(results);
  resultsRef.current = results;

  const onOpenArtistRef = useRef(onOpenArtist);
  onOpenArtistRef.current = onOpenArtist;
  const onOpenAlbumRef = useRef(onOpenAlbum);
  onOpenAlbumRef.current = onOpenAlbum;
  const onOpenPlaylistRef = useRef(onOpenPlaylist);
  onOpenPlaylistRef.current = onOpenPlaylist;
  const onPlayTrackRef = useRef(onPlayTrack);
  onPlayTrackRef.current = onPlayTrack;
  const playerControllerRef = useRef(playerController);
  playerControllerRef.current = playerController;

  useEffect(() => {
    if (isLoading || !hasResults) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target
        && (target.tagName === "INPUT"
          || target.tagName === "TEXTAREA"
          || target.tagName === "SELECT"
          || target.isContentEditable
          || Boolean(target.closest("button, a, select, [role='button']")))
      ) {
        return;
      }

      if (event.key === "ArrowDown") {
        event.preventDefault();
        setIsKeyboardNav(true);
        setSelectedIndex((prev) => Math.min(prev + 1, flatItemsRef.current.length - 1));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setIsKeyboardNav(true);
        setSelectedIndex((prev) => Math.max(prev - 1, 0));
        return;
      }
      if (event.key === "Enter") {
        const item = flatItemsRef.current[selectedIndexRef.current];
        if (!item) return;
        event.preventDefault();
        switch (item.kind) {
          case "track": {
            const track = item.track;
            if (onPlayTrackRef.current) {
              void onPlayTrackRef.current(track);
            } else {
              void playerControllerRef.current.playTrackById(track.id, undefined, true, false, undefined, {
                initialTrack: track,
              });
            }
            break;
          }
          case "artist":
            onOpenArtistRef.current(item.artist);
            break;
          case "album":
            onOpenAlbumRef.current(item.album);
            break;
          case "playlist":
            onOpenPlaylistRef.current(item.playlist);
            break;
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isLoading, hasResults]);

  useEffect(() => {
    if (!isKeyboardNav) return;
    const el = document.querySelector(`[data-selectable-index="${selectedIndex}"]`);
    if (el) {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [selectedIndex, isKeyboardNav]);

  const handleMouseEnter = useCallback((index: number) => {
    setIsKeyboardNav(false);
    setSelectedIndex(index);
  }, []);

  const selected = useCallback(
    (index: number) =>
      isKeyboardNav && index === selectedIndex ? "bg-primary/15 ring-1 ring-primary/40" : "",
    [isKeyboardNav, selectedIndex],
  );

  const selectedAlbumCard = useCallback(
    (index: number) =>
      isKeyboardNav && index === selectedIndex ? "ring-2 ring-primary/60 rounded-xl" : "",
    [isKeyboardNav, selectedIndex],
  );

  return (
    <div className="flex flex-col gap-4 sm:gap-5 pb-44 md:pb-16 px-0.5 sm:px-4">
      {/* ── Compact YouTube Music Search Header & Scope Chips ── */}
      <header className="flex flex-col gap-2.5 pt-0.5">
        <div className="flex items-center gap-2">
          {onEditSearch ? (
            <div className="flex flex-1 min-w-0 items-center gap-1 rounded-full bg-white/[0.08] hover:bg-white/[0.12] border border-white/[0.10] h-10 pl-3.5 pr-1.5 transition-colors">
              <button
                type="button"
                onClick={onEditSearch}
                className="flex flex-1 min-w-0 items-center gap-2.5 h-full text-left focus-visible:outline-none"
                aria-label="Edit search query"
              >
                <SearchIcon size={16} className="shrink-0 text-muted-foreground" />
                <span className="truncate text-sm font-medium text-foreground flex-1">
                  {query}
                </span>
                {!isLoading && totalResultsCount > 0 && (
                  <span className="shrink-0 text-[11px] font-semibold tabular-nums text-muted-foreground mr-1">
                    {totalResultsCount} {totalResultsCount === 1 ? "result" : "results"}
                  </span>
                )}
              </button>
              {onClearSearch && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClearSearch();
                  }}
                  className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-white/10 active:scale-90 transition-colors"
                  aria-label="Clear search query"
                >
                  <CloseIcon size={16} />
                </button>
              )}
            </div>
          ) : (
            <div className="flex flex-1 min-w-0 items-center justify-between gap-2 px-1">
              <h1 className="text-lg sm:text-2xl font-extrabold tracking-tight text-foreground truncate">
                {query}
              </h1>
              {!isLoading && totalResultsCount > 0 && (
                <span className="shrink-0 rounded-full bg-white/[0.08] px-2.5 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground">
                  {totalResultsCount} results
                </span>
              )}
            </div>
          )}
        </div>

        {/* Sleek horizontally scrollable filter chips (no contradictory counts) */}
        {availableScopes.length > 2 && (
          <div
            className="flex items-center gap-1.5 overflow-x-auto pb-0.5 no-scrollbar select-none [touch-action:pan-x_pan-y] [-webkit-overflow-scrolling:touch]"
            role="tablist"
            aria-label="Filter results"
          >
            {availableScopes.map((item) => {
              const isActive = scope === item.value;
              return (
                <button
                  key={item.value}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => setScope(item.value)}
                  className={cn(
                    "flex shrink-0 items-center rounded-lg px-3.5 py-1 min-h-[30px] text-xs font-semibold transition-colors active:scale-95",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    isActive
                      ? "bg-foreground text-background shadow-xs font-bold"
                      : "bg-white/[0.08] border border-white/[0.08] text-foreground/80 hover:bg-white/[0.14] hover:text-foreground",
                  )}
                >
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        )}
      </header>

      {/* ── Main Content Area ── */}
      {isLoading || (isDeepLoading && !hasResults) ? (
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-2.5">
            <div className="h-5 w-24 rounded-md bg-foreground/10 animate-pulse" />
            <TrackListSkeleton count={6} />
          </div>
          <div className="flex flex-col gap-2.5">
            <div className="h-5 w-24 rounded-md bg-foreground/10 animate-pulse" />
            <ArtistGridSkeleton count={4} />
          </div>
          <div className="flex flex-col gap-2.5">
            <div className="h-5 w-24 rounded-md bg-foreground/10 animate-pulse" />
            <AlbumGridSkeleton count={4} />
          </div>
        </div>
      ) : !hasResults ? (
        <div className="flex flex-col items-center justify-center gap-3 px-4 py-16 text-center">
          <div className="flex size-14 items-center justify-center rounded-full bg-card border border-border/40 text-muted-foreground">
            <SearchIcon size={26} />
          </div>
          <div className="flex flex-col gap-1 max-w-sm">
            <p className="text-base font-semibold text-foreground">No results found</p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              We couldn&rsquo;t find anything for &ldquo;{query}&rdquo;. Check your spelling or try
              searching with different keywords.
            </p>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-6">
          {/* ════════════ 0. TOP RESULT HERO CARD (ALL SCOPE) ════════════ */}
          {scope === "all" && heroResult && (() => {
            const heroIdx = flatIndexMap.get(selectableKey(topResultToSelectable(heroResult))) ?? 0;
            const isHeroTrack = heroResult.kind === "track";
            const isHeroPlaying = isHeroTrack && heroResult.item.id === currentTrackId && isCurrentPlaying;
            const heroTitle = heroResult.kind === "artist" ? heroResult.item.name : heroResult.item.title;
            const heroSubtitle =
              heroResult.kind === "artist"
                ? heroResult.item.subscriberCount || "Artist"
                : heroResult.kind === "playlist"
                  ? heroResult.item.owner
                  : heroResult.item.artist;
            const heroTypeLabel =
              heroResult.kind === "track"
                ? "Song"
                : heroResult.kind === "artist"
                  ? "Artist"
                  : heroResult.kind === "album"
                    ? "Album"
                    : "Playlist";

            const handleOpenHero = () => {
              if (heroResult.kind === "track") playTrack(heroResult.item);
              else if (heroResult.kind === "artist") onOpenArtist(heroResult.item);
              else if (heroResult.kind === "album") onOpenAlbum(heroResult.item);
              else onOpenPlaylist(heroResult.item);
            };

            return (
              <section className="flex flex-col gap-2">
                <h2 className="text-base sm:text-lg font-bold tracking-tight text-foreground px-0.5">
                  Top result
                </h2>
                <div
                  role="button"
                  tabIndex={0}
                  data-selectable-index={heroIdx}
                  onClick={handleOpenHero}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      handleOpenHero();
                    }
                  }}
                  onMouseEnter={() => handleMouseEnter(heroIdx)}
                  className={cn(
                    "group/hero relative flex flex-col sm:flex-row sm:items-center gap-4 rounded-2xl border p-4 sm:p-5 cursor-pointer transition-[transform,background-color,border-color] active:scale-[0.99]",
                    isHeroPlaying
                      ? "bg-primary/[0.12] border-primary/40"
                      : "bg-gradient-to-br from-white/[0.08] via-white/[0.04] to-transparent border-white/[0.10] hover:border-white/20",
                    selected(heroIdx),
                  )}
                >
                  <TrackArtwork
                    artworkUrl={heroResult.item.artworkUrl}
                    size={96}
                    iconSize={38}
                    loading="eager"
                    variant={heroResult.kind === "artist" ? "artist" : "track"}
                    className={cn(
                      "size-20 sm:size-24 shrink-0 object-cover shadow-xl ring-1 ring-white/15",
                      heroResult.kind === "artist" ? "rounded-full" : "rounded-xl",
                    )}
                  />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="inline-flex w-fit items-center rounded-full bg-primary/15 px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wider text-primary">
                      {heroTypeLabel}
                    </span>
                    <strong className="truncate text-xl sm:text-2xl font-extrabold tracking-tight text-foreground">
                      {heroTitle}
                    </strong>
                    <span className="truncate text-sm text-muted-foreground">
                      {heroSubtitle}
                    </span>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        triggerLightHaptic();
                        handleOpenHero();
                      }}
                      className="flex h-10 items-center gap-2 rounded-full bg-primary px-4 text-xs font-bold text-primary-foreground shadow-md transition-transform active:scale-95 hover:opacity-95"
                    >
                      <PlayActiveIcon size={15} />
                      <span>{isHeroPlaying ? "Playing" : isHeroTrack ? "Play" : "Open"}</span>
                    </button>

                    {isHeroTrack && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            triggerLightHaptic();
                            playerController.addToQueue(heroResult.item);
                          }}
                          aria-label={`Add ${heroResult.item.title} to queue`}
                          className="flex size-9 items-center justify-center rounded-full border border-white/15 bg-white/[0.08] text-white/85 hover:bg-white/[0.15] active:scale-90 transition-[transform,background-color]"
                        >
                          <ListIcon size={17} />
                        </button>
                        <TopResultLikeButton
                          track={heroResult.item}
                          onToggle={(t) => void toggleTrackLike(t)}
                        />
                      </>
                    )}
                  </div>
                </div>
              </section>
            );
          })()}

          {/* ════════════ 1. SONGS / VIDEOS SECTION (FIRST PRIORITY) ════════════ */}
          {visibleTracks.length > 0 && (
            <section className="flex flex-col gap-2">
              {/* Compact Songs Header with Quick Actions */}
              <div className="flex items-center justify-between gap-2 px-0.5">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary/15 text-primary">
                    <MusicNoteActiveIcon size={15} />
                  </div>
                  <h2 className="text-base sm:text-lg font-bold tracking-tight text-foreground">
                    {scope === "videos" ? "Videos" : "Songs"}
                  </h2>
                  <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground">
                    {scopedResults.tracks.length}
                  </span>
                  {scope === "all" && scopedResults.tracks.length > 6 && (
                    <button
                      type="button"
                      onClick={() => setScope("songs")}
                      className="ml-0.5 text-xs font-bold text-primary hover:underline active:scale-95 transition-transform shrink-0"
                    >
                      More
                    </button>
                  )}
                  {isDeepLoading && (scope === "songs" || scope === "videos") && (
                    <div className="flex items-center gap-1 ml-1 text-xs font-semibold text-primary">
                      <SpinnerSteps size={13} color="currentColor" />
                      <span className="hidden sm:inline">Loading more...</span>
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={playAllSongs}
                    className="flex items-center gap-1.5 rounded-full bg-primary px-3 py-1 text-xs font-bold text-primary-foreground shadow-xs transition-transform active:scale-95 hover:opacity-90"
                    title="Play all search tracks"
                  >
                    <PlayActiveIcon size={12} />
                    <span>Play all</span>
                  </button>

                  <button
                    type="button"
                    onClick={shuffleSongs}
                    className="flex size-7.5 sm:size-auto sm:px-3 sm:py-1 items-center justify-center gap-1.5 rounded-full bg-white/[0.08] border border-white/[0.08] text-xs font-medium text-foreground transition-colors active:scale-95 hover:bg-white/[0.14]"
                    title="Shuffle search results"
                    aria-label="Shuffle search results"
                  >
                    <ShuffleIcon size={14} />
                    <span className="hidden sm:inline">Shuffle</span>
                  </button>
                </div>
              </div>

              {/* Tight Full-Width Track List (reclaims ~56px horizontal width per row on mobile) */}
              <div
                className="flex flex-col gap-1 sm:rounded-2xl sm:bg-card/25 sm:border sm:border-border/30 sm:divide-y sm:divide-border/10 sm:overflow-hidden"
                data-onboarding="search-results"
              >
                {visibleTracks.map((track, displayIndex) => {
                  const index = flatIndexMap.get(`track:${track.id}`) ?? -1;
                  const isCurrent = track.id === currentTrackId;
                  const isPlaying = isCurrent && isCurrentPlaying;

                  return (
                    <div
                      key={track.id}
                      data-selectable-index={index}
                      className={cn(
                        "transition-colors",
                        selected(index),
                      )}
                      onMouseEnter={() => handleMouseEnter(index)}
                    >
                      <TrackRow
                        track={track}
                        index={displayIndex}
                        hideIndex={isMobile}
                        isCurrent={isCurrent}
                        isPlaying={isPlaying}
                        showArtwork={true}
                        showAlbum={!isMobile}
                        showDownload={true}
                        showRating={!isMobile}
                        className="px-2 py-1.5 sm:px-3.5 sm:py-2.5"
                        onSelect={() => playTrack(track)}
                        onContextMenu={(event) => openTrackMenu(event, track)}
                        onQuickAddToQueue={() => playerController.addToQueue(track)}
                        onQuickAdd={() => openPlaylistPicker(track)}
                      />
                    </div>
                  );
                })}
              </div>

              {scope === "all" && results.tracks.length > 6 && (
                <button
                  type="button"
                  onClick={() => setScope("songs")}
                  className="self-start rounded-full border border-white/[0.10] bg-white/[0.06] hover:bg-white/[0.12] px-4 py-1.5 text-xs font-semibold text-foreground transition-colors active:scale-95"
                >
                  Show all songs ({results.tracks.length}+)
                </button>
              )}

              {/* Bottom live indicator for streaming category results */}
              {isDeepLoading && scope === "songs" && (
                <div className="flex items-center justify-center gap-2 py-3 text-xs font-semibold text-muted-foreground">
                  <SpinnerSteps size={15} color="currentColor" />
                  <span>Loading more songs from YouTube Music...</span>
                </div>
              )}
            </section>
          )}

          {/* ════════════ 2. ARTISTS SECTION (SECOND PRIORITY) ════════════ */}
          {scopedResults.artists.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between px-0.5">
                <div className="flex items-center gap-2">
                  <div className="flex size-6 items-center justify-center rounded-md bg-primary/15 text-primary">
                    <UserActiveIcon size={15} />
                  </div>
                  <h2 className="text-base sm:text-lg font-bold tracking-tight text-foreground">Artists</h2>
                  <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground">
                    {scopedResults.artists.length}
                  </span>
                  {scope === "all" && (
                    <button
                      type="button"
                      onClick={() => setScope("artists")}
                      className="ml-0.5 text-xs font-bold text-primary hover:underline active:scale-95 transition-transform"
                    >
                      See all
                    </button>
                  )}
                  {isDeepLoading && scope === "artists" && (
                    <div className="flex items-center gap-1 ml-1 text-xs font-semibold text-primary">
                      <SpinnerSteps size={13} color="currentColor" />
                      <span className="hidden sm:inline">Loading more...</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Horizontal rail in All tab on mobile for tight space optimization; Grid in Artists tab */}
              <div
                className={cn(
                  scope === "all" && isMobile
                    ? "flex gap-2.5 overflow-x-auto pb-1 no-scrollbar snap-x snap-proximity [touch-action:pan-x_pan-y]"
                    : "grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:[grid-template-columns:repeat(auto-fill,minmax(10.5rem,1fr))]",
                )}
              >
                {scopedResults.artists.map((artist) => {
                  const index = flatIndexMap.get(`artist:${artist.id}`) ?? -1;
                  return (
                    <button
                      key={artist.id}
                      type="button"
                      data-selectable-index={index}
                      className={cn(
                        "group/artist relative flex flex-col items-center rounded-2xl bg-card/50 border border-white/[0.08] p-3 text-center transition-colors",
                        scope === "all" && isMobile ? "w-32 shrink-0 snap-center" : "w-full",
                        "active:scale-95 hover:bg-card hover:border-primary/40",
                        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                        selected(index),
                      )}
                      onClick={() => onOpenArtist(artist)}
                      onMouseEnter={() => handleMouseEnter(index)}
                    >
                      <div className={cn("relative shrink-0", scope === "all" && isMobile ? "size-20" : "size-24 sm:size-28")}>
                        <TrackArtwork
                          className="size-full rounded-full object-cover shadow-md ring-2 ring-border/40 group-hover/artist:ring-primary/80 transition-colors"
                          size={112}
                          artworkUrl={artist.artworkUrl}
                          iconSize={40}
                          variant="artist"
                          preferProxy
                        />
                        <div className="pointer-events-none absolute bottom-0 right-0 grid size-7 sm:size-8 place-items-center rounded-full bg-primary text-primary-foreground shadow-md opacity-90 sm:opacity-0 group-hover/artist:opacity-100 transition-opacity">
                          <PlayActiveIcon size={14} />
                        </div>
                      </div>
                      <strong className="mt-2.5 w-full truncate text-xs sm:text-sm font-bold text-foreground group-hover/artist:text-primary transition-colors">
                        {artist.name}
                      </strong>
                      <span className="mt-0.5 w-full truncate text-[11px] text-muted-foreground">
                        {artist.subscriberCount || "Artist"}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* ════════════ 3. ALBUMS SECTION ════════════ */}
          {scopedResults.albums.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center gap-2 px-0.5">
                <div className="flex size-6 items-center justify-center rounded-md bg-primary/15 text-primary">
                  <AlbumActiveIcon size={15} />
                </div>
                <h2 className="text-base sm:text-lg font-bold tracking-tight text-foreground">Albums</h2>
                <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground">
                  {scopedResults.albums.length}
                </span>
                {scope === "all" && (
                  <button
                    type="button"
                    onClick={() => setScope("albums")}
                    className="ml-0.5 text-xs font-bold text-primary hover:underline active:scale-95 transition-transform"
                  >
                    See all
                  </button>
                )}
                {isDeepLoading && scope === "albums" && (
                  <div className="flex items-center gap-1 ml-1 text-xs font-semibold text-primary">
                    <SpinnerSteps size={13} color="currentColor" />
                    <span className="hidden sm:inline">Loading more...</span>
                  </div>
                )}
              </div>

              <div
                className={cn(
                  scope === "all" && isMobile
                    ? "flex gap-2.5 overflow-x-auto pb-1 no-scrollbar snap-x snap-proximity [touch-action:pan-x_pan-y]"
                    : "grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:[grid-template-columns:repeat(auto-fill,minmax(10rem,1fr))]",
                )}
              >
                {scopedResults.albums.map((album) => {
                  const index = flatIndexMap.get(`album:${album.id}`) ?? -1;
                  return (
                    <div
                      key={album.id}
                      data-selectable-index={index}
                      className={cn(
                        scope === "all" && isMobile ? "w-32 shrink-0 snap-center" : "",
                        "active:scale-95 transition-transform",
                        selectedAlbumCard(index),
                      )}
                      onMouseEnter={() => handleMouseEnter(index)}
                    >
                      <AlbumCard
                        artworkUrl={album.artworkUrl}
                        title={album.title}
                        subtitleContent={
                          <ArtistLinks artists={album.artists} fallback={album.artist} />
                        }
                        onClick={() => onOpenAlbum(album)}
                        onContextMenu={(event) => openAlbumMenu(event, album)}
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* ════════════ 4. PLAYLISTS SECTION ════════════ */}
          {scopedResults.playlists.length > 0 && (
            <section className="flex flex-col gap-2.5">
              <div className="flex items-center gap-2 px-0.5">
                <div className="flex size-6 items-center justify-center rounded-md bg-primary/15 text-primary">
                  <PlaylistActiveIcon size={15} />
                </div>
                <h2 className="text-base sm:text-lg font-bold tracking-tight text-foreground">Playlists</h2>
                <span className="rounded-full bg-white/[0.08] px-2 py-0.5 text-[11px] font-semibold tabular-nums text-muted-foreground">
                  {scopedResults.playlists.length}
                </span>
                {scope === "all" && (
                  <button
                    type="button"
                    onClick={() => setScope("playlists")}
                    className="ml-0.5 text-xs font-bold text-primary hover:underline active:scale-95 transition-transform"
                  >
                    See all
                  </button>
                )}
                {isDeepLoading && scope === "playlists" && (
                  <div className="flex items-center gap-1 ml-1 text-xs font-semibold text-primary">
                    <SpinnerSteps size={13} color="currentColor" />
                    <span className="hidden sm:inline">Loading more...</span>
                  </div>
                )}
              </div>

              <div
                className={cn(
                  scope === "all" && isMobile
                    ? "flex gap-2.5 overflow-x-auto pb-1 no-scrollbar snap-x snap-proximity [touch-action:pan-x_pan-y]"
                    : "grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:[grid-template-columns:repeat(auto-fill,minmax(10rem,1fr))]",
                )}
              >
                {scopedResults.playlists.map((playlist) => {
                  const index = flatIndexMap.get(`playlist:${playlist.id}`) ?? -1;
                  return (
                    <div
                      key={playlist.id}
                      data-selectable-index={index}
                      className={cn(
                        scope === "all" && isMobile ? "w-32 shrink-0 snap-center" : "",
                        "active:scale-95 transition-transform",
                        selectedAlbumCard(index),
                      )}
                      onMouseEnter={() => handleMouseEnter(index)}
                    >
                      <AlbumCard
                        artworkUrl={playlist.artworkUrl}
                        title={playlist.title}
                        subtitle={playlist.owner}
                        onClick={() => onOpenPlaylist(playlist)}
                        onContextMenu={(event) => openPlaylistMenu(event, playlist)}
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
});

