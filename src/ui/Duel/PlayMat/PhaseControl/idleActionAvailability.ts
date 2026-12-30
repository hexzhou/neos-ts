import { subscribe } from "valtio/vanilla";

interface IdleActionCards {
  readonly inner: readonly {
    readonly idleInteractivities: readonly unknown[];
  }[];
}

export function createIdleActionAvailability(cards: IdleActionCards) {
  const getSnapshot = () =>
    cards.inner.some((card) => card.idleInteractivities.length > 0);

  return {
    getSnapshot,
    subscribe(listener: () => void) {
      let previous = getSnapshot();
      return subscribe(cards, (operations) => {
        // Moving a card, changing its stats, and toggling a selection cannot
        // change the phase hint. Recheck only after a card or its actions change.
        if (
          !operations.some(
            ([, path]) =>
              path[0] === "inner" &&
              (path.length < 3 || path[2] === "idleInteractivities"),
          )
        )
          return;
        const next = getSnapshot();
        if (next !== previous) {
          previous = next;
          listener();
        }
      });
    },
  };
}
