export interface MusicVideoCandidate {
  id: string;
  title: string;
  authorNames?: string[];
  channelVerified?: boolean;
  channelVerifiedArtist?: boolean;
  durationSec?: number;
  views?: number;
  isLive?: boolean;
  isUpcoming?: boolean;
  rankIndex?: number;
}

export interface TrackVideoQueryInfo {
  trackId: string;
  title: string;
  artist?: string;
  durationSec?: number;
}

const BANNED_VIDEO_VARIANTS = [
  "instrumental",
  "karaoke",
  "cover",
  "sped up",
  "slowed",
  "reverb",
  "nightcore",
  "8d",
  "lofi",
  "lo-fi",
  "tutorial",
  "reaction",
  "choreography",
  "dance practice",
  "unplugged",
  "remix",
  "mashup",
  "parody",
  "shorts",
  "#shorts",
  "whatsapp status",
  "status video",
  "ringtone",
  "bass boosted",
  "teaser",
  "trailer",
  "behind the scenes",
] as const;

const STOP_WORDS = new Set(["from", "feat", "ft", "with", "the", "song", "video", "full", "official"]);

export function stripVideoTitleDecorations(input: string): string {
  const withoutTrailingMetadata = input
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/\s+-\s+(?:from|feat\.?|ft\.?)\s+.*$/i, " ")
    .replace(/\s+\|\s+.*$/g, " ");

  const normalized = withoutTrailingMetadata
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (normalized) return normalized;

  return input
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractArtistTokens(artist?: string): string[] {
  if (!artist) return [];
  return artist
    .split(/,|&|feat\.?|ft\.?|\bx\b/i)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2);
}

export function buildMusicVideoSearchQuery(track: Pick<TrackVideoQueryInfo, "title" | "artist">): string {
  const coreTitle = stripVideoTitleDecorations(track.title ?? "");
  const primaryArtist = extractArtistTokens(track.artist)[0] ?? "";
  return coreTitle ? `${coreTitle} ${primaryArtist}`.trim() : "";
}

function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function mergeMusicVideoCandidates(candidates: MusicVideoCandidate[]): MusicVideoCandidate[] {
  const byId = new Map<string, MusicVideoCandidate>();

  for (const candidate of candidates) {
    if (!candidate.id) continue;
    const existing = byId.get(candidate.id);
    if (!existing) {
      byId.set(candidate.id, {
        ...candidate,
        authorNames: candidate.authorNames ? [...candidate.authorNames] : [],
      });
      continue;
    }

    const authorSet = new Set<string>([
      ...(existing.authorNames ?? []),
      ...(candidate.authorNames ?? []),
    ]);

    byId.set(candidate.id, {
      id: existing.id,
      title: existing.title || candidate.title,
      authorNames: Array.from(authorSet),
      channelVerified: Boolean(existing.channelVerified || candidate.channelVerified),
      channelVerifiedArtist: Boolean(existing.channelVerifiedArtist || candidate.channelVerifiedArtist),
      durationSec: existing.durationSec ?? candidate.durationSec,
      views: Math.max(existing.views ?? 0, candidate.views ?? 0) || undefined,
      isLive: Boolean(existing.isLive || candidate.isLive),
      isUpcoming: Boolean(existing.isUpcoming || candidate.isUpcoming),
      rankIndex: Math.min(existing.rankIndex ?? 999, candidate.rankIndex ?? 999),
    });
  }

  return Array.from(byId.values());
}

/**
 * Selects the best official music video matching a song by validating title/duration/type
 * and ranking verified official channels + highest view counts first.
 */
export function selectBestMusicVideoCandidate(
  track: TrackVideoQueryInfo,
  candidates: MusicVideoCandidate[],
): string | undefined {
  const coreTitle = stripVideoTitleDecorations(track.title ?? "");
  if (!coreTitle) return undefined;

  const trackTitleLower = (track.title ?? "").toLowerCase();
  const titleWords = coreTitle
    .split(" ")
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));
  const fallbackWords = coreTitle.split(" ").filter((w) => w.length >= 2);
  const matchWords = titleWords.length > 0 ? titleWords : fallbackWords;
  const artistTokens = extractArtistTokens(track.artist).map((a) => a.toLowerCase());

  const merged = mergeMusicVideoCandidates(candidates);
  let bestId: string | undefined;
  let bestScore = -Infinity;

  for (let i = 0; i < merged.length; i++) {
    const c = merged[i];
    if (!c.id || c.id === track.trackId || !c.title) continue;
    if (c.isUpcoming) continue;
    if (c.isLive && !trackTitleLower.includes("live")) continue;

    // Avoid YouTube Shorts / brief teasers when the source song is at least 1 minute long
    if (
      typeof track.durationSec === "number" &&
      track.durationSec >= 60 &&
      typeof c.durationSec === "number" &&
      c.durationSec > 0 &&
      c.durationSec < 45
    ) {
      continue;
    }

    const candLower = c.title.toLowerCase();
    const candNorm = normalizeText(c.title);

    const matchesTitle =
      candNorm.includes(coreTitle) ||
      (matchWords.length > 0 && matchWords.every((w) => candNorm.includes(w)));
    if (!matchesTitle) continue;

    if (BANNED_VIDEO_VARIANTS.some((kw) => !trackTitleLower.includes(kw) && candLower.includes(kw))) {
      continue;
    }

    if (
      typeof track.durationSec === "number" &&
      track.durationSec > 0 &&
      typeof c.durationSec === "number" &&
      c.durationSec > 0
    ) {
      const maxDiff = Math.max(90, track.durationSec * 0.45);
      if (Math.abs(c.durationSec - track.durationSec) > maxDiff) continue;
    }

    let score = Math.max(0, 12 - (c.rankIndex ?? i) * 1.5);

    // Strongly favor higher view counts so the original viral/official upload beats low-view clones
    if (typeof c.views === "number" && c.views > 0) {
      score += Math.min(11, Math.log10(c.views)) * 15;
    }

    // Strongly favor verified official artist / label channels and matching artist names
    if (c.channelVerifiedArtist) score += 55;
    if (c.channelVerified) score += 45;

    const authorsLower = (c.authorNames ?? []).map((name) => name.toLowerCase());
    if (authorsLower.some((name) => name.endsWith("- topic") || name.endsWith("– topic"))) {
      score -= 70;
    }
    if (authorsLower.some((name) => name.includes("vevo") || name.includes("official"))) {
      score += 15;
    }

    if (
      artistTokens.length > 0 &&
      artistTokens.some(
        (artist) =>
          authorsLower.some((name) => name.includes(artist)) || candLower.includes(artist),
      )
    ) {
      score += 40;
    }

    if (
      candLower.includes("official music video") ||
      candLower.includes("official video") ||
      candLower.includes("full video") ||
      candLower.includes("music video") ||
      candLower.includes("video song")
    ) {
      score += 30;
    } else if (candLower.includes("official") && !candLower.includes("official audio")) {
      score += 15;
    }

    if (
      candLower.includes("official audio") ||
      candLower.includes("full audio") ||
      candLower.includes("audio song") ||
      candLower.includes("jukebox")
    ) {
      score -= 40;
    }
    if (
      candLower.includes("lyrics") ||
      candLower.includes("lyric video") ||
      candLower.includes("lyrical")
    ) {
      score -= 30;
    }
    if (!trackTitleLower.includes("live") && candLower.includes("live")) {
      score -= 25;
    }

    if (score > bestScore) {
      bestScore = score;
      bestId = c.id;
    }
  }

  return bestId;
}
