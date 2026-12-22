import { useEffect } from "react";
import { useSnapshot } from "valtio";

import { revealState } from "@/service/duel/decisions";
import { Button } from "@/ui/controls";
import { YgoCard } from "@/ui/Shared";

import { showCardModal } from "../CardModal";
import { NeosModal } from "../NeosModal";
import styles from "./index.module.scss";

export const ConfirmCardsModal = () => {
  const { request, cards } = useSnapshot(revealState);
  useEffect(() => () => revealState.request?.cancel(), []);
  const submit = request?.submit;
  return (
    <NeosModal
      movable
      rootClassName="duel-card-confirm"
      title={`确认卡片：${cards.length} 张`}
      open={!!request}
      width="min(612px, calc(100vw - 24px))"
      closable={false}
      keyboard={false}
      footer={
        <Button
          type="primary"
          data-testid="duel-confirm-cards-finish"
          onClick={() => submit?.(true)}
        >
          完成
        </Button>
      }
    >
      <div className={styles.cards} data-testid="duel-confirm-cards-modal">
        {cards.map((card) => (
          <button
            type="button"
            key={card.uuid}
            className={styles.card}
            data-testid="duel-confirm-card"
            data-card-code={card.meta.id}
            aria-label={card.meta.text.name || `卡片 ${card.meta.id}`}
            onClick={() => showCardModal(card)}
          >
            <YgoCard code={card.meta.id} />
          </button>
        ))}
      </div>
    </NeosModal>
  );
};

export { displayConfirmCardsModal } from "@/service/duel/decisions";
