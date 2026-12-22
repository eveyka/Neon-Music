import type { DataSource } from "../datasource/DataSource";
import type { SearchResults, Track } from "../datasource/types";

interface CachedEntry<T> {
  data: T;
  timestamp: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const MAX_SEARCH_CACHE_ENTRIES = 80;

export class SearchController {
  private memorySearchCache = new Map<string, CachedEntry<SearchResults>>();
  private inFlightSearches = new Map<string, Promise<SearchResults>>();

  constructor(private readonly dataSource: DataSource) {}

  clearCache(): void {
    this.memorySearchCache.clear();
  }

  private writeCacheEntry(cacheKey: string, data: SearchResults): void {
    if (this.memorySearchCache.has(cacheKey)) {
      this.memorySearchCache.delete(cacheKey);
    }
    this.memorySearchCache.set(cacheKey, { data, timestamp: Date.now() });
    while (this.memorySearchCache.size > MAX_SEARCH_CACHE_ENTRIES) {
      const oldestKey = this.memorySearchCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.memorySearchCache.delete(oldestKey);
    }
  }

  async search(
    query: string,
    onUpdate?: (results: SearchResults) => void,
  ): Promise<SearchResults> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) {
      return { artists: [], tracks: [], albums: [], playlists: [] };
    }

    const cacheKey = normalizedQuery.toLowerCase();
    const cached = this.memorySearchCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      this.memorySearchCache.delete(cacheKey);
      this.memorySearchCache.set(cacheKey, cached);
      onUpdate?.(cached.data);
      return cached.data;
    }
    if (cached) {
      this.memorySearchCache.delete(cacheKey);
    }

    const inFlight = this.inFlightSearches.get(cacheKey);
    if (inFlight) {
      const results = await inFlight;
      onUpdate?.(results);
      return results;
    }

    const searchPromise = (async () => {
      try {
        let results: SearchResults;
        if (this.dataSource.search) {
          results = await this.dataSource.search(normalizedQuery, (updated) => {
            this.writeCacheEntry(cacheKey, updated);
            onUpdate?.(updated);
          });
        } else {
          const tracks = await this.searchTracks(normalizedQuery, (items) => {
            const partial: SearchResults = {
              artists: [],
              tracks: items,
              albums: [],
              playlists: [],
              topResult: items[0] ? { kind: "track", item: items[0] } : undefined,
            };
            this.writeCacheEntry(cacheKey, partial);
            onUpdate?.(partial);
          });
          results = {
            artists: [],
            tracks,
            albums: [],
            playlists: [],
            topResult: tracks[0] ? { kind: "track", item: tracks[0] } : undefined,
          };
        }

        this.writeCacheEntry(cacheKey, results);
        return results;
      } finally {
        this.inFlightSearches.delete(cacheKey);
      }
    })();

    this.inFlightSearches.set(cacheKey, searchPromise);
    return searchPromise;
  }

  async searchTracks(query: string, onUpdate?: (tracks: Track[]) => void): Promise<Track[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery || !this.dataSource.searchTracks) return [];
    return this.dataSource.searchTracks(normalizedQuery, onUpdate);
  }

  async getSearchSuggestions(
    query: string,
    onUpdate?: (suggestions: string[]) => void,
  ): Promise<string[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery || !this.dataSource.getSearchSuggestions) return [];
    return this.dataSource.getSearchSuggestions(normalizedQuery, onUpdate);
  }

  async getSearchHistory(): Promise<string[]> {
    if (!this.dataSource.getSearchHistory) return [];
    return this.dataSource.getSearchHistory();
  }
}
