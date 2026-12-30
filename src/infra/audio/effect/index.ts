import { subscribe } from "valtio";

import { isRebuilding } from "@/infra/replayPresentation";
import { settingStore } from "@/stores/settingStore";
import { defaultAudioConfig } from "@/stores/settingStore/audio";

import { audioManager } from "../core/manager";
import { AudioActionType } from "../type";

const effectVolume = () =>
  settingStore.audio.soundEffectsVolume ??
  defaultAudioConfig.soundEffectsVolume;

subscribe(
  settingStore.audio,
  () => {
    audioManager.updateEffects(
      settingStore.audio.enableSoundEffects ?? false,
      effectVolume(),
    );
  },
  true,
);

export function warmDuelEffects() {
  const effects = [
    AudioActionType.SOUND_DRAW,
    AudioActionType.SOUND_CARD_PICK,
    AudioActionType.SOUND_CARD_DROP,
    AudioActionType.SOUND_ACTIVATE,
    AudioActionType.SOUND_FILP,
    AudioActionType.SOUND_SUMMON,
    AudioActionType.SOUND_SET,
    AudioActionType.SOUND_PHASE,
  ];
  let cancelled = false;
  let timer: number;
  const next = () => {
    const effect = effects.shift();
    if (
      cancelled ||
      !settingStore.audio.enableSoundEffects ||
      !effectVolume() ||
      effect === undefined
    )
      return;
    void audioManager.warmEffect(effect).then(() => {
      if (!cancelled && effects.length) schedule();
    });
  };
  function schedule() {
    timer =
      typeof window.requestIdleCallback === "function"
        ? window.requestIdleCallback(next)
        : window.setTimeout(next, 100);
  }
  if (!settingStore.audio.enableSoundEffects || !effectVolume()) return;
  schedule();
  return () => {
    cancelled = true;
    if (typeof window.cancelIdleCallback === "function")
      window.cancelIdleCallback(timer);
    else window.clearTimeout(timer);
  };
}

export function playEffect(effect: AudioActionType) {
  if (isRebuilding() || !settingStore.audio.enableSoundEffects) return;
  audioManager.playEffect(effect, effectVolume())?.catch((error: unknown) => {
    console.warn("Unable to play audio", error);
  });
}
