import { memo, useMemo, useSyncExternalStore } from "react";
import { proxy, snapshot, subscribe, useSnapshot } from "valtio";

import { fetchCardReadonly, getCardDisplayName, ygopro } from "@/api";
import { cardStore, type CardType } from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { NativeDuelDrawer } from "@/ui/controls/NativeDuelDrawer";
import i18next from "@/ui/I18N/resources";
import { YgoCard } from "@/ui/Shared";

import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { focusReader, useTouchDuelLayout } from "../../useDecisionPriority";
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
  useDuelOverlayFlag(
    "data-duel-inspection-list-open",
    useTouchDuelLayout() !== null && isOpen,
  );
  if (!isOpen) return null;
  const handleOkOrCancel = () => {
    store.isOpen = false;
  };

  return (
    <NativeDuelDrawer
      rootClassName={`duel-side-drawer duel-translucent-drawer duel-inspection-list ${styles.drawer}`}
      data-testid="duel-card-list-drawer"
      open
      onClose={handleOkOrCancel}
      title={
        isZone ? i18next.t("Duel:ZoneCards") : i18next.t("Menu:HistoryMaterial")
      }
      width={DRAWER_WIDTH}
    >
      <CardListModalContent />
    </NativeDuelDrawer>
  );
};

const noChainHints = [] as const;
type ChainHints = NonNullable<
  React.ComponentProps<typeof CardHints>["chainHints"]
>;

const watchEntries = (notify: () => void) => subscribe(cardStore, notify);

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

  // 一个订阅保留实时改名、指示物和目标标记；快照未变化的行沿用原引用。
  const readEntries = useMemo(() => {
    let last: readonly CardType[] = [];
    return () => {
      const next = cardList.map((card) => snapshot(card) as CardType);
      if (
        last.length !== next.length ||
        next.some((entry, i) => entry !== last[i])
      )
        last = next;
      return last;
    };
  }, [cardList]);
  const entries = useSyncExternalStore(watchEntries, readEntries);
  return graveBlocked ? (
    <p data-testid="grave-inspection-blocked">
      {i18next.t("Duel:GraveBlocked")}
    </p>
  ) : (
    <div className={styles.entries}>
      {entries.map((card, index) => (
        <CardListEntry
          key={card.uuid}
          card={card}
          lazy={index >= 16}
          chainHints={hints?.get(card.uuid) ?? noChainHints}
        />
      ))}
    </div>
  );
};

const CardListEntry = memo(function CardListEntry({
  card: view,
  lazy,
  chainHints,
}: {
  card: CardType;
  lazy: boolean;
  chainHints: ChainHints;
}) {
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
      onClick={() => showCardModal(cardStore.byUuid(view.uuid) ?? view)}
    >
      <YgoCard
        loading={lazy ? "lazy" : undefined}
        code={view.code}
        targeted={view.targeted}
        width="100%"
      />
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
