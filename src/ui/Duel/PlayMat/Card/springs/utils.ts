import { raf } from "@react-spring/shared";
import { type SpringConfig, type SpringRef } from "@react-spring/web";
import { subscribe } from "valtio";

import { duelAnimation, duelDuration } from "@/infra/duelAnimation";
import {
  computeBarrierSettleMs,
  defaultNow,
  subscribeBarrierArrived,
} from "@/infra/packetLookahead";
import { registerPresentationSettlement } from "@/infra/presentationSettlement";
import { replayDuration, replayPresentation } from "@/infra/replayPresentation";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { settingStore } from "@/stores/settingStore";

/** 同步写入插值与 DOM，后台或多张卡同时恢复时不依赖下一帧。 */
export function setImmediate<T extends {}>(
  api: SpringRef<T>,
  values: Partial<T>,
) {
  raf.sync(() => api.set(values));
}

/** 统一等待动画；后台或定位重建直接设置终态，常规交互保持原速，仅终局栅栏到达时在 <= 45ms 内收尾。 */
export const asyncStart = <T extends {}>(
  api: SpringRef<T>,
  immediate = false,
) => {
  return (p: Partial<T> & { config?: SpringConfig }) => {
    const { config: _config, ...values } = p;
    if (
      immediate ||
      document.hidden ||
      replayPresentation.seeking ||
      replayPresentation.settling
    ) {
      setImmediate(api, values as Partial<T>);
      return Promise.resolve();
    }
    if (!settingStore.animation.enabled) {
      return Promise.all(api.start({ ...p, immediate: true })).then(
        () => undefined,
      );
    }

    const config =
      p.config?.duration === undefined
        ? p.config
        : { ...p.config, duration: replayDuration(p.config.duration) };
    const startedAt = defaultNow();
    const plannedDuration =
      config?.duration ?? duelDuration(duelAnimation.move);

    return new Promise<void>((resolve, reject) => {
      let finished = false;
      let barrierSettled = false;
      let runToken = 0;

      const cleanup = () => {
        document.removeEventListener("visibilitychange", finishWhenSkipped);
        unsubscribe();
        unregisterReset();
        unregisterSettlement();
        unsubscribeBarrier();
      };

      const done = () => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve();
      };

      const fail = (error: unknown) => {
        if (finished) return;
        finished = true;
        cleanup();
        reject(error);
      };

      const stopAndSetEnd = () => {
        runToken += 1;
        api.stop();
        setImmediate(api, values as Partial<T>);
        done();
      };

      const finishWhenSkipped = () => {
        // 动画开始后切到后台或关闭演出，也要结束等待，防止消息队列被浏览器节流阻塞。
        if (document.hidden || !settingStore.animation.enabled) {
          stopAndSetEnd();
        }
      };

      const launch = (nextConfig?: SpringConfig) => {
        const token = ++runToken;
        void Promise.all(
          api.start({ ...p, config: nextConfig, immediate: false }),
        ).then(() => {
          // 若已被终局栅栏接力重设收尾动画，旧 run 取消时不得提前释放等待。
          if (token === runToken) done();
        }, fail);
      };

      const onBarrier = () => {
        if (finished || barrierSettled || replayPresentation.seeking) return;
        barrierSettled = true;
        const elapsed = Math.max(0, defaultNow() - startedAt);
        const remaining = Math.max(0, plannedDuration - elapsed);
        const settleMs = computeBarrierSettleMs(remaining);
        if (settleMs <= 4) {
          stopAndSetEnd();
          return;
        }
        launch({
          ...(config ?? {}),
          duration: settleMs,
          clamp: true,
        });
      };

      document.addEventListener("visibilitychange", finishWhenSkipped);
      const unsubscribe = subscribe(
        settingStore.animation,
        finishWhenSkipped,
        true,
      );
      const unregisterReset = registerDuelDialogReset(
        stopAndSetEnd,
        "presentation",
      );
      const unsubscribeBarrier = subscribeBarrierArrived(onBarrier);
      const unregisterSettlement =
        registerPresentationSettlement(stopAndSetEnd);

      launch(config);
    });
  };
};

export function getDuration(): number {
  return duelDuration(duelAnimation.move);
}
