export const GITHUB_OWNER = "eveyka";
export const GITHUB_NAME = "Neon-Music";
export const GITHUB_REPO = `https://github.com/${GITHUB_OWNER}/${GITHUB_NAME}`;
export const RELEASES_URL = `${GITHUB_REPO}/releases`;

const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_NAME}/releases/latest`;

export type PlatformId = "windows" | "macos-arm" | "macos-intel" | "linux";

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
}

export interface LatestRelease {
  version: string;
  tagName: string;
  publishedAt: string;
  releaseUrl: string;
  downloads: Partial<Record<PlatformId, ReleaseAsset>>;
}

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
}

interface GitHubReleasePayload {
  tag_name?: string;
  html_url?: string;
  published_at?: string;
  assets?: GitHubReleaseAsset[];
}

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  const mib = bytes / (1024 * 1024);
  if (mib >= 100) return `${Math.round(mib)} MB`;
  return `${mib.toFixed(1)} MB`;
}

export function detectPlatform(): PlatformId | null {
  if (typeof navigator === "undefined") return null;

  const nav = navigator as Navigator & {
    userAgentData?: { platform?: string; architecture?: string };
  };
  const ua = (navigator.userAgent || "").toLowerCase();
  const platform = (nav.userAgentData?.platform || navigator.platform || "").toLowerCase();
  const arch = (nav.userAgentData?.architecture || "").toLowerCase();

  if (platform.includes("win") || ua.includes("windows")) {
    return "windows";
  }
  if (platform.includes("mac") || ua.includes("mac os") || ua.includes("macintosh")) {
    if (arch.includes("arm") || ua.includes("arm64") || ua.includes("aarch64")) {
      return "macos-arm";
    }
    return "macos-arm";
  }
  if (platform.includes("linux") || ua.includes("linux")) {
    if (!ua.includes("android")) {
      return "linux";
    }
  }
  return null;
}

function classifyAsset(name: string): PlatformId | null {
  const lower = name.toLowerCase();
  if (lower.endsWith(".sig") || lower.endsWith(".json") || lower.endsWith(".sha256")) {
    return null;
  }
  if (lower.endsWith("-setup.exe") || lower.endsWith(".msi")) {
    return "windows";
  }
  if (lower.endsWith(".dmg") || lower.endsWith(".app.tar.gz")) {
    if (lower.includes("x86_64") || lower.includes("x64") || lower.includes("intel")) {
      return "macos-intel";
    }
    return "macos-arm";
  }
  if (lower.endsWith(".appimage") || lower.endsWith(".deb") || lower.endsWith(".rpm")) {
    return "linux";
  }
  return null;
}

function pickPreferredAsset(
  existing: ReleaseAsset | undefined,
  candidate: ReleaseAsset,
): ReleaseAsset {
  if (!existing) return candidate;
  const lower = candidate.name.toLowerCase();
  const existingLower = existing.name.toLowerCase();
  // Prefer primary installer / portable bundle formats per platform
  if (lower.endsWith("-setup.exe") && !existingLower.endsWith("-setup.exe")) return candidate;
  if (lower.endsWith(".appimage") && !existingLower.endsWith(".appimage")) return candidate;
  if (lower.endsWith(".dmg") && !existingLower.endsWith(".dmg")) return candidate;
  return existing;
}

export async function fetchLatestRelease(signal?: AbortSignal): Promise<LatestRelease> {
  const response = await fetch(LATEST_RELEASE_API, {
    signal,
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!response.ok) {
    throw new Error(`Failed to fetch latest release (${response.status})`);
  }

  const payload = (await response.json()) as GitHubReleasePayload;
  const tagName = (payload.tag_name || "").trim();
  const version = tagName.replace(/^v/i, "") || "0.0.0";
  const releaseUrl = payload.html_url || RELEASES_URL;
  const publishedAt = payload.published_at || "";

  const downloads: Partial<Record<PlatformId, ReleaseAsset>> = {};
  for (const item of payload.assets ?? []) {
    if (!item.name || !item.browser_download_url) continue;
    const platform = classifyAsset(item.name);
    if (!platform) continue;
    const asset: ReleaseAsset = {
      name: item.name,
      url: item.browser_download_url,
      size: Number(item.size) || 0,
    };
    downloads[platform] = pickPreferredAsset(downloads[platform], asset);
  }

  return {
    version,
    tagName,
    publishedAt,
    releaseUrl,
    downloads,
  };
}
