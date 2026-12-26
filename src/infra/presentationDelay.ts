import { subscribe } from "valtio";

import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { settingStore } from "@/stores/settingStore";

import { presentationDuration } from "./duelAnimation";
import {
  computeBarrierFoldedDelayMs,
  computeBarrierSettleMs,
  defaultNow,
  getLiveTimeScale,
  hasLivePendingBarrier,
  MAX_BARRIER_FOLD_DELAY_MS,
  subscribeBarrierArrived,
} from "./packetLookahead";
import { isRebuilding, replayDuration } from "./replayPresentation";

/** 演出停留时间；取消、后台和关闭动画均立即释放等待，常规交互绝不截断，仅终局栅栏到达时收尾。 */
export function presentationDelay(
  duration: number,
  signal?: AbortSignal,
  timing: "animation" | "reading" = "animation",
) {
  if (
    signal?.aborted ||
    document.hidden ||
    isRebuilding() ||
    !settingStore.animation.enabled
  )
    return Promise.resolve();

  // 阅读停留平时不受加速影响；仅在联机前方已有终局栅栏时折叠至 <= 30ms。
  const initialDelay =
    timing === "reading"
      ? hasLivePendingBarrier()
        ? computeBarrierFoldedDelayMs(duration / getLiveTimeScale())
        : replayDuration(duration)
      : presentationDuration(duration);

  if (initialDelay <= 0) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let settled = false;
    const startedAt = defaultNow();
    let scheduledEndAt = startedAt + initialDelay;
    let timer = setTimeout(() => finish(), initialDelay);

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", skip);
      unsubscribe();
      unregister();
      unsubscribeBarrier();
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const skip = () => {
      if (document.hidden || !settingStore.animation.enabled) finish();
    };
    const onBarrier = () => {
      if (settled) return;
      const now = defaultNow();
      const elapsed = Math.max(0, now - startedAt);
      const remaining = Math.max(0, scheduledEndAt - now);
      if (remaining <= 0) {
        finish();
        return;
      }
      // 阅读空等折叠到总时长 <= 30ms；动画停留按剩余时间截断至 <= 45ms 平滑收尾。
      const nextRemaining =
        timing === "reading"
          ? Math.max(
              0,
              Math.min(remaining, MAX_BARRIER_FOLD_DELAY_MS - elapsed),
            )
          : Math.min(remaining, computeBarrierSettleMs(remaining));
      if (nextRemaining >= remaining) return;
      clearTimeout(timer);
      if (nextRemaining <= 4) {
        finish();
        return;
      }
      scheduledEndAt = now + nextRemaining;
      timer = setTimeout(finish, nextRemaining);
    };

    document.addEventListener("visibilitychange", skip);
    const unsubscribe = subscribe(settingStore.animation, skip, true);
    const unregister = registerDuelDialogReset(finish, "presentation");
    const unsubscribeBarrier = subscribeBarrierArrived(onBarrier);
    signal?.addEventListener("abort", finish, { once: true });
  });
}
