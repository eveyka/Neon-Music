import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { cn, formatMinutesSeconds } from "@/lib/utils";
import {
  ArrowLeftIcon,
  ArrowUpLeftIcon,
  CloseIcon,
  HistoryIcon,
  MenuDotsIcon,
  MicIcon,
  NewReleasesIcon,
  PlayActiveIcon,
  PodcastIcon,
  SearchIcon,
  SmileFaceIcon,
  TrendingUpIcon,
  WaveformIcon,
} from "@/ui/icons";
import { SpinnerSteps } from "@/components/motion/loader";
import type { Album, Artist, Playlist, SearchResults, Track } from "../../datasource/types";
import type { SearchController } from "../../player/SearchController";
import { TrackArtwork } from "./TrackArtwork";
import { useTrackContextMenu } from "./TrackContextMenu";
import { isMacOS } from "../platform";
import { usePlaylistContextMenu } from "./PlaylistContextMenu";
import { useIsMobile } from "../hooks/useIsMobile";

const RECENT_SEARCHES_KEY = "yt-music-dock:recent-searches-v2";
const MAX_RECENT_SEARCHES = 12;
const HISTORY_SYNC_COOLDOWN_MS = 2 * 60 * 1000;
let lastHistorySyncAt = 0;

export interface RecentSearchEntry {
  id: string;
  type: "query" | "artist" | "track" | "album";
  query: string;
  title?: string;
  subtitle?: string;
  artworkUrl?: string;
  artist?: Artist;
  track?: Track;
  album?: Album;
  timestamp: number;
}

// 2x2 Explore category cards matching screenshot
const EXPLORE_CATEGORIES = [
  {
    id: "new-releases",
    label: "New releases",
    browseTab: "explore",
    query: "New Releases",
    Icon: NewReleasesIcon,
    bg: "bg-card",
  },
  {
    id: "charts",
    label: "Charts",
    browseTab: "charts",
    query: "Top Charts",
    Icon: TrendingUpIcon,
    bg: "bg-card",
  },
  {
    id: "moods-genres",
    label: "Moods & genres",
    browseTab: "moods",
    query: "Moods & genres",
    Icon: SmileFaceIcon,
    bg: "bg-card",
  },
  {
    id: "podcasts",
    label: "Podcasts",
    browseTab: "podcasts",
    query: "Podcasts",
    Icon: PodcastIcon,
    bg: "bg-card",
  },
];

function normalizeSearchText(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function normalizeSearchKey(value: string): string {
  return normalizeSearchText(value)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

function searchMatchScore(value: string, query: string): number {
  const normalizedValue = normalizeSearchText(value);
  const normalizedValueKey = normalizeSearchKey(value);
  const queryKey = normalizeSearchKey(query);
  if (!normalizedValue || !query) return 0;
  if (normalizedValue === query) return 4;
  if (normalizedValueKey && queryKey && normalizedValueKey === queryKey) return 4;
  if (normalizedValue.startsWith(query)) return 3;
  if (normalizedValueKey && queryKey && normalizedValueKey.startsWith(queryKey)) return 3;
  if (normalizedValue.includes(query)) return 2;
  if (normalizedValueKey && queryKey && normalizedValueKey.includes(queryKey)) return 2;
  if (query.includes(normalizedValue)) return 1;
  if (normalizedValueKey && queryKey && queryKey.includes(normalizedValueKey)) return 1;
  return 0;
}

const DUMMY_QUERY_NAMES = new Set([
  "radhika sundori 2.0",
  "swami ji please",
  "riding song",
  "super 30",
  "jugalbandi",
  "rebel",
]);

function sanitizeRecentSearchEntries(rawItems: unknown): RecentSearchEntry[] {
  if (!Array.isArray(rawItems)) return [];
  return rawItems
    .filter((item): item is RecentSearchEntry => {
      if (!item || typeof item !== "object") return false;
      const id = String((item as any).id || "");
      const query = String((item as any).query || "").trim();
      if (!query) return false;
      // Strip any hardcoded dummy items from previous sessions
      if (id.startsWith("def-") || id.startsWith("dummy-")) return false;
      if (DUMMY_QUERY_NAMES.has(query.toLowerCase())) return false;
      return true;
    })
    .slice(0, MAX_RECENT_SEARCHES);
}

function loadStoredRecentSearches(): RecentSearchEntry[] {
  try {
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) {
      try {
        localStorage.removeItem("yt-music-dock:recent-searches");
      } catch {
        // ignore
      }
      return [];
    }
    const parsed = JSON.parse(raw);
    const sanitized = sanitizeRecentSearchEntries(parsed);
    if (Array.isArray(parsed) && sanitized.length !== parsed.length) {
      localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(sanitized));
    }
    return sanitized;
  } catch {
    return [];
  }
}

interface SearchOverlayProps {
  isOpen: boolean;
  activeTabId: string;
  initialQuery?: string;
  searchController: SearchController;
  albums: Album[];
  playlists: Playlist[];
  onClose: () => void;
  onDismiss?: () => void;
  onSubmit: (query: string, openInNewTab: boolean) => void;
  onPlayTrack: (track: Track) => void;
  onOpenArtist: (artist: Artist) => void;
  onOpenAlbum: (album: Album) => void;
  onOpenPlaylist: (playlist: Playlist) => void;
  onQueryChange?: (query: string) => void;
  onOpenBrowse?: (tab: string) => void;
}

export function SearchOverlay({
  isOpen,
  activeTabId,
  initialQuery = "",
  searchController,
  albums,
  playlists,
  onClose,
  onDismiss,
  onSubmit,
  onPlayTrack,
  onOpenArtist,
  onOpenAlbum,
  onOpenPlaylist,
  onQueryChange,
  onOpenBrowse,
}: SearchOverlayProps) {
  const isMobile = useIsMobile();
  const { openTrackMenu } = useTrackContextMenu();
  const { openPlaylistMenu, openAlbumMenu } = usePlaylistContextMenu();
  const inputRef = useRef<HTMLInputElement>(null);
  const suggestionsReqIdRef = useRef(0);
  const searchReqIdRef = useRef(0);
  const modifiersRef = useRef({ primary: false, shift: false });
  const recognitionRef = useRef<any>(null);
  const instantSearchCacheRef = useRef<Map<string, { results: SearchResults; suggestions: string[] }>>(new Map());

  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResults>({
    artists: [],
    tracks: [],
    albums: [],
    playlists: [],
  });
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [recentSearches, setRecentSearches] = useState<RecentSearchEntry[]>(loadStoredRecentSearches);

  // Modals for Voice & Sound Search
  const [isVoiceModalOpen, setIsVoiceModalOpen] = useState(false);
  const [voiceTranscript, setVoiceTranscript] = useState("");
  const [voiceStatus, setVoiceStatus] = useState<"idle" | "listening" | "denied" | "unsupported">("idle");
  const [isSoundModalOpen, setIsSoundModalOpen] = useState(false);

  // Sync recent searches from remote YouTube Music account in background after UI settles
  useEffect(() => {
    if (!isOpen) return;
    const now = Date.now();
    if (now - lastHistorySyncAt < HISTORY_SYNC_COOLDOWN_MS) return;
    let isCurrent = true;

    const timerId = window.setTimeout(() => {
      if (!isCurrent) return;
      lastHistorySyncAt = Date.now();
      void searchController.getSearchHistory?.().then((remoteQueries) => {
        if (!isCurrent || !remoteQueries || remoteQueries.length === 0) return;
        setRecentSearches((prev) => {
          const existingQueries = new Set(prev.map((item) => item.query.trim().toLowerCase()));
          const additions: RecentSearchEntry[] = [];
          for (const queryStr of remoteQueries) {
            const trimmed = queryStr.trim();
            if (trimmed && !existingQueries.has(trimmed.toLowerCase())) {
              existingQueries.add(trimmed.toLowerCase());
              additions.push({
                id: `ytm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                type: "query",
                query: trimmed,
                timestamp: Date.now(),
              });
            }
          }
          if (additions.length === 0) return prev;
          const updated = [...prev, ...additions].slice(0, MAX_RECENT_SEARCHES);
          try {
            localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(updated));
          } catch {
            // ignore
          }
          return updated;
        });
      });
    }, 120);

    return () => {
      isCurrent = false;
      window.clearTimeout(timerId);
    };
  }, [isOpen, searchController]);

  useEffect(() => {
    if (isOpen) {
      const nextInitial = initialQuery.trim();
      if (nextInitial.length > 0) {
        setQuery(initialQuery);
        requestAnimationFrame(() => {
          const el = inputRef.current;
          if (el) {
            el.focus();
            const len = el.value.length;
            try {
              el.setSelectionRange(len, len);
            } catch {
              // Some input types ignore setSelectionRange
            }
          }
        });
      } else {
        setQuery("");
        setSearchResults({ artists: [], tracks: [], albums: [], playlists: [] });
        setSuggestions([]);
        requestAnimationFrame(() => inputRef.current?.focus());
      }
      return;
    }

    suggestionsReqIdRef.current += 1;
    searchReqIdRef.current += 1;
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop?.();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    setIsVoiceModalOpen(false);
    setVoiceStatus("idle");
  }, [activeTabId, isOpen, initialQuery]);

  useEffect(() => () => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop?.();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!isOpen) return;

    const updateModifier = (event: KeyboardEvent, pressed: boolean) => {
      if (event.key === (isMacOS ? "Meta" : "Control")) {
        modifiersRef.current.primary = pressed;
      }
      if (event.key === "Shift") modifiersRef.current.shift = pressed;
    };
    const resetModifiers = () => {
      modifiersRef.current = { primary: false, shift: false };
    };
    const handleKeyDown = (event: KeyboardEvent) => updateModifier(event, true);
    const handleKeyUp = (event: KeyboardEvent) => updateModifier(event, false);

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("blur", resetModifiers);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("blur", resetModifiers);
      resetModifiers();
    };
  }, [isOpen]);

  // Tier 1: Autocomplete Suggestions (150ms debounce, allowed at length >= 1)
  useEffect(() => {
    const trimmed = query.trim();
    if (!isOpen || trimmed.length < 1) {
      suggestionsReqIdRef.current += 1;
      setSuggestions([]);
      return;
    }

    const cacheKey = trimmed.toLowerCase();
    const cached = instantSearchCacheRef.current.get(cacheKey);
    if (cached && cached.suggestions.length > 0) {
      setSuggestions(cached.suggestions);
    }

    const reqId = ++suggestionsReqIdRef.current;
    const timeoutId = window.setTimeout(() => {
      const updateSuggestions = (nextSuggestions: string[]) => {
        if (reqId !== suggestionsReqIdRef.current) return;
        setSuggestions(nextSuggestions);
        const existing = instantSearchCacheRef.current.get(cacheKey);
        instantSearchCacheRef.current.set(cacheKey, {
          results: existing?.results ?? { artists: [], tracks: [], albums: [], playlists: [] },
          suggestions: nextSuggestions,
        });
      };

      void searchController
        .getSearchSuggestions(trimmed, updateSuggestions)
        .then((finalSuggestions) => {
          if (reqId !== suggestionsReqIdRef.current) return;
          updateSuggestions(finalSuggestions);
        })
        .catch(() => {
          // Best effort suggestions
        });
    }, 150);

    return () => window.clearTimeout(timeoutId);
  }, [isOpen, query, searchController]);

  // Tier 2: Full mixed search preview (250ms debounce, only fire at length >= 2)
  useEffect(() => {
    const trimmed = query.trim();
    if (!isOpen || trimmed.length < 2) {
      searchReqIdRef.current += 1;
      if (trimmed.length === 0) {
        setSearchResults({ artists: [], tracks: [], albums: [], playlists: [] });
      }
      setIsLoading(false);
      return;
    }

    const setInstantCache = (
      key: string,
      entry: { results: SearchResults; suggestions: string[] },
    ) => {
      const cache = instantSearchCacheRef.current;
      if (cache.has(key)) cache.delete(key);
      cache.set(key, entry);
      if (cache.size > 60) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
    };

    const cacheKey = trimmed.toLowerCase();
    const cached = instantSearchCacheRef.current.get(cacheKey);
    if (cached && (cached.results.tracks.length > 0 || cached.results.artists.length > 0)) {
      instantSearchCacheRef.current.delete(cacheKey);
      instantSearchCacheRef.current.set(cacheKey, cached);
      setSearchResults(cached.results);
      setIsLoading(false);
    } else {
      setIsLoading(true);
    }

    const reqId = ++searchReqIdRef.current;
    const timeoutId = window.setTimeout(() => {
      const updatePreview = (results: SearchResults) => {
        if (reqId !== searchReqIdRef.current) return;
        setSearchResults(results);
        setInstantCache(cacheKey, {
          results,
          suggestions: instantSearchCacheRef.current.get(cacheKey)?.suggestions ?? [],
        });
      };

      void searchController
        .search(trimmed, updatePreview)
        .then((finalResults) => {
          if (reqId !== searchReqIdRef.current) return;
          setSearchResults(finalResults);
          setInstantCache(cacheKey, {
            results: finalResults,
            suggestions: instantSearchCacheRef.current.get(cacheKey)?.suggestions ?? [],
          });
        })
        .catch(() => {
          // Keep any prior preview results cleanly
        })
        .finally(() => {
          if (reqId === searchReqIdRef.current) setIsLoading(false);
        });
    }, 250);

    return () => window.clearTimeout(timeoutId);
  }, [isOpen, query, searchController]);

  const updateRecentSearches = (
    updater: (current: RecentSearchEntry[]) => RecentSearchEntry[],
  ) => {
    setRecentSearches((current) => {
      const next = updater(current);
      try {
        localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };

  const rememberSearch = (value: string) => {
    const normalized = value.trim();
    if (!normalized) return;
    updateRecentSearches((current) => {
      const existingIndex = current.findIndex(
        (item) => item.query.toLowerCase() === normalized.toLowerCase(),
      );
      if (existingIndex !== -1) {
        const item = current[existingIndex];
        return [{ ...item, timestamp: Date.now() }, ...current.filter((_, idx) => idx !== existingIndex)];
      }
      return [
        {
          id: `search-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          type: "query" as const,
          query: normalized,
          timestamp: Date.now(),
        },
        ...current,
      ].slice(0, MAX_RECENT_SEARCHES);
    });
  };

  const rememberArtist = (artist: Artist) => {
    updateRecentSearches((current) =>
      [
        {
          id: `artist-${artist.id}`,
          type: "artist" as const,
          query: artist.name,
          title: artist.name,
          subtitle: artist.subscriberCount || "Artist",
          artworkUrl: artist.artworkUrl,
          artist,
          timestamp: Date.now(),
        },
        ...current.filter(
          (item) => item.id !== `artist-${artist.id}` && item.query.toLowerCase() !== artist.name.toLowerCase(),
        ),
      ].slice(0, MAX_RECENT_SEARCHES),
    );
  };

  const rememberTrack = (track: Track) => {
    updateRecentSearches((current) =>
      [
        {
          id: `track-${track.id}`,
          type: "track" as const,
          query: track.title,
          title: track.title,
          subtitle: track.artist,
          artworkUrl: track.artworkUrl,
          track,
          timestamp: Date.now(),
        },
        ...current.filter(
          (item) => item.id !== `track-${track.id}` && item.query.toLowerCase() !== track.title.toLowerCase(),
        ),
      ].slice(0, MAX_RECENT_SEARCHES),
    );
  };

  const rememberAlbum = (album: Album) => {
    updateRecentSearches((current) =>
      [
        {
          id: `album-${album.id}`,
          type: "album" as const,
          query: album.title,
          title: album.title,
          subtitle: album.artist || "Album",
          artworkUrl: album.artworkUrl,
          album,
          timestamp: Date.now(),
        },
        ...current.filter(
          (item) => item.id !== `album-${album.id}` && item.query.toLowerCase() !== album.title.toLowerCase(),
        ),
      ].slice(0, MAX_RECENT_SEARCHES),
    );
  };

  const removeRecentSearch = (id: string) => {
    updateRecentSearches((current) => current.filter((item) => item.id !== id));
  };

  const clearAllRecentSearches = () => {
    updateRecentSearches(() => []);
  };

  const submitQuery = (value: string, openInNewTab = false) => {
    const normalized = value.trim();
    if (!normalized) return;
    onQueryChange?.(normalized);
    rememberSearch(normalized);
    onSubmit(normalized, openInNewTab);
    onClose();
  };

  const handleFillQuery = (text: string) => {
    setQuery(text);
    onQueryChange?.(text);
    inputRef.current?.focus();
  };

  // Voice Search Handler
  const startVoiceSearch = () => {
    const SpeechRecognition =
      (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setVoiceStatus("unsupported");
      setIsVoiceModalOpen(true);
      return;
    }
    try {
      if (recognitionRef.current) {
        recognitionRef.current.abort?.();
      }
      const recognition = new SpeechRecognition();
      recognition.continuous = false;
      recognition.interimResults = true;
      recognition.lang = "en-US";
      setVoiceStatus("listening");
      setVoiceTranscript("");
      setIsVoiceModalOpen(true);
      recognitionRef.current = recognition;

      recognition.onresult = (event: any) => {
        const results = Array.from(event.results ?? []) as any[];
        const transcript = results
          .map((r: any) => r[0]?.transcript || "")
          .join("");
        setVoiceTranscript(transcript);
        const lastResult = results[results.length - 1];
        if (lastResult?.isFinal) {
          recognition.stop();
          const finalQuery = transcript.trim();
          window.setTimeout(() => {
            if (recognitionRef.current !== recognition) return;
            setIsVoiceModalOpen(false);
            if (finalQuery) submitQuery(finalQuery, false);
          }, 350);
        }
      };

      recognition.onerror = (event: any) => {
        if (event.error === "not-allowed") {
          setVoiceStatus("denied");
        } else {
          setVoiceStatus("idle");
        }
      };

      recognition.onend = () => {
        setVoiceStatus((current) => (current === "listening" ? "idle" : current));
      };

      recognition.start();
    } catch {
      setVoiceStatus("unsupported");
      setIsVoiceModalOpen(true);
    }
  };

  const stopVoiceSearch = () => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop?.();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
    }
    setIsVoiceModalOpen(false);
    setVoiceStatus("idle");
  };

  // Preview computations
  const normalizedPreviewQuery = normalizeSearchText(query);
  const libraryPreview = (() => {
    if (normalizedPreviewQuery.length < 2) return null;

    const findExact = <T extends Album | Playlist>(items: T[]) =>
      items.find(
        (item) =>
          normalizeSearchText(item.title) === normalizedPreviewQuery ||
          (normalizeSearchKey(item.title) !== "" &&
            normalizeSearchKey(item.title) === normalizeSearchKey(normalizedPreviewQuery)),
      ) ?? null;

    const playlist = findExact(playlists);
    if (playlist) return { type: "playlist" as const, value: playlist };

    const album = findExact(albums);
    if (album) return { type: "album" as const, value: album };

    return null;
  })();

  const remotePreview = (() => {
    // Respect official backend Top Result card when present.
    if (searchResults.topResult) {
      const tr = searchResults.topResult;
      if (tr.kind === "track") return { type: "track" as const, value: tr.item };
      if (tr.kind === "artist") return { type: "artist" as const, value: tr.item };
      if (tr.kind === "album") return { type: "album" as const, value: tr.item };
      if (tr.kind === "playlist") return { type: "playlist" as const, value: tr.item };
    }

    const rankedArtist = searchResults.artists
      .map((artist) => ({
        artist,
        score: searchMatchScore(artist.name, normalizedPreviewQuery),
      }))
      .filter((candidate) => candidate.score > 0)
      .sort((left, right) => right.score - left.score)[0];
    const rankedTrack = searchResults.tracks
      .map((track) => ({
        track,
        score: searchMatchScore(track.title, normalizedPreviewQuery),
      }))
      .filter((candidate) => candidate.score > 0)
      .sort((left, right) => right.score - left.score)[0];

    // Prefer Song/Track on ties or when track title matches at least as strongly as artist name.
    if (rankedTrack && (!rankedArtist || rankedTrack.score >= rankedArtist.score)) {
      return { type: "track" as const, value: rankedTrack.track };
    }
    if (rankedArtist) {
      return { type: "artist" as const, value: rankedArtist.artist };
    }
    if (searchResults.tracks[0]) {
      return { type: "track" as const, value: searchResults.tracks[0] };
    }
    if (searchResults.artists[0]) {
      return { type: "artist" as const, value: searchResults.artists[0] };
    }
    if (searchResults.albums[0]) {
      return { type: "album" as const, value: searchResults.albums[0] };
    }
    if (searchResults.playlists[0]) {
      return { type: "playlist" as const, value: searchResults.playlists[0] };
    }
    return null;
  })();

  // Only allow an exact local library item to override the remote YouTube Top Result.
  const preview = libraryPreview ?? remotePreview;

  const didYouMeanSuggestion = (() => {
    if (isLoading || normalizedPreviewQuery.length < 2 || suggestions.length === 0) return null;
    const topSuggestion = suggestions[0]?.trim();
    if (!topSuggestion || normalizeSearchText(topSuggestion) === normalizedPreviewQuery) {
      return null;
    }
    const topTrackScore = searchResults.tracks[0]
      ? searchMatchScore(searchResults.tracks[0].title, normalizedPreviewQuery)
      : 0;
    const topArtistScore = searchResults.artists[0]
      ? searchMatchScore(searchResults.artists[0].name, normalizedPreviewQuery)
      : 0;
    const bestScore = Math.max(topTrackScore, topArtistScore);
    return bestScore < 3 ? topSuggestion : null;
  })();

  const openPreview = () => {
    if (!preview) return;
    rememberSearch(query);
    if (preview.type === "playlist") onOpenPlaylist(preview.value);
    if (preview.type === "album") {
      rememberAlbum(preview.value);
      onOpenAlbum(preview.value);
    }
    if (preview.type === "artist") {
      rememberArtist(preview.value);
      onOpenArtist(preview.value);
    }
    if (preview.type === "track") {
      rememberTrack(preview.value);
      onPlayTrack(preview.value);
    }
    onClose();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      (onDismiss ?? onClose)();
      return;
    }

    if (event.key === "Enter") {
      event.preventDefault();
      const openInNewTab =
        (isMacOS ? event.metaKey : event.ctrlKey) ||
        event.shiftKey ||
        modifiersRef.current.primary ||
        modifiersRef.current.shift;

      if (query.trim()) {
        submitQuery(query, openInNewTab);
      }
    }
  };

  const searchedMediaItems = useMemo(
    () => recentSearches.filter((item) => item.type === "track" || item.type === "artist" || item.type === "album"),
    [recentSearches],
  );
  const searchedQueries = useMemo(
    () => recentSearches.filter((item) => item.type === "query"),
    [recentSearches],
  );

  return (
    <AnimatePresence>
      {isOpen && (
    <motion.div
      key="search-overlay"
      initial={isMobile ? { opacity: 0.92 } : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: isMobile ? 0.08 : 0.14, ease: "easeOut" }}
      className={cn(
        "fixed inset-0 z-50 flex flex-col bg-background text-foreground select-none overflow-hidden",
        !isMobile && "md:z-[70] md:bg-background/95 md:backdrop-blur-xl md:justify-start md:pt-6",
      )}
      role="dialog"
      aria-modal="true"
      aria-label="Search"
    >
      <motion.div
        initial={isMobile ? false : { y: 12, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        exit={isMobile ? { opacity: 0 } : { y: 8, opacity: 0 }}
        transition={{ duration: isMobile ? 0.08 : 0.16, ease: [0.16, 1, 0.3, 1] }}
        className={cn("flex flex-1 flex-col h-full w-full mx-auto", !isMobile && "max-w-2xl")}
      >
        {/* ────────────── Top YouTube Music Search Bar ────────────── */}
        <header className="sticky top-0 z-20 flex items-center gap-2.5 px-3 pt-[max(env(safe-area-inset-top,0px),12px)] pb-3 bg-background md:bg-transparent">
          {/* Search Pill Capsule (Back Arrow + Input + Clear/Mic inside) */}
          <div className="relative flex min-w-0 flex-1 h-12 items-center gap-1 rounded-full bg-card border border-border/60 pl-1 pr-1">
            <button
              type="button"
              onClick={onDismiss ?? onClose}
              className="flex size-10 shrink-0 items-center justify-center rounded-full text-foreground/90 transition-transform active:scale-90 hover:bg-muted hover:text-foreground touch-manipulation"
              aria-label="Back"
            >
              <ArrowLeftIcon size={21} />
            </button>

            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                onQueryChange?.(event.target.value);
              }}
              onKeyDown={handleKeyDown}
              placeholder="Type to search"
              aria-label="Type to search"
              className="w-full min-w-0 bg-transparent text-[16px] font-normal text-foreground placeholder:text-muted-foreground outline-none"
              autoFocus
            />

            {isLoading && (
              <div className="flex size-7 shrink-0 items-center justify-center text-muted-foreground">
                <SpinnerSteps size={16} color="currentColor" />
              </div>
            )}

            {query.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  onQueryChange?.("");
                  inputRef.current?.focus();
                }}
                className="flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground active:scale-90 touch-manipulation"
                aria-label="Clear search"
              >
                <CloseIcon size={18} />
              </button>
            ) : (
              <button
                type="button"
                onClick={startVoiceSearch}
                className="flex size-10 shrink-0 items-center justify-center rounded-full text-foreground/90 transition-transform hover:bg-muted hover:text-foreground active:scale-90 touch-manipulation"
                aria-label="Voice search"
                title="Voice search"
              >
                <MicIcon size={20} />
              </button>
            )}
          </div>

          {/* Separate Circular Sound Search Button */}
          <button
            type="button"
            onClick={() => setIsSoundModalOpen(true)}
            className="flex size-12 shrink-0 items-center justify-center rounded-full bg-card border border-border/60 text-foreground/90 transition-transform hover:bg-muted hover:text-foreground active:scale-90 touch-manipulation"
            aria-label="Search with sound or hum"
            title="Sound search"
          >
            <WaveformIcon size={20} />
          </button>
        </header>

        {/* ────────────── Search Screen Body ────────────── */}
        <div className="flex-1 overflow-y-auto overscroll-contain px-4 py-2 pb-[max(env(safe-area-inset-bottom,0px),24px)] md:pb-16 no-scrollbar">
          {query.trim().length >= 1 ? (
            /* ────────────── ACTIVE QUERY: TOP RESULT, SUGGESTIONS & PREVIEWS ────────────── */
            <div className="flex flex-col gap-5 pt-1">
              {/* Did You Mean prompt when exact/strong matches are absent */}
              {didYouMeanSuggestion && (
                <button
                  type="button"
                  onClick={() => submitQuery(didYouMeanSuggestion, false)}
                  className="flex items-center gap-2 rounded-xl bg-card border border-border/60 px-3.5 py-2.5 text-left text-xs text-muted-foreground hover:bg-muted active:scale-[0.99] transition-[transform,background-color]"
                >
                  <span>Did you mean:</span>
                  <span className="font-bold text-primary underline underline-offset-2">
                    {didYouMeanSuggestion}
                  </span>
                  <span>?</span>
                </button>
              )}

              {/* Top Result Preview Card (placed above Suggestions so it stays visible above mobile keyboard) */}
              {preview && (
                <section className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground px-1">
                    Top Result
                  </span>
                  <button
                    type="button"
                    onClick={openPreview}
                    onContextMenu={
                      preview.type === "track"
                        ? (event) => openTrackMenu(event, preview.value)
                        : preview.type === "playlist"
                          ? (event) => openPlaylistMenu(event, preview.value)
                          : preview.type === "album"
                            ? (event) => openAlbumMenu(event, preview.value)
                            : undefined
                    }
                    className="flex w-full items-center gap-3.5 rounded-2xl bg-card p-3 text-left transition-[transform,background-color] active:scale-[0.98] hover:bg-muted border border-border/60"
                  >
                    <TrackArtwork
                      className={cn(
                        "size-14 shrink-0 object-cover shadow-md",
                        preview.type === "artist" ? "rounded-full" : "rounded-xl",
                      )}
                      size={56}
                      artworkUrl={preview.value.artworkUrl}
                      iconSize={28}
                      loading="eager"
                      variant={preview.type === "artist" ? "artist" : "track"}
                    />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="inline-flex w-fit items-center rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-semibold text-primary mb-0.5">
                        {preview.type === "artist"
                          ? "Artist"
                          : preview.type === "album"
                            ? "Album"
                            : preview.type === "playlist"
                              ? "Playlist"
                              : "Song"}
                      </span>
                      <strong className="truncate text-sm font-bold text-foreground">
                        {preview.type === "artist" ? preview.value.name : preview.value.title}
                      </strong>
                      <span className="truncate text-xs text-muted-foreground mt-0.5">
                        {preview.type === "playlist"
                          ? `Playlist · ${preview.value.owner}`
                          : preview.type === "album"
                            ? `Album · ${preview.value.artist}`
                            : preview.type === "artist"
                              ? preview.value.subscriberCount || "Artist"
                              : preview.value.artist}
                      </span>
                    </div>
                    <div className="flex size-10 shrink-0 items-center justify-center rounded-full bg-foreground text-background shadow-md transition-transform active:scale-90">
                      <PlayActiveIcon size={16} />
                    </div>
                  </button>
                </section>
              )}

              {/* Autocomplete Suggestions with ↗ arrow to fill */}
              {suggestions.length > 0 && (
                <section className="flex flex-col gap-1.5">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground px-1">
                    Suggestions
                  </span>
                  <div className="flex flex-col divide-y divide-border/50 rounded-2xl bg-card border border-border/60 overflow-hidden">
                    {suggestions.map((suggestion) => (
                      <div
                        key={suggestion}
                        className="flex items-center justify-between gap-2 py-2 px-3 hover:bg-muted/70 transition-colors"
                      >
                        <button
                          type="button"
                          onClick={() => submitQuery(suggestion, false)}
                          className="flex flex-1 min-w-0 items-center gap-3 text-left focus:outline-none"
                        >
                          <SearchIcon size={16} className="shrink-0 text-muted-foreground" />
                          <span className="truncate text-sm font-medium text-foreground">
                            {suggestion}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleFillQuery(suggestion)}
                          className="flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-muted active:scale-90 touch-manipulation"
                          aria-label={`Insert ${suggestion}`}
                        >
                          <ArrowUpLeftIcon size={17} />
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Instant Songs Preview & Shimmer Loading State */}
              {isLoading && searchResults.tracks.length === 0 ? (
                <section className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between px-1">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                      Songs
                    </span>
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-primary animate-pulse">
                      <SpinnerSteps size={13} color="currentColor" />
                      <span>Loading songs...</span>
                    </div>
                  </div>
                  <div className="flex flex-col divide-y divide-border/50 rounded-2xl bg-card border border-border/60 overflow-hidden">
                    {Array.from({ length: 6 }).map((_, i) => (
                      <div key={i} className="flex items-center gap-3 px-3 py-2.5 animate-pulse">
                        <div className="size-11 shrink-0 rounded-lg bg-muted" />
                        <div className="flex flex-1 flex-col gap-1.5 min-w-0">
                          <div className="h-3.5 w-3/5 rounded bg-muted" />
                          <div className="h-2.5 w-2/5 rounded bg-muted/60" />
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              ) : searchResults.tracks.length > 0 ? (
                <section className="flex flex-col gap-1.5">
                  <div className="flex items-center justify-between px-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                        Songs
                      </span>
                      <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-bold text-muted-foreground">
                        {searchResults.tracks.length}
                      </span>
                      {isLoading && (
                        <div className="flex items-center gap-1 text-[11px] font-medium text-primary animate-pulse ml-1">
                          <SpinnerSteps size={12} color="currentColor" />
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => submitQuery(query, false)}
                      className="text-xs font-semibold text-primary hover:underline"
                    >
                      View all results
                    </button>
                  </div>
                  <div className="flex flex-col divide-y divide-border/50 rounded-2xl bg-card border border-border/60 overflow-hidden">
                    {searchResults.tracks.slice(0, 15).map((track) => (
                      <div
                        key={track.id}
                        className="group flex items-center gap-3 px-3 py-2.5 transition-colors hover:bg-muted/70 active:bg-muted"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            rememberSearch(query);
                            rememberTrack(track);
                            onPlayTrack(track);
                            onClose();
                          }}
                          className="flex min-w-0 flex-1 items-center gap-3 text-left focus:outline-none"
                        >
                          <div className="relative size-11 shrink-0 overflow-hidden rounded-lg">
                            <TrackArtwork
                              className="size-full object-cover"
                              size={44}
                              artworkUrl={track.artworkUrl}
                              iconSize={22}
                              loading="lazy"
                            />
                            <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center transition-opacity">
                              <PlayActiveIcon size={16} className="text-white" />
                            </div>
                          </div>
                          <div className="flex min-w-0 flex-1 flex-col">
                            <span className="truncate text-sm font-medium text-foreground group-hover:text-primary transition-colors">
                              {track.title}
                            </span>
                            <span className="truncate text-xs text-muted-foreground">
                              {track.artist}
                              {track.durationSec ? ` · ${formatMinutesSeconds(track.durationSec)}` : ""}
                            </span>
                          </div>
                        </button>
                        <button
                          type="button"
                          onClick={(event) => openTrackMenu(event, track)}
                          className="flex size-9 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-muted active:scale-90 touch-manipulation"
                          aria-label={`Options for ${track.title}`}
                        >
                          <MenuDotsIcon size={18} />
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              {/* Instant Artists Preview */}
              {searchResults.artists.length > 0 && (
                <section className="flex flex-col gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground px-1">
                    Artists
                  </span>
                  <div className="flex gap-3 overflow-x-auto pb-1 no-scrollbar [touch-action:pan-x_pan-y] [-webkit-overflow-scrolling:touch]">
                    {searchResults.artists.map((artist) => (
                      <button
                        key={artist.id}
                        type="button"
                        onClick={() => {
                          rememberArtist(artist);
                          onOpenArtist(artist);
                          onClose();
                        }}
                        className="group flex w-24 shrink-0 flex-col items-center gap-1.5 rounded-2xl bg-card border border-border/50 p-2.5 text-center transition-[transform,background-color] active:scale-95 hover:bg-muted"
                      >
                        <TrackArtwork
                          className="size-16 rounded-full object-cover shadow-sm ring-1 ring-border group-hover:ring-primary/60 transition-colors"
                          size={64}
                          artworkUrl={artist.artworkUrl}
                          iconSize={28}
                          loading="lazy"
                          preferProxy
                          variant="artist"
                        />
                        <span className="w-full truncate text-xs font-semibold text-foreground">
                          {artist.name}
                        </span>
                        <span className="w-full truncate text-[10px] text-muted-foreground">
                          {artist.subscriberCount || "Artist"}
                        </span>
                      </button>
                    ))}
                  </div>
                </section>
              )}

              {/* Full Search Action Button */}
              <button
                type="button"
                onClick={() => submitQuery(query, false)}
                className="flex w-full items-center justify-center gap-2 rounded-2xl bg-muted border border-border/60 py-3 text-sm font-semibold text-foreground transition-[transform,background-color] active:scale-[0.98] hover:bg-muted/80 mt-1"
              >
                <SearchIcon size={16} />
                <span>Search all results for &ldquo;{query}&rdquo;</span>
              </button>
            </div>
          ) : (
            <div className="flex flex-col gap-5 pt-1">
              {/* SECTION: Recent searches */}
              {recentSearches.length > 0 && (
                <section className="flex flex-col gap-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-[15px] font-normal text-foreground/80">
                      Recent searches
                    </h2>
                    <button
                      type="button"
                      onClick={clearAllRecentSearches}
                      className="text-xs font-medium text-muted-foreground hover:text-foreground transition-colors active:scale-95 py-1 px-2"
                    >
                      Clear all
                    </button>
                  </div>

                  {/* Searched Media Items (Songs / Artists / Albums) */}
                  {searchedMediaItems.length > 0 && (
                    <div className="flex gap-3 overflow-x-auto pb-1 no-scrollbar [touch-action:pan-x_pan-y] [-webkit-overflow-scrolling:touch]">
                      {searchedMediaItems.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => {
                            if (item.type === "track" && item.track) {
                              onPlayTrack(item.track);
                              onClose();
                            } else if (item.type === "artist" && item.artist) {
                              onOpenArtist(item.artist);
                              onClose();
                            } else if (item.type === "album" && item.album) {
                              onOpenAlbum(item.album);
                              onClose();
                            } else {
                              submitQuery(item.query, false);
                            }
                          }}
                          className="group flex w-[76px] shrink-0 flex-col text-left transition-transform active:scale-95"
                        >
                          <div className="relative size-[76px] overflow-hidden rounded-lg bg-card">
                            <TrackArtwork
                              className={cn(
                                "size-full object-cover transition-transform duration-300 group-hover:scale-105",
                                item.type === "artist" && "rounded-full",
                              )}
                              size={76}
                              artworkUrl={item.artworkUrl}
                              iconSize={26}
                              loading="lazy"
                              variant={item.type === "artist" ? "artist" : "track"}
                            />
                          </div>
                          <span className="mt-1.5 w-full truncate text-[12px] font-normal text-foreground leading-tight">
                            {item.title || item.query}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}

                  {/* Recent Search Queries Chips with individual delete */}
                  {searchedQueries.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {searchedQueries.slice(0, MAX_RECENT_SEARCHES).map((item) => (
                        <div
                          key={item.id}
                          className="inline-flex items-center gap-1 rounded-full bg-card border border-border/60 pl-3 pr-1 py-1 text-xs font-medium text-foreground hover:bg-muted transition-colors"
                        >
                          <button
                            type="button"
                            onClick={() => submitQuery(item.query, false)}
                            className="inline-flex items-center gap-1.5 truncate max-w-[180px] py-0.5 text-left focus:outline-none touch-manipulation"
                          >
                            <HistoryIcon size={14} className="shrink-0 text-muted-foreground" />
                            <span className="truncate">{item.query}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => removeRecentSearch(item.id)}
                            className="flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground hover:text-foreground hover:bg-muted active:scale-90 touch-manipulation"
                            aria-label={`Remove ${item.query} from recent searches`}
                          >
                            <CloseIcon size={14} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              )}

              {/* SECTION: 2x2 Explore Category Cards (New releases, Charts, Moods & genres, Podcasts) */}
              <section className="pt-2">
                <div className="grid grid-cols-2 gap-3">
                  {EXPLORE_CATEGORIES.map((cat) => (
                    <button
                      key={cat.id}
                      type="button"
                      onClick={() => {
                        if (onOpenBrowse) {
                          onOpenBrowse(cat.browseTab);
                          onClose();
                        } else {
                          submitQuery(cat.query, false);
                        }
                      }}
                      className={cn(
                        "flex flex-col justify-between h-[88px] rounded-xl p-4 text-left border border-border/50 transition-[transform,background-color] active:scale-[0.97] hover:bg-muted",
                        cat.bg,
                      )}
                    >
                      <cat.Icon size={22} className="text-foreground" />
                      <span className="text-[15px] font-medium text-foreground tracking-tight">
                        {cat.label}
                      </span>
                    </button>
                  ))}
                </div>
              </section>
            </div>
          )}
        </div>
      </motion.div>


      {/* ────────────── VOICE SEARCH OVERLAY MODAL ────────────── */}
      <AnimatePresence>
      {isVoiceModalOpen && (
        <motion.div
          key="voice-modal"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="fixed inset-0 z-[80] flex flex-col items-center justify-between bg-background/95 p-6 pt-[max(env(safe-area-inset-top,0px),24px)] pb-[max(env(safe-area-inset-bottom,0px),24px)] backdrop-blur-2xl"
          role="dialog"
          aria-label="Voice Search"
        >
          <div className="w-full flex justify-end">
            <button
              type="button"
              onClick={stopVoiceSearch}
              className="flex size-10 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground touch-manipulation"
              aria-label="Close voice search"
            >
              <CloseIcon size={24} />
            </button>
          </div>

          <div className="flex flex-col items-center gap-6 text-center max-w-sm">
            <div className="relative flex size-28 items-center justify-center">
              {voiceStatus === "listening" && (
                <>
                  <span className="absolute inset-0 rounded-full bg-primary/20 animate-ping duration-1000" />
                  <span className="absolute inset-2 rounded-full bg-primary/30 animate-pulse" />
                </>
              )}
              <div className="relative flex size-20 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xl">
                <MicIcon size={36} />
              </div>
            </div>

            <div className="flex flex-col gap-2">
              <h3 className="text-xl font-bold text-foreground">
                {voiceStatus === "listening"
                  ? "Listening..."
                  : voiceStatus === "denied"
                    ? "Microphone access denied"
                    : voiceStatus === "unsupported"
                      ? "Voice search not available"
                      : "Tap microphone to speak"}
              </h3>
              <p className="text-sm text-muted-foreground">
                {voiceTranscript
                  ? `"${voiceTranscript}"`
                  : voiceStatus === "listening"
                    ? "Say a song title, artist, or album"
                    : "Please check your microphone permissions"}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={voiceStatus === "listening" ? stopVoiceSearch : startVoiceSearch}
            className="rounded-full bg-card border border-border/60 px-6 py-2.5 text-sm font-semibold text-foreground hover:bg-muted touch-manipulation"
          >
            {voiceStatus === "listening" ? "Cancel" : "Try Again"}
          </button>
        </motion.div>
      )}
      </AnimatePresence>

      {/* ────────────── SOUND SEARCH OVERLAY MODAL ────────────── */}
      <AnimatePresence>
      {isSoundModalOpen && (
        <motion.div
          key="sound-modal"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="fixed inset-0 z-[80] flex flex-col items-center justify-between bg-background/95 p-6 pt-[max(env(safe-area-inset-top,0px),24px)] pb-[max(env(safe-area-inset-bottom,0px),24px)] backdrop-blur-2xl"
          role="dialog"
          aria-label="Sound Search"
        >
          <div className="w-full flex justify-end">
            <button
              type="button"
              onClick={() => setIsSoundModalOpen(false)}
              className="flex size-10 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground touch-manipulation"
              aria-label="Close sound search"
            >
              <CloseIcon size={24} />
            </button>
          </div>

          <div className="flex flex-col items-center gap-6 text-center max-w-sm">
            {/* Animated Waveform equalizer */}
            <div className="flex items-center justify-center gap-1.5 h-20">
              <span className="w-2 rounded-full bg-primary animate-pulse h-10" />
              <span className="w-2 rounded-full bg-primary animate-pulse h-16 [animation-delay:150ms]" />
              <span className="w-2 rounded-full bg-primary animate-pulse h-20 [animation-delay:300ms]" />
              <span className="w-2 rounded-full bg-primary animate-pulse h-12 [animation-delay:450ms]" />
              <span className="w-2 rounded-full bg-primary animate-pulse h-7 [animation-delay:600ms]" />
            </div>

            <div className="flex flex-col gap-2">
              <h3 className="text-xl font-bold text-foreground">Listening for music...</h3>
              <p className="text-sm text-muted-foreground">
                Hum, whistle, or play a song near your microphone to find it
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setIsSoundModalOpen(false)}
            className="rounded-full bg-card border border-border/60 px-6 py-2.5 text-sm font-semibold text-foreground hover:bg-muted touch-manipulation"
          >
            Cancel
          </button>
        </motion.div>
      )}
      </AnimatePresence>
    </motion.div>
      )}
    </AnimatePresence>
  );
}
