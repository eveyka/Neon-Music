import {
  createContext,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  useContext,
  useMemo,
  useRef,
} from "react";
import type { Artist, ArtistReference } from "../../datasource/types";
import { cn } from "@/lib/utils";
import { isMacOS } from "../platform";

export type NavigateArtist = (artist: Artist, openInNewTab: boolean) => void;

export const ArtistNavigationContext = createContext<NavigateArtist | null>(null);

export function useArtistNavigation(): NavigateArtist | null {
  return useContext(ArtistNavigationContext);
}

export interface ResolvedArtistEntry {
  artist: ArtistReference;
  separatorBefore: string;
}

const MULTI_ARTIST_SPLIT_REGEX =
  /(\s*,\s*|\s+(?:feat\.?|ft\.?|featuring)\s+|\s+&\s+|\s+[×•/]\s+)/i;

function splitFallbackArtistSegments(fallback: string): ResolvedArtistEntry[] {
  const tokens = fallback.split(MULTI_ARTIST_SPLIT_REGEX);
  const entries: ResolvedArtistEntry[] = [];
  let pendingSeparator = "";

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;

    if (i % 2 === 1) {
      pendingSeparator = token;
      continue;
    }

    const name = token.trim();
    if (!name) continue;
    entries.push({
      artist: { id: "", name },
      separatorBefore: entries.length === 0 ? "" : pendingSeparator || ", ",
    });
    pendingSeparator = "";
  }

  return entries;
}

/**
 * Resolves a track/album's artist credits into individually clickable artist entries
 * paired with the separator that precedes each entry.
 * - Uses structured `artists` whenever multiple entries exist or IDs are known.
 * - Merges trailing unlinked collaborators if `artists` has only the primary artist while
 *   `fallback` lists additional featured/co-artists.
 * - Splits compound `fallback` strings (",", "&", "feat.", "ft.", etc.) cleanly.
 */
export function resolveTrackArtistEntries(
  artists?: ArtistReference[],
  fallback = "",
): ResolvedArtistEntry[] {
  const cleanedArtists = (artists ?? []).filter((artist) => artist.name.trim().length > 0);
  const trimmedFallback = fallback.trim();

  if (cleanedArtists.length > 1) {
    return cleanedArtists.map((artist, index) => ({
      artist,
      separatorBefore: index > 0 ? ", " : "",
    }));
  }

  if (cleanedArtists.length === 1) {
    const primary = cleanedArtists[0];
    if (!primary.id) {
      const splitFromSingle = splitFallbackArtistSegments(primary.name);
      if (splitFromSingle.length > 1) {
        return splitFromSingle;
      }
    }

    if (trimmedFallback) {
      const primaryNameLower = primary.name.trim().toLocaleLowerCase();
      const fallbackLower = trimmedFallback.toLocaleLowerCase();
      if (
        fallbackLower.startsWith(primaryNameLower) &&
        trimmedFallback.length > primary.name.trim().length
      ) {
        const remainder = trimmedFallback.slice(primary.name.trim().length);
        const match = remainder.match(
          /^(\s*,\s*|\s+(?:feat\.?|ft\.?|featuring)\s+|\s+&\s+|\s+[×•/]\s+)(.+)$/i,
        );
        if (match) {
          const tailEntries = splitFallbackArtistSegments(match[2]);
          if (tailEntries.length > 0) {
            return [
              { artist: primary, separatorBefore: "" },
              ...tailEntries.map((entry, idx) =>
                idx === 0 ? { ...entry, separatorBefore: match[1] } : entry,
              ),
            ];
          }
        }
      }
    }

    return [{ artist: primary, separatorBefore: "" }];
  }

  if (!trimmedFallback || trimmedFallback.toLocaleLowerCase() === "unknown artist") {
    return [];
  }

  return splitFallbackArtistSegments(trimmedFallback);
}

export function ArtistNavigationProvider({
  children,
  onNavigate,
}: {
  children: ReactNode;
  onNavigate: NavigateArtist;
}) {
  /*
   * Stabilised here rather than asking every caller to `useCallback` it. The navigate handler
   * closes over most of App's state, so a correct dependency list would be long and would
   * change constantly anyway — and this provider wraps the whole app, so a new value means
   * every artist link in every list re-renders.
   */
  const navigateRef = useRef(onNavigate);
  navigateRef.current = onNavigate;
  const navigate = useMemo<NavigateArtist>(
    () => (artist, openInNewTab) => navigateRef.current(artist, openInNewTab),
    [],
  );

  return (
    <ArtistNavigationContext.Provider value={navigate}>
      {children}
    </ArtistNavigationContext.Provider>
  );
}

export function ArtistLinks({
  artists,
  fallback,
  className,
  interactive = true,
  suppressArtistId,
}: {
  artists?: ArtistReference[];
  fallback: string;
  className?: string;
  interactive?: boolean;
  suppressArtistId?: string;
}) {
  const navigate = useContext(ArtistNavigationContext);

  if (!navigate) {
    return <span className={className}>{fallback}</span>;
  }

  const openArtist = (
    event: MouseEvent<HTMLSpanElement> | KeyboardEvent<HTMLSpanElement>,
    artist: ArtistReference,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    const hasPrimaryModifier = isMacOS ? event.metaKey : event.ctrlKey;
    const openInNewTab = "button" in event
      ? event.button === 1 || event.shiftKey || hasPrimaryModifier
      : event.shiftKey || hasPrimaryModifier;
    navigate({ id: artist.id, name: artist.name }, openInNewTab);
  };

  const isSuppressed = (artist: ArtistReference) =>
    suppressArtistId && artist.id === suppressArtistId;

  const renderArtist = (artist: ArtistReference) => {
    const suppressed = isSuppressed(artist);
    const isDisabled = !interactive || suppressed;
    return (
      <span className={cn("min-w-0", isDisabled && "pointer-events-none")}>
        {isDisabled ? (
          <span className="text-inherit">
            {artist.name}
          </span>
        ) : (
          <span
            className="cursor-pointer rounded-sm text-inherit underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            role="link"
            tabIndex={0}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => openArtist(event, artist)}
            onAuxClick={(event) => {
              if (event.button === 1) openArtist(event, artist);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                openArtist(event, artist);
              }
            }}
          >
            {artist.name}
          </span>
        )}
      </span>
    );
  };

  const entries = resolveTrackArtistEntries(artists, fallback);
  if (entries.length === 0) {
    return <span className={className}>{fallback}</span>;
  }

  return (
    <span className={className}>
      {entries.map((entry, index) => (
        <span key={`${index}:${entry.artist.id}:${entry.artist.name}`}>
          {entry.separatorBefore && (
            <span className="whitespace-pre">{entry.separatorBefore}</span>
          )}
          {renderArtist(entry.artist)}
        </span>
      ))}
    </span>
  );
}
