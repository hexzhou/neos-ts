import { memo, useEffect, useSyncExternalStore } from "react";
import { subscribe } from "valtio";

import { ygopro } from "@/api";
import { getUIContainer } from "@/container/compat";
import { cardStore, type CardType, InteractType } from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { fieldInteraction } from "@/stores/fieldCards";
import {
  type FastMenuItem,
  FastMenuOverlay,
} from "@/ui/controls/FastMenuOverlay";

import { interactTypeToIcon, interactTypeToString } from "../../utils";
import { isRestoringReplayBoard } from "./anchorBoard";
import type { PixiDuelAnimator } from "./animator";
import styles from "./index.module.scss";

const { EXTRA, GRAVE, HAND, MZONE, REMOVED, SZONE } = ygopro.CardZone;

interface CardMenu {
  uuid: string;
  location: CardType["location"];
  anchor: HTMLDivElement;
  getAnchorBounds: () =>
    | Pick<DOMRect, "left" | "right" | "top" | "bottom">
    | undefined;
  keyboard: boolean;
  items: FastMenuItem[];
}

function actionChoices(card: CardType) {
  const { zone, controller, is_overlay } = card.location;
  if (is_overlay) return [];
  const targets =
    zone === MZONE || zone === SZONE || zone === HAND
      ? [card]
      : zone === EXTRA || zone === GRAVE || zone === REMOVED
      ? cardStore.at(zone, controller)
      : [];
  return targets.length
    ? getUIContainer().context.matStore.activeActions.options(targets)
    : [];
}

export function createCardActionMenu(animator: PixiDuelAnimator) {
  let current: CardMenu | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: CardMenu | null) => {
    current?.anchor.setAttribute("aria-expanded", "false");
    current = next;
    next?.anchor.setAttribute("aria-expanded", "true");
    // Snap the lifted hand before the popup reads its trigger rectangle.
    animator.setMenuOpenCard(next?.uuid ?? null);
    for (const notify of listeners) notify();
  };
  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    getSnapshot: () => current,
    close(menu = current) {
      if (current !== null && current === menu) publish(null);
    },
    closeCard(uuid: string) {
      if (current?.uuid === uuid) publish(null);
    },
    toggle(uuid: string, anchor: HTMLDivElement, keyboard = false) {
      if (fieldInteraction.click || isRestoringReplayBoard()) return false;
      if (current?.uuid === uuid) {
        publish(null);
        return true;
      }
      const card = cardStore.byUuid(uuid);
      if (!card) return false;
      const choices = actionChoices(card);
      if (!choices.length) return false;
      const items: FastMenuItem[] = choices.map((choice, key) => ({
        key,
        "data-testid": `duel-action-${InteractType[
          choice.interactType
        ].toLowerCase()}`,
        "data-action-type": InteractType[choice.interactType],
        "data-action-card-count": choice.cards.length,
        "data-action-response": choice.response,
        "data-action-response-source": choice.responseSource,
        label: interactTypeToString(choice.interactType),
        icon: interactTypeToIcon(choice.interactType),
        onClick: () => {
          void choice.choose();
        },
      }));
      publish({
        uuid,
        anchor,
        getAnchorBounds: () => animator.cardMenuBounds(uuid, anchor),
        keyboard,
        location: { ...card.location },
        items,
      });
      return true;
    },
  };
}

export type CardActionMenuStore = ReturnType<typeof createCardActionMenu>;

const isOtherCardTrigger = (target: Element) =>
  !!target.closest('[data-testid="duel-card"] [aria-haspopup="menu"]');

export const CardActionMenuOverlay = memo(function CardActionMenuOverlay({
  store,
}: {
  store: CardActionMenuStore;
}) {
  const menu = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useEffect(() => {
    const unregister = registerDuelDialogReset(() => store.close());
    return () => {
      unregister();
      store.close();
    };
  }, [store]);
  useEffect(() => {
    if (!menu) return;
    const validate = () => {
      const card = cardStore.byUuid(menu.uuid);
      const loc = card?.location;
      const original = menu.location;
      if (
        fieldInteraction.click ||
        !menu.anchor.isConnected ||
        !card ||
        !loc ||
        loc.controller !== original.controller ||
        loc.zone !== original.zone ||
        loc.sequence !== original.sequence ||
        loc.position !== original.position ||
        loc.is_overlay !== original.is_overlay ||
        !actionChoices(card).length
      )
        store.close(menu);
    };
    const offCards = subscribe(cardStore, validate);
    const offField = subscribe(fieldInteraction, validate);
    return () => {
      offCards();
      offField();
    };
  }, [menu, store]);
  if (!menu) return null;
  return (
    <FastMenuOverlay
      anchor={menu.anchor}
      getAnchorBounds={menu.getAnchorBounds}
      keyboard={menu.keyboard}
      items={menu.items}
      onClose={() => store.close(menu)}
      className={styles.dropdown}
      keepOpenOnPointerDown={isOtherCardTrigger}
      arrow
    />
  );
});
