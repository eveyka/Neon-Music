import { memo, useCallback, useRef } from "react";
import {
  HomeActiveIcon,
  HomeIcon,
  PlaylistActiveIcon,
  PlaylistIcon,
  SearchActiveIcon,
  SearchIcon,
  SettingsActiveIcon,
  SettingsIcon,
} from "@/ui/icons";
import { cn } from "@/lib/utils";
import { useReduceMotion } from "../../settings/renderEffects";
import type { TabView } from "../../types/tab";
import { triggerLightHaptic } from "../../utils/haptics";

interface MobileBottomNavProps {
  activeView: TabView;
  onNavigateHome: () => void;
  onOpenSearch: () => void;
  onNavigateLibrary: () => void;
  onOpenSettings: () => void;
  className?: string;
}

type NavTabId = "home" | "search" | "library" | "settings";

interface NavItemConfig {
  id: NavTabId;
  label: string;
  ActiveIcon: typeof HomeActiveIcon;
  InactiveIcon: typeof HomeIcon;
}

const NAV_ITEMS: readonly NavItemConfig[] = [
  {
    id: "home",
    label: "Home",
    ActiveIcon: HomeActiveIcon,
    InactiveIcon: HomeIcon,
  },
  {
    id: "search",
    label: "Search",
    ActiveIcon: SearchActiveIcon,
    InactiveIcon: SearchIcon,
  },
  {
    id: "library",
    label: "Library",
    ActiveIcon: PlaylistActiveIcon,
    InactiveIcon: PlaylistIcon,
  },
  {
    id: "settings",
    label: "Settings",
    ActiveIcon: SettingsActiveIcon,
    InactiveIcon: SettingsIcon,
  },
] as const;

export const MobileBottomNav = memo(function MobileBottomNav({
  activeView,
  onNavigateHome,
  onOpenSearch,
  onNavigateLibrary,
  onOpenSettings,
  className,
}: MobileBottomNavProps) {
  const reduceMotion = useReduceMotion();
  const lastHomeClickRef = useRef<number>(0);

  const handleHomeClick = useCallback(() => {
    const scrollRoot = document.querySelector("[data-page-scroll-root]");
    const scrollBehavior: ScrollBehavior = reduceMotion ? "auto" : "smooth";

    if (activeView !== "home") {
      lastHomeClickRef.current = Date.now();
      onNavigateHome();
      if (scrollRoot) {
        scrollRoot.scrollTo({ top: 0, behavior: scrollBehavior });
      }
      return;
    }

    // Already on Home: single tap scrolls to top, quick double-tap triggers feed refresh
    const now = Date.now();
    const isDoubleClick = now - lastHomeClickRef.current < 450;
    lastHomeClickRef.current = isDoubleClick ? 0 : now;

    if (scrollRoot) {
      scrollRoot.scrollTo({ top: 0, behavior: scrollBehavior });
    } else {
      window.scrollTo({ top: 0, behavior: scrollBehavior });
    }

    if (isDoubleClick) {
      window.dispatchEvent(new CustomEvent("neno:refresh-home"));
    }
  }, [activeView, onNavigateHome, reduceMotion]);

  const handleItemClick = useCallback(
    (id: NavTabId) => {
      triggerLightHaptic();
      switch (id) {
        case "home":
          handleHomeClick();
          break;
        case "search":
          onOpenSearch();
          break;
        case "library":
          onNavigateLibrary();
          break;
        case "settings":
          onOpenSettings();
          break;
      }
    },
    [handleHomeClick, onNavigateLibrary, onOpenSearch, onOpenSettings],
  );

  return (
    <div
      className={cn(
        "w-full flex justify-center px-3 pt-1 pb-[max(env(safe-area-inset-bottom,0px),12px)] pointer-events-none select-none",
        className,
      )}
    >
      <nav
        aria-label="Mobile Navigation"
        className={cn(
          "pointer-events-auto relative inline-flex items-center justify-center gap-1 rounded-full p-1.5",
          "bg-popover/95 text-popover-foreground border border-[var(--window-edge)]",
          "shadow-[0_14px_38px_rgba(0,0,0,0.52),0_4px_12px_rgba(0,0,0,0.3),inset_0_1px_0_0_var(--window-edge-highlight)]",
          "transform-gpu",
        )}
      >
        {/* Subtle ambient artwork sheen clipped inside the floating pill */}
        <span
          aria-hidden="true"
          data-fx="ambient"
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-full"
        >
          <span
            className="absolute inset-0 opacity-30"
            style={{
              background:
                "radial-gradient(120% 100% at 50% 0%, var(--ambient-artwork-glow), transparent 72%)",
            }}
          />
        </span>

        {NAV_ITEMS.map((item) => {
          const isActive = activeView === item.id;
          const IconComponent = isActive ? item.ActiveIcon : item.InactiveIcon;

          return (
            <button
              key={item.id}
              type="button"
              onClick={() => handleItemClick(item.id)}
              aria-label={item.label}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "group relative isolate flex h-11 min-w-11 shrink-0 items-center justify-center rounded-full",
                "select-none touch-manipulation cursor-pointer",
                "transition-[padding,color,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.92]",
                "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-popover",
                isActive
                  ? "px-4 text-primary-foreground"
                  : "px-3 text-muted-foreground hover:text-foreground",
              )}
            >
              {/* Active pill capsule — pure GPU opacity + scale, immune to rapid-tap layout glitches */}
              <span
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute inset-0 -z-10 rounded-full bg-primary",
                  "shadow-[0_6px_18px_color-mix(in_oklab,var(--color-primary)_40%,transparent),inset_0_1px_0_0_rgba(255,255,255,0.28)]",
                  "transition-[opacity,transform] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-[transform,opacity]",
                  isActive ? "opacity-100 scale-100" : "opacity-0 scale-75",
                )}
              />

              <span
                className={cn(
                  "relative flex size-5 shrink-0 items-center justify-center pointer-events-none",
                  "transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform",
                  isActive ? "scale-[1.06]" : "scale-100 group-active:scale-90",
                )}
              >
                <IconComponent size={20} className="text-current" />
              </span>

              {/* Expanding label slot: 0fr -> 1fr collapses cleanly to 0px with zero reflow stutter */}
              <span
                aria-hidden={!isActive}
                className={cn(
                  "grid items-center overflow-hidden pointer-events-none",
                  "transition-[grid-template-columns,opacity,margin] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
                  isActive
                    ? "grid-cols-[1fr] opacity-100 ml-2"
                    : "grid-cols-[0fr] opacity-0 ml-0",
                )}
              >
                <span
                  className={cn(
                    "min-w-0 overflow-hidden whitespace-nowrap text-[13px] font-semibold tracking-[-0.01em] leading-none",
                    "transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] will-change-transform",
                    isActive ? "translate-x-0" : "-translate-x-1.5",
                  )}
                >
                  {item.label}
                </span>
              </span>
            </button>
          );
        })}
      </nav>
    </div>
  );
});
