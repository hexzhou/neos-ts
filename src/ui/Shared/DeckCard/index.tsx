import React, { memo, useMemo, useRef, useState } from "react";
import { useDrag, useDrop } from "react-dnd";
import { useSnapshot } from "valtio";

import {
  CardMeta,
  forbidden,
  forbidden_408,
  forbidden_1103,
  forbiddenFor,
} from "@/api";
import { deckPoolIssue, inDeckPool } from "@/api/deckPool";
import { useConfig } from "@/config";
import { banlistStore } from "@/stores/banlistStore";

import { Type } from "../DeckZone";
import { YgoCard } from "../YgoCard";
import {
  beginDeckDragGeometrySession,
  computeCardDropAfter,
  getDeckGridGeometry,
  invalidateDeckGridGeometryCache,
  isPointerNearCardCell,
} from "./gridGeometry";
import styles from "./index.module.scss";

const { assetsPath } = useConfig();

export interface DeckCardMouseUpEvent {
  event: React.MouseEvent;
  card: CardMeta;
  /** 标识同名卡中的具体副本，搜索结果用于拖拽源钉住定位。 */
  index?: number;
}

/** 跨区域拖放和区域内排序共用的卡片来源信息。 */
export interface DeckCardDragItem {
  value: CardMeta;
  source: Type | "search";
  index?: number;
}

/** 组卡页和Side页使用的单张卡片，增加了文字和禁限数量 */
export const DeckCard: React.FC<{
  value: CardMeta;
  source: Type | "search";
  index?: number;
  canDrag?: boolean;
  selected?: boolean;
  onReorder?: (from: number, before: number) => void;
  onMouseUp?: (event: DeckCardMouseUpEvent) => void;
  onClick?: (card: CardMeta) => void;
  onDoubleClick?: (card: CardMeta) => void;
  banlistHash?: number | null;
}> = memo(
  ({
    value: original,
    source,
    index,
    canDrag = true,
    selected: isSelected,
    onReorder,
    onMouseUp,
    onClick,
    onDoubleClick,
    banlistHash,
  }) => {
    const { environment, pool408, pool1103, selected, revision } =
      useSnapshot(banlistStore);
    const historical = banlistHash === undefined && environment === "1103";
    const pool = historical ? pool1103 : undefined;
    const historicalCard = pool?.cards.get(original.id);
    const unavailable = historical && !historicalCard;
    const value = historicalCard ?? original;
    const selectedKey = selected[environment];
    const limitCnt = useMemo(() => {
      if (banlistHash === null) return undefined;
      if (banlistHash !== undefined)
        return (
          forbidden.get(value, banlistHash) ??
          forbidden_408.get(value, banlistHash) ??
          forbidden_1103.get(value, banlistHash)
        );
      const env = banlistStore.environment;
      if (deckPoolIssue(banlistStore)) return undefined;
      if (!inDeckPool(value, banlistStore)) return 0;
      return forbiddenFor(env).get(value, undefined, env);
    }, [value, pool, pool408, environment, banlistHash, selectedKey, revision]);
    const name = unavailable ? String(value.id) : value.text.name;
    const interactive = source === "search" && !!onClick;
    const ref = useRef<HTMLDivElement>(null);
    // 浏览器在拖放结束后仍可能派发 mouseup，记录是否拖动以免误触详情。
    const dragged = useRef(false);
    const [{ isDragging }, drag] = useDrag<
      DeckCardDragItem,
      unknown,
      { isDragging: boolean }
    >({
      type: "Card",
      canDrag,
      item: () => {
        dragged.current = true;
        beginDeckDragGeometrySession();
        return { value, source, index };
      },
      end: () => {
        invalidateDeckGridGeometryCache();
      },
      collect: (monitor) => ({
        isDragging: monitor.isDragging(),
      }),
    });
    // 悬停只显示插入位置，真正放下后再改卡组，取消拖动不会改变顺序。
    const [dropAfter, setDropAfter] = useState(false);
    const dropAfterRef = useRef(false);

    const resolveDropAfter = (
      offset: { x: number; y: number } | null,
      allowRectFallback: boolean,
    ): boolean | null => {
      if (!offset) return null;

      if (index !== undefined) {
        const geometry = getDeckGridGeometry(
          ref.current?.parentElement ?? null,
        );
        if (geometry) {
          const deltaScrollX = geometry.scrollElement
            ? geometry.scrollElement.scrollLeft - geometry.scrollLeftAtCapture
            : 0;
          const deltaScrollY = geometry.scrollElement
            ? geometry.scrollElement.scrollTop - geometry.scrollTopAtCapture
            : 0;
          if (
            isPointerNearCardCell(
              geometry,
              index,
              offset.x,
              offset.y,
              deltaScrollX,
              deltaScrollY,
            )
          ) {
            // 常规悬停全程走缓存网格的 O(1) 纯算术定位，避免触屏/鼠标每帧同步回流。
            return computeCardDropAfter(
              geometry,
              index,
              offset.x,
              deltaScrollX,
            );
          }
          // 若拖拽期间外部发生布局位移，立即失效快照并走安全回退。
          invalidateDeckGridGeometryCache();
        }
      }

      if (!allowRectFallback) return null;
      const rect = ref.current?.getBoundingClientRect();
      if (!rect) return null;
      return offset.x > rect.left + rect.width / 2;
    };

    const [{ showInsertion }, drop] = useDrop<
      DeckCardDragItem,
      unknown,
      { showInsertion: boolean }
    >({
      accept: "Card",
      canDrop: (item) =>
        // 单张卡片只处理本区域排序，跨区域移动交给外层 DeckZone。
        !!onReorder &&
        item.source === source &&
        item.index !== undefined &&
        index !== undefined,
      hover: (_, monitor) => {
        if (!monitor.canDrop()) return;
        const offset = monitor.getClientOffset();
        const nextDropAfter = resolveDropAfter(offset, true);
        if (nextDropAfter !== null && nextDropAfter !== dropAfterRef.current) {
          // 仅在跨越卡片中线时更新状态，避免同一半区内重复触发重渲染。
          dropAfterRef.current = nextDropAfter;
          setDropAfter(nextDropAfter);
        }
      },
      drop: (item, monitor) => {
        const offset = monitor.getClientOffset();
        const after = resolveDropAfter(offset, true);
        if (item.index !== undefined && index !== undefined) {
          onReorder?.(item.index, index + Number(!!after));
        }
      },
      collect: (monitor) => ({
        showInsertion:
          monitor.isOver({ shallow: true }) &&
          monitor.canDrop() &&
          monitor.getItem()?.index !== index,
      }),
    });
    // 同一节点同时作为拖动来源和排序目标，保持卡片布局不变。
    drag(drop(ref));
    const [loadedCode, setLoadedCode] = useState<number | null>(null);

    return (
      <div
        className={styles.card}
        ref={ref}
        data-testid="deck-card"
        role={interactive ? "button" : undefined}
        tabIndex={interactive ? 0 : undefined}
        aria-label={interactive ? name || String(value.id) : undefined}
        onKeyDown={(event) => {
          if (!interactive || (event.key !== "Enter" && event.key !== " "))
            return;
          event.preventDefault();
          if (!event.repeat && !isDragging) onClick(value);
        }}
        data-can-drag={canDrag ? undefined : false}
        data-selected={isSelected || undefined}
        data-card-code={value.id}
        data-card-source={source}
        data-card-index={index}
        data-drop-position={
          showInsertion ? (dropAfter ? "after" : "before") : undefined
        }
        style={{ opacity: isDragging && source !== "search" ? 0.35 : 1 }}
        onMouseDown={() => (dragged.current = false)}
        onTouchStart={() => (dragged.current = false)}
        onMouseUp={(event) => {
          if (dragged.current || isDragging) return;
          onMouseUp?.({
            event,
            card: value,
            index,
          });
        }}
        onClick={() => {
          if (!dragged.current && !isDragging) onClick?.(value);
        }}
        onDoubleClick={() => onDoubleClick?.(value)}
        onContextMenu={(e) => {
          e.preventDefault();
        }}
      >
        {(unavailable || loadedCode !== value.id) && (
          <div className={styles.cardname}>{name}</div>
        )}
        {!unavailable && (
          <YgoCard
            className={styles.cardcover}
            code={value.id}
            loading={source === "search" ? "lazy" : "eager"}
            thumbnail={source === "search"}
            onLoad={() => setLoadedCode(value.id)}
            onError={() => setLoadedCode(null)}
          />
        )}
        {limitCnt !== undefined && (
          <img
            className={styles.cardlimit}
            src={`${assetsPath}/Limit0${limitCnt}.png`}
            draggable={false}
          />
        )}
      </div>
    );
  },
);
