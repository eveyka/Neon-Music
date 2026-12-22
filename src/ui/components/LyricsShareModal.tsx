import { useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion } from "motion/react";
import { cn } from "@/lib/utils";
import { CheckIcon, CloseIcon, CopyIcon, ShareIcon } from "@/ui/icons";
import type { Track } from "../../datasource/types";
import { extractDominantColor } from "../styles/artworkColor";
import { triggerLightHaptic } from "../utils/haptics";

type CardAspect = "post" | "story";
type CardTheme = "adaptive" | "midnight" | "crimson" | "obsidian";

interface LyricsShareModalProps {
  isOpen: boolean;
  track: Track;
  lines: string[];
  onClose: () => void;
}

const ASPECT_OPTIONS: ReadonlyArray<{ id: CardAspect; label: string; width: number; height: number }> = [
  { id: "post", label: "4:5 Post", width: 1080, height: 1350 },
  { id: "story", label: "9:16 Story", width: 1080, height: 1920 },
];

const THEME_OPTIONS: ReadonlyArray<{ id: CardTheme; label: string; swatch: string }> = [
  { id: "adaptive", label: "Adaptive", swatch: "linear-gradient(135deg, var(--ambient-artwork-color, #ff0033), #16161b)" },
  { id: "midnight", label: "Midnight", swatch: "linear-gradient(135deg, #1d2b64, #090b14)" },
  { id: "crimson", label: "Crimson", swatch: "linear-gradient(135deg, #b80f38, #140509)" },
  { id: "obsidian", label: "Obsidian", swatch: "linear-gradient(135deg, #27272c, #070709)" },
];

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

function wrapTextLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = text.trim().split(/\s+/);
  if (words.length === 0) return [];
  const wrapped: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
    } else {
      if (line) wrapped.push(line);
      line = word;
    }
  }
  if (line) wrapped.push(line);
  return wrapped;
}

function truncateLine(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > maxWidth) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

async function loadArtworkImageSafe(url?: string): Promise<HTMLImageElement | null> {
  if (!url) return null;
  try {
    const resp = await fetch(url, { mode: "cors" });
    if (resp.ok) {
      const blob = await resp.blob();
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error("read failed"));
        reader.readAsDataURL(blob);
      });
      return await new Promise<HTMLImageElement | null>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = dataUrl;
      });
    }
  } catch {
    // Fallback below
  }

  return new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function drawFallbackArtwork(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  size: number,
  accent: string,
) {
  ctx.save();
  drawRoundedRect(ctx, x, y, size, size, 24);
  const grad = ctx.createLinearGradient(x, y, x + size, y + size);
  grad.addColorStop(0, accent);
  grad.addColorStop(1, "#18181e");
  ctx.fillStyle = grad;
  ctx.fill();
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  ctx.font = `700 ${Math.round(size * 0.45)}px Inter, system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("♪", x + size / 2, y + size / 2 + 2);
  ctx.restore();
}

function drawCardToCanvas(
  canvas: HTMLCanvasElement,
  params: {
    width: number;
    height: number;
    theme: CardTheme;
    adaptiveRgb: { r: number; g: number; b: number };
    track: Track;
    lines: string[];
    artworkImg: HTMLImageElement | null;
  },
): boolean {
  const { width, height, theme, adaptiveRgb, track, lines, artworkImg } = params;
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return false;

  const adaptiveColor = `rgb(${adaptiveRgb.r}, ${adaptiveRgb.g}, ${adaptiveRgb.b})`;
  const adaptiveSoft = `rgba(${adaptiveRgb.r}, ${adaptiveRgb.g}, ${adaptiveRgb.b}, 0.42)`;

  const bg = ctx.createLinearGradient(0, 0, width, height);
  let accent = "#ff2a55";
  if (theme === "adaptive") {
    accent = adaptiveColor;
    bg.addColorStop(0, `rgb(${Math.round(adaptiveRgb.r * 0.45)}, ${Math.round(adaptiveRgb.g * 0.45)}, ${Math.round(adaptiveRgb.b * 0.45)})`);
    bg.addColorStop(0.55, "#111117");
    bg.addColorStop(1, "#070709");
  } else if (theme === "midnight") {
    accent = "#5b8cff";
    bg.addColorStop(0, "#1c2856");
    bg.addColorStop(0.55, "#0d1226");
    bg.addColorStop(1, "#06080f");
  } else if (theme === "crimson") {
    accent = "#ff2a55";
    bg.addColorStop(0, "#6e0d25");
    bg.addColorStop(0.55, "#1e070e");
    bg.addColorStop(1, "#090406");
  } else {
    accent = "#e4e4e7";
    bg.addColorStop(0, "#1d1d22");
    bg.addColorStop(0.55, "#0d0d10");
    bg.addColorStop(1, "#040406");
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Subtle ambient radial glow
  const radial = ctx.createRadialGradient(width * 0.25, height * 0.2, 20, width * 0.25, height * 0.2, width * 0.78);
  radial.addColorStop(0, theme === "adaptive" ? adaptiveSoft : theme === "obsidian" ? "rgba(255,255,255,0.08)" : `${accent}44`);
  radial.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = radial;
  ctx.fillRect(0, 0, width, height);

  // Inner card surface
  const padX = 76;
  const cardTop = height > 1500 ? 220 : 110;
  const cardHeight = height - cardTop * 2;
  drawRoundedRect(ctx, padX, cardTop, width - padX * 2, cardHeight, 44);
  ctx.fillStyle = "rgba(18, 18, 24, 0.56)";
  ctx.fill();
  ctx.strokeStyle = "rgba(255,255,255,0.14)";
  ctx.lineWidth = 2;
  ctx.stroke();

  const innerX = padX + 68;
  const innerW = width - (padX + 68) * 2;

  // Artwork + track metadata header
  const artSize = 132;
  const artY = cardTop + 72;
  let drewArtwork = false;
  if (artworkImg) {
    try {
      ctx.save();
      drawRoundedRect(ctx, innerX, artY, artSize, artSize, 24);
      ctx.clip();
      ctx.drawImage(artworkImg, innerX, artY, artSize, artSize);
      ctx.restore();
      drewArtwork = true;
    } catch {
      drewArtwork = false;
    }
  }
  if (!drewArtwork) {
    drawFallbackArtwork(ctx, innerX, artY, artSize, accent);
  }

  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = "#ffffff";
  ctx.font = "800 44px Inter, system-ui, sans-serif";
  ctx.fillText(truncateLine(ctx, track.title || "Unknown Track", innerW - artSize - 36), innerX + artSize + 36, artY + 60);

  ctx.fillStyle = "rgba(255,255,255,0.72)";
  ctx.font = "500 32px Inter, system-ui, sans-serif";
  ctx.fillText(truncateLine(ctx, track.artist || "Unknown Artist", innerW - artSize - 36), innerX + artSize + 36, artY + 108);

  // Wrapped Lyric Quote Lines
  const quoteFontSize = lines.length >= 4 ? 50 : lines.length === 3 ? 56 : 62;
  const lineHeight = Math.round(quoteFontSize * 1.38);
  ctx.font = `800 ${quoteFontSize}px Inter, system-ui, sans-serif`;

  const allWrapped: string[] = [];
  for (const raw of lines) {
    const wrapped = wrapTextLines(ctx, raw, innerW);
    allWrapped.push(...wrapped);
  }

  const maxAreaTop = artY + artSize + 84;
  const maxAreaBottom = cardTop + cardHeight - 130;
  const totalTextHeight = allWrapped.length * lineHeight;
  let y = Math.max(maxAreaTop, (maxAreaTop + maxAreaBottom - totalTextHeight) / 2) + quoteFontSize;

  ctx.fillStyle = "#ffffff";
  for (const row of allWrapped) {
    if (y > maxAreaBottom) break;
    ctx.fillText(row, innerX, y);
    y += lineHeight;
  }

  // Minimal Footer Badge
  ctx.fillStyle = "rgba(255,255,255,0.52)";
  ctx.font = "700 24px Inter, system-ui, sans-serif";
  ctx.fillText("NEON MUSIC", innerX, cardTop + cardHeight - 58);

  ctx.fillStyle = accent;
  ctx.beginPath();
  ctx.arc(width - padX - 80, cardTop + cardHeight - 66, 9, 0, Math.PI * 2);
  ctx.fill();

  return true;
}

export function LyricsShareModal({ isOpen, track, lines, onClose }: LyricsShareModalProps) {
  const [aspect, setAspect] = useState<CardAspect>("post");
  const [theme, setTheme] = useState<CardTheme>("adaptive");
  const [adaptiveRgb, setAdaptiveRgb] = useState<{ r: number; g: number; b: number }>({
    r: 255,
    g: 0,
    b: 51,
  });
  const [artworkImg, setArtworkImg] = useState<HTMLImageElement | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const aspectSpec = useMemo(
    () => ASPECT_OPTIONS.find((item) => item.id === aspect) ?? ASPECT_OPTIONS[0],
    [aspect],
  );

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    void extractDominantColor(track.artworkUrl ?? "").then((rgb) => {
      if (active) setAdaptiveRgb(rgb);
    });
    void loadArtworkImageSafe(track.artworkUrl).then((img) => {
      if (active) setArtworkImg(img);
    });
    return () => {
      active = false;
    };
  }, [isOpen, track.artworkUrl]);

  useEffect(() => {
    if (!isOpen || !previewCanvasRef.current) return;
    drawCardToCanvas(previewCanvasRef.current, {
      width: aspectSpec.width,
      height: aspectSpec.height,
      theme,
      adaptiveRgb,
      track,
      lines,
      artworkImg,
    });
  }, [isOpen, aspectSpec, theme, adaptiveRgb, track, lines, artworkImg]);

  const showFeedback = (msg: string) => {
    setFeedback(msg);
    window.setTimeout(() => setFeedback(null), 2200);
  };

  const handleCopyQuote = async () => {
    triggerLightHaptic();
    const quoteText = `"${lines.join("\n")}" — ${track.title} by ${track.artist}`;
    try {
      await navigator.clipboard.writeText(quoteText);
      showFeedback("Quote copied to clipboard");
    } catch {
      showFeedback("Copy failed on this device");
    }
  };

  const handleShareImage = async () => {
    if (exporting) return;
    triggerLightHaptic();
    setExporting(true);
    try {
      const exportCanvas = document.createElement("canvas");
      drawCardToCanvas(exportCanvas, {
        width: aspectSpec.width,
        height: aspectSpec.height,
        theme,
        adaptiveRgb,
        track,
        lines,
        artworkImg,
      });

      let blob: Blob | null = null;
      try {
        blob = await new Promise<Blob | null>((resolve) =>
          exportCanvas.toBlob((result) => resolve(result), "image/png"),
        );
      } catch {
        // Re-render without artwork image if canvas became tainted by CORS
        drawCardToCanvas(exportCanvas, {
          width: aspectSpec.width,
          height: aspectSpec.height,
          theme,
          adaptiveRgb,
          track,
          lines,
          artworkImg: null,
        });
        blob = await new Promise<Blob | null>((resolve) =>
          exportCanvas.toBlob((result) => resolve(result), "image/png"),
        );
      }

      if (!blob) {
        showFeedback("Unable to export image");
        return;
      }

      const slug = (track.title || "track").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 32);
      const filename = `neon-lyrics-${slug || "quote"}.png`;
      const file = new File([blob], filename, { type: "image/png" });

      if (
        typeof navigator !== "undefined" &&
        typeof navigator.canShare === "function" &&
        navigator.canShare({ files: [file] })
      ) {
        await navigator.share({
          files: [file],
          title: track.title,
          text: `${track.title} — ${track.artist}`,
        });
      } else {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = filename;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        showFeedback("Saved PNG image");
      }
    } catch {
      // User cancelled share dialog
    } finally {
      setExporting(false);
    }
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <div
          className="fixed inset-0 z-[120] flex items-center justify-center p-4"
          onTouchStart={(e) => e.stopPropagation()}
          onTouchMove={(e) => e.stopPropagation()}
          onTouchEnd={(e) => e.stopPropagation()}
          onTouchCancel={(e) => e.stopPropagation()}
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/80 backdrop-blur-sm"
          />

          <motion.div
            initial={{ opacity: 0, scale: 0.94, y: 12 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.94, y: 12 }}
            transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
            className="relative z-10 flex w-full max-w-md max-h-[92vh] flex-col gap-4 overflow-y-auto rounded-3xl border border-white/15 bg-[#16161b] p-5 text-white shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold">Share Lyrics Card</h2>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close lyrics share dialog"
                className="flex size-8 items-center justify-center rounded-full bg-white/10 text-white/80 hover:bg-white/20 active:scale-95"
              >
                <CloseIcon size={18} />
              </button>
            </div>

            {/* Live Canvas Preview */}
            <div className="flex justify-center rounded-2xl bg-black/45 p-3 border border-white/10">
              <canvas
                ref={previewCanvasRef}
                className={cn(
                  "rounded-xl shadow-xl object-contain",
                  aspect === "post" ? "max-h-[42vh] aspect-[4/5]" : "max-h-[44vh] aspect-[9/16]",
                )}
              />
            </div>

            {/* Aspect Ratio Selector */}
            <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-white/[0.06] p-1 border border-white/10">
              {ASPECT_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    triggerLightHaptic();
                    setAspect(opt.id);
                  }}
                  className={cn(
                    "rounded-lg py-1.5 text-xs font-semibold transition-[transform,background-color,color] active:scale-[0.98]",
                    aspect === opt.id ? "bg-white/20 text-white" : "text-white/60 hover:text-white",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* Theme Selector */}
            <div className="flex flex-wrap items-center gap-2">
              {THEME_OPTIONS.map((opt) => {
                const selected = theme === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      triggerLightHaptic();
                      setTheme(opt.id);
                    }}
                    className={cn(
                      "flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-semibold transition-[transform,border-color,background-color] active:scale-95",
                      selected
                        ? "border-primary bg-primary/15 text-white"
                        : "border-white/10 bg-white/[0.05] text-white/75 hover:bg-white/10",
                    )}
                  >
                    <span
                      aria-hidden="true"
                      className="size-3.5 rounded-full border border-white/25"
                      style={{ background: opt.swatch }}
                    />
                    <span>{opt.label}</span>
                  </button>
                );
              })}
            </div>

            {feedback && (
              <div className="flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-400">
                <CheckIcon size={14} />
                <span>{feedback}</span>
              </div>
            )}

            {/* Export Actions */}
            <div className="flex items-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => void handleCopyQuote()}
                className="flex flex-1 items-center justify-center gap-2 rounded-full border border-white/15 bg-white/10 py-2.5 text-xs font-semibold text-white hover:bg-white/15 active:scale-95 transition-[transform,background-color]"
              >
                <CopyIcon size={16} />
                <span>Copy Quote</span>
              </button>
              <button
                type="button"
                disabled={exporting}
                onClick={() => void handleShareImage()}
                className="flex flex-1 items-center justify-center gap-2 rounded-full bg-primary py-2.5 text-xs font-semibold text-primary-foreground shadow-lg active:scale-95 transition-[transform,opacity] disabled:opacity-50"
              >
                <ShareIcon size={16} />
                <span>{exporting ? "Exporting…" : "Share Image"}</span>
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
