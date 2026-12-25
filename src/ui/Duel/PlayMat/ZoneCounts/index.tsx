import { useSnapshot } from "valtio";

import { ygopro } from "@/api";
import { cardStore, isMe, matStore } from "@/stores";

import styles from "./index.module.scss";
import { countZoneCards, type PlayerZoneCounts } from "./perfHelpers";

const zones: readonly {
  zone: ygopro.CardZone;
  key: keyof PlayerZoneCounts;
  name: string;
}[] = [
  { zone: ygopro.CardZone.DECK, key: "deck", name: "主卡组" },
  { zone: ygopro.CardZone.EXTRA, key: "extra", name: "额外卡组" },
  { zone: ygopro.CardZone.GRAVE, key: "grave", name: "墓地" },
  { zone: ygopro.CardZone.REMOVED, key: "removed", name: "除外" },
];

export const ZoneCounts = () => {
  const { inner } = useSnapshot(cardStore);
  const view = useSnapshot(matStore);
  // 单遍 O(N) 统计全部 8 个区域计数，避免每次渲染执行 8 遍过滤分配临时数组。
  const counts = countZoneCards(inner);

  return (
    <div className={styles.counts}>
      {([0, 1] as const).map((controller) => {
        const own = isMe(controller, view);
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
                  aria-label={`${own ? "我方" : "对方"}${name} ${count} 张`}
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
