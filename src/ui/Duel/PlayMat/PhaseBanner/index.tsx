import { useEffect } from "react";
import { createPortal } from "react-dom";
import { proxy, subscribe, useSnapshot } from "valtio";

import { ygopro } from "@/api";
import { duelAnimation, presentationDuration } from "@/infra/duelAnimation";
import { registerPresentationSettlement } from "@/infra/presentationSettlement";
import {
  isRebuilding,
  isSettlingReplayPresentation,
} from "@/infra/replayPresentation";
import { createDuelDialog } from "@/stores/duelDialogs";
import { settingStore } from "@/stores/settingStore";
import { getPortalRoot } from "@/ui/controls/portalRoot";

import {
  battlePhase,
  drawPhase,
  endPhase,
  mainPhase1,
  mainPhase2,
  standbyPhase,
} from "../labels";
import styles from "./index.module.scss";

import PhaseType = ygopro.StocGameMessage.MsgNewPhase.PhaseType;

const phases: Partial<Record<PhaseType, [string, string]>> = {
  [PhaseType.DRAW]: ["DP", drawPhase],
  [PhaseType.STANDBY]: ["SP", standbyPhase],
  [PhaseType.MAIN1]: ["M1", mainPhase1],
  [PhaseType.BATTLE_START]: ["BP", battlePhase],
  [PhaseType.MAIN2]: ["M2", mainPhase2],
  [PhaseType.END]: ["EP", endPhase],
};

export const PHASE_BANNER_DURATION = duelAnimation.phase;
const state = proxy<{ phase: PhaseType | null; alternate: boolean }>({
  phase: null,
  alternate: false,
});
let timer: ReturnType<typeof setTimeout> | undefined;
const dialog = createDuelDialog(() => {
  clearTimeout(timer);
  state.phase = null;
}, undefined);

export function displayPhaseBanner(phase: PhaseType): Promise<void> {
  dialog.finish();
  // 战斗步骤、伤害步骤等细分阶段不重复播放横幅。
  if (
    isRebuilding() ||
    isSettlingReplayPresentation() ||
    !phases[phase] ||
    !settingStore.animation.enabled ||
    document.hidden
  )
    return Promise.resolve();
  state.phase = phase;
  state.alternate = !state.alternate;
  const finished = dialog.wait();
  timer = setTimeout(
    () => dialog.finish(),
    presentationDuration(PHASE_BANNER_DURATION),
  );
  return finished;
}

export const PhaseBanner = () => {
  useSnapshot(settingStore.animation);
  const { phase, alternate } = useSnapshot(state);
  useEffect(() => {
    const skip = () => {
      if (document.hidden || !settingStore.animation.enabled) dialog.finish();
    };
    document.addEventListener("visibilitychange", skip);
    const unsubscribe = subscribe(settingStore.animation, skip, true);
    const unregisterSettlement = registerPresentationSettlement(dialog.finish);
    return () => {
      document.removeEventListener("visibilitychange", skip);
      unsubscribe();
      unregisterSettlement();
      dialog.finish();
    };
  }, []);
  const label = phase === null ? undefined : phases[phase];
  // 连续阶段间保留同一节点，换阶段时替换动画名，不触发布局查询。
  return createPortal(
    <div
      role="status"
      hidden={!label}
      data-testid={label ? "duel-phase-banner" : undefined}
      data-phase={label?.[0]}
      className={styles.banner}
      data-alternate={alternate || undefined}
      style={{
        animationDuration: `${presentationDuration(PHASE_BANNER_DURATION)}ms`,
      }}
    >
      <strong>{label?.[0]}</strong>
      <span>{label?.[1]}</span>
    </div>,
    getPortalRoot(),
  );
};
