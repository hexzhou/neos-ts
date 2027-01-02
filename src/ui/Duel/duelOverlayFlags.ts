import { useLayoutEffect } from "react";

import { getPortalRoot } from "@/ui/controls/portalRoot";

type DuelOverlayFlag =
  | "data-duel-card-question"
  | "data-duel-chain-open"
  | "data-duel-choice-gallery"
  | "data-duel-choice-mask"
  | "data-duel-confirm-inspecting"
  | "data-duel-confirm-mask"
  | "data-duel-dock-open"
  | "data-duel-field-gallery"
  | "data-duel-field-prompt"
  | "data-duel-inspection-detail-open"
  | "data-duel-inspection-list-open"
  | "data-duel-mascot-open"
  | "data-duel-notice-open"
  | "data-duel-picker-centered"
  | "data-duel-rail-live-menu"
  | "data-duel-rail-training-menu";

const flags = new WeakMap<HTMLElement, Map<DuelOverlayFlag, number>>();

// Several prompts may overlap during a transition. Only the last release
// should restore the layout for that flag.
export function useDuelOverlayFlag(
  flag: DuelOverlayFlag | undefined,
  active: boolean,
) {
  useLayoutEffect(() => {
    if (!flag || !active) return;
    // The centered picker moves both the board and its surrounding readers.
    const target =
      flag === "data-duel-picker-centered" ? document.body : getPortalRoot();
    let counts = flags.get(target);
    if (!counts) flags.set(target, (counts = new Map()));
    const count = counts.get(flag) ?? 0;
    counts.set(flag, count + 1);
    if (count === 0) target.toggleAttribute(flag, true);
    return () => {
      const remaining = (counts.get(flag) ?? 1) - 1;
      if (remaining > 0) counts.set(flag, remaining);
      else {
        counts.delete(flag);
        target.removeAttribute(flag);
      }
    };
  }, [flag, active]);
}
