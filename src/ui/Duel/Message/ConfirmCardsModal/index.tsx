import { useEffect, useState } from "react";
import { useSnapshot } from "valtio";

import { revealState } from "@/service/duel/decisions";
import { Button } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";
import { YgoCard } from "@/ui/Shared";

import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { showCardModal } from "../CardModal";
import { NeosModal } from "../NeosModal";
import styles from "./index.module.scss";

export const ConfirmCardsModal = () => {
  const { request } = useSnapshot(revealState);
  useEffect(() => () => revealState.request?.cancel(), []);
  return request ? <ConfirmCardsContent /> : null;
};

function ConfirmCardsContent() {
  const { request, cards } = useSnapshot(revealState);
  const [inspecting, setInspecting] = useState<number>();
  const requestId = request?.id;
  const inspected = requestId !== undefined && inspecting === requestId;
  useDuelOverlayFlag("data-duel-confirm-inspecting", inspected);
  const submit = request?.submit;
  return (
    <NeosModal
      movable
      cardPrompt="confirm"
      title={i18next.t("Duel:ConfirmCards", { count: cards.length })}
      open={!!request}
      className={styles.modal}
      rootClassName="duel-card-confirm"
      width="var(--confirm-width, min(612px, calc(100vw - 24px)))"
      closable={false}
      keyboard={false}
      footer={
        <Button
          type="primary"
          data-testid="duel-confirm-cards-finish"
          onClick={() => submit?.(true)}
        >
          {i18next.t("Match:Done")}
        </Button>
      }
    >
      <div
        className={styles.cards}
        data-count={cards.length}
        data-testid="duel-confirm-cards-modal"
      >
        {cards.map((card, index) => (
          <button
            type="button"
            key={card.uuid}
            className={styles.card}
            data-testid="duel-confirm-card"
            data-card-code={card.meta.id}
            aria-label={
              card.meta.text.name ||
              i18next.t("Match:AIPreviewCard", { code: card.meta.id })
            }
            onClick={() => {
              setInspecting(requestId);
              showCardModal(card);
            }}
          >
            <YgoCard
              code={card.meta.id}
              loading={index >= 12 ? "lazy" : undefined}
            />
          </button>
        ))}
      </div>
    </NeosModal>
  );
}

export { displayConfirmCardsModal } from "@/service/duel/decisions";
