import { useLayoutEffect, useSyncExternalStore } from "react";

import { subscribeAdaptiveViewport } from "@/hook/useAdaptiveViewportScale";

// Only one duel request owns the choice column. Readers opened before that
// request stay mounted so their contents and scroll position can be restored.
export function useDecisionPriority(request: object | number | undefined) {
  const touch = useTouchDuelLayout() !== null;
  useLayoutEffect(() => {
    if (!touch || request === undefined) return;
    const root = document.documentElement;
    root.toggleAttribute("data-duel-decision", true);
    delete root.dataset.duelReader;
    return () => {
      delete root.dataset.duelDecision;
    };
  }, [request, touch]);
}

function getTouchDuelLayout() {
  const root = document.documentElement;
  if (root.hasAttribute("data-duel-landscape")) return "landscape";
  if (root.hasAttribute("data-duel-portrait")) return "portrait";
  return null;
}

export function useTouchDuelLayout() {
  return useSyncExternalStore(subscribeAdaptiveViewport, getTouchDuelLayout);
}

export function isTouchDuel() {
  return getTouchDuelLayout() !== null;
}

export function focusReader(reader: "history" | "chat" | "inspection-list") {
  if (isTouchDuel()) document.documentElement.dataset.duelReader = reader;
}
