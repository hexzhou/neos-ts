import { memo, useSyncExternalStore } from "react";
import { subscribe } from "valtio";

import { ygopro } from "@/api";
import { cardStore, isMe, matStore } from "@/stores";
import i18next from "@/ui/I18N/resources";

import { createPublishedDuelSource, watchFields } from "../publishedDuel";
import styles from "./index.module.scss";
import { countZoneCards, type PlayerZoneCounts } from "./perfHelpers";

const zones: readonly {
  zone: ygopro.CardZone;
  key: keyof PlayerZoneCounts;
  name: string;
}[] = [
  { zone: ygopro.CardZone.DECK, key: "deck", name: "Duel:Main" },
  { zone: ygopro.CardZone.EXTRA, key: "extra", name: "Duel:Extra" },
  { zone: ygopro.CardZone.GRAVE, key: "grave", name: "Duel:Grave" },
  { zone: ygopro.CardZone.REMOVED, key: "removed", name: "Duel:Banished" },
];

const controllers = [0, 1] as const;
let previous:
  | { counts: ReturnType<typeof countZoneCards>; me: 0 | 1 }
  | undefined;
const publishedCounts = createPublishedDuelSource(
  () => {
    const counts = countZoneCards(cardStore.inner);
    const me = isMe(0) ? 0 : 1;
    if (
      previous?.me === me &&
      controllers.every((side) =>
        zones.every(
          ({ key }) => previous!.counts[side][key] === counts[side][key],
        ),
      )
    )
      return previous;
    return (previous = { counts, me });
  },
  (notify) => {
    const offCards = subscribe(cardStore, (ops) => {
      if (
        ops.some(
          ([, [field, , key, locationField]]) =>
            field === "inner" &&
            (key === undefined ||
              (key === "location" &&
                locationField !== "position" &&
                locationField !== "sequence")),
        )
      )
        notify();
    });
    const offView = watchFields(matStore, ["selfType", "observerSide"], notify);
    return () => {
      offCards();
      offView();
    };
  },
);

export const ZoneCounts = memo(function ZoneCounts() {
  const { counts, me } = useSyncExternalStore(
    publishedCounts.subscribe,
    publishedCounts.getSnapshot,
  );
  const ownSide = i18next.t("Menu:HistoryOwn");
  const otherSide = i18next.t("Menu:HistoryOther");

  return (
    <div className={styles.counts}>
      {controllers.map((controller) => {
        const own = controller === me;
        const side = own ? ownSide : otherSide;
        const playerCounts = counts[controller];
        return (
          <div key={controller} data-player={own ? "me" : "op"}>
            {zones.map(({ zone, key, name }) => {
              const count = playerCounts[key];
              return (
                <span
                  key={zone}
                  className={styles.number}
                  data-testid="duel-zone-count"
                  data-controller={controller}
                  data-zone={ygopro.CardZone[zone]}
                  data-empty={count === 0}
                  aria-label={i18next.t("Duel:ZoneCount", {
                    side,
                    zone: i18next.t(name),
                    count,
                  })}
                >
                  {count}
                </span>
              );
            })}
          </div>
        );
      })}
    </div>
  );
});
