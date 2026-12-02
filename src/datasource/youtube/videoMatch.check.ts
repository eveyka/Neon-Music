/**
 * Self-check for official music video matching & highest-views / official-channel ranking.
 */
export {};

import {
  buildMusicVideoSearchQuery,
  mergeMusicVideoCandidates,
  selectBestMusicVideoCandidate,
} from "./videoMatch";

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

// 1. Official verified high-view channel beats low-view "Official Video" reupload
{
  const selected = selectBestMusicVideoCandidate(
    {
      trackId: "atv_song_1",
      title: "Nach Bindani Dj Pe (From \"Haryanvi Hits\")",
      artist: "Masoom Sharma, Renuka Panwar",
      durationSec: 195,
    },
    [
      {
        id: "reupload_low",
        title: "Nach Bindani Dj Pe Official Video",
        authorNames: ["Random DJ Channel"],
        channelVerified: false,
        views: 18_000,
        durationSec: 195,
        rankIndex: 0,
      },
      {
        id: "label_original",
        title: "Nach Bindani Dj Pe | Masoom Sharma | Full Video",
        authorNames: ["White Hill Dhaakad"],
        channelVerified: true,
        views: 85_000_000,
        durationSec: 210,
        rankIndex: 1,
      },
    ],
  );
  check(selected === "label_original", "verified highest-view label video must beat low-view reupload");
}

// 2. Official Music Video beats slightly higher-view Lyrical / Audio upload
{
  const selected = selectBestMusicVideoCandidate(
    {
      trackId: "atv_song_2",
      title: "Kesariya",
      artist: "Arijit Singh, Pritam",
      durationSec: 268,
    },
    [
      {
        id: "lyrical_vid",
        title: "Kesariya - Lyrical | Brahmastra | Arijit Singh",
        authorNames: ["Sony Music India"],
        channelVerified: true,
        views: 120_000_000,
        durationSec: 270,
        rankIndex: 0,
      },
      {
        id: "official_mv",
        title: "Kesariya - Official Music Video | Brahmastra | Arijit Singh",
        authorNames: ["Sony Music India"],
        channelVerified: true,
        views: 100_000_000,
        durationSec: 268,
        rankIndex: 1,
      },
    ],
  );
  check(selected === "official_mv", "official music video must beat lyrical upload on same label");
}

// 3. Auto-generated "- Topic" channels are deprioritized below actual music video
{
  const selected = selectBestMusicVideoCandidate(
    {
      trackId: "atv_song_3",
      title: "Mehfil",
      artist: "Raju Rajsthani",
      durationSec: 210,
    },
    [
      {
        id: "topic_atv",
        title: "Mehfil",
        authorNames: ["Raju Rajsthani - Topic"],
        views: 5_000_000,
        durationSec: 210,
        rankIndex: 0,
      },
      {
        id: "official_mv_artist",
        title: "Mehfil - Raju Rajsthani | Official Video",
        authorNames: ["Raju Rajsthani"],
        channelVerifiedArtist: true,
        views: 4_000_000,
        durationSec: 215,
        rankIndex: 1,
      },
    ],
  );
  check(selected === "official_mv_artist", "verified artist official video must beat - Topic static audio");
}

// 4. Deduplication merges verified badge + highest views from Music & Web search
{
  const merged = mergeMusicVideoCandidates([
    {
      id: "vid_1",
      title: "Song Name",
      authorNames: ["Label"],
      views: 1_000_000,
      rankIndex: 2,
    },
    {
      id: "vid_1",
      title: "Song Name | Official Video",
      authorNames: ["Label"],
      channelVerified: true,
      views: 50_000_000,
      rankIndex: 0,
    },
  ]);
  check(merged.length === 1 && merged[0].channelVerified === true && merged[0].views === 50_000_000, "candidates merge metadata");
}

// 5. Query strips bracketed and trailing "From ..." metadata
check(
  buildMusicVideoSearchQuery({ title: "Tere Vaaste (From \"Zara Hatke\")", artist: "Varun Jain, Sachin-Jigar" }) ===
    "tere vaaste Varun Jain",
  "buildMusicVideoSearchQuery cleans parenthetical album metadata",
);

console.log("videoMatch checks passed (5 checks)");
