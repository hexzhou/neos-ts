import type { CardType } from "@/stores";

import { faceupField } from "./fieldGeometry";

/** 标记和连线共用顺序，确保关系两端的编号一致。 */
export function fieldRelations(
  cards: readonly CardType[],
  chains: readonly {
    code: number;
    cardUuid?: string;
    targets?: readonly string[];
  }[] = [],
  cardByUuid?: ReadonlyMap<string, CardType>,
) {
  const all = cardByUuid ?? new Map(cards.map((card) => [card.uuid, card]));
  const counts = { equip: 0, target: 0 };
  const relations: {
    source: CardType;
    target: CardType;
    kind: "equip" | "target" | "chain";
    number: number;
  }[] = [];
  for (const source of cards) {
    if (!faceupField(source)) continue;
    if (source.equipTarget) {
      const target = all.get(source.equipTarget);
      if (target && target !== source && faceupField(target)) {
        relations.push({
          source,
          target,
          kind: "equip",
          number: ++counts.equip,
        });
      }
    }
    if (!source.effectTargets?.length) continue;
    for (const uuid of new Set(source.effectTargets)) {
      const target = all.get(uuid);
      if (target && target !== source && faceupField(target)) {
        relations.push({
          source,
          target,
          kind: "target",
          number: ++counts.target,
        });
      }
    }
  }
  chains.forEach((entry, index) => {
    const source = entry.cardUuid ? all.get(entry.cardUuid) : undefined;
    if (!source || source.code !== entry.code || !entry.targets?.length) return;
    for (const uuid of new Set(entry.targets)) {
      const target = all.get(uuid);
      if (target && target !== source)
        relations.push({ source, target, kind: "chain", number: index + 1 });
    }
  });
  return relations;
}
