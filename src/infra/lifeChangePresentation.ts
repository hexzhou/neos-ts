import { proxy, subscribe } from "valtio";

import { duelAnimation, presentationDuration } from "@/infra/duelAnimation";
import { registerPresentationSettlement } from "@/infra/presentationSettlement";
import {
  isRebuilding,
  isSettlingReplayPresentation,
} from "@/infra/replayPresentation";
import { createDuelDialog } from "@/stores/duelDialogs";
import { settingStore } from "@/stores/settingStore";

export const LIFE_CHANGE_DURATION = duelAnimation.life.change;
interface LifeChangeInfo {
  id: number;
  player: "me" | "op";
  amount: number;
  source?: "cost";
}
export const lifeChange = proxy<{ change: LifeChangeInfo | null }>({
  change: null,
});
let sequence = 0;
let mounted = false;
let timer: ReturnType<typeof setTimeout> | undefined;
const dialog = createDuelDialog(
  () => {
    clearTimeout(timer);
    lifeChange.change = null;
  },
  undefined,
  "presentation",
);

export function displayLifeChange(
  isMe: boolean,
  amount: number,
  source?: "cost",
): Promise<void> {
  dialog.finish();
  if (
    isRebuilding() ||
    isSettlingReplayPresentation() ||
    !mounted ||
    !amount ||
    !settingStore.animation.enabled ||
    document.hidden
  )
    return Promise.resolve();

  lifeChange.change = {
    id: ++sequence,
    player: isMe ? "me" : "op",
    amount,
    source,
  };
  const finished = dialog.wait();
  timer = setTimeout(
    () => dialog.finish(),
    presentationDuration(LIFE_CHANGE_DURATION),
  );
  return finished;
}

export function mountLifeChange() {
  mounted = true;
  const unregisterSettlement = registerPresentationSettlement(dialog.finish);
  const finishWhenSkipped = () => {
    if (document.hidden || !settingStore.animation.enabled) dialog.finish();
  };
  document.addEventListener("visibilitychange", finishWhenSkipped);
  const unsubscribe = subscribe(
    settingStore.animation,
    finishWhenSkipped,
    true,
  );
  return () => {
    mounted = false;
    unregisterSettlement();
    document.removeEventListener("visibilitychange", finishWhenSkipped);
    unsubscribe();
    dialog.finish();
  };
}
