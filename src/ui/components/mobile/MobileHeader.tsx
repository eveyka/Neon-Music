import { useEffect, useRef, useState, memo } from "react";
import { motion } from "motion/react";
import { RefreshIcon, SearchIcon } from "@/ui/icons";
import { cn } from "@/lib/utils";
import appIcon from "../../../../assets/Header-PNG.png";
import { useLibraryState } from "../../../player/playerStore";
import { useReduceMotion } from "../../settings/renderEffects";
import { AccountAvatar } from "../AccountSwitcher";
import { GoogleSignInButton } from "../GoogleSignInButton";

interface MobileHeaderProps {
  onOpenSearch: () => void;
  onSignIn: () => Promise<void>;
  onOpenSettings?: () => void;
  onRefresh?: () => void;
  isRefreshing?: boolean;
}

function MobileHeaderInner({
  onOpenSearch,
  onSignIn,
  onOpenSettings,
  onRefresh,
  isRefreshing = false,
}: MobileHeaderProps) {
  const libraryState = useLibraryState();
  const account = libraryState.library?.account;
  const isSignedIn =
    (libraryState.status === "ready" || libraryState.status === "loading") &&
    Boolean(account);
  const isConnecting =
    !isSignedIn &&
    (libraryState.status === "restoring" ||
      libraryState.status === "loading" ||
      libraryState.status === "authorizing");

  const reduceMotion = useReduceMotion();
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [isVisible, setIsVisible] = useState(true);
  const [isScrolled, setIsScrolled] = useState(false);
  const lastScrollTopRef = useRef(0);

  useEffect(() => {
    const scrollRoot = document.querySelector("[data-page-scroll-root]");
    if (!scrollRoot) return;

    let rafId: number | null = null;
    lastScrollTopRef.current = scrollRoot.scrollTop;
    setIsScrolled(scrollRoot.scrollTop > 12);
    setIsVisible(true);

    const handleScroll = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        const current = scrollRoot.scrollTop;
        const prev = lastScrollTopRef.current;

        setIsScrolled(current > 12);

        if (current <= 24) {
          setIsVisible(true);
          lastScrollTopRef.current = current;
          return;
        }

        if (current > prev + 8 && current > 48) {
          setIsVisible(false);
          lastScrollTopRef.current = current;
        } else if (current < prev - 6) {
          setIsVisible(true);
          lastScrollTopRef.current = current;
        }
      });
    };

    scrollRoot.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      scrollRoot.removeEventListener("scroll", handleScroll);
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, []);

  const handleSignIn = async () => {
    setIsSigningIn(true);
    try {
      await onSignIn();
    } finally {
      setIsSigningIn(false);
    }
  };

  const handleLogoClick = () => {
    const scrollRoot = document.querySelector("[data-page-scroll-root]");
    setIsVisible(true);
    if (scrollRoot) {
      scrollRoot.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
    } else {
      window.scrollTo({ top: 0, behavior: reduceMotion ? "auto" : "smooth" });
    }
  };

  return (
    <header
      className={cn(
        "sticky top-0 z-20 -mx-2.5 flex h-12 items-center justify-between gap-2 px-2.5 py-1 overflow-hidden",
        "transform-gpu will-change-transform",
        !reduceMotion && "transition-[transform,background-color,border-color] duration-200 ease-out",
        isScrolled
          ? "bg-background/95 backdrop-blur-md border-b border-border/40"
          : "bg-background border-b border-transparent",
        isVisible ? "translate-y-0" : "-translate-y-full pointer-events-none",
      )}
    >
      {/* Brand Identity */}
      <motion.button
        type="button"
        onClick={handleLogoClick}
        whileTap={{ scale: 0.95 }}
        transition={{ type: "spring", stiffness: 400, damping: 25 }}
        className="flex min-h-10 items-center gap-2 cursor-pointer select-none shrink-0 bg-transparent border-0 p-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-xl"
        aria-label="Scroll to top"
      >
        <img
          src={appIcon}
          alt="Neon"
          className="size-8 object-contain shrink-0 select-none drop-shadow-md"
          draggable={false}
        />
        <div className="flex items-center gap-1.5">
          <span className="text-[15px] font-extrabold tracking-tight text-foreground leading-none">
            Neon
          </span>
          <span className="rounded-full bg-primary/10 px-1.5 py-0.5 text-[9px] font-bold text-primary tracking-wide uppercase">
            Music
          </span>
        </div>
      </motion.button>

      {/* Right Actions: Refresh, Search & Profile */}
      <div className="flex items-center gap-1 shrink-0">
        {onRefresh && (
          <motion.button
            type="button"
            onClick={onRefresh}
            disabled={isRefreshing}
            whileTap={{ scale: 0.85 }}
            transition={{ type: "spring", stiffness: 500, damping: 20 }}
            className="flex size-10 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-card hover:text-foreground disabled:opacity-50"
            aria-label="Refresh recommendations"
            title="Refresh recommendations"
          >
            <RefreshIcon
              size={19}
              className={cn("transition-transform duration-500", isRefreshing && "animate-spin text-primary")}
            />
          </motion.button>
        )}

        <motion.button
          type="button"
          onClick={onOpenSearch}
          whileTap={{ scale: 0.85 }}
          transition={{ type: "spring", stiffness: 500, damping: 20 }}
          className="flex size-10 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-card hover:text-foreground"
          aria-label="Search"
        >
          <SearchIcon size={20} />
        </motion.button>

        {isSignedIn ? (
          <motion.button
            type="button"
            onClick={onOpenSettings}
            whileTap={{ scale: 0.88 }}
            transition={{ type: "spring", stiffness: 500, damping: 20 }}
            className="group relative flex size-10 shrink-0 items-center justify-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            aria-label="Account profile"
          >
            <span className="flex size-7.5 items-center justify-center rounded-full ring-1.5 ring-border transition-colors group-hover:ring-primary">
              <AccountAvatar
                artworkUrl={account?.artworkUrl}
                className="size-7"
                iconSize={16}
              />
            </span>
          </motion.button>
        ) : isConnecting ? (
          <div className="relative flex h-7.5 items-center gap-1.5 rounded-full border border-red-500/30 bg-gradient-to-r from-red-500/15 to-red-500/5 px-2.5 shadow-xs shrink-0 select-none overflow-hidden">
            <div className="relative flex size-3.5 shrink-0 items-center justify-center rounded-full bg-red-600 shadow-xs">
              <svg viewBox="0 0 24 24" className="size-2 fill-white" aria-hidden="true">
                <circle cx="12" cy="12" r="7.5" fill="none" stroke="white" strokeWidth="2.2" />
                <polygon points="10,8.5 15.5,12 10,15.5" fill="white" />
              </svg>
            </div>
            <span className="text-[11px] font-semibold text-foreground/90 tracking-tight">
              Connecting
            </span>
            <span className="relative flex size-1.5 shrink-0 ml-0.5">
              <span className="size-1.5 rounded-full bg-amber-400 animate-pulse" />
            </span>
          </div>
        ) : (
          <GoogleSignInButton
            onClick={() => void handleSignIn()}
            isBusy={isSigningIn}
            size="sm"
            label="Sign In"
            className="h-7.5 px-2.5 text-xs font-semibold gap-1.5 shadow-xs"
          />
        )}
      </div>
    </header>
  );
}

/**
 * Memoized: sits at the top of every mobile page and had no guard against re-rendering
 * on every parent state change (recommendations loading, library updates, etc.).
 * Account / isSignedIn are the only values that actually change its output.
 */
export const MobileHeader = memo(MobileHeaderInner);
