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

import {
  activeFieldCards,
  EMPTY_ACTIVE_FIELD_CARDS,
  indexFieldRelations,
} from "./fieldActiveCards";
import { fieldRelations } from "./fieldRelations";

type Relations = ReturnType<typeof fieldRelations>;

const EMPTY_RELATIONS: Relations = [];
interface FieldRelationsContextValue {
  relations: Relations;
  activeCards: ReadonlySet<string>;
  pinned: string | null;
  inspected: string | null;
}

const FieldRelationsContext = createContext<FieldRelationsContextValue>({
  relations: EMPTY_RELATIONS,
  activeCards: EMPTY_ACTIVE_FIELD_CARDS,
  pinned: null,
  inspected: null,
});

const FieldActiveCardsContext = createContext<ReadonlySet<string>>(
  EMPTY_ACTIVE_FIELD_CARDS,
);
const FieldRelationListContext = createContext<Relations>(EMPTY_RELATIONS);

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
  relationIndex,
  children,
}: {
  relations: Relations;
  relationIndex: ReturnType<typeof indexFieldRelations>;
  children: ReactNode;
}) {
  const { hovered, pinned } = useSnapshot(fieldInspection);
  const inspected = hovered ?? pinned;
  // 无关卡片的悬停/点击被直接剪枝为 null，避免穿透唤醒全场卡片与关系徽章。
  const effectiveInspected =
    inspected !== null && relationIndex.has(inspected) ? inspected : null;
  const effectivePinned =
    pinned !== null && relationIndex.has(pinned) ? pinned : null;

  const prevActiveCardsRef = useRef(EMPTY_ACTIVE_FIELD_CARDS);
  const prevValueRef = useRef<FieldRelationsContextValue>({
    relations: EMPTY_RELATIONS,
    activeCards: EMPTY_ACTIVE_FIELD_CARDS,
    inspected: null,
    pinned: null,
  });

  const resolvedActive = activeFieldCards(relationIndex, effectiveInspected);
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
  /* eslint-disable valtio/state-snapshot-rule -- 关系两端使用同一版本的牌面快照传入纯视图组件 */
  return (
    <FieldRelationsView
      cards={inner as readonly CardType[]}
      chains={chainCards}
    >
      {children}
    </FieldRelationsView>
  );
  /* eslint-enable valtio/state-snapshot-rule */
}

export function FieldRelationsView({
  cards,
  chains,
  children,
}: {
  cards: readonly CardType[];
  chains: Parameters<typeof fieldRelations>[1];
  children: ReactNode;
}) {
  const relations = useMemo(() => {
    const computed = fieldRelations(cards, chains);
    return computed.length > 0 ? computed : EMPTY_RELATIONS;
  }, [cards, chains]);
  const relationIndex = useMemo(
    () => indexFieldRelations(relations),
    [relations],
  );

  return (
    <FieldRelationListContext.Provider value={relations}>
      <FieldRelationsInspectionBridge
        relations={relations}
        relationIndex={relationIndex}
      >
        {children}
      </FieldRelationsInspectionBridge>
    </FieldRelationListContext.Provider>
  );
}

export const useFieldRelations = () => useContext(FieldRelationsContext);
export const useFieldRelationList = () => useContext(FieldRelationListContext);

/** 仅订阅当前激活关系卡片集合，供卡牌列表跳过无关 pinned 变化。 */
export const useFieldActiveCards = () => useContext(FieldActiveCardsContext);
