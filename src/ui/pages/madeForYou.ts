import type { Track } from "../../datasource/types";

function getPrimaryArtistKey(artist?: string): string {
  if (!artist) return "";
  return artist
    .split(/,|&|feat\.?|ft\.?/i)[0]
    ?.trim()
    .toLowerCase() ?? "";
}

function dedupeTracks(tracks: readonly Track[]): Track[] {
  const seen = new Set<string>();
  const result: Track[] = [];
  for (const track of tracks) {
    if (!track?.id || seen.has(track.id)) continue;
    seen.add(track.id);
    result.push(track);
  }
  return result;
}

function shuffleArray<T>(items: readonly T[], rng: () => number = Math.random): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export interface SeedSelectionInput {
  localHistory: readonly Track[];
  likedSongs: readonly Track[];
  recentlyPlayed: readonly Track[];
  homeFeedTracks: readonly Track[];
  maxSeeds?: number;
  rng?: () => number;
}

/**
 * Selects diverse-artist seed tracks strongly weighted toward what the user
 * actually plays and likes so recommendation radios match their taste.
 */
export function pickPersonalizedSeeds({
  localHistory,
  likedSongs,
  recentlyPlayed,
  homeFeedTracks,
  maxSeeds = 4,
  rng = Math.random,
}: SeedSelectionInput): Track[] {
  const picked: Track[] = [];
  const usedTrackIds = new Set<string>();
  const usedArtists = new Set<string>();

  const tryPickFromBucket = (bucket: readonly Track[], quota: number) => {
    let added = 0;
    for (const track of shuffleArray(bucket, rng)) {
      if (picked.length >= maxSeeds || added >= quota) break;
      if (!track?.id || usedTrackIds.has(track.id)) continue;
      const artistKey = getPrimaryArtistKey(track.artist);
      if (artistKey && usedArtists.has(artistKey)) continue;
      usedTrackIds.add(track.id);
      if (artistKey) usedArtists.add(artistKey);
      picked.push(track);
      added++;
    }
  };

  // Prioritize recent in-app plays + liked songs first, then YTM history & home feed
  tryPickFromBucket(localHistory.slice(0, 12), 2);
  tryPickFromBucket(likedSongs.slice(0, 20), 2);
  tryPickFromBucket(recentlyPlayed.slice(0, 15), 1);
  tryPickFromBucket(homeFeedTracks.slice(0, 20), maxSeeds);

  // Relax artist uniqueness if we still have fewer than maxSeeds
  if (picked.length < maxSeeds) {
    const fallbackPool = shuffleArray(
      dedupeTracks([...localHistory, ...likedSongs, ...recentlyPlayed, ...homeFeedTracks]),
      rng,
    );
    for (const track of fallbackPool) {
      if (picked.length >= maxSeeds) break;
      if (usedTrackIds.has(track.id)) continue;
      usedTrackIds.add(track.id);
      picked.push(track);
    }
  }

  return picked;
}

export interface CurateMadeForYouInput {
  recommendations: readonly Track[];
  homeDiscover: readonly Track[];
  likedSongs: readonly Track[];
  recentlyPlayed: readonly Track[];
  localHistory: readonly Track[];
  searchFallback?: readonly Track[];
  previousIds?: ReadonlySet<string>;
  limit?: number;
  rng?: () => number;
}

/**
 * Curates fresh, taste-matched "Made for you" tracks:
 * - Rewards fresh radio recommendations & YTM Discover matches over stale repeats
 * - Boosts artists the user actually listens to / likes
 * - Deprioritizes tracks already shown in the previous batch or just played
 * - Caps single-artist dominance in the top hero carousel for variety
 */
export function curateMadeForYouTracks({
  recommendations,
  homeDiscover,
  likedSongs,
  recentlyPlayed,
  localHistory,
  searchFallback = [],
  previousIds,
  limit = 36,
  rng = Math.random,
}: CurateMadeForYouInput): Track[] {
  const affinityArtists = new Set<string>();
  for (const t of [...localHistory.slice(0, 25), ...likedSongs.slice(0, 40), ...recentlyPlayed.slice(0, 25)]) {
    const key = getPrimaryArtistKey(t.artist);
    if (key) affinityArtists.add(key);
  }

  const recIds = new Set(recommendations.map((t) => t.id));
  const discoverIds = new Set(homeDiscover.map((t) => t.id));
  const justPlayedIds = new Set([
    ...localHistory.slice(0, 8).map((t) => t.id),
    ...recentlyPlayed.slice(0, 6).map((t) => t.id),
  ]);

  const pool = dedupeTracks([
    ...recommendations,
    ...homeDiscover,
    ...searchFallback,
    ...likedSongs.slice(0, 16),
    ...recentlyPlayed.slice(0, 12),
  ]);
  if (pool.length === 0) return [];

  const scored = pool.map((track) => {
    let score = rng() * 14;
    if (recIds.has(track.id)) score += 52;
    else if (discoverIds.has(track.id)) score += 42;
    else score += 12;

    const artistKey = getPrimaryArtistKey(track.artist);
    if (artistKey && affinityArtists.has(artistKey)) {
      score += 30;
    }

    if (previousIds?.has(track.id)) {
      score -= 48;
    }
    if (justPlayedIds.has(track.id)) {
      score -= 28;
    }

    return { track, artistKey, score };
  });

  scored.sort((a, b) => b.score - a.score);

  // Enforce max 2 tracks per artist in the top 12 hero cards so the carousel stays varied
  const heroLimit = Math.min(12, limit);
  const heroPicks: Track[] = [];
  const overflow: Track[] = [];
  const heroArtistCounts = new Map<string, number>();

  for (const entry of scored) {
    if (heroPicks.length < heroLimit) {
      const count = entry.artistKey ? (heroArtistCounts.get(entry.artistKey) ?? 0) : 0;
      if (entry.artistKey && count >= 2) {
        overflow.push(entry.track);
        continue;
      }
      if (entry.artistKey) heroArtistCounts.set(entry.artistKey, count + 1);
      heroPicks.push(entry.track);
    } else {
      overflow.push(entry.track);
    }
  }

  return [...heroPicks, ...overflow].slice(0, limit);
}
