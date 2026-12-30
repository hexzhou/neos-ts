import { subscribe } from "valtio";

import { replayStore } from "@/stores";

import { createReplayFrameSource } from "./PixiStage/replayFrameSource";

export function watchFields<T extends object>(
  store: T,
  fields: readonly (keyof T)[],
  notify: () => void,
) {
  return subscribe(store, (ops) => {
    if (ops.some(([, [field]]) => fields.includes(field as keyof T))) notify();
  });
}

/** Hold the previous view until the last packet of a replay seek is ready to render. */
export function createPublishedDuelSource<T>(
  read: () => T,
  watch: (notify: () => void) => () => void,
) {
  return createReplayFrameSource({
    read,
    isRestoring: () =>
      !!replayStore.batching ||
      (replayStore.seeking && !replayStore.renderPending),
    watch(notify) {
      const offView = watch(notify);
      const offReplay = watchFields(
        replayStore,
        ["batching", "seeking", "renderPending", "isReplay"],
        notify,
      );
      return () => {
        offView();
        offReplay();
      };
    },
  });
}

export function stableView<T extends object>(read: () => T) {
  let previous: T | undefined;
  return () => {
    const next = read();
    if (previous) {
      let equal = true;
      for (const key in next) {
        if (!Object.is(next[key], previous[key])) {
          equal = false;
          break;
        }
      }
      if (equal) return previous;
    }
    return (previous = next);
  };
}
