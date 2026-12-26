import { useSnapshot } from "valtio";

import { ygopro } from "@/api";
import { cardStore, isMe, matStore } from "@/stores";
import i18next from "@/ui/I18N/resources";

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

export const ZoneCounts = () => {
  const { inner } = useSnapshot(cardStore);
  const { selfType } = useSnapshot(matStore);
  selfType;
  // 单遍 O(N) 统计全部 8 个区域计数，避免每次渲染执行 8 遍过滤分配临时数组。
  const counts = countZoneCards(inner);
  const ownSide = i18next.t("Menu:HistoryOwn");
  const otherSide = i18next.t("Menu:HistoryOther");

  return (
    <div className={styles.counts}>
      {([0, 1] as const).map((controller) => {
        const own = isMe(controller);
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
};
