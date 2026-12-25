import {
  createContext,
  type ReactNode,
  useContext,
  useMemo,
  useRef,
} from "react";
import { useSnapshot } from "valtio";

import { cardStore, type CardType, matStore } from "@/stores";
import { fieldInspection } from "@/stores/fieldInspection";

import { fieldRelations } from "./fieldRelations";

type Relations = ReturnType<typeof fieldRelations>;

const EMPTY_RELATIONS: Relations = [];
const EMPTY_CARD_SET: ReadonlySet<string> = new Set<string>();

interface FieldRelationsContextValue {
  relations: Relations;
  activeCards: ReadonlySet<string>;
  pinned: string | null;
  inspected: string | null;
}

const FieldRelationsContext = createContext<FieldRelationsContextValue>({
  relations: EMPTY_RELATIONS,
  activeCards: EMPTY_CARD_SET,
  pinned: null,
  inspected: null,
});

const FieldActiveCardsContext =
  createContext<ReadonlySet<string>>(EMPTY_CARD_SET);

const isSameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
};

/** 隔离悬停/固定检查态，仅在当前卡片确实参与关系时才向下游传播更新。 */
function FieldRelationsInspectionBridge({
  relations,
  relatedCardUuids,
  children,
}: {
  relations: Relations;
  relatedCardUuids: ReadonlySet<string>;
  children: ReactNode;
}) {
  const { hovered, pinned } = useSnapshot(fieldInspection);
  const inspected = hovered ?? pinned;
  // 无关卡片的悬停/点击被直接剪枝为 null，避免穿透唤醒全场卡片与关系徽章。
  const effectiveInspected =
    inspected !== null && relatedCardUuids.has(inspected) ? inspected : null;
  const effectivePinned =
    pinned !== null && relatedCardUuids.has(pinned) ? pinned : null;

  const prevActiveCardsRef = useRef<ReadonlySet<string>>(EMPTY_CARD_SET);
  const prevValueRef = useRef<FieldRelationsContextValue>({
    relations: EMPTY_RELATIONS,
    activeCards: EMPTY_CARD_SET,
    inspected: null,
    pinned: null,
  });

  let resolvedActive: ReadonlySet<string> = EMPTY_CARD_SET;
  if (effectiveInspected !== null && relations.length > 0) {
    const next = new Set<string>();
    for (const { source, target } of relations) {
      if (
        source.uuid === effectiveInspected ||
        target.uuid === effectiveInspected
      ) {
        next.add(source.uuid);
        next.add(target.uuid);
      }
    }
    if (next.size > 0) resolvedActive = next;
  }
  const activeCards = isSameSet(prevActiveCardsRef.current, resolvedActive)
    ? prevActiveCardsRef.current
    : (prevActiveCardsRef.current = resolvedActive);

  const prevValue = prevValueRef.current;
  const value =
    prevValue.relations === relations &&
    prevValue.activeCards === activeCards &&
    prevValue.inspected === effectiveInspected &&
    prevValue.pinned === effectivePinned
      ? prevValue
      : (prevValueRef.current = {
          relations,
          activeCards,
          inspected: effectiveInspected,
          pinned: effectivePinned,
        });

  return (
    <FieldActiveCardsContext.Provider value={activeCards}>
      <FieldRelationsContext.Provider value={value}>
        {children}
      </FieldRelationsContext.Provider>
    </FieldActiveCardsContext.Provider>
  );
}

/** 全场只计算一次结构关系数据；悬停态由子桥接层独立订阅并做相关性裁剪。 */
export function FieldRelationsProvider({ children }: { children: ReactNode }) {
  const { inner } = useSnapshot(cardStore);
  const { chainCards } = useSnapshot(matStore);

  const { relations, relatedCardUuids } = useMemo(() => {
    // eslint-disable-next-line valtio/state-snapshot-rule -- 渲染派生值必须使用同一版本的快照。
    const computed = fieldRelations(inner as readonly CardType[], chainCards);
    if (computed.length === 0) {
      return {
        relations: EMPTY_RELATIONS,
        relatedCardUuids: EMPTY_CARD_SET,
      };
    }
    const uuids = new Set<string>();
    for (const { source, target } of computed) {
      uuids.add(source.uuid);
      uuids.add(target.uuid);
    }
    return {
      relations: computed,
      relatedCardUuids: uuids as ReadonlySet<string>,
    };
  }, [inner, chainCards]);

  return (
    <FieldRelationsInspectionBridge
      relations={relations}
      relatedCardUuids={relatedCardUuids}
    >
      {children}
    </FieldRelationsInspectionBridge>
  );
}

export const useFieldRelations = () => useContext(FieldRelationsContext);

/** 仅订阅当前激活关系卡片集合，供卡牌列表跳过无关 pinned 变化。 */
export const useFieldActiveCards = () => useContext(FieldActiveCardsContext);
