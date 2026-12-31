import type { DuelPresentation } from "@/container/presentation";
import { playEffect } from "@/infra/audio";
import {
  callCardMove,
  callCardShuffle,
  currentFieldEffects,
} from "@/infra/duelPresentationBus";
import { presentationDelay } from "@/infra/presentationDelay";

export const uiPresentation: DuelPresentation = {
  sound: playEffect,
  delay: presentationDelay,
  move: (...args) => callCardMove(...args),
  phase: async (phase) => currentFieldEffects()?.phase(phase),
  summon: async (...args) => currentFieldEffects()?.summon(...args),
  shuffleHand: (uuid, signal, onCovered) =>
    callCardShuffle(uuid, { signal, onCovered }),
  run: (effect) => effect(),
};
