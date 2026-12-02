/**
 * Self-check for personalized "Made for you" seed & curation ranking.
 */
export {};

import type { Track } from "../../datasource/types";
import { curateMadeForYouTracks, pickPersonalizedSeeds } from "./madeForYou";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

const makeTrack = (id: string, artist: string): Track => ({
  id,
  title: `Track ${id}`,
  artist,
  durationSec: 200,
  source: "youtube",
});

// 1. Seeds prioritize distinct artists from user history & liked songs
{
  const seeds = pickPersonalizedSeeds({
    localHistory: [makeTrack("h1", "Arijit Singh"), makeTrack("h2", "Arijit Singh")],
    likedSongs: [makeTrack("l1", "Masoom Sharma"), makeTrack("l2", "Diljit Dosanjh")],
    recentlyPlayed: [makeTrack("r1", "Pritam")],
    homeFeedTracks: [makeTrack("f1", "Random Artist")],
    maxSeeds: 4,
    rng: () => 0.1,
  });
  const artists = new Set(seeds.map((s) => s.artist));
  check(seeds.length === 4, "picks up to 4 seeds");
  check(artists.size === 4, "seeds span distinct artists");
}

// 2. Fresh taste-matched recommendations beat previously shown & just-played tracks
{
  const curated = curateMadeForYouTracks({
    recommendations: [
      makeTrack("fresh_taste", "Arijit Singh"),
      makeTrack("prev_shown", "Arijit Singh"),
    ],
    homeDiscover: [makeTrack("fresh_other", "Shreya Ghoshal")],
    likedSongs: [makeTrack("liked_1", "Arijit Singh")],
    recentlyPlayed: [makeTrack("just_played", "Pritam")],
    localHistory: [makeTrack("just_played", "Pritam")],
    previousIds: new Set(["prev_shown"]),
    rng: () => 0.2,
  });

  check(curated[0].id === "fresh_taste", "fresh recommendation by affinity artist ranks first");
  check(
    curated.findIndex((t) => t.id === "prev_shown") > curated.findIndex((t) => t.id === "fresh_other"),
    "previously shown track is rotated behind fresh discoveries",
  );
  check(
    curated.findIndex((t) => t.id === "just_played") > curated.findIndex((t) => t.id === "fresh_other"),
    "just-played track is deprioritized behind fresh discoveries",
  );
}

// 3. Single artist is capped at 2 songs in top 12 hero slots
{
  const sameArtistRecs = Array.from({ length: 8 }, (_, i) => makeTrack(`a${i}`, "One Artist"));
  const variedRecs = Array.from({ length: 10 }, (_, i) => makeTrack(`v${i}`, `Artist ${i}`));
  const curated = curateMadeForYouTracks({
    recommendations: [...sameArtistRecs, ...variedRecs],
    homeDiscover: [],
    likedSongs: [],
    recentlyPlayed: [],
    localHistory: [],
    limit: 20,
    rng: () => 0.5,
  });
  const top12SameArtist = curated.slice(0, 12).filter((t) => t.artist === "One Artist").length;
  check(top12SameArtist <= 2, "top 12 hero cards cap a single artist at 2 tracks");
}

console.log("madeForYou checks passed (3 checks)");
