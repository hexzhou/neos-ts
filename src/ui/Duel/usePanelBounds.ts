import { useLayoutEffect, useState } from "react";

import { getPortalRoot } from "@/ui/controls/portalRoot";

import { useDuelOverlayFlag } from "./duelOverlayFlags";
import { useTouchDuelLayout } from "./useDecisionPriority";

// Portals mount independently of the board, sometimes after the opening render.
export function usePanelBounds(
  element: HTMLElement | null,
  property:
    | "--duel-player-edge"
    | "--duel-op-height"
    | "--duel-me-height"
    | "--duel-field-choice-height"
    | "--duel-notice-height"
    | "--duel-prompt-height",
  neededOnDesktop = property === "--duel-field-choice-height",
) {
  const touch = useTouchDuelLayout() !== null;
  useLayoutEffect(() => {
    if (!element || (!touch && !neededOnDesktop)) return;
    const { style } = getPortalRoot();
    const reserveSpace = (height: number) => {
      // Ignore drag translations and entrance transforms when reserving space.
      const size =
        property === "--duel-player-edge"
          ? element.offsetTop + height + 4
          : height;
      const value = `${size}px`;
      if (style.getPropertyValue(property) === value) return;
      style.setProperty(property, value);
    };
    const resize = () => reserveSpace(element.offsetHeight);
    const observer = new ResizeObserver(([entry]) => {
      const height = entry?.borderBoxSize?.[0]?.blockSize;
      reserveSpace(
        height === undefined ? element.offsetHeight : Math.round(height),
      );
    });
    observer.observe(element, { box: "border-box" });
    // The player edge can move on viewport resize even if the panel keeps its size.
    if (property === "--duel-player-edge")
      window.addEventListener("resize", resize);
    resize();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
      style.removeProperty(property);
    };
  }, [element, property, touch, neededOnDesktop]);
}

// Card choices and counter payments share one field prompt at a time.
export function useFieldChoiceBounds() {
  const [bar, setBar] = useState<HTMLDivElement | null>(null);
  useDuelOverlayFlag("data-duel-field-prompt", bar !== null);
  usePanelBounds(bar, "--duel-field-choice-height");
  return setBar;
}
