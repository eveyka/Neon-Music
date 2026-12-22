import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import { ArrowLeftIcon, ClockIcon, MusicNoteIcon, ShareIcon, TrendingUpIcon, UserIcon } from "@/ui/icons";
import type { Artist, Track } from "../../datasource/types";
import type { PlayerControllerActions } from "../../player/playerStore";
import { usePlayHistory, type PlayHistoryEntry } from "../../player/playHistory";
import { TrackArtwork } from "../components/TrackArtwork";
import { triggerLightHaptic } from "../utils/haptics";

type StatsRange = "7d" | "30d" | "all";

const DAY_MS = 86_400_000;

const RANGE_OPTIONS: ReadonlyArray<{ id: StatsRange; label: string }> = [
  { id: "7d", label: "7 Days" },
  { id: "30d", label: "30 Days" },
  { id: "all", label: "All Time" },
];

interface RankedArtist {
  id: string;
  name: string;
  count: number;
  artworkUrl?: string;
}

interface RankedTrack {
  track: Track;
  count: number;
}

function formatTotalTime(totalSec: number): string {
  const safe = Math.max(0, Math.round(totalSec));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function computePeakVibe(hourCounts: number[]): string {
  const buckets = [
    { label: "Morning", count: 0 },
    { label: "Afternoon", count: 0 },
    { label: "Evening", count: 0 },
    { label: "Late Night", count: 0 },
  ];
  hourCounts.forEach((count, hour) => {
    if (hour >= 5 && hour <= 11) buckets[0].count += count;
    else if (hour >= 12 && hour <= 16) buckets[1].count += count;
    else if (hour >= 17 && hour <= 20) buckets[2].count += count;
    else buckets[3].count += count;
  });
  let best = buckets[0];
  for (const bucket of buckets) {
    if (bucket.count > best.count) best = bucket;
  }
  return best.count > 0 ? best.label : "—";
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function truncateText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

async function renderRecapPng(params: {
  rangeLabel: string;
  totalPlays: number;
  totalSec: number;
  peakVibe: string;
  topArtists: RankedArtist[];
  topTracks: RankedTrack[];
}): Promise<Blob | null> {
  const width = 1080;
  const height = 1920;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  // Neon gradient backdrop
  const bg = ctx.createLinearGradient(0, 0, width, height);
  bg.addColorStop(0, "#190612");
  bg.addColorStop(0.45, "#0d0b14");
  bg.addColorStop(1, "#060608");
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  const glow1 = ctx.createRadialGradient(220, 320, 20, 220, 320, 620);
  glow1.addColorStop(0, "rgba(255, 0, 51, 0.34)");
  glow1.addColorStop(1, "rgba(255, 0, 51, 0)");
  ctx.fillStyle = glow1;
  ctx.fillRect(0, 0, width, height);

  const glow2 = ctx.createRadialGradient(880, 1460, 20, 880, 1460, 580);
  glow2.addColorStop(0, "rgba(255, 92, 51, 0.24)");
  glow2.addColorStop(1, "rgba(255, 92, 51, 0)");
  ctx.fillStyle = glow2;
  ctx.fillRect(0, 0, width, height);

  // Header
  ctx.fillStyle = "rgba(255,255,255,0.65)";
  ctx.font = "700 32px Inter, system-ui, sans-serif";
  ctx.fillText("NEON MUSIC", 90, 140);

  ctx.fillStyle = "#ff2a55";
  ctx.font = "700 28px Inter, system-ui, sans-serif";
  ctx.fillText(params.rangeLabel.toUpperCase(), 90, 196);

  ctx.fillStyle = "#ffffff";
  ctx.font = "800 92px Inter, system-ui, sans-serif";
  ctx.fillText("My Neon Recap", 90, 300);

  // KPI Card
  drawRoundedRect(ctx, 90, 360, width - 180, 250, 36);
  ctx.fillStyle = "rgba(255,255,255,0.07)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255,255,255,0.14)";
  ctx.lineWidth = 2;
  ctx.stroke();

  ctx.fillStyle = "rgba(255,255,255,0.6)";
  ctx.font = "600 26px Inter, system-ui, sans-serif";
  ctx.fillText("LISTENING TIME", 140, 430);
  ctx.fillText("TOTAL PLAYS", 580, 430);

  ctx.fillStyle = "#ffffff";
  ctx.font = "800 68px Inter, system-ui, sans-serif";
  ctx.fillText(formatTotalTime(params.totalSec), 140, 510);
  ctx.fillText(String(params.totalPlays), 580, 510);

  ctx.fillStyle = "#ff5c77";
  ctx.font = "600 28px Inter, system-ui, sans-serif";
  ctx.fillText(`Peak vibe: ${params.peakVibe}`, 140, 570);

  // Top 3 Artists
  ctx.fillStyle = "rgba(255,255,255,0.6)";
  ctx.font = "700 28px Inter, system-ui, sans-serif";
  ctx.fillText("TOP ARTISTS", 90, 720);

  params.topArtists.slice(0, 3).forEach((artist, i) => {
    const y = 760 + i * 118;
    drawRoundedRect(ctx, 90, y, width - 180, 96, 24);
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    ctx.fill();

    ctx.fillStyle = "#ff2a55";
    ctx.font = "800 42px Inter, system-ui, sans-serif";
    ctx.fillText(`#${i + 1}`, 128, y + 63);

    ctx.fillStyle = "#ffffff";
    ctx.font = "700 38px Inter, system-ui, sans-serif";
    ctx.fillText(truncateText(ctx, artist.name, 560), 220, y + 61);

    ctx.fillStyle = "rgba(255,255,255,0.6)";
    ctx.font = "600 28px Inter, system-ui, sans-serif";
    const countLabel = `${artist.count}x`;
    const cw = ctx.measureText(countLabel).width;
    ctx.fillText(countLabel, width - 130 - cw, y + 60);
  });

  // Top 3 Tracks
  ctx.fillStyle = "rgba(255,255,255,0.6)";
  ctx.font = "700 28px Inter, system-ui, sans-serif";
  ctx.fillText("TOP TRACKS", 90, 1185);

  params.topTracks.slice(0, 3).forEach((item, i) => {
    const y = 1225 + i * 140;
    drawRoundedRect(ctx, 90, y, width - 180, 118, 24);
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    ctx.fill();

    ctx.fillStyle = "#ff2a55";
    ctx.font = "800 42px Inter, system-ui, sans-serif";
    ctx.fillText(`#${i + 1}`, 128, y + 73);

    ctx.fillStyle = "#ffffff";
    ctx.font = "700 36px Inter, system-ui, sans-serif";
    ctx.fillText(truncateText(ctx, item.track.title, 580), 220, y + 54);

    ctx.fillStyle = "rgba(255,255,255,0.62)";
    ctx.font = "500 28px Inter, system-ui, sans-serif";
    ctx.fillText(truncateText(ctx, item.track.artist, 580), 220, y + 94);

    ctx.fillStyle = "rgba(255,255,255,0.6)";
    ctx.font = "600 28px Inter, system-ui, sans-serif";
    const countLabel = `${item.count}x`;
    const cw = ctx.measureText(countLabel).width;
    ctx.fillText(countLabel, width - 130 - cw, y + 70);
  });

  // Footer
  ctx.fillStyle = "rgba(255,255,255,0.45)";
  ctx.font = "600 26px Inter, system-ui, sans-serif";
  ctx.textAlign = "center";
  ctx.fillText("Generated with Neon Music", width / 2, 1810);

  return new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    } catch {
      resolve(null);
    }
  });
}

export function StatsPage({
  playerController,
  onOpenArtist,
  onBack,
}: {
  playerController: PlayerControllerActions;
  onOpenArtist?: (artist: Artist) => void;
  onBack?: () => void;
}) {
  const allEntries = usePlayHistory();
  const [range, setRange] = useState<StatsRange>("30d");
  const [sharing, setSharing] = useState(false);
  const [shareNote, setShareNote] = useState<string | null>(null);

  const filtered = useMemo<PlayHistoryEntry[]>(() => {
    if (range === "all") return allEntries;
    const cutoff = Date.now() - (range === "7d" ? 7 : 30) * DAY_MS;
    return allEntries.filter((entry) => entry.playedAt >= cutoff);
  }, [allEntries, range]);

  const stats = useMemo(() => {
    let totalSec = 0;
    const artistMap = new Map<string, RankedArtist>();
    const trackMap = new Map<string, RankedTrack>();
    const hourCounts = new Array<number>(24).fill(0);

    for (const entry of filtered) {
      totalSec += entry.track.durationSec ?? 0;
      const hour = new Date(entry.playedAt).getHours();
      if (hour >= 0 && hour < 24) hourCounts[hour] += 1;

      const primaryArtist = entry.track.artists?.[0];
      const artistName = primaryArtist?.name || entry.track.artist || "Unknown Artist";
      const artistKey = primaryArtist?.id || artistName.toLowerCase();
      const existingArtist = artistMap.get(artistKey);
      if (existingArtist) {
        existingArtist.count += 1;
        if (!existingArtist.artworkUrl && entry.track.artworkUrl) {
          existingArtist.artworkUrl = entry.track.artworkUrl;
        }
      } else {
        artistMap.set(artistKey, {
          id: primaryArtist?.id ?? "",
          name: artistName,
          count: 1,
          artworkUrl: entry.track.artworkUrl,
        });
      }

      const existingTrack = trackMap.get(entry.track.id);
      if (existingTrack) {
        existingTrack.count += 1;
      } else {
        trackMap.set(entry.track.id, { track: entry.track, count: 1 });
      }
    }

    const topArtists = [...artistMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
    const topTracks = [...trackMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);
    const maxHourCount = Math.max(1, ...hourCounts);

    return {
      totalPlays: filtered.length,
      totalSec,
      uniqueArtists: artistMap.size,
      uniqueTracks: trackMap.size,
      peakVibe: computePeakVibe(hourCounts),
      topArtists,
      topTracks,
      hourCounts,
      maxHourCount,
    };
  }, [filtered]);

  const rangeLabel = RANGE_OPTIONS.find((r) => r.id === range)?.label ?? "All Time";

  const handleShareRecap = async () => {
    if (sharing || stats.totalPlays === 0) return;
    triggerLightHaptic();
    setSharing(true);
    setShareNote(null);
    try {
      const blob = await renderRecapPng({
        rangeLabel,
        totalPlays: stats.totalPlays,
        totalSec: stats.totalSec,
        peakVibe: stats.peakVibe,
        topArtists: stats.topArtists,
        topTracks: stats.topTracks,
      });
      if (!blob) {
        setShareNote("Unable to render recap image.");
        return;
      }
      const filename = `neon-recap-${range}.png`;
      const file = new File([blob], filename, { type: "image/png" });
      if (
        typeof navigator !== "undefined" &&
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files: [file] })
      ) {
        await navigator.share({
          files: [file],
          title: `My Neon Recap (${rangeLabel})`,
          text: `${stats.totalPlays} plays • ${formatTotalTime(stats.totalSec)} on Neon Music`,
        });
      } else {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        setShareNote("Recap image downloaded.");
      }
    } catch {
      // User cancelled share sheet or unsupported environment
    } finally {
      setSharing(false);
    }
  };

  return (
    <div className="flex flex-col gap-5 sm:gap-6 pb-6 md:pb-8 overflow-x-hidden">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1 min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            {onBack && (
              <button
                type="button"
                onClick={onBack}
                className="flex size-10 shrink-0 items-center justify-center rounded-full bg-card border border-border/60 text-muted-foreground hover:text-foreground hover:bg-muted transition-colors active:scale-95 touch-manipulation"
                aria-label="Back to history"
              >
                <ArrowLeftIcon size={18} />
              </button>
            )}
            <h1 className="truncate text-2xl sm:text-3xl font-bold tracking-[-0.02em] text-foreground">
              Neon Recap
            </h1>
          </div>
          <p className="truncate text-xs sm:text-sm text-muted-foreground">
            Your listening stats across {rangeLabel.toLowerCase()}.
          </p>
        </div>

        <button
          type="button"
          disabled={sharing || stats.totalPlays === 0}
          onClick={() => void handleShareRecap()}
          className="flex shrink-0 items-center gap-1.5 sm:gap-2 rounded-full bg-primary px-3.5 sm:px-4 h-10 text-xs sm:text-sm font-semibold text-primary-foreground shadow-sm transition-[transform,opacity] active:scale-95 disabled:opacity-40 touch-manipulation"
        >
          <ShareIcon size={16} aria-hidden="true" />
          <span>{sharing ? "Creating…" : "Share Recap"}</span>
        </button>
      </header>

      {shareNote && (
        <p className="text-xs font-medium text-emerald-500">{shareNote}</p>
      )}

      {/* Time Range Filter Pills */}
      <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-0.5">
        {RANGE_OPTIONS.map((option) => {
          const active = range === option.id;
          return (
            <button
              key={option.id}
              type="button"
              onClick={() => {
                triggerLightHaptic();
                setRange(option.id);
              }}
              className={cn(
                "shrink-0 rounded-full px-4 py-1.5 min-h-9 text-xs font-semibold border transition-[transform,background-color,border-color,color] active:scale-95 touch-manipulation",
                active
                  ? "bg-primary text-primary-foreground border-primary"
                  : "bg-card text-muted-foreground border-border/60 hover:text-foreground",
              )}
            >
              {option.label}
            </button>
          );
        })}
      </div>

      {stats.totalPlays === 0 ? (
        <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-border/60 bg-card/60 px-6 py-14 text-center">
          <span className="grid size-12 place-items-center rounded-full bg-muted text-muted-foreground">
            <TrendingUpIcon size={24} aria-hidden="true" />
          </span>
          <p className="text-sm font-semibold text-foreground">No plays in this range yet</p>
          <p className="max-w-xs text-xs text-muted-foreground">
            Play some music to unlock your top artists, tracks, and listening activity chart.
          </p>
        </div>
      ) : (
        <>
          {/* KPI Cards */}
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 lg:grid-cols-4">
            <div className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-border/60 bg-card/70 p-3.5 sm:p-4">
              <span className="flex items-center gap-1.5 text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider text-muted-foreground truncate">
                <TrendingUpIcon size={13} className="shrink-0" />
                <span className="truncate">Total Plays</span>
              </span>
              <span className="truncate text-xl sm:text-2xl font-extrabold tabular-nums text-foreground">
                {stats.totalPlays}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-border/60 bg-card/70 p-3.5 sm:p-4">
              <span className="flex items-center gap-1.5 text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider text-muted-foreground truncate">
                <ClockIcon size={13} className="shrink-0" />
                <span className="truncate">Listening Time</span>
              </span>
              <span className="truncate text-xl sm:text-2xl font-extrabold tabular-nums text-foreground">
                {formatTotalTime(stats.totalSec)}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-border/60 bg-card/70 p-3.5 sm:p-4">
              <span className="flex items-center gap-1.5 text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider text-muted-foreground truncate">
                <UserIcon size={13} className="shrink-0" />
                <span className="truncate">Artists / Tracks</span>
              </span>
              <span className="truncate text-xl sm:text-2xl font-extrabold tabular-nums text-foreground">
                {stats.uniqueArtists} / {stats.uniqueTracks}
              </span>
            </div>

            <div className="flex min-w-0 flex-col gap-1.5 rounded-2xl border border-primary/25 bg-primary/[0.08] p-3.5 sm:p-4">
              <span className="flex items-center gap-1.5 text-[10px] sm:text-[11px] font-semibold uppercase tracking-wider text-primary truncate">
                <MusicNoteIcon size={13} className="shrink-0" />
                <span className="truncate">Peak Vibe</span>
              </span>
              <span className="truncate text-xl sm:text-2xl font-extrabold text-foreground">
                {stats.peakVibe}
              </span>
            </div>
          </div>

          {/* 24-Hour Activity Mini Chart */}
          <section className="flex flex-col gap-3 rounded-2xl border border-border/60 bg-card/70 p-3.5 sm:p-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-foreground">24-Hour Activity</h2>
              <span className="text-[11px] text-muted-foreground shrink-0">Plays by hour</span>
            </div>
            <div className="flex h-28 items-end gap-1 pt-2" role="img" aria-label="24-hour listening activity chart">
              {stats.hourCounts.map((count, hour) => {
                const heightPct = count > 0 ? Math.max(8, Math.round((count / stats.maxHourCount) * 100)) : 3;
                return (
                  <div
                    key={hour}
                    title={`${hour}:00 — ${count} ${count === 1 ? "play" : "plays"}`}
                    className="flex flex-1 flex-col items-center justify-end gap-1 h-full"
                  >
                    <div
                      className={cn(
                        "w-full rounded-t-sm transition-[height] duration-300",
                        count > 0 ? "bg-primary/85" : "bg-muted",
                      )}
                      style={{ height: `${heightPct}%` }}
                    />
                  </div>
                );
              })}
            </div>
            <div className="flex justify-between text-[10px] tabular-nums text-muted-foreground">
              <span>12a</span>
              <span>6a</span>
              <span>12p</span>
              <span>6p</span>
              <span>11p</span>
            </div>
          </section>

          {/* Top 5 Artists */}
          <section className="flex flex-col gap-3 rounded-2xl border border-border/60 bg-card/70 p-3.5 sm:p-4">
            <h2 className="text-sm font-bold text-foreground">Top Artists</h2>
            <div className="flex flex-col gap-2">
              {stats.topArtists.map((artist, idx) => {
                const maxCount = stats.topArtists[0]?.count || 1;
                const pct = Math.max(10, Math.round((artist.count / maxCount) * 100));
                const canOpenArtist = Boolean(onOpenArtist && artist.id);
                return (
                  <button
                    key={`${artist.id || artist.name}-${idx}`}
                    type="button"
                    disabled={!canOpenArtist}
                    onClick={() => {
                      if (!onOpenArtist || !artist.id) return;
                      triggerLightHaptic();
                      onOpenArtist({
                        id: artist.id,
                        name: artist.name,
                        artworkUrl: artist.artworkUrl,
                      });
                    }}
                    className={cn(
                      "flex items-center gap-3 rounded-xl px-2 py-2 text-left transition-[transform,background-color] min-w-0",
                      canOpenArtist
                        ? "cursor-pointer hover:bg-muted/70 active:scale-[0.99]"
                        : "cursor-default",
                    )}
                  >
                    <span className="w-5 shrink-0 text-center text-xs font-extrabold tabular-nums text-primary">
                      {idx + 1}
                    </span>
                    <TrackArtwork
                      artworkUrl={artist.artworkUrl}
                      size={40}
                      className="size-10 shrink-0 rounded-full object-cover ring-1 ring-border/60"
                      iconSize={18}
                    />
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-semibold text-foreground">
                          {artist.name}
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {artist.count} {artist.count === 1 ? "play" : "plays"}
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-primary"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          {/* Top 10 Tracks */}
          <section className="flex flex-col gap-3 rounded-2xl border border-border/60 bg-card/70 p-3.5 sm:p-4">
            <h2 className="text-sm font-bold text-foreground">Top Tracks</h2>
            <div className="flex flex-col gap-1.5">
              {stats.topTracks.map((item, idx) => (
                <button
                  key={item.track.id}
                  type="button"
                  onClick={() => {
                    triggerLightHaptic();
                    const queue = stats.topTracks.map((entry) => entry.track);
                    void playerController.playTrackById(item.track.id, queue);
                  }}
                  className="flex items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-muted/70 active:scale-[0.99] transition-[transform,background-color] min-w-0"
                >
                  <span className="w-5 shrink-0 text-center text-xs font-extrabold tabular-nums text-muted-foreground">
                    {idx + 1}
                  </span>
                  <TrackArtwork
                    artworkUrl={item.track.artworkUrl}
                    size={44}
                    className="size-11 shrink-0 rounded-lg object-cover ring-1 ring-border/60"
                    iconSize={18}
                  />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-sm font-semibold text-foreground">
                      {item.track.title}
                    </span>
                    <span className="truncate text-xs text-muted-foreground">
                      {item.track.artist}
                    </span>
                  </div>
                  <span className="shrink-0 rounded-full bg-muted px-2.5 py-0.5 text-xs font-semibold tabular-nums text-foreground/85">
                    {item.count}x
                  </span>
                </button>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
