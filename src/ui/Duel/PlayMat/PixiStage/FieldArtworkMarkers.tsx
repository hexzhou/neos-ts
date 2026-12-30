import { memo, useSyncExternalStore } from "react";
import { subscribe } from "valtio";

import { cardStore, matStore, replayStore } from "@/stores";
import { settingStore } from "@/stores/settingStore";

import { fieldArtworkCode } from "../Bg/fieldArtworkSources";
import { isRestoringReplayBoard } from "./anchorBoard";
import styles from "./index.module.scss";
import { createReplayFrameSource } from "./replayFrameSource";

let codes = { me: 0, op: 0 };
let meSlot = -1;
let opSlot = -1;
const artwork = createReplayFrameSource({
  isRestoring: isRestoringReplayBoard,
  read() {
    let me = 0;
    let op = 0;
    meSlot = opSlot = -1;
    if (settingStore.duel.fieldArtwork) {
      const cards = cardStore.inner;
      for (let i = 0; i < cards.length; i++) {
        const card = cards[i];
        const code = fieldArtworkCode(card);
        if (!code) continue;
        if (matStore.isMe(card.location.controller)) {
          me = code;
          meSlot = i;
        } else {
          op = code;
          opSlot = i;
        }
      }
    }
    if (me !== codes.me || op !== codes.op) codes = { me, op };
    return codes;
  },
  watch(notify) {
    const offCards = subscribe(cardStore, (ops) => {
      if (!settingStore.duel.fieldArtwork) return;
      for (const [, [field, index, key]] of ops) {
        if (field !== "inner") continue;
        const slot = Number(index);
        if (
          key === undefined ||
          ((key === "code" || key === "location") &&
            (slot === meSlot ||
              slot === opSlot ||
              (cardStore.inner[slot] &&
                fieldArtworkCode(cardStore.inner[slot]))))
        ) {
          notify();
          break;
        }
      }
    });
    const offMat = subscribe(matStore, (ops) => {
      if (
        ops.some(
          ([, [field]]) => field === "selfType" || field === "observerSide",
        )
      )
        notify();
    });
    const offSettings = subscribe(settingStore, (ops) => {
      if (
        ops.some(
          ([, [field, key]]) =>
            field === "duel" && (key === undefined || key === "fieldArtwork"),
        )
      )
        notify();
    });
    const offReplay = subscribe(replayStore, (ops) => {
      if (
        ops.some(
          ([, [field]]) => field === "seeking" || field === "renderPending",
        )
      )
        notify();
    });
    return () => {
      offCards();
      offMat();
      offSettings();
      offReplay();
    };
  },
});

// Canvas draws the actual artwork. These nodes only expose card identity.
export const FieldArtworkMarkers = memo(function FieldArtworkMarkers() {
  const { me, op } = useSyncExternalStore(
    artwork.subscribe,
    artwork.getSnapshot,
  );
  return (
    <>
      {me > 0 && (
        <span
          className={styles.srTransparent}
          data-testid="duel-field-artwork"
          data-player="me"
          data-card-code={me}
          aria-hidden
        />
      )}
      {op > 0 && (
        <span
          className={styles.srTransparent}
          data-testid="duel-field-artwork"
          data-player="op"
          data-card-code={op}
          aria-hidden
        />
      )}
    </>
  );
});
