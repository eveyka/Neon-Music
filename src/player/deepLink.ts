export type ParsedDeepLink =
  | { kind: "track"; videoId: string; title?: string; artist?: string }
  | { kind: "playlist"; playlistId: string; title?: string }
  | { kind: "album"; albumId: string; title?: string }
  | { kind: "artist"; artistId: string; name?: string };

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function cleanParam(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parses deep links from:
 * - https://eveyka.github.io/Neon-Music/open?v=<id>&list=<id>&album=<id>&artist=<id>&t=<title>&a=<artist>
 * - neonmusic://open?... | neonmusic://watch?v=<id>
 * - https://music.youtube.com/watch?v=<id> | playlist?list=<id> | channel/<id> | browse/<id>
 * - https://www.youtube.com/watch?v=<id> | https://m.youtube.com/watch?v=<id>
 * - https://youtu.be/<id>
 */
export function parseDeepLink(rawUrl: string): ParsedDeepLink | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = url.protocol.toLowerCase();
  const host = url.hostname.toLowerCase();
  const pathname = url.pathname;
  const params = url.searchParams;

  const title = cleanParam(params.get("t") ?? params.get("title"));
  const artist = cleanParam(params.get("a") ?? params.get("artist"));

  // Custom scheme: neonmusic://open?... or neonmusic://watch?v=...
  if (protocol === "neonmusic:") {
    const videoId = cleanParam(params.get("v"));
    if (videoId && VIDEO_ID_RE.test(videoId)) {
      return { kind: "track", videoId, title, artist };
    }
    const albumId = cleanParam(params.get("album"));
    if (albumId) {
      return { kind: "album", albumId, title };
    }
    const playlistId = cleanParam(params.get("list"));
    if (playlistId) {
      return { kind: "playlist", playlistId, title };
    }
    const artistId = cleanParam(params.get("artist") ?? params.get("channel"));
    if (artistId) {
      return { kind: "artist", artistId, name: artist ?? title };
    }
    return null;
  }

  if (protocol !== "https:" && protocol !== "http:") return null;

  // Smart share landing link: https://eveyka.github.io/Neon-Music/open?...
  if (host === "eveyka.github.io" && pathname.toLowerCase().startsWith("/neon-music/open")) {
    const videoId = cleanParam(params.get("v"));
    if (videoId && VIDEO_ID_RE.test(videoId)) {
      return { kind: "track", videoId, title, artist };
    }
    const albumId = cleanParam(params.get("album"));
    if (albumId) {
      return { kind: "album", albumId, title };
    }
    const playlistId = cleanParam(params.get("list"));
    if (playlistId) {
      return { kind: "playlist", playlistId, title };
    }
    const artistId = cleanParam(params.get("artist"));
    if (artistId) {
      return { kind: "artist", artistId, name: artist ?? title };
    }
    return null;
  }

  // Short YouTube URL: https://youtu.be/<videoId>
  if (host === "youtu.be") {
    const candidate = pathname.replace(/^\/+/, "").split("/")[0];
    if (candidate && VIDEO_ID_RE.test(candidate)) {
      return { kind: "track", videoId: candidate, title, artist };
    }
    return null;
  }

  // YouTube / YouTube Music URLs
  if (
    host === "music.youtube.com" ||
    host === "www.youtube.com" ||
    host === "m.youtube.com" ||
    host === "youtube.com"
  ) {
    const videoId = cleanParam(params.get("v"));
    if (videoId && VIDEO_ID_RE.test(videoId)) {
      return { kind: "track", videoId, title, artist };
    }

    if (pathname.startsWith("/playlist")) {
      const playlistId = cleanParam(params.get("list"));
      if (playlistId) {
        return { kind: "playlist", playlistId, title };
      }
    }

    if (pathname.startsWith("/channel/")) {
      const channelId = cleanParam(pathname.slice("/channel/".length).split("/")[0]);
      if (channelId) {
        return { kind: "artist", artistId: channelId, name: artist ?? title };
      }
    }

    if (pathname.startsWith("/browse/")) {
      const browseId = cleanParam(pathname.slice("/browse/".length).split("/")[0]);
      if (browseId) {
        if (/^MPREb_|^OLAK/i.test(browseId)) {
          return { kind: "album", albumId: browseId, title };
        }
        if (/^UC|^MPLA/i.test(browseId)) {
          return { kind: "artist", artistId: browseId, name: artist ?? title };
        }
        return { kind: "playlist", playlistId: browseId, title };
      }
    }
  }

  return null;
}
