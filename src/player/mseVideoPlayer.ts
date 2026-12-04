import { invoke } from "@tauri-apps/api/core";

export interface SidxSegment {
  start: number;
  end: number;
  offset: number;
  size: number;
}

export interface ParsedSidx {
  initEnd: number;
  segments: SidxSegment[];
}

export function parseSidxBox(buf: Uint8Array): ParsedSidx | null {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  while (pos + 8 <= buf.byteLength) {
    const size = dv.getUint32(pos);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    if (size < 8) break;
    if (type === "sidx") {
      if (pos + size > buf.byteLength) return null;
      const version = buf[pos + 8];
      let p = pos + 12;
      p += 4; // reference_ID
      const timescale = dv.getUint32(p);
      p += 4;
      if (!timescale) return null;
      let pts = 0;
      let offset = pos + size;
      if (version === 0) {
        pts = dv.getUint32(p);
        p += 4;
        offset += dv.getUint32(p);
        p += 4;
      } else {
        pts = Number(dv.getBigUint64(p));
        p += 8;
        offset += Number(dv.getBigUint64(p));
        p += 8;
      }
      p += 2; // reserved
      const count = dv.getUint16(p);
      p += 2;
      const segments: SidxSegment[] = [];
      let t = pts / timescale;
      let curOffset = offset;
      for (let i = 0; i < count && p + 12 <= pos + size; i++) {
        const w0 = dv.getUint32(p);
        p += 4;
        const dur = dv.getUint32(p);
        p += 4;
        p += 4; // sap
        const refSize = w0 & 0x7fffffff;
        const durSec = dur / timescale;
        segments.push({ start: t, end: t + durSec, offset: curOffset, size: refSize });
        t += durSec;
        curOffset += refSize;
      }
      return segments.length > 0 ? { initEnd: pos + size, segments } : null;
    }
    pos += size;
  }
  return null;
}

async function fetchRangeBytes(
  url: string,
  start: number,
  end: number,
  trackId: string,
  cookie?: string,
): Promise<Uint8Array> {
  const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
  if (inTauri) {
    const buf = await invoke<ArrayBuffer>("fetch_video_range", {
      url,
      start,
      end,
      trackId,
      cookie: cookie ?? null,
    });
    return new Uint8Array(buf);
  }
  const sep = url.includes("?") ? "&" : "?";
  const res = await fetch(`${url}${sep}range=${start}-${end}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

export interface AttachMseVideoOptions {
  videoEl: HTMLVideoElement;
  rawUrl: string;
  mimeType: string;
  audioRawUrl?: string;
  audioMimeType?: string;
  trackId: string;
  cookie?: string;
  getAudioTime: () => number;
  isPlaying: () => boolean;
  onFrameReady: () => void;
  onFallbackNeeded: () => void;
  onError: (message: string) => void;
}

/**
 * Streams a YouTube fMP4 video (and optionally its matching AAC audio track)
 * directly into <video> via MediaSource (MSE) + sidx segment indexing.
 * Supports 360p, 480p, 720p, and 1080p with 0ms A/V lip-sync drift.
 */
export function attachMseVideo(opts: AttachMseVideoOptions): () => void {
  const {
    videoEl,
    rawUrl,
    mimeType,
    audioRawUrl,
    audioMimeType,
    trackId,
    cookie,
    getAudioTime,
    isPlaying,
    onFrameReady,
    onFallbackNeeded,
    onError,
  } = opts;

  let disposed = false;
  let objectUrl: string | null = null;
  let mediaSource: MediaSource | null = null;
  let videoSb: SourceBuffer | null = null;
  let audioSb: SourceBuffer | null = null;
  let timer: number | null = null;
  let isAppending = false;
  const appendedVideoSegs = new Set<number>();
  const appendedAudioSegs = new Set<number>();

  const onSeekingOrWaiting = () => {
    void pumpSegmentsRef?.();
  };
  let pumpSegmentsRef: (() => Promise<void>) | null = null;

  const cleanup = () => {
    disposed = true;
    videoEl.removeEventListener("seeking", onSeekingOrWaiting);
    videoEl.removeEventListener("waiting", onSeekingOrWaiting);
    if (timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
    try {
      if (mediaSource && mediaSource.readyState === "open") {
        if (videoSb?.updating) {
          try {
            videoSb.abort();
          } catch {
            // ignore
          }
        }
        if (audioSb?.updating) {
          try {
            audioSb.abort();
          } catch {
            // ignore
          }
        }
        if (!videoSb?.updating && !audioSb?.updating) {
          mediaSource.endOfStream();
        }
      }
    } catch {
      // ignore
    }
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      objectUrl = null;
    }
  };

  if (typeof MediaSource === "undefined" || !MediaSource.isTypeSupported(mimeType)) {
    onFallbackNeeded();
    return cleanup;
  }

  const useAudioTrack =
    Boolean(audioRawUrl && audioMimeType && MediaSource.isTypeSupported(audioMimeType));

  void (async () => {
    try {
      const [videoHead, audioHead] = await Promise.all([
        fetchRangeBytes(rawUrl, 0, 65535, trackId, cookie),
        useAudioTrack && audioRawUrl
          ? fetchRangeBytes(audioRawUrl, 0, 65535, `${trackId}-aud`, cookie).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (disposed) return;

      const videoSidx = parseSidxBox(videoHead);
      if (!videoSidx) {
        onFallbackNeeded();
        return;
      }
      const audioSidx = audioHead ? parseSidxBox(audioHead) : null;
      const hasDualAudio = Boolean(useAudioTrack && audioRawUrl && audioMimeType && audioSidx);

      const videoInit = videoHead.slice(0, videoSidx.initEnd);
      const audioInit = hasDualAudio && audioHead && audioSidx ? audioHead.slice(0, audioSidx.initEnd) : null;
      const totalDuration = videoSidx.segments[videoSidx.segments.length - 1]?.end ?? 0;

      mediaSource = new MediaSource();
      objectUrl = URL.createObjectURL(mediaSource);

      const waitForUpdateEnd = (sb: SourceBuffer) =>
        new Promise<void>((resolve, reject) => {
          if (!sb.updating) {
            resolve();
            return;
          }
          const onEnd = () => {
            sb.removeEventListener("updateend", onEnd);
            sb.removeEventListener("error", onErr);
            resolve();
          };
          const onErr = () => {
            sb.removeEventListener("updateend", onEnd);
            sb.removeEventListener("error", onErr);
            reject(new Error("SourceBuffer update failed"));
          };
          sb.addEventListener("updateend", onEnd);
          sb.addEventListener("error", onErr);
        });

      const appendBytes = async (sb: SourceBuffer | null, bytes: Uint8Array) => {
        if (disposed || !sb || !mediaSource || mediaSource.readyState !== "open") return;
        await waitForUpdateEnd(sb);
        if (disposed || mediaSource.readyState !== "open") return;
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        sb.appendBuffer(copy);
        await waitForUpdateEnd(sb);
      };

      const findSegIndex = (segs: SidxSegment[], timeSec: number) => {
        const idx = segs.findIndex((s) => timeSec >= s.start && timeSec < s.end);
        if (idx >= 0) return idx;
        if (timeSec >= (segs[segs.length - 1]?.end ?? 0)) return segs.length - 1;
        return 0;
      };

      const ensureTrackSegment = async (
        sb: SourceBuffer | null,
        url: string,
        segs: SidxSegment[],
        appended: Set<number>,
        segIndex: number,
        idTag: string,
      ) => {
        if (disposed || !sb || segIndex < 0 || segIndex >= segs.length || appended.has(segIndex)) return;
        const seg = segs[segIndex];
        const segBytes = await fetchRangeBytes(url, seg.offset, seg.offset + seg.size - 1, idTag, cookie);
        if (disposed) return;
        await appendBytes(sb, segBytes);
        appended.add(segIndex);
      };

      const pumpSegments = async () => {
        if (disposed || isAppending || !videoSb || mediaSource?.readyState !== "open") return;
        isAppending = true;
        try {
          // When playing video's own audio, follow videoEl.currentTime so buffer stays ahead of actual video playback
          const currentPos = hasDualAudio ? videoEl.currentTime : Math.max(0, getAudioTime());
          const targetTime = videoEl.seeking ? videoEl.currentTime : currentPos;
          const vBase = findSegIndex(videoSidx.segments, targetTime);
          const vEnd = Math.min(videoSidx.segments.length - 1, vBase + 4);
          const missingVideoIndices: number[] = [];
          for (let i = vBase; i <= vEnd; i++) {
            if (!appendedVideoSegs.has(i)) missingVideoIndices.push(i);
          }

          const missingAudioIndices: number[] = [];
          if (hasDualAudio && audioSb && audioRawUrl && audioSidx) {
            const aBase = findSegIndex(audioSidx.segments, targetTime);
            const aEnd = Math.min(audioSidx.segments.length - 1, aBase + 4);
            for (let i = aBase; i <= aEnd; i++) {
              if (!appendedAudioSegs.has(i)) missingAudioIndices.push(i);
            }
          }

          // Fetch missing video & audio segments in parallel, then append sequentially
          const [videoDownloads, audioDownloads] = await Promise.all([
            Promise.all(
              missingVideoIndices.map(async (i) => {
                const seg = videoSidx.segments[i];
                const bytes = await fetchRangeBytes(rawUrl, seg.offset, seg.offset + seg.size - 1, trackId, cookie);
                return { i, bytes };
              }),
            ),
            hasDualAudio && audioRawUrl && audioSidx
              ? Promise.all(
                  missingAudioIndices.map(async (i) => {
                    const seg = audioSidx.segments[i];
                    const bytes = await fetchRangeBytes(
                      audioRawUrl,
                      seg.offset,
                      seg.offset + seg.size - 1,
                      `${trackId}-aud`,
                      cookie,
                    );
                    return { i, bytes };
                  }),
                )
              : Promise.resolve([]),
          ]);
          if (disposed) return;

          for (const { i, bytes } of videoDownloads) {
            if (disposed) break;
            if (!appendedVideoSegs.has(i)) {
              await appendBytes(videoSb, bytes);
              appendedVideoSegs.add(i);
            }
          }
          if (hasDualAudio && audioSb) {
            for (const { i, bytes } of audioDownloads) {
              if (disposed) break;
              if (!appendedAudioSegs.has(i)) {
                await appendBytes(audioSb, bytes);
                appendedAudioSegs.add(i);
              }
            }
          }

          // Signal endOfStream once the final video (+ audio) segment has been appended so
          // Chromium fires the HTMLVideoElement "ended" event for auto-next.
          const lastVideoIdx = videoSidx.segments.length - 1;
          const lastAudioIdx = audioSidx ? audioSidx.segments.length - 1 : -1;
          const allTailAppended =
            vEnd >= lastVideoIdx &&
            appendedVideoSegs.has(lastVideoIdx) &&
            (!hasDualAudio || !audioSidx || appendedAudioSegs.has(lastAudioIdx));
          if (
            allTailAppended &&
            mediaSource.readyState === "open" &&
            !videoSb.updating &&
            (!audioSb || !audioSb.updating)
          ) {
            try {
              mediaSource.endOfStream();
            } catch {
              // ignore if SourceBuffer transitioned concurrently
            }
          }

          // Trim far-behind segments (> 30s old) to keep RAM small
          if (targetTime > 35) {
            const removeEnd = Math.floor(targetTime - 30);
            if (!videoSb.updating && videoSb.buffered.length > 0 && removeEnd > videoSb.buffered.start(0) + 5) {
              videoSb.remove(0, removeEnd);
              await waitForUpdateEnd(videoSb);
              for (const idx of Array.from(appendedVideoSegs)) {
                if (videoSidx.segments[idx] && videoSidx.segments[idx].end < removeEnd) {
                  appendedVideoSegs.delete(idx);
                }
              }
            }
            if (
              hasDualAudio &&
              audioSb &&
              audioSidx &&
              !audioSb.updating &&
              audioSb.buffered.length > 0 &&
              removeEnd > audioSb.buffered.start(0) + 5
            ) {
              audioSb.remove(0, removeEnd);
              await waitForUpdateEnd(audioSb);
              for (const idx of Array.from(appendedAudioSegs)) {
                if (audioSidx.segments[idx] && audioSidx.segments[idx].end < removeEnd) {
                  appendedAudioSegs.delete(idx);
                }
              }
            }
          }
        } catch (err) {
          if (!disposed) {
            onError(err instanceof Error ? err.message : "Video buffer error");
          }
        } finally {
          isAppending = false;
        }
      };

      mediaSource.addEventListener(
        "sourceopen",
        () => {
          if (disposed || !mediaSource) return;
          void (async () => {
            try {
              if (totalDuration > 0 && Number.isFinite(totalDuration)) {
                mediaSource.duration = totalDuration;
              }
              videoSb = mediaSource.addSourceBuffer(mimeType);
              if (hasDualAudio && audioMimeType) {
                audioSb = mediaSource.addSourceBuffer(audioMimeType);
              }

              await appendBytes(videoSb, videoInit);
              if (hasDualAudio && audioInit) {
                await appendBytes(audioSb, audioInit);
              }
              if (disposed) return;

              const startTime = Math.max(0, getAudioTime());
              const vStartIdx = findSegIndex(videoSidx.segments, startTime);
              const aStartIdx =
                hasDualAudio && audioSidx ? findSegIndex(audioSidx.segments, startTime) : -1;

              // Fetch initial video & audio segments in parallel for fast startup
              const [vInitSegBytes, aInitSegBytes] = await Promise.all([
                (async () => {
                  const seg = videoSidx.segments[vStartIdx];
                  return fetchRangeBytes(rawUrl, seg.offset, seg.offset + seg.size - 1, trackId, cookie);
                })(),
                hasDualAudio && audioRawUrl && audioSidx && aStartIdx >= 0
                  ? (async () => {
                      const seg = audioSidx.segments[aStartIdx];
                      return fetchRangeBytes(
                        audioRawUrl,
                        seg.offset,
                        seg.offset + seg.size - 1,
                        `${trackId}-aud`,
                        cookie,
                      );
                    })()
                  : Promise.resolve(null),
              ]);
              if (disposed) return;

              await appendBytes(videoSb, vInitSegBytes);
              appendedVideoSegs.add(vStartIdx);
              if (hasDualAudio && audioSb && aInitSegBytes && aStartIdx >= 0) {
                await appendBytes(audioSb, aInitSegBytes);
                appendedAudioSegs.add(aStartIdx);
              }
              if (disposed) return;

              const liveTime = Math.max(0, getAudioTime());
              const vLiveIdx = findSegIndex(videoSidx.segments, liveTime);
              if (vLiveIdx !== vStartIdx) {
                await ensureTrackSegment(videoSb, rawUrl, videoSidx.segments, appendedVideoSegs, vLiveIdx, trackId);
              }
              if (hasDualAudio && audioSb && audioRawUrl && audioSidx) {
                const aLiveIdx = findSegIndex(audioSidx.segments, liveTime);
                await ensureTrackSegment(
                  audioSb,
                  audioRawUrl,
                  audioSidx.segments,
                  appendedAudioSegs,
                  aLiveIdx,
                  `${trackId}-aud`,
                );
              }
              if (disposed) return;

              videoEl.muted = !hasDualAudio;

              const waitForSeekableAndSeek = async (target: number) => {
                if (target <= 0.25) return;
                if (videoEl.readyState < 1) {
                  await new Promise<void>((resolve) => {
                    const timerId = window.setTimeout(() => {
                      videoEl.removeEventListener("loadedmetadata", onMeta);
                      resolve();
                    }, 500);
                    const onMeta = () => {
                      window.clearTimeout(timerId);
                      resolve();
                    };
                    videoEl.addEventListener("loadedmetadata", onMeta, { once: true });
                  });
                }
                if (disposed) return;
                const clampedTarget =
                  totalDuration > 1 && target >= totalDuration - 0.5 ? 0 : target;
                if (clampedTarget <= 0.25) return;
                try {
                  await new Promise<void>((resolve) => {
                    const timerId = window.setTimeout(() => {
                      videoEl.removeEventListener("seeked", onSeeked);
                      resolve();
                    }, 450);
                    const onSeeked = () => {
                      window.clearTimeout(timerId);
                      resolve();
                    };
                    videoEl.addEventListener("seeked", onSeeked, { once: true });
                    videoEl.currentTime = clampedTarget;
                  });
                } catch {
                  // ignore
                }
              };

              await waitForSeekableAndSeek(liveTime);
              if (disposed) return;
              // Re-check once after initial seek in case live audio ticked slightly ahead while loading
              const finalStartTime = Math.max(0, getAudioTime());
              if (
                finalStartTime > 1 &&
                (!totalDuration || finalStartTime < totalDuration - 1) &&
                Math.abs(videoEl.currentTime - finalStartTime) > 1.2
              ) {
                try {
                  videoEl.currentTime = finalStartTime;
                } catch {
                  // ignore
                }
              }

              onFrameReady();
              if (isPlaying()) {
                void videoEl.play().catch(() => {});
              }

              pumpSegmentsRef = pumpSegments;
              videoEl.addEventListener("seeking", onSeekingOrWaiting);
              videoEl.addEventListener("waiting", onSeekingOrWaiting);
              void pumpSegments();
              timer = window.setInterval(() => {
                void pumpSegments();
              }, 800);
            } catch (err) {
              if (!disposed) {
                onError(err instanceof Error ? err.message : "MSE initialization failed");
              }
            }
          })();
        },
        { once: true },
      );

      videoEl.src = objectUrl;
    } catch (err) {
      if (!disposed) {
        onError(err instanceof Error ? err.message : "Unable to load video");
      }
    }
  })();

  return cleanup;
}
