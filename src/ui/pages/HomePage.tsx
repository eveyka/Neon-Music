import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CylinderCarousel } from "@/components/motion/cylinder-carousel";
import { PlayActiveIcon, RefreshIcon } from "@/ui/icons";
import { SpinnerSteps } from "@/components/motion/loader";
import { cn } from "@/lib/utils";
import type { Album, Artist, BrowseLink, BrowsePage, Playlist, SpeedDialItem, Track } from "../../datasource/types";
import type { LibraryController, LibraryState } from "../../player/LibraryController";
import type { PlayerControllerActions } from "../../player/playerStore";
import type { SearchController } from "../../player/SearchController";
import { AlbumCard } from "../components/AlbumCard";
import { PickCard } from "../components/PickCard";
import { TrackArtwork } from "../components/TrackArtwork";
import { useTrackContextMenu } from "../components/TrackContextMenu";
import { HomeDestinations, type HomeDestinationHandlers } from "../components/HomeDestinations";
import { ArtistLinks } from "../components/ArtistLinks";
import { BrowseShelves } from "../components/BrowseShelves";
import { DailyDiscoverCard } from "../components/DailyDiscoverCard";
import { SurpriseMeCard } from "../components/SurpriseMeCard";
import { SpeedDialSection } from "../components/SpeedDialSection";
import { usePlayHistory } from "../../player/playHistory";
import { useMadeForYouVisible, useYtmHomeFeedVisible } from "../settings/homeSections";
import { AlbumGridSkeleton, PickCardSkeleton } from "../components/Skeleton";
import { useIsMobile } from "../hooks/useIsMobile";
import { MobileHeader } from "../components/mobile/MobileHeader";
import { logInternalError } from "../../internal/logging";
import { curateMadeForYouTracks, pickPersonalizedSeeds } from "./madeForYou";

const DISCOVERY_QUERIES = [
  "latest songs",
  "trending music",
  "bollywood top hits",
  "punjabi latest songs",
  "romantic hindi songs",
  "global top hits",
  "viral songs",
  "lofi chill beats",
  "indie pop mix",
  "new music releases",
  "party dance songs",
  "acoustic melodies",
];

/*
 * The carousel hands each item a square slot; PickCard is portrait and centres itself inside
 * it, so PICKS_ITEM_SIZE is the card's *height* and the width follows from PICKS_ASPECT.
 * Telling the carousel that aspect (see `itemAspect`) is what lets the cards grow this
 * large: without it the fit rule reserves width for a square the card never fills.
 */
const PICKS_ASPECT = 3 / 4;
const PICKS_VISIBLE_ITEMS = 5;
const PICKS_ITEM_SIZE = 250;
/** How far the carousel shrinks its edge cards. */
const PICKS_MIN_SCALE = 0.72;

/*
 * Skeleton slots to feed the carousel while suggestions load. Unlike the other loading counts on
 * this page, there is no real count to match here — `topSuggestions` does not exist yet — so
 * this is just enough for the wraparound to feel like a shelf rather than three cards rattling
 * around an empty drum.
 */
const PICKS_SKELETON_COUNT = 8;

/*
 * Curve depth. The default is 35% of the item size, which on cards this large lifts the
 * centre ones ~38px above the midline — past the stage's clip-path, so their tops get cut.
 * A flatter arc keeps the cylinder legible and the row inside its box.
 */
const PICKS_ARC = 68;

/*
 * Stage height must clear the tallest thing that can happen: the card, plus half the arc
 * (convex raises the centre cards), plus the hover lift. Sized so nothing reaches the clip
 * edge rather than exactly hugging the card.
 */
const PICKS_STAGE_HEIGHT = PICKS_ITEM_SIZE + PICKS_ARC;

/*
 * How each section is sliced from the underlying lists — named rather than left as the literal
 * arguments to `.slice()`, so a skeleton can ask for exactly this many placeholders instead of a
 * second, hand-picked number that only happens to agree with the real count today.
 */
const RECENT_COMPACT_COUNT = 6;
const RECENT_LARGE_COUNT = 18;
const TOP_SUGGESTIONS_COUNT = 11;
/** Same size as "Listen again" — two rows of recommendations should read as two equal shelves. */
const MORE_SUGGESTIONS_COUNT = RECENT_LARGE_COUNT;

const suggestionCache = new Map<string, Track[]>();
const suggestionLoads = new Map<string, Promise<Track[]>>();
const EMPTY_TRACKS: Track[] = [];
const NOOP = () => { };

const MADE_FOR_YOU_STORAGE_KEY = "neno.made_for_you.cache.v2";
const MADE_FOR_YOU_TTL_MS = 15 * 60 * 1000;

function readPersistedSuggestions(): { tracks: Track[]; isFresh: boolean } | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(MADE_FOR_YOU_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { tracks?: unknown; updatedAt?: number } | unknown[];
    const list = Array.isArray(parsed) ? parsed : parsed?.tracks;
    const updatedAt = !Array.isArray(parsed) && typeof parsed?.updatedAt === "number" ? parsed.updatedAt : 0;
    if (!Array.isArray(list) || list.length === 0) return null;
    const valid = list.filter(
      (item): item is Track =>
        Boolean(item && typeof item === "object" && typeof (item as Track).id === "string" && typeof (item as Track).title === "string"),
    );
    if (valid.length === 0) return null;
    return {
      tracks: valid.slice(0, 36),
      isFresh: updatedAt > 0 && Date.now() - updatedAt < MADE_FOR_YOU_TTL_MS,
    };
  } catch {
    return null;
  }
}

function writePersistedSuggestions(tracks: Track[]): void {
  try {
    if (typeof localStorage === "undefined" || tracks.length === 0) return;
    localStorage.setItem(
      MADE_FOR_YOU_STORAGE_KEY,
      JSON.stringify({ tracks: tracks.slice(0, 36), updatedAt: Date.now() }),
    );
  } catch {
    // Ignore quota/storage errors
  }
}

/**
 * Module-level persistent cache across screen switches.
 * Prevents recommendations and home shelves from re-randomizing when switching tabs or pages
 * within the same session, while still refreshing taste-matched picks on a new app launch.
 */
const HOME_CACHE_TTL_MS = 15 * 60 * 1000;

function isFreshWithinTtl(timestamp: number): boolean {
  return timestamp > 0 && Date.now() - timestamp < HOME_CACHE_TTL_MS;
}

let persistentHomeFeed: BrowsePage | null = null;
let syncedConfirmedAccount: string | null = null;
let syncedConfirmedAccountAt = 0;
const initialPersistedSuggestions = readPersistedSuggestions();
let persistentSuggestions: Track[] | null = initialPersistedSuggestions?.tracks ?? null;
let syncedPersonalizedSuggestionsKey: string | null = null;
let syncedPersonalizedSuggestionsAt = 0;
let hasRefreshedSuggestionsInSession = false;

/**
 * Cap on memoized suggestion sets.
 *
 * The key carries both the tab and a signature of the recently-played list, so a new entry
 * appears for every tab and again on every library refresh — and each holds 36 full tracks.
 * Unbounded, that grew for as long as the app stayed open.
 *
 * Insertion order gives LRU for free: reads re-insert, so eviction takes the coldest.
 */
const MAX_SUGGESTION_ENTRIES = 20;

function readSuggestionCache(key: string): Track[] | undefined {
  const hit = suggestionCache.get(key);
  if (hit === undefined) return undefined;
  suggestionCache.delete(key);
  suggestionCache.set(key, hit);
  return hit;
}

function writeSuggestionCache(key: string, tracks: Track[]): void {
  suggestionCache.delete(key);
  suggestionCache.set(key, tracks);
  writePersistedSuggestions(tracks);

  for (const coldest of [...suggestionCache.keys()]) {
    if (suggestionCache.size <= MAX_SUGGESTION_ENTRIES) break;
    suggestionCache.delete(coldest);
  }
}

interface HomePageProps {
  tabId: string;
  playerController: PlayerControllerActions;
  libraryController: LibraryController;
  libraryState: LibraryState;
  searchController: SearchController;
  onSignIn: () => Promise<void>;
  destinations: HomeDestinationHandlers;
  onOpenSearch?: () => void;
  onOpenSettings?: () => void;
  onOpenSpeedDial?: (items?: SpeedDialItem[]) => void;
  onOpenAlbum?: (album: Album) => void;
  onOpenArtist?: (artist: Artist) => void;
  onOpenPlaylist?: (playlist: Playlist) => void;
}

function shuffle<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

const MOOD_FILTERS = [
  { id: "podcasts", label: "Podcasts", query: "popular podcasts episodes" },
  { id: "feel-good", label: "Feel good", query: "feel good uplifting music" },
  { id: "relax", label: "Relax", query: "relax chill acoustic lofi" },
  { id: "romance", label: "Romance", query: "romantic love songs" },
  { id: "energy", label: "Energy", query: "workout energetic high beat music" },
  { id: "workout", label: "Workout", query: "gym workout power tracks" },
  { id: "party", label: "Party", query: "party dance club hits" },
  { id: "focus", label: "Focus", query: "deep focus instrumental study music" },
  { id: "bollywood", label: "Bollywood", query: "bollywood top hits" },
  { id: "punjabi", label: "Punjabi", query: "punjabi latest songs" },
];

function uniqueTracks(tracks: readonly Track[]): Track[] {
  return [...new Map(tracks.map((track) => [track.id, track])).values()];
}

function isSpeedDialTitle(title: string): boolean {
  const t = title.toLowerCase().trim();
  return t.includes("speed dial") || t.includes("स्पीड डायल");
}

function isListenAgainTitle(title: string): boolean {
  const t = title.toLowerCase().trim();
  return t.includes("listen again") || t.includes("फिर से सुनें");
}

function isQuickPicksTitle(title: string): boolean {
  const t = title.toLowerCase().trim();
  return (
    t.includes("quick pick") ||
    t.includes("quick picks") ||
    t.includes("त्वरित चयन") ||
    t.includes("क्विक पिक्स")
  );
}

export const HomePage = memo(function HomePage({
  tabId,
  playerController,
  libraryController,
  libraryState,
  searchController,
  onSignIn,
  destinations,
  onOpenSearch,
  onOpenSettings,
  onOpenSpeedDial,
  onOpenAlbum,
  onOpenArtist,
  onOpenPlaylist,
}: HomePageProps) {
  const isMobile = useIsMobile();
  const { openTrackMenu } = useTrackContextMenu();
  const showMadeForYou = useMadeForYouVisible();
  const showYtmHomeFeed = useYtmHomeFeedVisible();
  const [selectedMood, setSelectedMood] = useState<string>("");
  const [loadingMoodId, setLoadingMoodId] = useState<string | null>(null);
  const recentlyPlayed = useMemo(
    () => libraryState.library?.recentlyPlayed ?? EMPTY_TRACKS,
    [libraryState.library],
  );
  const likedSongs = useMemo(
    () => libraryState.library?.likedSongs ?? EMPTY_TRACKS,
    [libraryState.library],
  );
  const recentTrackKey = recentlyPlayed.map((track) => track.id).join(":");

  const greeting = useMemo(() => {
    const hour = new Date().getHours();
    if (hour >= 5 && hour < 12) return "Good morning";
    if (hour >= 12 && hour < 17) return "Good afternoon";
    if (hour >= 17 && hour < 22) return "Good evening";
    return "Night vibes";
  }, []);
  /*
   * Computed before the state below, not after, so the initial render can read the cache under
   * the key writes actually use. It previously seeded from `tabId` alone — a key nothing ever
   * stored — so the memo never hit and Home opened on a spinner every single time, which is
   * the exact thing this cache exists to prevent.
   */
  const suggestionCacheKey = recentlyPlayed.length > 0
    ? `${tabId}:recent:${recentTrackKey}`
    : `${tabId}:${libraryState.status}:empty`;
  const [suggestions, setSuggestions] = useState<Track[]>(
    () => persistentSuggestions ?? readSuggestionCache(suggestionCacheKey) ?? [],
  );
  const [isLoadingSuggestions, setIsLoadingSuggestions] = useState(
    () => !persistentSuggestions && !suggestionCache.has(suggestionCacheKey),
  );
  const [isRefreshing, setIsRefreshing] = useState(false);
  const loadIdRef = useRef(0);
  const moodRequestIdRef = useRef(0);
  const prevAccountNameRef = useRef<string | undefined>(libraryState.library?.account?.name);

  useEffect(() => {
    const nextAccountName = libraryState.library?.account?.name;
    if (
      libraryState.status === "signed-out"
      || (prevAccountNameRef.current !== undefined && nextAccountName !== prevAccountNameRef.current)
    ) {
      persistentHomeFeed = null;
      persistentSuggestions = null;
      hasRefreshedSuggestionsInSession = false;
      syncedConfirmedAccount = null;
      syncedConfirmedAccountAt = 0;
      syncedPersonalizedSuggestionsKey = null;
      syncedPersonalizedSuggestionsAt = 0;
      suggestionCache.clear();
      suggestionLoads.clear();
      try {
        if (typeof localStorage !== "undefined") {
          localStorage.removeItem(MADE_FOR_YOU_STORAGE_KEY);
        }
      } catch {
        // Ignore storage errors
      }
      setYtmHomeFeed(null);
      setSuggestions([]);
      setSelectedMood("");
      setLoadingMoodId(null);
    }
    prevAccountNameRef.current = nextAccountName;
  }, [libraryState.library?.account?.name, libraryState.status]);
  /*
   * What is shown as "Recently played": this session's plays first, then YouTube's history.
   * The library snapshot only refreshes on start-up, so on its own the row sat unchanged
   * however much you listened. Suggestions still seed from the snapshot alone — keying them
   * on the live list would refetch them after every song.
   */
  const playHistory = usePlayHistory();
  const recentPlays = useMemo(
    () => uniqueTracks([...playHistory.map((entry) => entry.track), ...recentlyPlayed]),
    [playHistory, recentlyPlayed],
  );
  const isWaitingForLibrary = !libraryState.library
    && (
      libraryState.status === "restoring"
      || libraryState.status === "loading"
      || libraryState.status === "authorizing"
    );

  // ── YTM Home Feed ────────────────────────────────────────────────────────
  const [ytmHomeFeed, setYtmHomeFeed] = useState<BrowsePage | null>(
    () => persistentHomeFeed,
  );
  const [isLoadingHomeFeed, setIsLoadingHomeFeed] = useState(false);

  const speedDialShelf = useMemo(() => {
    if (!ytmHomeFeed?.shelves) return null;
    return ytmHomeFeed.shelves.find((shelf) => shelf?.title && isSpeedDialTitle(shelf.title)) ?? null;
  }, [ytmHomeFeed]);

  const speedDialItems = useMemo<SpeedDialItem[]>(() => {
    const items: SpeedDialItem[] = [];
    const seenKeys = new Set<string>();
    const pushUnique = (entry: SpeedDialItem | null | undefined) => {
      const id = entry?.item?.id;
      if (!entry || !id) return;
      const key = `${entry.kind}:${id}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        items.push(entry);
      }
    };

    // 1. Exact YouTube Music "Speed dial" shelf when returned by the API
    if (speedDialShelf?.items && speedDialShelf.items.length > 0) {
      for (const entry of speedDialShelf.items) {
        pushUnique(entry);
      }
      if (items.length > 0) return items;
    } else if (speedDialShelf) {
      for (const track of speedDialShelf.tracks ?? []) pushUnique({ kind: "track", item: track });
      for (const album of speedDialShelf.albums ?? []) pushUnique({ kind: "album", item: album });
      for (const playlist of speedDialShelf.playlists ?? []) pushUnique({ kind: "playlist", item: playlist });
      for (const artist of speedDialShelf.artists ?? []) pushUnique({ kind: "artist", item: artist });
      if (items.length > 0) return items;
    }

    // Wait for home feed before falling back so Speed Dial doesn't flash local recentPlays on boot
    if (isLoadingHomeFeed && !ytmHomeFeed) {
      return [];
    }

    // 2. When YouTube Music web feed omits the literal "Speed dial" shelf, compose an authentic
    // YouTube Music-style Speed Dial mixing Replay Mix / Supermix / Playlists, Albums, Artists, and Tracks.
    const shelves = Array.isArray(ytmHomeFeed?.shelves) ? ytmHomeFeed.shelves : [];
    const listenAgainShelf = shelves.find((s) => s?.title && isListenAgainTitle(s.title));
    const mixShelves = shelves.filter((s) => {
      const t = (s?.title ?? "").toLowerCase();
      return t.includes("mix") || t.includes("replay") || t.includes("supermix") || t.includes("discover") || t.includes("मिक्स");
    });

    const libPlaylists = Array.isArray(libraryState.library?.playlists) ? libraryState.library.playlists : [];
    const libAlbums = Array.isArray(libraryState.library?.albums) ? libraryState.library.albums : [];
    const libArtists = Array.isArray(libraryState.library?.artists) ? libraryState.library.artists : [];

    const playlistPool: Playlist[] = [
      ...mixShelves.flatMap((s) => s?.playlists ?? []),
      ...(listenAgainShelf?.playlists ?? []),
      ...shelves.flatMap((s) => s?.playlists ?? []),
      ...libPlaylists.filter((p) => {
        const t = (p?.title ?? "").toLowerCase();
        return t.includes("replay") || t.includes("supermix") || t.includes("mix") || Boolean(p?.id?.startsWith("RD"));
      }),
      ...libPlaylists,
    ];
    const albumPool: Album[] = [
      ...(listenAgainShelf?.albums ?? []),
      ...shelves.flatMap((s) => s?.albums ?? []),
      ...libAlbums,
    ];
    const artistPool: Artist[] = [
      ...(listenAgainShelf?.artists ?? []),
      ...shelves.flatMap((s) => s?.artists ?? []),
      ...libArtists,
    ];
    const trackPool: Track[] = [
      ...(listenAgainShelf?.tracks ?? []),
      ...(shelves.find((s) => s?.title && isQuickPicksTitle(s.title))?.tracks ?? []),
      ...(Array.isArray(recentlyPlayed) ? recentlyPlayed : []),
    ];

    const maxLen = Math.max(
      playlistPool.length,
      albumPool.length,
      trackPool.length,
      artistPool.length,
    );
    for (let i = 0; i < maxLen && items.length < 27; i += 1) {
      if (i < playlistPool.length && playlistPool[i]) pushUnique({ kind: "playlist", item: playlistPool[i] });
      if (items.length >= 27) break;
      if (i < albumPool.length && albumPool[i]) pushUnique({ kind: "album", item: albumPool[i] });
      if (items.length >= 27) break;
      if (i < trackPool.length && trackPool[i]) pushUnique({ kind: "track", item: trackPool[i] });
      if (items.length >= 27) break;
      if (i < artistPool.length && artistPool[i]) pushUnique({ kind: "artist", item: artistPool[i] });
    }

    // 3. Last-resort offline/signed-out fallback
    if (items.length === 0) {
      for (const track of recentPlays) {
        if (track) pushUnique({ kind: "track", item: track });
      }
    }

    return items;
  }, [
    isLoadingHomeFeed,
    libraryState.library?.albums,
    libraryState.library?.artists,
    libraryState.library?.playlists,
    recentPlays,
    recentlyPlayed,
    speedDialShelf,
    ytmHomeFeed,
  ]);

  const hasYtmListenAgain = useMemo(
    () =>
      showYtmHomeFeed &&
      Boolean(
        ytmHomeFeed?.shelves.some((shelf) => isListenAgainTitle(shelf.title)),
      ),
    [showYtmHomeFeed, ytmHomeFeed],
  );

  /**
   * Reorders YouTube Music shelves so that "Quick picks" is positioned first,
   * while filtering out the "Speed dial" / "Listen again" shelf (rendered in SpeedDialSection).
   */
  const orderedShelves = useMemo(() => {
    if (!ytmHomeFeed?.shelves || ytmHomeFeed.shelves.length === 0) {
      return [];
    }
    const nonSpeedDialShelves = ytmHomeFeed.shelves.filter(
      (shelf) => shelf !== speedDialShelf && !isSpeedDialTitle(shelf.title),
    );
    const shelves = [...nonSpeedDialShelves];
    const quickPicksIdx = shelves.findIndex((shelf) => isQuickPicksTitle(shelf.title));

    if (quickPicksIdx > 0) {
      const [quickShelf] = shelves.splice(quickPicksIdx, 1);
      shelves.unshift(quickShelf);
    }
    return shelves;
  }, [speedDialShelf, ytmHomeFeed]);

  const quickPicksShelf = useMemo(() => {
    return orderedShelves.find((shelf) => isQuickPicksTitle(shelf.title) || shelf.tracks.length > 0) ?? null;
  }, [orderedShelves]);

  const trendingCommunityShelf = useMemo(() => {
    if (!ytmHomeFeed?.shelves) return null;
    return (
      ytmHomeFeed.shelves.find((s) => {
        const t = s.title.toLowerCase();
        return (
          t.includes("trending") ||
          t.includes("trend") ||
          t.includes("community") ||
          t.includes("कम्युनिटी") ||
          t.includes("ट्रेंडिंग")
        );
      }) ?? null
    );
  }, [ytmHomeFeed]);

  const remainingOtherShelves = useMemo(() => {
    // Keep authentic YouTube Music FEmusic_home shelf order intact, skipping only the
    // duplicate Daily Discover shelf when DailyDiscover section is already shown.
    return orderedShelves.filter(
      (s) =>
        s !== trendingCommunityShelf &&
        !(
          showMadeForYou &&
          (s.title.toLowerCase().includes("discover") ||
            s.title.includes("डिस्कवर") ||
            s.title.includes("खोज"))
        ),
    );
  }, [orderedShelves, trendingCommunityShelf, showMadeForYou]);

  const dailyDiscoverTracks = useMemo(() => {
    // 1. Prioritize authentic YouTube Music "Your Daily Discover" / "Discover Mix" shelf
    const discoverShelf = ytmHomeFeed?.shelves.find((s) => {
      const t = s.title.toLowerCase();
      return (
        s.tracks.length > 0 &&
        (t.includes("discover") || t.includes("डिस्कवर") || t.includes("daily discover") || t.includes("खोज"))
      );
    });
    if (discoverShelf && discoverShelf.tracks.length > 0) {
      return discoverShelf.tracks.slice(0, 16);
    }

    // 2. Fallback to Quick picks shelf tracks
    if (quickPicksShelf && quickPicksShelf.tracks.length > 0) {
      return quickPicksShelf.tracks.slice(0, 16);
    }

    // 3. Fallback to suggestions
    if (suggestions && suggestions.length > 0) {
      return suggestions.slice(0, 16);
    }
    return [];
  }, [ytmHomeFeed, quickPicksShelf, suggestions]);

  useEffect(() => {
    if (!showYtmHomeFeed) return;
    if (libraryState.status !== "ready" && libraryState.status !== "signed-out") return;
    const accountKey = libraryState.library?.account?.name ?? (libraryState.status === "signed-out" ? "signed-out" : "authenticated");
    const isHomeFeedCacheFresh =
      Boolean(persistentHomeFeed)
      && syncedConfirmedAccount === accountKey
      && isFreshWithinTtl(syncedConfirmedAccountAt);
    const needsConfirmedSync =
      Boolean(libraryState.sessionConfirmedAt)
      && (syncedConfirmedAccount !== accountKey || !isFreshWithinTtl(syncedConfirmedAccountAt));

    if (persistentHomeFeed && (isHomeFeedCacheFresh || !needsConfirmedSync)) {
      setYtmHomeFeed(persistentHomeFeed);
      return;
    }

    let cancelled = false;
    if (!persistentHomeFeed) {
      setIsLoadingHomeFeed(true);
    }

    const browseTimeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Home feed request timed out")), 12000),
    );

    const onFreshHomeUpdate = (freshPage: BrowsePage) => {
      if (cancelled || selectedMood) return;
      persistentHomeFeed = freshPage;
      syncedConfirmedAccount = accountKey;
      syncedConfirmedAccountAt = Date.now();
      setYtmHomeFeed(freshPage);
    };

    if (needsConfirmedSync) {
      syncedConfirmedAccount = accountKey;
      syncedConfirmedAccountAt = Date.now();
    }

    Promise.race([
      libraryController.getBrowsePage("home", false, onFreshHomeUpdate),
      browseTimeout,
    ])
      .then((page) => {
        if (!cancelled && !selectedMood) {
          persistentHomeFeed = page;
          syncedConfirmedAccount = accountKey;
          syncedConfirmedAccountAt = Date.now();
          setYtmHomeFeed(page);
        }
      })
      .catch((error: unknown) => {
        logInternalError("HomePage.ytmHomeFeed failed", error);
      })
      .finally(() => {
        if (!cancelled) setIsLoadingHomeFeed(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    libraryController,
    libraryState.library?.account?.name,
    libraryState.sessionConfirmedAt,
    libraryState.status,
    selectedMood,
    showYtmHomeFeed,
  ]);

  useEffect(() => {
    if (selectedMood) return;

    const cachedLocal = persistentSuggestions ?? readSuggestionCache(suggestionCacheKey);
    const hasInitialCache = Boolean(cachedLocal && cachedLocal.length > 0);
    if (hasInitialCache && suggestions.length === 0) {
      persistentSuggestions = cachedLocal!;
      setSuggestions(cachedLocal!);
      setIsLoadingSuggestions(false);
    }

    const homeFeedTracks = uniqueTracks([
      ...dailyDiscoverTracks,
      ...(quickPicksShelf?.tracks ?? EMPTY_TRACKS),
    ]);
    const accountKey = `${libraryState.library?.account?.name ?? libraryState.status}:${recentTrackKey}:${homeFeedTracks.length > 0 ? homeFeedTracks[0].id : "no-feed"}`;
    const isSuggestionsSyncFresh =
      syncedPersonalizedSuggestionsKey === accountKey
      && isFreshWithinTtl(syncedPersonalizedSuggestionsAt);
    const shouldRefreshInBackground =
      !hasRefreshedSuggestionsInSession
      || (libraryState.status === "ready" && !isSuggestionsSyncFresh);

    // Wait briefly if library & auth cookie are still restoring (~10-50ms) and nothing is cached yet
    if (isWaitingForLibrary && !hasInitialCache) {
      loadIdRef.current += 1;
      setIsLoadingSuggestions(true);
      const fallbackTimer = setTimeout(() => {
        setIsLoadingSuggestions(false);
      }, 1800);
      return () => clearTimeout(fallbackTimer);
    }

    if (hasInitialCache && !shouldRefreshInBackground) {
      setIsLoadingSuggestions(false);
      return;
    }

    if (libraryState.status === "ready") {
      syncedPersonalizedSuggestionsKey = accountKey;
      syncedPersonalizedSuggestionsAt = Date.now();
    }

    const loadId = ++loadIdRef.current;
    if (!hasInitialCache) {
      setIsLoadingSuggestions(true);
    }

    const loadSuggestions = async (): Promise<Track[]> => {
      const seeds = pickPersonalizedSeeds({
        localHistory: recentPlays,
        likedSongs,
        recentlyPlayed,
        homeFeedTracks,
        maxSeeds: 4,
      });
      const recTracks: Track[] = [];
      const searchFallback: Track[] = [];

      if (seeds.length > 0) {
        const recsTimeout = new Promise<PromiseSettledResult<Track[]>[]>((resolve) =>
          setTimeout(() => resolve([]), 6000),
        );
        const recsPromise = Promise.allSettled(
          seeds.map((seed) => libraryController.getRecommendations(seed)),
        );
        const recommendationSets = await Promise.race([recsPromise, recsTimeout]);
        for (const result of recommendationSets) {
          if (result.status === "fulfilled") {
            recTracks.push(...result.value);
          }
        }
      }

      // Only fall back to generic discovery search queries when genuinely signed out
      // with zero account history, zero local plays, and zero YouTube Music home shelves.
      const hasTasteSignals = seeds.length > 0 || recentPlays.length > 0 || likedSongs.length > 0;
      if (!hasTasteSignals || (recTracks.length + homeFeedTracks.length < 8 && !hasTasteSignals && !isWaitingForLibrary)) {
        const randomQueries = shuffle(DISCOVERY_QUERIES).slice(0, 2);
        const searchTimeout = new Promise<PromiseSettledResult<Track[]>[]>((resolve) =>
          setTimeout(() => resolve([]), 5000),
        );
        const searchPromise = Promise.allSettled(
          randomQueries.map((query) => searchController.searchTracks(query)),
        );
        const searchSets = await Promise.race([searchPromise, searchTimeout]);
        for (const res of searchSets) {
          if (res.status === "fulfilled") {
            searchFallback.push(...res.value);
          }
        }
      }

      const previousIds = new Set((cachedLocal ?? []).slice(0, 14).map((t) => t.id));
      return curateMadeForYouTracks({
        recommendations: recTracks,
        homeDiscover: homeFeedTracks,
        likedSongs,
        recentlyPlayed,
        localHistory: recentPlays,
        searchFallback,
        previousIds,
        limit: 36,
      });
    };

    let cancelled = false;
    let refreshTimer: number | undefined;

    const startLoad = () => {
      if (cancelled) return;
      let loadPromise = suggestionLoads.get(accountKey);
      if (!loadPromise) {
        loadPromise = loadSuggestions().catch((error) => {
          logInternalError("HomePage loadSuggestions failed", error);
          return [];
        });
        suggestionLoads.set(accountKey, loadPromise);
      }

      void loadPromise
        .then((loadedSuggestions) => {
          if (loadedSuggestions.length > 0) {
            hasRefreshedSuggestionsInSession = true;
            syncedPersonalizedSuggestionsKey = accountKey;
            syncedPersonalizedSuggestionsAt = Date.now();
            writeSuggestionCache(suggestionCacheKey, loadedSuggestions);
            persistentSuggestions = loadedSuggestions;
            if (!cancelled && loadId === loadIdRef.current) {
              setSuggestions(loadedSuggestions);
            }
          }
        })
        .finally(() => {
          suggestionLoads.delete(accountKey);
          if (!cancelled && loadId === loadIdRef.current) {
            setIsLoadingSuggestions(false);
          }
        });
    };

    if (hasInitialCache) {
      // Cached suggestions are already visible; stagger background refresh so initial paint & scroll stay smooth.
      refreshTimer = window.setTimeout(startLoad, 1200);
    } else {
      startLoad();
    }

    return () => {
      cancelled = true;
      if (refreshTimer !== undefined) {
        window.clearTimeout(refreshTimer);
      }
    };
  }, [
    dailyDiscoverTracks,
    isWaitingForLibrary,
    libraryController,
    libraryState.library?.account?.name,
    libraryState.status,
    likedSongs,
    quickPicksShelf,
    recentTrackKey,
    recentlyPlayed,
    searchController,
    selectedMood,
    suggestionCacheKey,
    suggestions.length,
  ]);

  const handleRefresh = useCallback(async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    setIsLoadingSuggestions(true);

    // Invalidate local in-memory persistent cache so fresh data takes over immediately
    persistentSuggestions = null;
    persistentHomeFeed = null;
    hasRefreshedSuggestionsInSession = false;
    syncedConfirmedAccount = null;
    syncedConfirmedAccountAt = 0;
    syncedPersonalizedSuggestionsKey = null;
    syncedPersonalizedSuggestionsAt = 0;
    suggestionCache.clear();
    suggestionLoads.clear();
    moodRequestIdRef.current += 1;
    setSelectedMood("");
    setLoadingMoodId(null);

    const fetchHomeFeed = async () => {
      if (!showYtmHomeFeed || (libraryState.status !== "ready" && libraryState.status !== "signed-out")) {
        setIsLoadingHomeFeed(false);
        return;
      }
      setIsLoadingHomeFeed(true);
      try {
        // Pass forceRefresh = true to bypass cache and fetch fresh from YouTube Music
        const page = await libraryController.getBrowsePage("home", true);
        const accountKey = libraryState.library?.account?.name ?? (libraryState.status === "signed-out" ? "signed-out" : "authenticated");
        persistentHomeFeed = page;
        syncedConfirmedAccount = accountKey;
        syncedConfirmedAccountAt = Date.now();
        setYtmHomeFeed(page);
      } catch (err) {
        logInternalError("HomePage.handleRefresh ytmHomeFeed failed", err);
      } finally {
        setIsLoadingHomeFeed(false);
      }
    };

    const fetchFreshSuggestions = async (freshHomePage?: BrowsePage) => {
      const prevTopIds = new Set(suggestions.slice(0, 14).map((t) => t.id));
      try {
        const homeTracks = freshHomePage
          ? uniqueTracks(freshHomePage.shelves.flatMap((s) => s.tracks))
          : uniqueTracks([...dailyDiscoverTracks, ...(quickPicksShelf?.tracks ?? EMPTY_TRACKS)]);
        const seeds = pickPersonalizedSeeds({
          localHistory: recentPlays,
          likedSongs,
          recentlyPlayed,
          homeFeedTracks: homeTracks,
          maxSeeds: 4,
        });

        const recsTask =
          seeds.length > 0
            ? Promise.race([
                Promise.allSettled(seeds.map((seed) => libraryController.getRecommendations(seed))),
                new Promise<PromiseSettledResult<Track[]>[]>((resolve) => setTimeout(() => resolve([]), 6000)),
              ])
            : Promise.resolve<PromiseSettledResult<Track[]>[]>([]);

        const hasTasteSignals = seeds.length > 0 || recentPlays.length > 0 || likedSongs.length > 0;
        const query = !hasTasteSignals ? shuffle(DISCOVERY_QUERIES)[0] : null;
        const searchTask = query
          ? Promise.race([
            searchController.searchTracks(query),
            new Promise<Track[]>((resolve) => setTimeout(() => resolve([]), 5000)),
          ])
          : Promise.resolve<Track[]>([]);

        const [recResults, searchResults] = await Promise.all([recsTask, searchTask]);
        const recTracks = recResults.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
        const fresh = curateMadeForYouTracks({
          recommendations: recTracks,
          homeDiscover: homeTracks,
          likedSongs,
          recentlyPlayed,
          localHistory: recentPlays,
          searchFallback: searchResults,
          previousIds: prevTopIds,
          limit: 36,
        });

        if (fresh.length > 0) {
          const accountKey = `${libraryState.library?.account?.name ?? libraryState.status}:${recentTrackKey}:${homeTracks.length > 0 ? homeTracks[0].id : "no-feed"}`;
          hasRefreshedSuggestionsInSession = true;
          syncedPersonalizedSuggestionsKey = accountKey;
          syncedPersonalizedSuggestionsAt = Date.now();
          persistentSuggestions = fresh;
          writeSuggestionCache(suggestionCacheKey, fresh);
          setSuggestions(fresh);
        }
      } catch (err) {
        logInternalError("HomePage.handleRefresh suggestions failed", err);
      }
    };

    void libraryController.refresh({ suppressFailure: true }).catch(() => { });
    const [homeResult] = await Promise.allSettled([
      (async () => {
        await fetchHomeFeed();
        return persistentHomeFeed ?? undefined;
      })(),
    ]);
    await fetchFreshSuggestions(homeResult.status === "fulfilled" ? homeResult.value : undefined);
    setIsLoadingSuggestions(false);
    setIsRefreshing(false);
  }, [
    dailyDiscoverTracks,
    isRefreshing,
    libraryController,
    libraryState.library?.account?.name,
    libraryState.status,
    likedSongs,
    quickPicksShelf,
    recentPlays,
    recentTrackKey,
    recentlyPlayed,
    searchController,
    showYtmHomeFeed,
    suggestionCacheKey,
    suggestions,
  ]);

  useEffect(() => {
    const onRefreshEvent = () => {
      void handleRefresh();
    };
    window.addEventListener("neno:refresh-home", onRefreshEvent);
    return () => {
      window.removeEventListener("neno:refresh-home", onRefreshEvent);
    };
  }, [handleRefresh]);

  const handleMoodSelect = useCallback(
    async (moodId: string, chip?: BrowseLink) => {
      const requestId = ++moodRequestIdRef.current;
      const nextMood = selectedMood === moodId ? "" : moodId;
      setSelectedMood(nextMood);

      if (!nextMood) {
        setLoadingMoodId(null);
        // Deselected: restore home feed
        if (persistentHomeFeed) {
          setYtmHomeFeed(persistentHomeFeed);
        }
        if (persistentSuggestions && persistentSuggestions.length > 0) {
          setSuggestions(persistentSuggestions);
        }
        return;
      }

      setLoadingMoodId(nextMood);
      setIsLoadingHomeFeed(true);
      setIsLoadingSuggestions(true);

      const mood = MOOD_FILTERS.find((m) => m.id === nextMood);
      const targetParams = chip?.params;
      const targetBrowseId = chip?.browseId || "FEmusic_home";
      const targetTitle = chip?.title || mood?.label || nextMood;

      try {
        let feedPage: BrowsePage | null = null;
        if (targetParams || targetBrowseId !== "FEmusic_home") {
          feedPage = await libraryController.getBrowsePage({
            browseId: targetBrowseId,
            title: targetTitle,
            params: targetParams,
          });
        }
        if (requestId !== moodRequestIdRef.current) return;

        if (feedPage && feedPage.shelves.length > 0) {
          setYtmHomeFeed(feedPage);
          const allTracks = feedPage.shelves.flatMap((s) => s.tracks);
          if (allTracks.length > 0) {
            setSuggestions(allTracks.slice(0, 36));
          }
        } else if (mood?.query) {
          // If browse page returns empty or has no params, search YouTube Music for matching tracks
          const results = await searchController.searchTracks(mood.query);
          if (requestId !== moodRequestIdRef.current) return;
          if (results && results.length > 0) {
            setSuggestions(shuffle(results).slice(0, 36));
            // Synthesize a Quick picks shelf for this mood
            setYtmHomeFeed({
              title: mood.label,
              shelves: [
                {
                  title: "Quick picks",
                  tracks: results.slice(0, 20),
                  albums: [],
                  playlists: [],
                  artists: [],
                  links: [],
                },
                ...(persistentHomeFeed?.shelves.filter((s) => !isQuickPicksTitle(s.title)) ?? []),
              ],
            });
          }
        }
      } catch (err) {
        if (requestId !== moodRequestIdRef.current) return;
        logInternalError("HomePage.handleMoodSelect failed", err);
        // Fallback to search query
        if (mood?.query) {
          try {
            const results = await searchController.searchTracks(mood.query);
            if (requestId === moodRequestIdRef.current && results && results.length > 0) {
              setSuggestions(shuffle(results).slice(0, 36));
            }
          } catch { }
        }
      } finally {
        if (requestId === moodRequestIdRef.current) {
          setIsLoadingHomeFeed(false);
          setIsLoadingSuggestions(false);
          setLoadingMoodId(null);
        }
      }
    },
    [libraryController, searchController, selectedMood],
  );

  const compactRecent = useMemo(
    () => recentPlays.slice(0, RECENT_COMPACT_COUNT),
    [recentPlays],
  );
  const largeRecent = useMemo(
    () => recentPlays.slice(RECENT_COMPACT_COUNT, RECENT_COMPACT_COUNT + RECENT_LARGE_COUNT),
    [recentPlays],
  );
  const topSuggestions = suggestions.slice(0, TOP_SUGGESTIONS_COUNT);
  const moreSuggestions = suggestions.slice(
    TOP_SUGGESTIONS_COUNT,
    TOP_SUGGESTIONS_COUNT + MORE_SUGGESTIONS_COUNT,
  );
  const surpriseSuggestions = useMemo(
    () => uniqueTracks([...suggestions, ...dailyDiscoverTracks]),
    [suggestions, dailyDiscoverTracks],
  );
  const playTrack = useCallback((track: Track, _queue?: readonly Track[]) => {
    return playerController.playTrackById(track.id, undefined, true, false, undefined, {
      initialTrack: track,
    });
  }, [playerController]);
  const playSurpriseTrack = useCallback((track: Track, queue: readonly Track[]) => {
    return playerController.playTrackById(
      track.id,
      queue,
      true,
      false,
      { type: "mix", title: "Surprise Mix" },
      { initialTrack: track },
    );
  }, [playerController]);
  const warmSurpriseTrack = useCallback((track: Track) => {
    playerController.warmTrack(track, { force: true });
  }, [playerController]);

  const dailyDiscoverSection = (
    <section
      className={`flex flex-col gap-2.5 overflow-y-visible ${isLoadingHomeFeed && dailyDiscoverTracks.length === 0 ? "opacity-60" : "opacity-100 transition-opacity"
        }`}
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-xl font-bold tracking-tight text-foreground">Daily Discover</h3>
        {!isMobile && (
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={isRefreshing}
            className="flex items-center gap-1.5 rounded-full bg-card/90 border border-white/[0.08] px-3 py-1 text-xs font-semibold text-muted-foreground transition-all hover:bg-card hover:border-white/[0.2] hover:text-foreground active:scale-95 disabled:opacity-50 shadow-xs"
            aria-label="Refresh recommendations"
          >
            <RefreshIcon size={14} className={cn(isRefreshing && "animate-spin text-primary")} />
            <span>{isRefreshing ? "Refreshing…" : "Refresh"}</span>
          </button>
        )}
      </div>

      {isMobile ? (
        <div className="flex w-full gap-2.5 sm:gap-3 overflow-x-auto no-scrollbar snap-x snap-mandatory scroll-px-4 py-0.5 px-0.5 [touch-action:pan-x_pan-y] [-webkit-overflow-scrolling:touch] overscroll-x-contain">
          {isLoadingHomeFeed && dailyDiscoverTracks.length === 0 ? (
            Array.from({ length: 5 }, (_, index) => (
              <div key={index} className="w-32 sm:w-36 shrink-0 aspect-[3/4] snap-center">
                <PickCardSkeleton />
              </div>
            ))
          ) : (
            (dailyDiscoverTracks.length > 0 ? dailyDiscoverTracks : topSuggestions).map((track) => (
              <div key={track.id} className="w-32 sm:w-36 shrink-0 aspect-[3/4] snap-center">
                <PickCard
                  artworkUrl={track.artworkUrl}
                  title={track.title}
                  subtitle={track.artist}
                  onContextMenu={(event) => openTrackMenu(event, track)}
                  onSelect={() =>
                    playTrack(track, dailyDiscoverTracks.length > 0 ? dailyDiscoverTracks : suggestions)
                  }
                  onWarm={() => playerController.warmTrack(track)}
                />
              </div>
            ))
          )}
        </div>
      ) : (
        <CylinderCarousel
          key={isLoadingHomeFeed && dailyDiscoverTracks.length === 0 ? "skeleton" : "content"}
          itemSize={PICKS_ITEM_SIZE}
          height={PICKS_STAGE_HEIGHT}
          visibleItems={PICKS_VISIBLE_ITEMS}
          itemAspect={PICKS_ASPECT}
          arc={PICKS_ARC}
          minScale={PICKS_MIN_SCALE}
          variant="convex"
          className="-mx-4 cursor-grab active:cursor-grabbing overflow-x-clip overflow-y-visible"
        >
          {isLoadingHomeFeed && dailyDiscoverTracks.length === 0 ? (
            Array.from({ length: PICKS_SKELETON_COUNT }, (_, index) => (
              <PickCardSkeleton key={index} />
            ))
          ) : (
            (dailyDiscoverTracks.length > 0 ? dailyDiscoverTracks : topSuggestions).map((track) => (
              <PickCard
                key={track.id}
                artworkUrl={track.artworkUrl}
                title={track.title}
                subtitle={track.artist}
                onContextMenu={(event) => openTrackMenu(event, track)}
                onSelect={() =>
                  playTrack(track, dailyDiscoverTracks.length > 0 ? dailyDiscoverTracks : suggestions)
                }
                onWarm={() => playerController.warmTrack(track)}
              />
            ))
          )}
        </CylinderCarousel>
      )}
      {isLoadingSuggestions && <span className="sr-only" role="status">Loading suggestions</span>}
    </section>
  );

  return (
    <div className="flex flex-col gap-4 sm:gap-6 pb-8">
      {isMobile && onOpenSearch && (
        <MobileHeader
          onOpenSearch={onOpenSearch}
          onSignIn={onSignIn}
          onOpenSettings={onOpenSettings}
          onRefresh={handleRefresh}
          isRefreshing={isRefreshing}
        />
      )}

      {/* ── Mood Chips Header (Matches YouTube Music) ───────────────────── */}
      <div className="flex flex-col gap-2 -mt-2.5 sm:mt-0">
        {!isMobile && (
          <div className="flex items-center justify-between">
            <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-foreground drop-shadow-xs">
              {greeting}
              {libraryState.library?.account?.name ? (
                <span className="text-primary font-bold">, {libraryState.library.account.name.split(" ")[0]}</span>
              ) : null}
            </h1>
          </div>
        )}

        {/* YouTube Music Style Filter Pills */}
        <div className="flex gap-2 overflow-x-auto pb-0.5 no-scrollbar snap-x snap-proximity scroll-px-4 [touch-action:pan-x_pan-y] [-webkit-overflow-scrolling:touch] overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {(() => {
            // If YouTube Music provided dynamic chips in the home feed, use them!
            const dynamicChips = persistentHomeFeed?.headerChips ?? ytmHomeFeed?.headerChips;
            if (dynamicChips && dynamicChips.length > 0) {
              return dynamicChips.map((chip) => {
                const isSelected = selectedMood === chip.title;
                const isChipLoading = loadingMoodId === chip.title;
                return (
                  <button
                    key={`${chip.title}:${chip.params ?? ""}`}
                    type="button"
                    onClick={() => void handleMoodSelect(chip.title, chip)}
                    className={cn(
                      "shrink-0 snap-center rounded-lg px-3.5 py-1.5 text-xs font-semibold tracking-tight transition-[transform,background-color,border-color,color] duration-100 active:scale-95 cursor-pointer select-none border flex items-center gap-1.5",
                      isSelected
                        ? "bg-foreground text-background border-foreground shadow-sm font-bold"
                        : "bg-card/80 hover:bg-card text-foreground border-border/50",
                    )}
                  >
                    {isChipLoading && (
                      <SpinnerSteps size={12} className="text-background shrink-0" />
                    )}
                    <span>{chip.title}</span>
                  </button>
                );
              });
            }

            // Fallback: standard YouTube Music chips
            return MOOD_FILTERS.map((mood) => {
              const isSelected = selectedMood === mood.id;
              const isChipLoading = loadingMoodId === mood.id;
              return (
                <button
                  key={mood.id}
                  type="button"
                  onClick={() => void handleMoodSelect(mood.id)}
                  className={cn(
                    "shrink-0 snap-center rounded-lg px-3.5 py-1.5 text-xs font-semibold tracking-tight transition-[transform,background-color,border-color,color] duration-100 active:scale-95 cursor-pointer select-none border flex items-center gap-1.5",
                    isSelected
                      ? "bg-foreground text-background border-foreground shadow-sm font-bold"
                      : "bg-card/80 hover:bg-card text-foreground border-border/50",
                  )}
                >
                  {isChipLoading && (
                    <SpinnerSteps size={12} className="text-background shrink-0" />
                  )}
                  <span>{mood.label}</span>
                </button>
              );
            });
          })()}
        </div>
      </div>

      {libraryState.status === "signed-out" && (
        <section className="flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 rounded-2xl bg-card/90 border border-white/[0.08] p-4 shadow-[0_4px_20px_rgba(0,0,0,0.18)]">
          <div className="flex flex-col gap-0.5">
            <h2 className="text-base font-bold text-foreground">You&apos;re not signed in</h2>
            <p className="text-xs sm:text-sm text-muted-foreground">Sign in to access your YouTube Music history, playlists, and albums.</p>
          </div>
          <button
            type="button"
            onClick={() => void onSignIn()}
            className="self-start sm:self-auto shrink-0 rounded-full bg-primary px-5 py-2 text-xs font-semibold text-primary-foreground shadow-xs transition-transform active:scale-95 hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Sign in
          </button>
        </section>
      )}

      {/* ── 1. Topmost: Hero Songs (DailyDiscoverCard UI) ────── */}
      <section className="w-full flex flex-col gap-2.5">
        {loadingMoodId || isRefreshing ? (
          /* INSTANT SWIMMING SHIMMER CARDS FOR MADE FOR YOU */
          <div className="flex gap-3 sm:gap-4 overflow-x-auto pb-1 snap-x snap-mandatory scroll-px-4 sm:scroll-px-6 no-scrollbar overscroll-x-contain">
            {Array.from({ length: 3 }).map((_, i) => (
              <div
                key={i}
                className="w-[84vw] max-w-[340px] aspect-[4/5] min-h-[340px] shrink-0 snap-center rounded-3xl overflow-hidden bg-neutral-900 border border-white/10 relative shadow-2xl"
              >
                {/* Swimming light sweep */}
                <div className="absolute inset-0 -translate-x-full animate-shimmer bg-gradient-to-r from-transparent via-white/15 to-transparent pointer-events-none" />
                <div className="absolute inset-0 bg-gradient-to-t from-black via-black/40 to-transparent" />
                <div className="absolute bottom-6 left-6 right-6 flex flex-col gap-2.5">
                  <div className="h-6 w-3/4 rounded-xl bg-white/15" />
                  <div className="h-4 w-1/2 rounded-lg bg-white/10" />
                </div>
              </div>
            ))}
          </div>
        ) : (topSuggestions.length > 0 ? topSuggestions : (!isLoadingSuggestions && !isWaitingForLibrary ? dailyDiscoverTracks : EMPTY_TRACKS)).length > 0 ? (
          <div className="flex gap-3 sm:gap-4 overflow-x-auto pb-1 snap-x snap-mandatory scroll-px-4 sm:scroll-px-6 no-scrollbar [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [touch-action:pan-x_pan-y] [-webkit-overflow-scrolling:touch] overscroll-x-contain">
            <SurpriseMeCard
              tracks={surpriseSuggestions}
              onPlayTrack={playSurpriseTrack}
              onWarmTrack={warmSurpriseTrack}
            />
            {(topSuggestions.length > 0 ? topSuggestions : (!isLoadingSuggestions && !isWaitingForLibrary ? dailyDiscoverTracks : EMPTY_TRACKS)).map((track) => (
              <DailyDiscoverCard
                key={track.id}
                track={track}
                queue={topSuggestions.length > 0 ? suggestions : dailyDiscoverTracks}
                reasonText="YouTube Music • Made for you"
                playerController={playerController}
              />
            ))}
          </div>
        ) : (isLoadingHomeFeed || isLoadingSuggestions || isWaitingForLibrary) ? (
          <div className="flex gap-3 sm:gap-4 overflow-x-auto pb-1 snap-x snap-mandatory scroll-px-4 sm:scroll-px-6 no-scrollbar overscroll-x-contain">
            {Array.from({ length: 3 }).map((_, i) => (
              <div
                key={i}
                className="w-[84vw] max-w-[340px] aspect-[4/5] min-h-[340px] shrink-0 snap-center rounded-3xl overflow-hidden bg-neutral-900 border border-white/10 relative shadow-2xl"
              >
                <div className="absolute inset-0 -translate-x-full animate-shimmer bg-gradient-to-r from-transparent via-white/15 to-transparent pointer-events-none" />
                <div className="absolute inset-0 bg-gradient-to-t from-black via-black/40 to-transparent" />
                <div className="absolute bottom-6 left-6 right-6 flex flex-col gap-2.5">
                  <div className="h-6 w-3/4 rounded-xl bg-white/15" />
                  <div className="h-4 w-1/2 rounded-lg bg-white/10" />
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {/* ── Mood Loading Swimming Shimmer Shelves ── */}
      {loadingMoodId && (
        <section className="flex flex-col gap-3 my-2 animate-in fade-in duration-200">
          <div className="relative overflow-hidden h-6 w-44 rounded-lg bg-white/10">
            <div className="absolute inset-0 -translate-x-full animate-shimmer bg-gradient-to-r from-transparent via-white/20 to-transparent pointer-events-none" />
          </div>
          <div className="grid grid-cols-2 gap-2 sm:gap-2.5 sm:[grid-template-columns:repeat(auto-fill,minmax(14.5rem,1fr))]">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="relative overflow-hidden flex items-center gap-2.5 rounded-2xl border border-white/[0.08] bg-card/60 p-2 shadow-xs"
              >
                <div className="absolute inset-0 -translate-x-full animate-shimmer bg-gradient-to-r from-transparent via-white/10 to-transparent pointer-events-none" />
                <div className="size-11 shrink-0 rounded-xl bg-white/10" />
                <div className="flex flex-col gap-1.5 flex-1 min-w-0">
                  <div className="h-3 w-3/4 rounded-md bg-white/15" />
                  <div className="h-2.5 w-1/2 rounded-md bg-white/10" />
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ── 2. Speed dial ─────────────────────────────────────────────────── */}
      {(libraryState.status === "ready" || libraryState.status === "signed-out") &&
        !loadingMoodId &&
        (speedDialItems.length > 0 || isLoadingHomeFeed) && (
          <SpeedDialSection
            items={speedDialItems}
            account={libraryState.library?.account}
            playerController={playerController}
            onOpenSpeedDial={() => onOpenSpeedDial?.(speedDialItems)}
            onOpenAlbum={onOpenAlbum}
            onOpenPlaylist={onOpenPlaylist}
            onOpenArtist={onOpenArtist}
            isLoading={isLoadingHomeFeed && speedDialItems.length === 0}
          />
        )}

      {/* ── 3. Quick Destinations (Library, Browse, History, Downloads) ───── */}
      {!loadingMoodId && <HomeDestinations {...destinations} />}

      {/* ── 4. Daily Discover ─────────────────────────────────────────────── */}
      {showMadeForYou && !loadingMoodId && dailyDiscoverSection}

      {/* ── 5. Trending community Playlist ────────────────────────────────── */}
      {showYtmHomeFeed &&
        (libraryState.status === "ready" || libraryState.status === "signed-out") &&
        !loadingMoodId && (
          trendingCommunityShelf ? (
            <div className="flex flex-col gap-2.5">
              <BrowseShelves
                shelves={[trendingCommunityShelf]}
                playerController={playerController}
                libraryController={libraryController}
                onOpenAlbum={onOpenAlbum ?? NOOP}
                onOpenArtist={onOpenArtist ?? NOOP}
                onOpenPlaylist={onOpenPlaylist ?? NOOP}
                onFollowLink={(link) => void handleMoodSelect(link.title, link)}
              />
            </div>
          ) : isLoadingHomeFeed ? (
            <section className="flex flex-col gap-2.5">
              <div className="h-6 w-48 rounded-lg bg-white/10 animate-pulse" />
              <AlbumGridSkeleton count={isMobile ? 3 : 6} label="Loading trending community playlists" />
            </section>
          ) : null
        )}

      {compactRecent.length === 0 && isWaitingForLibrary && !loadingMoodId && (
        <section className="flex flex-col gap-2.5">
          <h2 className="text-xl font-bold tracking-tight text-foreground">Recently played</h2>
          <div
            className="grid grid-cols-2 gap-2 sm:gap-2.5 sm:[grid-template-columns:repeat(auto-fill,minmax(14.5rem,1fr))]"
            role="status"
            aria-label="Loading recently played"
          >
            {Array.from({ length: RECENT_COMPACT_COUNT }, (_, index) => (
              <div
                key={index}
                className="flex items-center gap-2.5 rounded-xl border border-white/[0.06] bg-card/25 p-1.5 animate-pulse"
              >
                <div
                  className="size-11 shrink-0 rounded-lg bg-foreground/10"
                  style={{ animationDelay: `${index * 50}ms` }}
                />
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div
                    className="h-3 w-3/4 rounded-md bg-foreground/10"
                    style={{ animationDelay: `${index * 50}ms` }}
                  />
                  <div
                    className="h-2.5 w-1/2 rounded-md bg-foreground/10"
                    style={{ animationDelay: `${index * 50}ms` }}
                  />
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {compactRecent.length > 0 && !loadingMoodId && (
        <section className="flex flex-col gap-2.5">
          <div className="flex items-center justify-between">
            <h2 className="text-xl font-bold tracking-tight text-foreground">Recently played</h2>
            {isMobile && (
              <button
                type="button"
                onClick={destinations.onOpenHistory}
                className="text-xs font-semibold text-primary"
              >
                See all
              </button>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:gap-2.5 sm:[grid-template-columns:repeat(auto-fill,minmax(14.5rem,1fr))]">
            {compactRecent.map((track) => (
              <div
                key={track.id}
                className="group/recent relative flex items-center gap-2.5 rounded-2xl border border-white/[0.08] bg-card/90 p-1.5 text-left transition-[border-color,background-color,transform] duration-150 hover:border-white/[0.22] hover:bg-card hover:shadow-[0_4px_20px_rgba(0,0,0,0.22)] active:scale-[0.97] overflow-hidden"
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left focus:outline-none"
                  onContextMenu={(event) => openTrackMenu(event, track)}
                  onClick={() => playTrack(track, recentPlays)}
                >
                  <div className="relative size-11 shrink-0 overflow-hidden rounded-xl shadow-xs">
                    <TrackArtwork
                      className="size-full object-cover"
                      size={44}
                      artworkUrl={track.artworkUrl}
                      iconSize={20}
                      loading="lazy"
                    />
                    <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/40 opacity-0 group-hover/recent:opacity-100 transition-opacity">
                      <PlayActiveIcon size={16} className="text-white" />
                    </div>
                  </div>
                  <div className="flex min-w-0 flex-1 flex-col justify-center pr-1 text-foreground">
                    <strong className="truncate text-xs font-semibold leading-snug group-hover/recent:text-primary transition-colors">
                      {track.title}
                    </strong>
                    <span className="truncate text-[10px] text-muted-foreground mt-0.5">
                      {track.artist || "Unknown Artist"}
                    </span>
                  </div>
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* ── 7. Remaining Shelves (Artists, Recommended Albums, Featured Playlists, Hits) ── */}
      {showYtmHomeFeed && (libraryState.status === "ready" || libraryState.status === "signed-out") && !loadingMoodId && (
        remainingOtherShelves.length > 0 ? (
          <div className="flex flex-col gap-5 sm:gap-6">
            <BrowseShelves
              shelves={remainingOtherShelves}
              playerController={playerController}
              libraryController={libraryController}
              onOpenAlbum={onOpenAlbum ?? NOOP}
              onOpenArtist={onOpenArtist ?? NOOP}
              onOpenPlaylist={onOpenPlaylist ?? NOOP}
              onFollowLink={(link) => void handleMoodSelect(link.title, link)}
            />
          </div>
        ) : isLoadingHomeFeed ? (
          <section className="flex flex-col gap-2.5">
            <div className="h-6 w-52 rounded-lg bg-white/10 animate-pulse" />
            <AlbumGridSkeleton count={isMobile ? 4 : 8} label="Loading recommendations" />
          </section>
        ) : null
      )}

      {moreSuggestions.length === 0 && isLoadingSuggestions && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-bold tracking-tight text-foreground">More recommendations</h2>
          <AlbumGridSkeleton count={isMobile ? 4 : MORE_SUGGESTIONS_COUNT} label="Loading more recommendations" />
        </section>
      )}

      {moreSuggestions.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-bold tracking-tight text-foreground">More recommendations</h2>
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 sm:grid-cols-3 md:grid-cols-4 lg:[grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
            {moreSuggestions.map((track) => (
              <AlbumCard
                key={track.id}
                artworkUrl={track.artworkUrl}
                title={track.title}
                subtitleContent={<ArtistLinks artists={track.artists} fallback={track.artist} interactive={false} />}
                onContextMenu={(event) => openTrackMenu(event, track)}
                onClick={() => playTrack(track, suggestions)}
              />
            ))}
          </div>
        </section>
      )}

      {!hasYtmListenAgain && largeRecent.length === 0 && isWaitingForLibrary && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-bold tracking-tight text-foreground">Listen again</h2>
          <AlbumGridSkeleton count={isMobile ? 4 : RECENT_LARGE_COUNT} label="Loading listen again" />
        </section>
      )}

      {!hasYtmListenAgain && largeRecent.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-xl font-bold tracking-tight text-foreground">Listen again</h2>
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 sm:grid-cols-3 md:grid-cols-4 lg:[grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr))]">
            {largeRecent.map((track) => (
              <AlbumCard
                key={track.id}
                artworkUrl={track.artworkUrl}
                title={track.title}
                subtitleContent={<ArtistLinks artists={track.artists} fallback={track.artist} interactive={false} />}
                onContextMenu={(event) => openTrackMenu(event, track)}
                onClick={() => playTrack(track, recentPlays)}
              />
            ))}
          </div>
        </section>
      )}

      {!isLoadingSuggestions && suggestions.length === 0 && (
        <div className="px-2 py-10 text-center text-sm text-muted-foreground">
          <p>Recommendations could not be loaded.</p>
          {libraryState.status === "signed-out" && (
            <button onClick={() => void onSignIn()}>
              Sign in with YouTube Music
            </button>
          )}
        </div>
      )}
    </div>
  );
});
