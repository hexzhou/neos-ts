import {
  type INTERNAL_Snapshot as Snapshot,
  snapshot,
  subscribe,
} from "valtio";

import { ygopro } from "@/api";
import { cardStore, matStore, placeStore, replayStore } from "@/stores";

import { createReplayFrameSource } from "./replayFrameSource";

const { MZONE, SZONE } = ygopro.CardZone;
export type BoardView = Pick<typeof matStore, "selfType" | "observerSide">;
type BoardMat = Snapshot<typeof matStore>;
type PlaceZone = Snapshot<typeof placeStore>["inner"][number];

export interface AnchorZones {
  monsters: PlaceZone;
  spells: PlaceZone;
  cancelPlacement: typeof placeStore.cancelPlacement;
  hintedZones: BoardMat["hint"]["zones"];
  zoneHintAt: BoardMat["hint"]["zoneHintAt"];
}

export interface AnchorBoard {
  cards: Snapshot<typeof cardStore>["inner"];
  view: BoardView;
  chainCards: BoardMat["chainCards"];
  deckReserved: boolean;
  attackDeclaration: BoardMat["attackDeclaration"];
  zones: AnchorZones;
  replayRevision: number;
}

export function isRestoringReplayBoard() {
  return replayStore.seeking && !replayStore.renderPending;
}

export function createAnchorBoard() {
  let last: AnchorBoard | undefined;

  function readBoard(): AnchorBoard {
    const cards = snapshot(cardStore).inner;
    const { selfType, observerSide, deckReserved, attackDeclaration } =
      matStore;
    const chainCards = snapshot(matStore.chainCards);
    const replayRevision = replayStore.isReplay ? replayStore.revision : 0;
    const view =
      last?.view.selfType === selfType &&
      last.view.observerSide === observerSide
        ? last.view
        : { selfType, observerSide };
    const attack = attackDeclaration ? snapshot(attackDeclaration) : null;
    const { zones: hintedZones, zoneHintAt } = snapshot(matStore.hint);
    const { cancelPlacement } = placeStore;
    const monsters = snapshot(placeStore.inner[MZONE]);
    const spells = snapshot(placeStore.inner[SZONE]);
    const previousZones = last?.zones;
    const zones =
      previousZones &&
      previousZones.monsters === monsters &&
      previousZones.spells === spells &&
      previousZones.cancelPlacement === cancelPlacement &&
      previousZones.hintedZones === hintedZones &&
      previousZones.zoneHintAt === zoneHintAt
        ? previousZones
        : { monsters, spells, cancelPlacement, hintedZones, zoneHintAt };
    if (
      !last ||
      last.cards !== cards ||
      last.view !== view ||
      last.chainCards !== chainCards ||
      last.deckReserved !== deckReserved ||
      last.attackDeclaration !== attack ||
      last.zones !== zones ||
      last.replayRevision !== replayRevision
    ) {
      last = {
        cards,
        view,
        chainCards,
        deckReserved,
        attackDeclaration: attack,
        zones,
        replayRevision,
      };
    }
    return last;
  }

  return createReplayFrameSource({
    read: readBoard,
    isRestoring: isRestoringReplayBoard,
    watch(notify) {
      const offCards = subscribe(cardStore, notify);
      const offPlaces = subscribe(placeStore, (ops) => {
        if (
          ops.some(
            ([, [field, zone]]) =>
              field === "cancelPlacement" ||
              (field === "inner" &&
                (zone === undefined ||
                  zone === String(MZONE) ||
                  zone === String(SZONE))),
          )
        )
          notify();
      });
      const offMat = subscribe(matStore, (ops) => {
        if (
          ops.some(
            ([, [field, key]]) =>
              field === "chainCards" ||
              field === "deckReserved" ||
              field === "selfType" ||
              field === "observerSide" ||
              field === "attackDeclaration" ||
              (field === "hint" &&
                (key === undefined || key === "zones" || key === "zoneHintAt")),
          )
        )
          notify();
      });
      const offReplay = subscribe(replayStore, (ops) => {
        if (
          ops.some(
            ([, [field]]) =>
              field === "renderPending" ||
              field === "seeking" ||
              field === "isReplay" ||
              field === "revision",
          )
        )
          notify();
      });
      return () => {
        offCards();
        offPlaces();
        offMat();
        offReplay();
      };
    },
  });
}
