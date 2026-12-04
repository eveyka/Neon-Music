import { useSyncExternalStore } from "react";
import { attachMseVideo } from "./mseVideoPlayer";
import { getPlayerState, playerController, subscribeToPlayer } from "./playerStore";

type Track = NonNullable<ReturnType<typeof getPlayerState>["currentTrack"]>;

export interface ActiveVideoStream {
  trackId: string;
  url: string;
  mimeType: string;
  rawUrl?: string;
  audioRawUrl?: string;
  audioMimeType?: string;
  audioContentLength?: number;
  cookie?: string;
  quality?: number;
  availableQualities?: number[];
  durationSec?: number;
}

export interface VideoSessionSnapshot {
  isVideoMode: boolean;
  preferredQuality: number | undefined;
  videoStream: ActiveVideoStream | null;
  videoLoading: boolean;
  videoFrameReady: boolean;
  videoError: string | null;
}

class VideoSessionManager {
  private snapshot: VideoSessionSnapshot = {
    isVideoMode: false,
    preferredQuality: undefined,
    videoStream: null,
    videoLoading: false,
    videoFrameReady: false,
    videoError: null,
  };

  private listeners = new Set<() => void>();
  private videoEl: HTMLVideoElement | null = null;
  private detachMse: (() => void) | null = null;
  private syncTimer: number | null = null;
  private resolveGeneration = 0;
  private initialized = false;
  private lastTrackId: string | undefined = undefined;
  private isTearingDown = false;
  private modalHost: { el: HTMLElement; className: string } | null = null;
  private miniHost: { el: HTMLElement; className: string } | null = null;
  private externalClockActiveForTrack: string | null = null;
  private isBackgroundAudioHandoff = false;
  private handoffTimeSec = 0;
  private pendingQualitySeekSec: number | null = null;
  private endedDispatchedForTrack: string | null = null;
  private resolvedVideoDurationSec = 0;
  private activeDualAudioStream: ActiveVideoStream | null = null;

  private emit() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private update(patch: Partial<VideoSessionSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.emit();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.ensureInitialized();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): VideoSessionSnapshot => this.snapshot;

  private activateExternalVideoClock(stream: ActiveVideoStream) {
    if (this.isTearingDown || !this.snapshot.isVideoMode || this.isBackgroundAudioHandoff) return;
    if (this.externalClockActiveForTrack === stream.trackId) return;
    this.resolvedVideoDurationSec = stream.durationSec ?? this.resolvedVideoDurationSec;
    this.setNativeVideoAudioHandoff(true);
    this.externalClockActiveForTrack = stream.trackId;
    playerController.setExternalPlaybackClock({
      trackId: stream.trackId,
      getCurrentTime: () => {
        if (this.pendingQualitySeekSec !== null) {
          return this.pendingQualitySeekSec;
        }
        if (
          !this.isBackgroundAudioHandoff &&
          this.videoEl &&
          this.videoEl.readyState >= 1 &&
          Number.isFinite(this.videoEl.currentTime) &&
          (this.videoEl.currentTime > 0.5 || this.handoffTimeSec <= 0.5)
        ) {
          this.handoffTimeSec = this.videoEl.currentTime;
          return this.videoEl.currentTime;
        }
        return this.handoffTimeSec;
      },
      getDuration: () =>
        this.videoEl && Number.isFinite(this.videoEl.duration) && this.videoEl.duration > 0
          ? this.videoEl.duration
          : this.resolvedVideoDurationSec || getPlayerState().currentTrack?.durationSec || 0,
      seekTo: (timeSec: number) => {
        this.handoffTimeSec = timeSec;
        if (this.videoEl) {
          try {
            this.videoEl.currentTime = timeSec;
          } catch {
            // ignore seek before metadata
          }
        }
      },
    });
  }

  private prepareBackgroundHandoff = () => {
    const stream = this.activeDualAudioStream;
    const trackId = getPlayerState().currentTrack?.id;
    if (!this.snapshot.isVideoMode || !stream || !trackId || stream.trackId !== trackId) return;

    const audioUrl = stream.audioRawUrl ?? stream.rawUrl;
    if (
      !this.isBackgroundAudioHandoff &&
      audioUrl &&
      this.externalClockActiveForTrack === trackId
    ) {
      const videoTime =
        this.videoEl && this.videoEl.readyState >= 1 && Number.isFinite(this.videoEl.currentTime)
          ? this.videoEl.currentTime
          : 0;
      const currentPos =
        videoTime > 0.5 || this.handoffTimeSec <= 0.5
          ? Math.max(videoTime, this.handoffTimeSec > 0.5 && videoTime < 0.5 ? this.handoffTimeSec : videoTime)
          : this.handoffTimeSec;
      this.handoffTimeSec = Math.max(0, currentPos);
      const vidDuration =
        (this.videoEl && Number.isFinite(this.videoEl.duration) && this.videoEl.duration > 0
          ? this.videoEl.duration
          : this.resolvedVideoDurationSec) || getPlayerState().currentTrack?.durationSec || 0;
      this.isBackgroundAudioHandoff = true;
      this.externalClockActiveForTrack = null;
      if (this.videoEl && !this.videoEl.paused) {
        this.videoEl.pause();
      }
      this.setNativeVideoAudioHandoff(false);
      void playerController.handoffVideoAudioToBackground(
        trackId,
        stream.audioRawUrl
          ? {
              url: stream.audioRawUrl,
              mimeType: stream.audioMimeType ?? "audio/mp4",
              cookie: stream.cookie,
              contentLength: stream.audioContentLength,
            }
          : null,
        vidDuration,
        currentPos,
      );
    }
  };

  private handleVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.hidden) {
      this.prepareBackgroundHandoff();
      return;
    }

    const stream = this.activeDualAudioStream;
    const trackId = getPlayerState().currentTrack?.id;
    if (!this.snapshot.isVideoMode || !stream || !trackId || stream.trackId !== trackId) return;

    // Returned to foreground: restore video seamlessly at Rust's live playback second
    if (this.isBackgroundAudioHandoff) {
      this.isBackgroundAudioHandoff = false;
      const resumeSec = Math.max(0, playerController.getCurrentTime());
      this.handoffTimeSec = resumeSec;
      this.activateExternalVideoClock(stream);
      const el = this.videoEl;
      if (el) {
        try {
          if (Math.abs(el.currentTime - resumeSec) > 0.8) {
            el.currentTime = resumeSec;
          }
        } catch {
          // ignore
        }
        if (getPlayerState().status === "playing") {
          void el.play().catch(() => {});
        }
      }
    }
  };

  private ensureInitialized() {
    if (this.initialized || typeof window === "undefined") return;
    this.initialized = true;
    this.lastTrackId = getPlayerState().currentTrack?.id;

    (window as unknown as { __neno_prepare_background_video?: () => void }).__neno_prepare_background_video =
      this.prepareBackgroundHandoff;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.handleVisibilityChange);
    }

    subscribeToPlayer(() => {
      const state = getPlayerState();
      const nextTrack = state.currentTrack;
      if (nextTrack?.id !== this.lastTrackId) {
        this.lastTrackId = nextTrack?.id;
        this.onTrackChanged(nextTrack);
      } else {
        this.syncPlaybackState();
      }
    });
  }

  getVideoElement(): HTMLVideoElement | null {
    if (typeof document === "undefined") return null;
    if (!this.videoEl) {
      const el = document.createElement("video");
      el.playsInline = true;
      el.autoplay = false;
      el.preload = "auto";
      el.muted = true;
      el.className = "size-full object-contain bg-black pointer-events-none";
      const syncMetaDuration = () => {
        if (Number.isFinite(el.duration) && el.duration > 0) {
          this.resolvedVideoDurationSec = el.duration;
          playerController.notifyExternalClockChanged();
        }
      };
      el.addEventListener("loadedmetadata", syncMetaDuration);
      el.addEventListener("durationchange", syncMetaDuration);
      el.addEventListener("timeupdate", () => {
        if (
          !this.isTearingDown &&
          !this.isBackgroundAudioHandoff &&
          this.pendingQualitySeekSec === null &&
          this.snapshot.isVideoMode &&
          el.readyState >= 1 &&
          Number.isFinite(el.currentTime) &&
          el.currentTime > 0
        ) {
          this.handoffTimeSec = el.currentTime;
        }
      });
      el.addEventListener("loadeddata", () => this.update({ videoFrameReady: true }));
      el.addEventListener("canplay", () => {
        this.update({ videoFrameReady: true });
        if (
          !this.isBackgroundAudioHandoff &&
          getPlayerState().status === "playing" &&
          el.paused &&
          (!this.activeDualAudioStream || this.externalClockActiveForTrack === this.activeDualAudioStream.trackId)
        ) {
          void el.play().catch(() => {});
        }
      });
      el.addEventListener("playing", () => this.update({ videoFrameReady: true }));
      el.addEventListener("pause", () => {
        // Reparenting <video> between Full Player and Mini Player briefly detaches it from DOM,
        // causing Chromium to fire pause. Resume immediately so transitions have zero audible hitch.
        if (
          this.isTearingDown ||
          this.isBackgroundAudioHandoff ||
          (typeof document !== "undefined" && document.hidden)
        ) {
          return;
        }
        if (getPlayerState().status === "playing" && this.snapshot.isVideoMode && !el.ended) {
          void el.play().catch(() => {});
        }
      });
      el.addEventListener("ended", () => {
        const activeId = getPlayerState().currentTrack?.id;
        if (
          this.isTearingDown ||
          !this.snapshot.isVideoMode ||
          !activeId ||
          this.snapshot.videoStream?.trackId !== activeId ||
          this.endedDispatchedForTrack === activeId
        ) {
          return;
        }
        this.endedDispatchedForTrack = activeId;
        playerController.handleVideoEnded(activeId);
      });
      el.addEventListener("error", () => {
        if (this.isTearingDown) return;
        const code = el.error?.code;
        this.update({
          videoError: code
            ? `Video playback failed (code ${code})`
            : "Video playback failed on this device",
        });
      });
      this.videoEl = el;
    }
    return this.videoEl;
  }

  setModalHost(host: HTMLElement | null, className = "size-full object-contain bg-black pointer-events-none") {
    this.modalHost = host ? { el: host, className } : null;
    this.reconcileHost();
  }

  updateModalHostClassName(className: string) {
    if (!this.modalHost) return;
    this.modalHost.className = className;
    if (this.videoEl && this.videoEl.parentElement === this.modalHost.el && this.videoEl.className !== className) {
      this.videoEl.className = className;
    }
  }

  setMiniHost(host: HTMLElement | null, className = "size-full object-cover bg-black pointer-events-none") {
    this.miniHost = host ? { el: host, className } : null;
    this.reconcileHost();
  }

  private reconcileHost() {
    const target = this.modalHost ?? this.miniHost;
    if (!target) return;
    const el = this.getVideoElement();
    if (!el) return;

    if (el.className !== target.className) {
      el.className = target.className;
    }
    if (el.parentElement !== target.el) {
      if (
        !this.isBackgroundAudioHandoff &&
        el.readyState >= 1 &&
        Number.isFinite(el.currentTime) &&
        el.currentTime > 0
      ) {
        this.handoffTimeSec = el.currentTime;
      }
      const shouldPlay =
        !this.isBackgroundAudioHandoff && getPlayerState().status === "playing" && el.readyState >= 2;
      target.el.appendChild(el);
      if (shouldPlay) {
        if (el.paused) void el.play().catch(() => {});
        // Chromium may pause asynchronously on the frame after reparenting: check on next frame too.
        queueMicrotask(() => {
          if (!this.isTearingDown && !this.isBackgroundAudioHandoff && getPlayerState().status === "playing" && el.paused) {
            void el.play().catch(() => {});
          }
        });
        if (typeof requestAnimationFrame !== "undefined") {
          requestAnimationFrame(() => {
            if (!this.isTearingDown && !this.isBackgroundAudioHandoff && getPlayerState().status === "playing" && el.paused) {
              void el.play().catch(() => {});
            }
          });
        }
      }
    }
  }

  setVideoMode(enabled: boolean) {
    this.ensureInitialized();
    if (this.snapshot.isVideoMode === enabled) return;

    if (!enabled) {
      const activeTrackId = getPlayerState().currentTrack?.id;
      const sameTrackId =
        this.externalClockActiveForTrack && this.externalClockActiveForTrack === activeTrackId
          ? activeTrackId
          : undefined;
      const currentPos =
        this.videoEl && this.videoEl.readyState >= 1 && Number.isFinite(this.videoEl.currentTime)
          ? this.videoEl.currentTime
          : this.handoffTimeSec;
      this.teardownPlayback(sameTrackId ? { resumeTrackId: sameTrackId, resumeTimeSec: currentPos } : undefined);
      this.update({
        isVideoMode: false,
        videoStream: null,
        videoLoading: false,
        videoFrameReady: false,
        videoError: null,
      });
      return;
    }

    this.handoffTimeSec = Math.max(0, playerController.getCurrentTime());
    this.update({ isVideoMode: true, videoError: null });
    const track = getPlayerState().currentTrack;
    if (track) {
      void this.loadStreamForTrack(track, this.snapshot.preferredQuality);
    }
  }

  setPreferredQuality(quality: number | undefined) {
    if (this.snapshot.preferredQuality === quality) return;
    const livePos =
      this.videoEl &&
      this.videoEl.readyState >= 1 &&
      Number.isFinite(this.videoEl.currentTime) &&
      this.videoEl.currentTime > 0.5
        ? this.videoEl.currentTime
        : Math.max(0, this.handoffTimeSec, playerController.getCurrentTime());
    this.handoffTimeSec = livePos;
    this.pendingQualitySeekSec = livePos > 0.5 ? livePos : null;
    this.update({ preferredQuality: quality });
    const track = getPlayerState().currentTrack;
    if (this.snapshot.isVideoMode && track) {
      void this.loadStreamForTrack(track, quality);
    }
  }

  private onTrackChanged(track: Track | null) {
    if (!this.snapshot.isVideoMode) {
      if (this.snapshot.videoStream || this.externalClockActiveForTrack) {
        this.teardownPlayback();
        this.update({
          videoStream: null,
          videoLoading: false,
          videoFrameReady: false,
          videoError: null,
        });
      }
      return;
    }

    this.handoffTimeSec = 0;
    this.pendingQualitySeekSec = null;
    this.endedDispatchedForTrack = null;
    this.teardownPlayback();
    this.update({
      videoStream: null,
      videoFrameReady: false,
      videoError: null,
    });
    if (track) {
      void this.loadStreamForTrack(track, this.snapshot.preferredQuality);
    }
  }

  private setNativeVideoAudioHandoff(active: boolean) {
    (window as unknown as { AndroidMediaBridge?: { setInAppVideoMode?: (a: boolean) => void } })
      .AndroidMediaBridge?.setInAppVideoMode?.(active);
  }

  private teardownPlayback(resumeSong?: { resumeTrackId?: string; resumeTimeSec?: number }) {
    this.resolveGeneration++;
    if (this.syncTimer !== null) {
      window.clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.detachMse) {
      this.detachMse();
      this.detachMse = null;
    }
    const hadExternal = Boolean(this.externalClockActiveForTrack);
    this.externalClockActiveForTrack = null;
    this.isBackgroundAudioHandoff = false;
    this.pendingQualitySeekSec = null;
    this.endedDispatchedForTrack = null;
    this.activeDualAudioStream = null;
    this.resolvedVideoDurationSec = 0;
    if (this.videoEl) {
      this.isTearingDown = true;
      const el = this.videoEl;
      this.videoEl = null;
      try {
        el.pause();
        el.playbackRate = 1;
        el.muted = true;
        el.removeAttribute("src");
        el.load();
        el.remove();
      } catch {
        // Ignore teardown errors on detached video element
      } finally {
        this.isTearingDown = false;
      }
    }
    this.setNativeVideoAudioHandoff(false);
    if (hadExternal) {
      playerController.setExternalPlaybackClock(null, resumeSong);
    }
  }

  private async loadStreamForTrack(track: Track, quality: number | undefined) {
    const gen = ++this.resolveGeneration;
    this.update({ videoLoading: true, videoError: null, videoFrameReady: false });

    try {
      const res = await playerController.getVideoStreamUrl(track, quality);
      if (gen !== this.resolveGeneration || !this.snapshot.isVideoMode) return;

      if (!res?.url) {
        this.update({ videoLoading: false, videoError: "Video unavailable for this track" });
        return;
      }

      const stream: ActiveVideoStream = {
        trackId: track.id,
        url: res.url,
        mimeType: res.mimeType,
        rawUrl: res.rawUrl,
        audioRawUrl: res.audioRawUrl,
        audioMimeType: res.audioMimeType,
        audioContentLength: res.audioContentLength,
        cookie: res.cookie,
        quality: res.quality,
        availableQualities: res.availableQualities,
        durationSec: res.durationSec,
      };
      this.update({ videoStream: stream, videoLoading: false });
      this.attachStream(stream);
    } catch {
      if (gen !== this.resolveGeneration) return;
      this.update({ videoLoading: false, videoError: "Unable to load video stream" });
    }
  }

  private attachStream(stream: ActiveVideoStream) {
    const el = this.getVideoElement();
    if (!el) return;
    this.reconcileHost();

    if (this.detachMse) {
      this.detachMse();
      this.detachMse = null;
    }

    const hasOwnAudio = Boolean(stream.audioRawUrl);
    this.isBackgroundAudioHandoff = false;
    this.activeDualAudioStream = hasOwnAudio ? stream : null;
    if (hasOwnAudio) {
      this.resolvedVideoDurationSec = stream.durationSec ?? 0;
      if (this.resolvedVideoDurationSec > 1 && this.handoffTimeSec >= this.resolvedVideoDurationSec - 1) {
        this.handoffTimeSec = 0;
      }
      // Keep Song audio playing uninterrupted until MSE video finishes seeking & buffering the live timestamp!
    } else {
      this.externalClockActiveForTrack = null;
      playerController.setExternalPlaybackClock(null);
      this.setNativeVideoAudioHandoff(false);
    }

    const seekDirectFallbackElement = (targetEl: HTMLVideoElement, seekTarget: number) => {
      const applySeek = () => {
        if (seekTarget > 0.5 && Number.isFinite(targetEl.duration) && seekTarget < targetEl.duration - 0.5) {
          try {
            targetEl.currentTime = seekTarget;
          } catch {
            // ignore
          }
        }
        if (getPlayerState().status === "playing") {
          void targetEl.play().catch(() => {});
        }
      };
      if (targetEl.readyState >= 1) {
        applySeek();
      } else {
        targetEl.addEventListener("loadedmetadata", applySeek, { once: true });
      }
    };

    if (stream.rawUrl) {
      this.detachMse = attachMseVideo({
        videoEl: el,
        rawUrl: stream.rawUrl,
        mimeType: stream.mimeType,
        audioRawUrl: stream.audioRawUrl,
        audioMimeType: stream.audioMimeType,
        trackId: stream.trackId,
        cookie: stream.cookie,
        getAudioTime: () => {
          if (this.pendingQualitySeekSec !== null) {
            return this.pendingQualitySeekSec;
          }
          return hasOwnAudio && this.externalClockActiveForTrack === stream.trackId
            ? (this.videoEl && this.videoEl.readyState >= 1 && Number.isFinite(this.videoEl.currentTime)
                ? this.videoEl.currentTime
                : this.handoffTimeSec)
            : Math.max(0, playerController.getCurrentTime() || this.handoffTimeSec);
        },
        isPlaying: () => getPlayerState().status === "playing",
        onFrameReady: () => {
          this.pendingQualitySeekSec = null;
          if (hasOwnAudio) {
            if (typeof document !== "undefined" && document.hidden) {
              const audioUrl = stream.audioRawUrl ?? stream.rawUrl;
              this.isBackgroundAudioHandoff = true;
              if (!el.paused) el.pause();
              if (audioUrl) {
                const videoTime =
                  el.readyState >= 1 && Number.isFinite(el.currentTime) ? el.currentTime : 0;
                const currentPos =
                  videoTime > 0.5 || this.handoffTimeSec <= 0.5
                    ? videoTime
                    : this.handoffTimeSec;
                const vidDuration =
                  (Number.isFinite(el.duration) && el.duration > 0
                    ? el.duration
                    : stream.durationSec ?? this.resolvedVideoDurationSec) ||
                  getPlayerState().currentTrack?.durationSec ||
                  0;
                void playerController.handoffVideoAudioToBackground(
                  stream.trackId,
                  {
                    url: audioUrl,
                    mimeType: stream.audioRawUrl
                      ? (stream.audioMimeType ?? "audio/mp4")
                      : stream.mimeType,
                    cookie: stream.cookie,
                    contentLength: stream.audioRawUrl ? stream.audioContentLength : undefined,
                  },
                  vidDuration,
                  currentPos,
                );
              }
            } else {
              this.activateExternalVideoClock(stream);
            }
          }
          this.update({ videoFrameReady: true });
        },
        onFallbackNeeded: () => {
          const fallbackPos =
            this.pendingQualitySeekSec ?? Math.max(0, playerController.getCurrentTime() || this.handoffTimeSec);
          this.pendingQualitySeekSec = null;
          this.activeDualAudioStream = null;
          this.isBackgroundAudioHandoff = false;
          this.externalClockActiveForTrack = null;
          this.setNativeVideoAudioHandoff(false);
          playerController.setExternalPlaybackClock(null);
          if (this.videoEl) {
            this.videoEl.muted = true;
            this.videoEl.src = stream.url;
            seekDirectFallbackElement(this.videoEl, fallbackPos);
          }
        },
        onError: (msg) => {
          const fallbackPos =
            this.pendingQualitySeekSec ?? Math.max(0, playerController.getCurrentTime() || this.handoffTimeSec);
          this.pendingQualitySeekSec = null;
          this.activeDualAudioStream = null;
          this.isBackgroundAudioHandoff = false;
          const hadClock = Boolean(this.externalClockActiveForTrack);
          this.externalClockActiveForTrack = null;
          this.setNativeVideoAudioHandoff(false);
          if (hadClock) {
            playerController.setExternalPlaybackClock(null, {
              resumeTrackId: stream.trackId,
              resumeTimeSec: fallbackPos,
            });
          }
          this.update({ videoError: msg });
        },
      });
    } else {
      const startPos =
        this.pendingQualitySeekSec ?? Math.max(0, playerController.getCurrentTime() || this.handoffTimeSec);
      this.pendingQualitySeekSec = null;
      this.activeDualAudioStream = null;
      this.isBackgroundAudioHandoff = false;
      this.externalClockActiveForTrack = null;
      this.setNativeVideoAudioHandoff(false);
      playerController.setExternalPlaybackClock(null);
      el.muted = true;
      el.src = stream.url;
      seekDirectFallbackElement(el, startPos);
    }

    this.startSyncLoop(hasOwnAudio);
  }

  private syncPlaybackState() {
    const el = this.videoEl;
    if (!el || !this.snapshot.isVideoMode || !this.snapshot.videoStream) return;
    if (this.isBackgroundAudioHandoff || this.pendingQualitySeekSec !== null) return;
    if (this.activeDualAudioStream && this.externalClockActiveForTrack !== this.activeDualAudioStream.trackId) {
      return;
    }
    const isPlaying = getPlayerState().status === "playing";
    if (isPlaying && el.paused && el.readyState >= 2) {
      void el.play().catch(() => {});
    } else if (!isPlaying && !el.paused) {
      el.pause();
    }
  }

  private startSyncLoop(ownAudio: boolean) {
    if (this.syncTimer !== null) {
      window.clearInterval(this.syncTimer);
    }
    let lastSeekAt = 0;
    let prevAudioTime = playerController.getCurrentTime();

    this.syncTimer = window.setInterval(() => {
      const el = this.videoEl;
      if (!el || !this.snapshot.isVideoMode || !this.snapshot.videoStream) return;
      if (this.isBackgroundAudioHandoff || this.pendingQualitySeekSec !== null) return;
      if (ownAudio && this.externalClockActiveForTrack !== this.activeDualAudioStream?.trackId) {
        // Still resolving/seeking initial video frame while Song audio keeps playing smoothly
        return;
      }

      const isPlaying = getPlayerState().status === "playing";
      if (!el.seeking && el.readyState >= 1) {
        const audioTime = playerController.getCurrentTime();
        if (Number.isFinite(audioTime)) {
          const audioJumped = Math.abs(audioTime - prevAudioTime) > 1.8;
          prevAudioTime = audioTime;

          if (ownAudio) {
            if (audioJumped) {
              try {
                el.currentTime = audioTime;
              } catch {
                // ignore
              }
            }
          } else {
            const signedDrift = audioTime - el.currentTime;
            const absDrift = Math.abs(signedDrift);
            const now = Date.now();
            if (absDrift > 0.6 && now - lastSeekAt > 1200) {
              lastSeekAt = now;
              el.playbackRate = 1;
              try {
                el.currentTime = audioTime;
              } catch {
                // ignore
              }
            } else if (absDrift > 0.15) {
              el.playbackRate = signedDrift > 0 ? 1.06 : 0.94;
            } else if (el.playbackRate !== 1) {
              el.playbackRate = 1;
            }
          }
        }
      }

      if (isPlaying && el.paused && el.readyState >= 2 && !el.ended) {
        void el.play().catch(() => {});
      } else if (!isPlaying && !el.paused) {
        el.pause();
      }

      if (
        ownAudio &&
        isPlaying &&
        !el.seeking &&
        el.readyState >= 1 &&
        Number.isFinite(el.duration) &&
        el.duration > 5 &&
        (el.ended || el.currentTime >= el.duration - 0.25)
      ) {
        const activeId = getPlayerState().currentTrack?.id;
        if (activeId && this.snapshot.videoStream?.trackId === activeId && this.endedDispatchedForTrack !== activeId) {
          this.endedDispatchedForTrack = activeId;
          playerController.handleVideoEnded(activeId);
        }
      }
    }, 300);
  }
}

export const videoSessionManager = new VideoSessionManager();

export function useVideoSession(): VideoSessionSnapshot {
  return useSyncExternalStore(videoSessionManager.subscribe, videoSessionManager.getSnapshot);
}
