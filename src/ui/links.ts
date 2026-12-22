/**
 * External destinations, smart share links, and support links.
 */
export const GITHUB_REPOSITORY_URL = "https://github.com/eveyka/Neon-Music";
export const GITHUB_NEW_ISSUE_URL = "https://github.com/eveyka/Neon-Music/issues/new";
export const GITHUB_RELEASES_URL = "https://github.com/eveyka/Neon-Music/releases/latest";

export const SMART_SHARE_BASE_URL = "https://eveyka.github.io/Neon-Music/open";

function appendIfPresent(params: URLSearchParams, key: string, value: string | undefined): void {
  const trimmed = value?.trim();
  if (trimmed) {
    params.set(key, trimmed);
  }
}

export function buildTrackShareUrl(track: {
  id: string;
  title?: string;
  artist?: string;
}): string {
  const params = new URLSearchParams();
  params.set("v", track.id);
  appendIfPresent(params, "t", track.title);
  appendIfPresent(params, "a", track.artist);
  return `${SMART_SHARE_BASE_URL}?${params.toString()}`;
}

export function buildPlaylistShareUrl(playlistId: string, title?: string): string {
  const params = new URLSearchParams();
  params.set("list", playlistId.replace(/^VL/, ""));
  appendIfPresent(params, "t", title);
  return `${SMART_SHARE_BASE_URL}?${params.toString()}`;
}

export function buildAlbumShareUrl(albumId: string, title?: string): string {
  const params = new URLSearchParams();
  params.set("album", albumId);
  appendIfPresent(params, "t", title);
  return `${SMART_SHARE_BASE_URL}?${params.toString()}`;
}
