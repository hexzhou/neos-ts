import { useEffect, useSyncExternalStore } from "react";
import { useSnapshot } from "valtio";

import { warmDuelDeckSession } from "@/infra/duelImageWarmup";
import { getCardResourceLocale } from "@/infra/language";
import { type IDeck, replayStore } from "@/stores";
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
    // 委托至全局 cardImageRegistry 会话级低优 4 并发预热池（覆盖 main + extra + side 与卡套），
    // 进入 /duel 对局页面后继续无缝完成预热并常驻强引用池，绝不因等待室组件卸载而中断。
    warmDuelDeckSession(deck);
  }, [deck, seat, phase, isReplay, locale]);
}
