import { getVersion } from "@tauri-apps/api/app";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type DownloadEvent, type Update } from "@tauri-apps/plugin-updater";
import { logInternalError } from "./logging";

const RELEASE_TAG_PREFIX = "v";
const RELEASES_URL =
  "https://github.com/eveyka/Neon-Music/releases/tag";
const RELEASES_API_URL =
  "https://api.github.com/repos/eveyka/Neon-Music/releases/latest";
const SNOOZE_PREFIX = "just-another-music-client:update-snooze:";
const SNOOZE_DURATION_MS = 24 * 60 * 60 * 1000;

export interface UpdateInfo {
  installedVersion: string;
  version: string;
  releaseUrl: string;
  canInstall: boolean;
  update?: Update;
  apkDownloadUrl?: string;
}

export interface UpdateInstallProgress {
  downloadedBytes: number;
  totalBytes?: number;
  percent?: number;
}

export async function getInstalledVersion(): Promise<string> {
  return getVersion();
}

function parseVersion(version: string): { parts: number[]; prerelease: string | null } {
  const cleaned = version.trim().replace(/^v/i, "");
  const dashIndex = cleaned.indexOf("-");
  const core = dashIndex === -1 ? cleaned : cleaned.slice(0, dashIndex);
  const prerelease = dashIndex === -1 ? null : cleaned.slice(dashIndex + 1);
  const parts = core.split(".").map((segment) => {
    const num = Number.parseInt(segment, 10);
    return Number.isFinite(num) ? num : 0;
  });
  return { parts, prerelease };
}

function isNewerVersion(installed: string, candidate: string): boolean {
  const aVer = parseVersion(installed);
  const bVer = parseVersion(candidate);
  for (let i = 0; i < Math.max(aVer.parts.length, bVer.parts.length); i++) {
    const a = aVer.parts[i] ?? 0;
    const b = bVer.parts[i] ?? 0;
    if (b > a) return true;
    if (b < a) return false;
  }
  if (aVer.prerelease && !bVer.prerelease) return true;
  if (!aVer.prerelease && bVer.prerelease) return false;
  if (aVer.prerelease && bVer.prerelease) {
    return bVer.prerelease > aVer.prerelease;
  }
  return false;
}

interface GithubAsset {
  name: string;
  browser_download_url: string;
}

interface GithubReleaseResponse {
  tag_name?: string;
  prerelease?: boolean;
  assets?: GithubAsset[];
}

function getAndroidAbis(): string {
  if (typeof window === "undefined") return "";
  const bridge = (
    window as unknown as {
      AndroidMediaBridge?: {
        getDeviceAbis?: () => string;
      };
    }
  ).AndroidMediaBridge;
  if (bridge && typeof bridge.getDeviceAbis === "function") {
    try {
      return String(bridge.getDeviceAbis() || "").toLowerCase();
    } catch {
      return "";
    }
  }
  return "";
}

function pickBestApkUrl(assets: GithubAsset[] = []): string | undefined {
  const apks = assets.filter((a) => a.name.toLowerCase().endsWith(".apk"));
  if (apks.length === 0) return undefined;

  const nativeAbis = getAndroidAbis();
  const ua = typeof navigator !== "undefined" ? navigator.userAgent.toLowerCase() : "";
  const archHint = nativeAbis || ua;
  const isArm64 = /arm64|aarch64/.test(archHint);
  const isX86_64 = /x86_64|x64|amd64/.test(archHint);
  const isArm32 = /armv7|armeabi/.test(archHint);

  const universal = apks.find((a) => /universal/i.test(a.name));
  if (isArm64) {
    const arm64 = apks.find((a) => /arm64|aarch64/i.test(a.name));
    if (arm64) return arm64.browser_download_url;
    if (universal) return universal.browser_download_url;
  } else if (isX86_64) {
    const match = apks.find((a) => /x86_64|x64/i.test(a.name));
    if (match) return match.browser_download_url;
    if (universal) return universal.browser_download_url;
  } else if (isArm32) {
    const match = apks.find((a) => /armeabi|v7a/i.test(a.name));
    if (match) return match.browser_download_url;
    if (universal) return universal.browser_download_url;
  } else {
    const arm64 = apks.find((a) => /arm64|aarch64/i.test(a.name));
    if (arm64) return arm64.browser_download_url;
    if (universal) return universal.browser_download_url;
  }

  return apks[0]?.browser_download_url;
}

async function checkViaGithubApi(): Promise<UpdateInfo | null> {
  try {
    const response = await fetch(RELEASES_API_URL);
    if (!response.ok) return null;
    const data = (await response.json()) as GithubReleaseResponse;
    if (data.prerelease) return null;
    const tagName = data.tag_name ?? "";
    const latestVersion = tagName.replace(/^v/i, "");
    const installedVersion = await getVersion();

    if (!latestVersion || !isNewerVersion(installedVersion, latestVersion)) {
      return null;
    }

    const isMobileAndroid =
      typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
    const hasAndroidBridge =
      typeof window !== "undefined" &&
      typeof (window as unknown as { AndroidMediaBridge?: { downloadAndInstallApk?: unknown } })
        ?.AndroidMediaBridge?.downloadAndInstallApk === "function";

    const apkUrl = pickBestApkUrl(data.assets);
    const canInstallOnAndroid = (isMobileAndroid || hasAndroidBridge) && Boolean(apkUrl);

    return {
      installedVersion,
      version: latestVersion,
      releaseUrl: `${RELEASES_URL}/${encodeURIComponent(tagName || latestVersion)}`,
      canInstall: canInstallOnAndroid,
      apkDownloadUrl: apkUrl,
    };
  } catch {
    return null;
  }
}

export async function checkForUpdates(): Promise<UpdateInfo | null> {
  const isMacOS =
    typeof navigator !== "undefined" && /Macintosh|Mac OS X/.test(navigator.userAgent);
  const isMobile =
    typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

  if (isMacOS || isMobile) {
    return checkViaGithubApi();
  }

  let update: Update | null;
  try {
    update = await check();
  } catch (error) {
    logInternalError("updateChecker.checkForUpdates failed, falling back to GitHub API", error);
    return checkViaGithubApi();
  }

  if (!update) return null;

  return {
    installedVersion: update.currentVersion,
    version: update.version,
    releaseUrl: `${RELEASES_URL}/${RELEASE_TAG_PREFIX}${encodeURIComponent(update.version)}`,
    canInstall: true,
    update,
  };
}

export function isApkDownloadedLocally(version: string): boolean {
  if (typeof window === "undefined") return false;
  const bridge = (
    window as unknown as {
      AndroidMediaBridge?: {
        isApkDownloaded?: (version: string) => boolean;
      };
    }
  ).AndroidMediaBridge;

  if (bridge && typeof bridge.isApkDownloaded === "function") {
    try {
      return Boolean(bridge.isApkDownloaded(version));
    } catch {
      return false;
    }
  }
  return false;
}

export function installDownloadedApkDirectly(version: string): boolean {
  if (typeof window === "undefined") return false;
  const bridge = (
    window as unknown as {
      AndroidMediaBridge?: {
        installDownloadedApk?: (version: string) => boolean;
      };
    }
  ).AndroidMediaBridge;

  if (bridge && typeof bridge.installDownloadedApk === "function") {
    try {
      return Boolean(bridge.installDownloadedApk(version));
    } catch {
      return false;
    }
  }
  return false;
}

export async function installUpdate(
  info: UpdateInfo,
  onProgress?: (progress: UpdateInstallProgress) => void,
): Promise<void> {
  // If Android APK installation
  if (info.apkDownloadUrl) {
    const bridge = (
      window as unknown as {
        AndroidMediaBridge?: {
          downloadAndInstallApk?: (url: string, version: string) => void;
        };
      }
    ).AndroidMediaBridge;

    if (bridge && typeof bridge.downloadAndInstallApk === "function") {
      return new Promise<void>((resolve, reject) => {
        const handler = (event: Event) => {
          const customEvent = event as CustomEvent<{
            status: "started" | "progress" | "finished" | "error";
            percent?: number;
            downloaded?: number;
            total?: number;
            error?: string;
          }>;
          const detail = customEvent.detail;
          if (!detail) return;

          if (detail.status === "progress" || detail.status === "started") {
            onProgress?.({
              downloadedBytes: detail.downloaded ?? 0,
              totalBytes: detail.total,
              percent: detail.percent,
            });
          } else if (detail.status === "finished") {
            window.removeEventListener("neno-update-download-progress", handler);
            onProgress?.({
              downloadedBytes: detail.downloaded ?? detail.total ?? 0,
              totalBytes: detail.total,
              percent: 100,
            });
            resolve();
          } else if (detail.status === "error") {
            window.removeEventListener("neno-update-download-progress", handler);
            reject(new Error(detail.error || "Failed to download and install APK"));
          }
        };

        window.addEventListener("neno-update-download-progress", handler);
        try {
          bridge.downloadAndInstallApk!(info.apkDownloadUrl!, info.version);
        } catch (e) {
          window.removeEventListener("neno-update-download-progress", handler);
          reject(e);
        }
      });
    }
  }

  // Desktop (Tauri updater)
  if (!info.update) {
    throw new Error(
      "This update cannot be installed automatically. Please download it from the release page.",
    );
  }

  let downloadedBytes = 0;
  let totalBytes: number | undefined;

  const reportProgress = (event: DownloadEvent) => {
    if (event.event === "Started") {
      downloadedBytes = 0;
      totalBytes = event.data.contentLength;
    } else if (event.event === "Progress") {
      downloadedBytes += event.data.chunkLength;
    } else if (event.event === "Finished" && totalBytes !== undefined) {
      downloadedBytes = totalBytes;
    }

    onProgress?.({
      downloadedBytes,
      totalBytes,
      percent:
        totalBytes && totalBytes > 0
          ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100))
          : undefined,
    });
  };

  try {
    await info.update.downloadAndInstall(reportProgress);
    await relaunch();
  } catch (error) {
    logInternalError("updateChecker.installUpdate failed", error, {
      version: info.version,
    });
    throw error;
  }
}

export function getUpdateFailureMessage(error: unknown): string {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const message = rawMessage.trim();

  if (!message) {
    return "Unable to check for updates. The updater did not return an error message.";
  }

  return `Unable to check for updates: ${message}`;
}

export function isUpdateSnoozed(version: string): boolean {
  const snoozedUntil = Number(localStorage.getItem(`${SNOOZE_PREFIX}${version}`));
  return Number.isFinite(snoozedUntil) && snoozedUntil > Date.now();
}

export function snoozeUpdate(version: string): void {
  localStorage.setItem(
    `${SNOOZE_PREFIX}${version}`,
    String(Date.now() + SNOOZE_DURATION_MS),
  );
}
