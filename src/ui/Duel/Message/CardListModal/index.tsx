import { memo } from "react";
import { proxy, useSnapshot } from "valtio";

import { fetchCardReadonly, getCardDisplayName, ygopro } from "@/api";
import type { CardType } from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { Drawer } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";
import { YgoCard } from "@/ui/Shared";

import { cancelOnRightClick } from "../../cancelOnRightClick";
import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { focusReader } from "../../useDecisionPriority";
import { useDuelDrawerPresence } from "../../useDuelDrawerPresence";
import { CardHints, useChainHintIndex } from "../CardHints";
import { showCardModal } from "../CardModal";
import {
  useGraveInspectionBlocked,
  useInspectionZoneCards,
} from "../useInspectionCards";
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

export const CardListModal = () => {
  const { isOpen, isZone } = useSnapshot(store);
  useDuelOverlayFlag("data-duel-inspection-list-open", isOpen);
  const { present, afterOpenChange } = useDuelDrawerPresence(isOpen);
  if (!present) return null;
  const handleOkOrCancel = () => {
    store.isOpen = false;
  };

  return (
    <Drawer
      rootClassName={`duel-side-drawer duel-translucent-drawer duel-inspection-list ${styles.drawer}`}
      data-testid="duel-card-list-drawer"
      open={isOpen}
      deferFocus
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
      <CardListModalContent />
    </Drawer>
  );
};

const noChainHints = [] as const;
type ChainHints = NonNullable<
  React.ComponentProps<typeof CardHints>["chainHints"]
>;

const CardListModalContent = () => {
  const hints = useChainHintIndex();
  const { zone, monster, isZone, controller } = useSnapshot(store);
  const graveBlocked = useGraveInspectionBlocked({ zone, controller });
  const location = isZone ? undefined : monster.location;
  const cardList = useInspectionZoneCards(
    graveBlocked ? undefined : isZone ? zone : location?.zone,
    isZone ? controller : location?.controller,
    location?.sequence,
  );

  return graveBlocked ? (
    <p data-testid="grave-inspection-blocked">
      {i18next.t("Duel:GraveBlocked")}
    </p>
  ) : (
    <div className={styles.entries}>
      {cardList.map((card) => (
        <CardListEntry
          key={card.uuid}
          card={card}
          chainHints={hints?.get(card.uuid) ?? noChainHints}
        />
      ))}
    </div>
  );
};

const CardListEntry = memo(function CardListEntry({
  card,
  chainHints,
}: {
  card: CardType;
  chainHints: ChainHints;
}) {
  const view = useSnapshot(card) as CardType;
  const meta =
    view.meta.text.name || !view.code
      ? view.meta
      : fetchCardReadonly(view.code);
  const { name, renamed } = getCardDisplayName(meta, view.originalData);
  return (
    <button
      type="button"
      className={styles.card}
      data-testid="duel-card-list-entry"
      data-card-uuid={view.uuid}
      onClick={() => showCardModal(view)}
    >
      <YgoCard code={view.code} targeted={view.targeted} width="100%" />
      {view.code > 0 && (
        <>
          <span className={styles.name}>{meta.text.name}</span>
          {renamed && <span className={styles.renamed}>({name})</span>}
          <CardHints card={view} showSummonStatus chainHints={chainHints} />
        </>
      )}
    </button>
  );
});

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
