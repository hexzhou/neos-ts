import { useEffect, useSyncExternalStore } from "react";
import { useSnapshot } from "valtio";

import {
  stopDuelDeckWarmup,
  warmDuelDeckSession,
} from "@/infra/duelImageWarmup";
import { getCardResourceLocale } from "@/infra/language";
import { type IDeck, replayStore, RoomStage, roomStore } from "@/stores";
import { connectionStore } from "@/stores/connectionStore";

const network = (
  navigator as Navigator & {
    connection?: EventTarget & { saveData?: boolean };
  }
).connection;

function subscribe(listener: () => void) {
  window.addEventListener("storage", listener);
  network?.addEventListener?.("change", listener);
  return () => {
    window.removeEventListener("storage", listener);
    network?.removeEventListener?.("change", listener);
  };
}

function preloadLocale() {
  return network?.saveData ? undefined : getCardResourceLocale();
}

export function useDeckImagePreload(
  deck: IDeck | undefined,
  seat: number | undefined,
) {
  const { phase } = useSnapshot(connectionStore);
  const { isReplay } = useSnapshot(replayStore);
  const locale = useSyncExternalStore(subscribe, preloadLocale);

  useEffect(() => {
    if (
      !deck ||
      seat === undefined ||
      !locale ||
      phase !== "connected" ||
      isReplay
    )
      return;
    warmDuelDeckSession(deck);
    return () => {
      // 卸载时读取实时阶段，只有进入本局决斗时才保留排队的卡图和卡套。
      if (roomStore.stage !== RoomStage.DUEL_START) stopDuelDeckWarmup();
    };
  }, [deck, seat, phase, isReplay, locale]);
}
