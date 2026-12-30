import { useMemo, useSyncExternalStore } from "react";
import { snapshot, subscribe } from "valtio";

import { type CardType, replayStore } from "@/stores";

import { isRestoringReplayBoard } from "./anchorBoard";
import { createReplayFrameSource } from "./replayFrameSource";

const cardListeners = new Set<() => void>();
let stopReplay: (() => void) | undefined;

function subscribeReplayPublication(notify: () => void) {
  cardListeners.add(notify);
  stopReplay ??= subscribe(replayStore, (ops) => {
    if (
      !isRestoringReplayBoard() &&
      ops.some(
        ([, [field]]) => field === "renderPending" || field === "seeking",
      )
    ) {
      for (const listener of cardListeners) listener();
    }
  });
  return () => {
    cardListeners.delete(notify);
    if (!cardListeners.size) {
      stopReplay?.();
      stopReplay = undefined;
    }
  };
}

/** Subscribe to a single live card, publishing its latest state only at a replay seek boundary. */
export function useAnchorCardSnapshot(card: CardType) {
  const source = useMemo(
    () =>
      createReplayFrameSource({
        read: () => snapshot(card),
        isRestoring: isRestoringReplayBoard,
        watch(notify) {
          const offCard = subscribe(card, notify);
          const offReplay = subscribeReplayPublication(notify);
          return () => {
            offCard();
            offReplay();
          };
        },
      }),
    [card],
  );
  return useSyncExternalStore(source.subscribe, source.getSnapshot);
}
