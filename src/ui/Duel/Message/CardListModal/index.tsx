import React from "react";
import { proxy, useSnapshot } from "valtio";

import { getCardDisplayName, ygopro } from "@/api";
import { isGraveInspectionBlocked } from "@/api/duelHints";
import { cardStore, CardType, matStore } from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { Drawer } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";
import { YgoCard } from "@/ui/Shared";

import { cancelOnRightClick } from "../../cancelOnRightClick";
import { focusReader } from "../../useDecisionPriority";
import { CardHints } from "../CardHints";
import { showCardModal, useInspectionDrawer } from "../CardModal";
import styles from "./index.module.scss";

const DRAWER_WIDTH = "168px";

const defaultStore = {
  zone: ygopro.CardZone.HAND,
  controller: 0,
  monster: {} as CardType,
  isOpen: false,
  isZone: true,
};

const store = proxy({ ...defaultStore });
registerDuelDialogReset(() => Object.assign(store, defaultStore));

function collectZoneCards(
  cards: readonly CardType[],
  zone: ygopro.CardZone,
  controller: number,
): CardType[] {
  const zoneCards: CardType[] = [];
  for (const card of cards) {
    if (
      card.location.zone === zone &&
      card.location.controller === controller &&
      !card.location.is_overlay
    ) {
      zoneCards.push(card);
    }
  }
  // 与 MDPRO3 一致：墓地从上到下展示序号由大到小的卡片。
  if (zone === ygopro.CardZone.GRAVE) {
    zoneCards.sort((a, b) => b.location.sequence - a.location.sequence);
  }
  return zoneCards;
}

function collectOverlayCards(
  cards: readonly CardType[],
  monsterLocation?: CardType["location"],
): CardType[] {
  if (!monsterLocation) return [];
  const overlayCards: CardType[] = [];
  for (const card of cards) {
    if (
      card.location.zone === monsterLocation.zone &&
      card.location.controller === monsterLocation.controller &&
      card.location.sequence === monsterLocation.sequence &&
      card.location.is_overlay
    ) {
      overlayCards.push(card);
    }
  }
  return overlayCards;
}

export const CardListModal = () => {
  const { isOpen, isZone } = useSnapshot(store);
  const { everOpened, mountedOrVisible, afterOpenChange } =
    useInspectionDrawer(isOpen);
  if (!everOpened) return null;
  const handleOkOrCancel = () => {
    store.isOpen = false;
  };

  return (
    <Drawer
      rootClassName={`duel-side-drawer duel-translucent-drawer duel-inspection-list ${styles.drawer}`}
      data-testid="duel-card-list-drawer"
      open={isOpen}
      afterOpenChange={afterOpenChange}
      onClose={handleOkOrCancel}
      drawerRender={(node) => (
        <div
          style={{ display: "contents" }}
          onContextMenu={cancelOnRightClick(handleOkOrCancel)}
        >
          {node}
        </div>
      )}
      title={
        isZone ? i18next.t("Duel:ZoneCards") : i18next.t("Menu:HistoryMaterial")
      }
      width={DRAWER_WIDTH}
      style={{ maxHeight: "100%" }}
      mask={false}
    >
      {mountedOrVisible && <CardListModalContent />}
    </Drawer>
  );
};

const CardListModalContent = () => {
  const { zone, monster, isZone, controller } = useSnapshot(store);
  const { inner } = useSnapshot(cardStore);
  const duelState = useSnapshot(matStore);
  const graveBlocked = isGraveInspectionBlocked(
    { zone, controller },
    duelState,
  );
  const cardList = isZone
    ? collectZoneCards(inner as readonly CardType[], zone, controller)
    : collectOverlayCards(inner as readonly CardType[], monster.location);

  return graveBlocked ? (
    <p data-testid="grave-inspection-blocked">
      {i18next.t("Duel:GraveBlocked")}
    </p>
  ) : (
    <div className={styles.entries}>
      {cardList.map((card) => {
        const { name, renamed } = getCardDisplayName(
          card.meta,
          card.originalData,
        );
        return (
          <button
            key={card.uuid}
            type="button"
            className={styles.card}
            data-testid="duel-card-list-entry"
            data-card-uuid={card.uuid}
            onClick={() => showCardModal(card)}
          >
            <YgoCard code={card.code} targeted={card.targeted} width="100%" />
            {card.code > 0 && (
              <>
                <span className={styles.name}>{card.meta.text.name}</span>
                {renamed && <span className={styles.renamed}>({name})</span>}
                <CardHints card={card as CardType} showSummonStatus />
              </>
            )}
          </button>
        );
      })}
    </div>
  );
};

export const displayCardListModal = ({
  isZone,
  monster,
  zone,
  controller,
}: Partial<Omit<typeof defaultStore, "isOpen">>) => {
  focusReader("inspection-list");
  store.isOpen = true;
  store.isZone = isZone ?? false;
  monster && (store.monster = monster);
  zone !== undefined && (store.zone = zone);
  controller !== undefined && (store.controller = controller);
};
