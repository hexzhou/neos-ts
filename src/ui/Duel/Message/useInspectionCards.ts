import { useCallback, useMemo, useSyncExternalStore } from "react";
import { proxy, subscribe, useSnapshot } from "valtio";

import { ygopro } from "@/api";
import { CARD_QUESTION, isGraveInspectionBlocked } from "@/api/duelHints";
import { cardStore, type CardType, matStore } from "@/stores";

const noCard = proxy({} as CardType);
const noopSubscribe = () => () => {};

function subscribeToCardIdentity(listener: () => void) {
  return subscribe(cardStore, (changes) => {
    if (
      changes.some(
        ([, path]) =>
          path[0] === "inner" && (path.length < 3 || path[2] === "uuid"),
      )
    )
      listener();
  });
}

export function useLiveInspectionCard(uuid: string | null) {
  const getCard = useCallback(
    () => (uuid ? cardStore.byUuid(uuid) : undefined),
    [uuid],
  );
  const card = useSyncExternalStore(
    uuid ? subscribeToCardIdentity : noopSubscribe,
    getCard,
  );
  const view = useSnapshot(card ?? noCard);
  return card ? (view as CardType) : undefined;
}

const emptyCards: readonly CardType[] = [];

export function useInspectionZoneCards(
  zone: ygopro.CardZone | undefined,
  controller: number | undefined,
  overlaySequence?: number,
) {
  const slice = useMemo(() => {
    let current = emptyCards;
    let members = new Set<CardType>();
    let subscribed = false;
    let dirty = true;
    const matches = ({ location }: CardType) =>
      location.zone === zone &&
      location.controller === controller &&
      (overlaySequence === undefined
        ? !location.is_overlay
        : location.is_overlay && location.sequence === overlaySequence);
    return {
      getSnapshot() {
        if (subscribed && !dirty) return current;
        dirty = false;
        const next = cardStore.inner.filter(matches);
        // 墓地从上到下展示序号由大到小的卡片。
        if (zone === ygopro.CardZone.GRAVE && overlaySequence === undefined) {
          next.sort((a, b) => b.location.sequence - a.location.sequence);
        }
        if (
          next.length !== current.length ||
          next.some((card, i) => card !== current[i])
        ) {
          current = next;
          members = new Set(current);
        }
        return current;
      },
      subscribe(listener: () => void) {
        subscribed = true;
        dirty = true;
        const unsubscribe = subscribe(cardStore, (changes) => {
          if (
            !changes.some(([, path]) => {
              if (path[0] !== "inner") return false;
              if (path.length < 3 || path[2] === "uuid") return true;
              if (path[2] !== "location" || typeof path[1] !== "string")
                return false;
              const card = cardStore.inner[Number(path[1])];
              return card && (members.has(card) || matches(card));
            })
          )
            return;
          dirty = true;
          listener();
        });
        return () => {
          subscribed = false;
          unsubscribe();
        };
      },
    };
  }, [zone, controller, overlaySequence]);

  return useSyncExternalStore(slice.subscribe, slice.getSnapshot);
}

export function useGraveInspectionBlocked(
  location?: Pick<ygopro.CardLocation, "zone" | "controller">,
) {
  const zone = location?.zone;
  const controller = location?.controller;
  const getBlocked = useCallback(
    () =>
      zone !== undefined &&
      controller !== undefined &&
      isGraveInspectionBlocked({ zone, controller }, matStore),
    [zone, controller],
  );
  const subscribeToHints = useCallback(
    (listener: () => void) => {
      if (zone !== ygopro.CardZone.GRAVE) return () => {};
      return subscribe(matStore, (changes) => {
        if (
          changes.some(
            ([, [key, player, hint]]) =>
              key === "selfType" ||
              key === "observerSide" ||
              (key === "playerHints" &&
                (player === undefined || player === String(controller)) &&
                (hint === undefined || hint === String(CARD_QUESTION))),
          )
        )
          listener();
      });
    },
    [zone, controller],
  );
  return useSyncExternalStore(subscribeToHints, getBlocked);
}
