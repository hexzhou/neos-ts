interface FieldRelationEndpoints {
  source: { uuid: string };
  target: { uuid: string };
}

type FieldRelationIndex = ReadonlyMap<string, ReadonlySet<string>>;

export const EMPTY_ACTIVE_FIELD_CARDS: ReadonlySet<string> = new Set<string>();

/** 关系结构变化时建立索引，悬停只查当前卡片。 */
export function indexFieldRelations(
  relations: readonly FieldRelationEndpoints[],
): FieldRelationIndex {
  const index = new Map<string, Set<string>>();
  const connect = (uuid: string, other: string) => {
    const cards = index.get(uuid);
    if (cards) cards.add(other);
    else index.set(uuid, new Set([uuid, other]));
  };
  for (const { source, target } of relations) {
    connect(source.uuid, target.uuid);
    connect(target.uuid, source.uuid);
  }
  return index;
}

export function activeFieldCards(
  index: FieldRelationIndex,
  inspected: string | null,
): ReadonlySet<string> {
  return (inspected && index.get(inspected)) || EMPTY_ACTIVE_FIELD_CARDS;
}
