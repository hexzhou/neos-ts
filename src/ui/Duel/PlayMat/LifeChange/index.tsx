import { useEffect } from "react";
import { createPortal } from "react-dom";
import { useSnapshot } from "valtio";

import { duelAnimation, presentationDuration } from "@/infra/duelAnimation";
import {
  LIFE_CHANGE_DURATION,
  lifeChange,
  mountLifeChange,
} from "@/infra/lifeChangePresentation";
import { getPortalRoot } from "@/ui/controls/portalRoot";

import styles from "./index.module.scss";

export {
  displayLifeChange,
  LIFE_CHANGE_DURATION,
} from "@/infra/lifeChangePresentation";

export const LifeChange = () => {
  const { change } = useSnapshot(lifeChange);
  useEffect(mountLifeChange, []);

  if (!change) return null;
  const recovering = change.amount > 0;
  return createPortal(
    <div
      key={change.id}
      className={styles.effect}
      data-testid="duel-life-change"
      data-player={change.player}
      data-kind={
        change.source === "cost" ? "cost" : recovering ? "recover" : "damage"
      }
      data-amount={change.amount}
      style={{
        animationDuration: `${presentationDuration(LIFE_CHANGE_DURATION)}ms`,
      }}
    >
      {!recovering && change.source !== "cost" && (
        <div
          className={styles.impact}
          data-testid="duel-life-damage-flash"
          style={{
            animationDuration: `${presentationDuration(
              duelAnimation.life.flash,
            )}ms`,
          }}
        />
      )}
      <div className={styles.anchor}>
        <strong className={styles.number} role="status">
          {recovering ? "+" : "−"}
          {Math.abs(change.amount)}
        </strong>
      </div>
    </div>,
    getPortalRoot(),
  );
};
