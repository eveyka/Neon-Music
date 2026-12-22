import { useRef, useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CheckIcon,
  CloseIcon,
  DiceActiveIcon,
  LyricsActiveIcon,
  SearchIcon,
  SettingsActiveIcon,
  TrendingUpIcon,
  WaveformIcon,
} from "@/ui/icons";
import { cn } from "@/lib/utils";
import appIcon from "../../../assets/Header-PNG.png";
import { useReduceMotion } from "../settings/renderEffects";
import { triggerLightHaptic } from "../utils/haptics";

interface MobileOnboardingProps {
  onFinish: () => void;
  onSkip: () => void;
}

interface SlideData {
  id: string;
  badge: string;
  title: string;
  description: string;
  chips: readonly string[];
  accentClass: string;
  glowGradient: string;
  isBrand?: boolean;
  Icon?: React.ComponentType<{ size?: number; className?: string }>;
}

const MOBILE_TOUR_SLIDES: readonly SlideData[] = [
  {
    id: "welcome",
    badge: "Version 1.0.0",
    title: "Welcome to Neon Music",
    description:
      "Fast, ad-free YouTube Music powered by a native Rust audio engine — true edge-to-edge fullscreen, silky 60fps animations, and zero clutter.",
    chips: ["Ad-Free", "Native Rust Audio", "Edge-to-Edge UI"],
    accentClass: "bg-primary/12 text-primary border-primary/25",
    glowGradient: "from-primary/28 via-rose-500/10 to-transparent",
    isBrand: true,
  },
  {
    id: "discover",
    badge: "Home & Instant Search",
    title: "Smart Discovery & Top Results",
    description:
      "Enjoy Made for You mixes, Speed Dial, the Surprise Me spin deck, and upgraded search with Top Result hero cards, Videos tab, and recent chips.",
    chips: ["Surprise Mix", "Top Result Search", "Recent Chips"],
    accentClass: "bg-sky-500/12 text-sky-600 dark:text-sky-400 border-sky-500/25",
    glowGradient: "from-sky-500/24 via-indigo-500/10 to-transparent",
    Icon: SearchIcon,
  },
  {
    id: "lyrics",
    badge: "Player & Lyrics",
    title: "Live Karaoke Lyrics & Video",
    description:
      "Switch smoothly between Song and Music Video, swipe to skip tracks, translate synced lyrics live, and export 4:5 or 9:16 lyrics quote cards.",
    chips: ["Song ↔ Video", "Live Translate", "Quote Share"],
    accentClass: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400 border-emerald-500/25",
    glowGradient: "from-emerald-500/24 via-teal-500/10 to-transparent",
    Icon: LyricsActiveIcon,
  },
  {
    id: "audio",
    badge: "Sound Engine",
    title: "Pro EQ, Reverb & Presets",
    description:
      "Shape your sound with a 10-band Equalizer, live Stereo Reverb, auto loudness leveling, and presets like Slowed + Reverb, Lofi, and Nightcore.",
    chips: ["10-Band EQ", "Stereo Reverb", "Sleep Timer"],
    accentClass: "bg-violet-500/12 text-violet-600 dark:text-violet-400 border-violet-500/25",
    glowGradient: "from-violet-500/24 via-fuchsia-500/10 to-transparent",
    Icon: WaveformIcon,
  },
  {
    id: "everywhere",
    badge: "Background & Personal",
    title: "Widget, Recap & Themes",
    description:
      "Keep music flowing with screen-off auto-next, crossfade, offline downloads, a Home Screen widget, Neon Recap stats, and Light/Dark themes.",
    chips: ["Screen-Off Next", "Neon Recap", "Light & Dark"],
    accentClass: "bg-amber-500/12 text-amber-600 dark:text-amber-400 border-amber-500/25",
    glowGradient: "from-amber-500/24 via-orange-500/10 to-transparent",
    Icon: TrendingUpIcon,
  },
];

export function MobileOnboarding({ onFinish, onSkip }: MobileOnboardingProps) {
  const reduceMotion = useReduceMotion();
  const [currentStep, setCurrentStep] = useState(0);
  const [direction, setDirection] = useState(1);
  const touchStartXRef = useRef<number | null>(null);
  const touchStartYRef = useRef<number | null>(null);

  const step = MOBILE_TOUR_SLIDES[currentStep];
  const isFirst = currentStep === 0;
  const isLast = currentStep === MOBILE_TOUR_SLIDES.length - 1;
  const StepIcon = step.Icon ?? SettingsActiveIcon;

  const goToStep = (nextIndex: number) => {
    if (nextIndex < 0 || nextIndex >= MOBILE_TOUR_SLIDES.length || nextIndex === currentStep) return;
    triggerLightHaptic();
    setDirection(nextIndex > currentStep ? 1 : -1);
    setCurrentStep(nextIndex);
  };

  const handleNext = () => {
    triggerLightHaptic();
    if (isLast) {
      onFinish();
      return;
    }
    setDirection(1);
    setCurrentStep((prev) => prev + 1);
  };

  const handlePrev = () => {
    if (isFirst) return;
    triggerLightHaptic();
    setDirection(-1);
    setCurrentStep((prev) => prev - 1);
  };

  const handleSkip = () => {
    triggerLightHaptic();
    onSkip();
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    const touch = e.touches[0];
    touchStartXRef.current = touch.clientX;
    touchStartYRef.current = touch.clientY;
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartXRef.current === null || touchStartYRef.current === null) return;
    const touch = e.changedTouches[0];
    const dx = touchStartXRef.current - touch.clientX;
    const dy = Math.abs(touchStartYRef.current - touch.clientY);
    touchStartXRef.current = null;
    touchStartYRef.current = null;

    if (Math.abs(dx) < 48 || Math.abs(dx) < dy * 1.2) return;
    if (dx > 0) handleNext();
    else handlePrev();
  };

  return (
    <motion.div
      initial={reduceMotion ? false : { opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16, ease: "easeOut" }}
      className={cn(
        "fixed inset-0 z-[100] flex items-center justify-center px-4",
        "pt-[max(env(safe-area-inset-top,0px),16px)] pb-[max(env(safe-area-inset-bottom,0px),16px)]",
        "bg-black/65 backdrop-blur-sm select-none",
      )}
      role="dialog"
      aria-modal="true"
      aria-labelledby="mobile-onboarding-title"
    >
      <motion.div
        initial={reduceMotion ? false : { scale: 0.95, opacity: 0, y: 18 }}
        animate={{ scale: 1, opacity: 1, y: 0 }}
        exit={reduceMotion ? { opacity: 0 } : { scale: 0.96, opacity: 0, y: 12 }}
        transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
        className={cn(
          "relative w-full max-w-[360px] overflow-hidden rounded-[28px]",
          "bg-popover text-popover-foreground border border-border/70",
          "shadow-[0_24px_64px_rgba(0,0,0,0.45),inset_0_1px_0_0_var(--window-edge-highlight)]",
          "p-5 sm:p-6 transform-gpu will-change-transform [contain:layout_style_paint]",
        )}
        onTouchStart={handleTouchStart}
        onTouchEnd={handleTouchEnd}
      >
        {/* Subtle theme-friendly radial ambient glow */}
        <div
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 h-56 w-80 rounded-full",
            "bg-gradient-to-b opacity-85 transition-opacity duration-300",
            step.glowGradient,
          )}
        />

        {/* Top Bar: Step counter + Skip pill */}
        <div className="relative z-10 flex items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-full bg-card border border-border/60 px-2.5 py-1">
            <DiceActiveIcon size={12} className="text-primary shrink-0" />
            <span className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground tabular-nums">
              {currentStep + 1} / {MOBILE_TOUR_SLIDES.length}
            </span>
          </div>

          <button
            type="button"
            onClick={handleSkip}
            className="flex h-9 items-center gap-1 rounded-full bg-card border border-border/60 px-3 text-xs font-semibold text-muted-foreground transition-colors hover:text-foreground hover:bg-muted active:scale-95 touch-manipulation"
            aria-label="Skip welcome tour"
          >
            <span>Skip</span>
            <CloseIcon size={13} />
          </button>
        </div>

        {/* Animated Slide Stage */}
        <div className="relative z-10 my-5 min-h-[268px] flex flex-col items-center justify-center text-center overflow-hidden">
          <AnimatePresence mode="wait" custom={direction} initial={false}>
            <motion.div
              key={step.id}
              custom={direction}
              initial={reduceMotion ? false : { x: direction * 28, opacity: 0 }}
              animate={{ x: 0, opacity: 1 }}
              exit={reduceMotion ? { opacity: 0 } : { x: -direction * 28, opacity: 0 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="flex w-full flex-col items-center transform-gpu will-change-transform"
            >
              {/* Brand Artwork or Feature Icon Medallion */}
              <div className="relative mb-4 flex items-center justify-center">
                {step.isBrand ? (
                  <div className="relative flex size-20 items-center justify-center rounded-[22px] bg-card border border-border/70 shadow-lg p-2">
                    <img
                      src={appIcon}
                      alt="Neon Music"
                      className="size-full object-contain select-none"
                      draggable={false}
                    />
                  </div>
                ) : (
                  <div
                    className={cn(
                      "flex size-20 items-center justify-center rounded-[22px] border shadow-md",
                      step.accentClass,
                    )}
                  >
                    <StepIcon size={36} />
                  </div>
                )}
              </div>

              {/* Pill Badge */}
              <span
                className={cn(
                  "inline-flex items-center rounded-full border px-3 py-0.5 text-[10px] font-bold uppercase tracking-wider",
                  step.accentClass,
                )}
              >
                {step.badge}
              </span>

              {/* Title & Description */}
              <h2
                id="mobile-onboarding-title"
                className="mt-3 text-[21px] font-extrabold tracking-tight text-foreground leading-tight"
              >
                {step.title}
              </h2>
              <p className="mt-2.5 text-[13px] text-muted-foreground leading-relaxed max-w-[296px]">
                {step.description}
              </p>

              {/* Feature Chips */}
              <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5">
                {step.chips.map((chip) => (
                  <span
                    key={chip}
                    className="rounded-full bg-card border border-border/60 px-2.5 py-1 text-[11px] font-semibold text-foreground/85"
                  >
                    {chip}
                  </span>
                ))}
              </div>
            </motion.div>
          </AnimatePresence>
        </div>

        {/* Tappable Segmented Progress Dots */}
        <div className="relative z-10 flex items-center justify-center gap-1.5 mb-5">
          {MOBILE_TOUR_SLIDES.map((slide, idx) => (
            <button
              key={slide.id}
              type="button"
              onClick={() => goToStep(idx)}
              aria-label={`Go to slide ${idx + 1}: ${slide.title}`}
              aria-current={idx === currentStep ? "step" : undefined}
              className="flex h-6 items-center justify-center px-0.5 touch-manipulation"
            >
              <span
                className={cn(
                  "h-1.5 rounded-full transition-[width,background-color] duration-200 ease-out",
                  idx === currentStep
                    ? "w-7 bg-primary"
                    : idx < currentStep
                      ? "w-2 bg-primary/45"
                      : "w-1.5 bg-foreground/20",
                )}
              />
            </button>
          ))}
        </div>

        {/* Action Buttons */}
        <div className="relative z-10 flex items-center gap-2.5">
          {!isFirst && (
            <button
              type="button"
              onClick={handlePrev}
              className="flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-2xl border border-border/70 bg-card px-4 text-xs font-semibold text-foreground transition-[transform,background-color] hover:bg-muted active:scale-95 touch-manipulation"
            >
              <ArrowLeftIcon size={15} />
              <span>Back</span>
            </button>
          )}

          <button
            type="button"
            onClick={handleNext}
            className="flex h-11 flex-1 items-center justify-center gap-1.5 rounded-2xl bg-primary px-4 text-sm font-bold text-primary-foreground shadow-md shadow-primary/25 transition-[transform,opacity] hover:opacity-95 active:scale-[0.97] touch-manipulation"
          >
            <span>{isLast ? "Start Listening" : "Next"}</span>
            {isLast ? <CheckIcon size={16} /> : <ArrowRightIcon size={16} />}
          </button>
        </div>

        <p className="relative z-10 mt-3 text-center text-[10px] font-medium text-muted-foreground/75">
          Swipe left or right to explore
        </p>
      </motion.div>
    </motion.div>
  );
}
