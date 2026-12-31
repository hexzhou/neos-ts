import { useVirtualizer } from "@tanstack/react-virtual";
import classNames from "classnames";
import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useDragDropManager } from "react-dnd";
import { useTranslation } from "react-i18next";
import { subscribe } from "valtio";

import { CardMeta } from "@/api";
import type { Relation } from "@/api/relatedCards";
import { Pagination } from "@/ui/controls";
import {
  DeckCard,
  DeckCardDragItem,
  DeckCardMouseUpEvent,
  DeckCardRulesProvider,
  IconFont,
} from "@/ui/Shared";

import { showSelectedCard } from "../..";
import { editDeckStore } from "../../store";
import { useAddCard } from "../../useAddCard";
import { primaryZone } from "../../utils";
import styles from "./index.module.scss";
import {
  computeVirtualGridMetrics,
  extractPinnedVirtualRange,
  isPinnedRowOffscreen,
  type VirtualGridMetrics,
  type VirtualGridRange,
} from "./virtualGrid";

const ITEMS_PER_PAGE = 196;
const MIN_CARD_WIDTH_REM = 5;
const GRID_GAP_REM = 0.625;
const VIRTUAL_OVERSCAN = 1;
const EMPTY_GRID: VirtualGridMetrics = {
  columns: 1,
  cardWidth: 0,
  cardHeight: 0,
  gap: 0,
};

function getRootFontSize(): number {
  if (typeof window === "undefined") return 16;
  const parsed = parseFloat(
    window.getComputedStyle(document.documentElement).fontSize,
  );
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 16;
}

function measureMetricsFromWidth(contentWidth: number): VirtualGridMetrics {
  const remPx = getRootFontSize();
  return computeVirtualGridMetrics(
    contentWidth,
    MIN_CARD_WIDTH_REM * remPx,
    GRID_GAP_REM * remPx,
  );
}

/** 搜索区的搜索结果，接入按行虚拟网格与活跃拖拽源钉住保活。 */
export const CardResults: React.FC<{
  active: boolean;
  guideAdd: boolean;
  results: readonly CardMeta[];
  reasons?: ReadonlyMap<number, Relation>;
  scrollToTop: () => void;
  getScrollElement: () => HTMLElement | null;
}> = memo(
  ({ active, guideAdd, results, reasons, scrollToTop, getScrollElement }) => {
    const { t } = useTranslation("CardDetails");
    const add = useAddCard();
    const dragDropManager = useDragDropManager();
    const [pagination, setPagination] = useState({ results, page: 1 });
    const currentPage =
      active && pagination.results === results ? pagination.page : 1;
    if (pagination.results !== results || (!active && pagination.page !== 1)) {
      setPagination({ results, page: 1 });
    }

    const totals = useMemo(() => {
      const counts = new Map<Relation, number>();
      for (const reason of reasons?.values() ?? [])
        counts.set(reason, (counts.get(reason) ?? 0) + 1);
      return counts;
    }, [reasons]);

    const currentData = useMemo(() => {
      const startIndex = (currentPage - 1) * ITEMS_PER_PAGE;
      return results.slice(startIndex, startIndex + ITEMS_PER_PAGE);
    }, [results, currentPage]);

    const currentDataRef = useRef(currentData);
    currentDataRef.current = currentData;

    const listContainerRef = useRef<HTMLDivElement>(null);
    const [metrics, setMetrics] = useState(EMPTY_GRID);
    const measured = metrics.cardHeight > 0;

    // 只用一次真实的内容尺寸铺行，避免先铺估算网格再强制读取布局。
    useLayoutEffect(() => {
      const container = listContainerRef.current;
      if (!container) return;

      const updateFromWidth = (contentWidth: number) => {
        if (contentWidth <= 0) return;
        const next = measureMetricsFromWidth(contentWidth);
        setMetrics((prev) => {
          if (
            prev.columns === next.columns &&
            Math.abs(prev.cardHeight - next.cardHeight) < 0.5 &&
            Math.abs(prev.gap - next.gap) < 0.5
          ) {
            return prev;
          }
          return next;
        });
      };

      if (typeof ResizeObserver !== "function") {
        const style = window.getComputedStyle(container);
        const padding =
          (parseFloat(style.paddingLeft) || 0) +
          (parseFloat(style.paddingRight) || 0);
        updateFromWidth(container.clientWidth - padding);
        return;
      }
      const observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        updateFromWidth(entry.contentRect.width);
      });
      observer.observe(container);
      return () => observer.disconnect();
    }, [results.length > 0]);

    // 监听 react-dnd 拖拽状态，记录正在从搜索区拖出的卡片页内索引。
    const [activeSearchIndex, setActiveSearchIndex] = useState<number | null>(
      null,
    );
    useEffect(() => {
      const monitor = dragDropManager.getMonitor();
      const syncActiveDrag = () => {
        if (!monitor.isDragging()) {
          setActiveSearchIndex(null);
          return;
        }
        const item = monitor.getItem() as DeckCardDragItem | null;
        if (item?.source !== "search") {
          setActiveSearchIndex(null);
          return;
        }
        if (typeof item.index === "number" && item.index >= 0) {
          setActiveSearchIndex(item.index);
          return;
        }
        const fallbackIndex = currentDataRef.current.findIndex(
          (card) => card.id === item.value?.id,
        );
        setActiveSearchIndex(fallbackIndex >= 0 ? fallbackIndex : null);
      };

      syncActiveDrag();
      return monitor.subscribeToStateChange(syncActiveDrag);
    }, [dragDropManager]);

    const [exampleIndex, setExampleIndex] = useState(-1);
    useEffect(() => {
      if (!guideAdd) return;
      const update = () => {
        const eligible = (card: CardMeta) =>
          editDeckStore.canAdd(card, primaryZone(card), "search").result;
        const main = currentData.findIndex(
          (card) => primaryZone(card) === "main" && eligible(card),
        );
        setExampleIndex(main >= 0 ? main : currentData.findIndex(eligible));
      };
      update();
      return subscribe(editDeckStore, update);
    }, [guideAdd, currentData]);
    const example = guideAdd ? currentData[exampleIndex] : undefined;
    const exampleRow = example
      ? Math.floor(exampleIndex / metrics.columns)
      : null;

    // 分组从新行开始，标题与首行一起测量；普通检索仍使用等高行。
    const groups = useMemo(() => {
      if (!reasons || !measured) return;
      const rows: { start: number; end: number; heading?: Relation }[] = [];
      for (let start = 0; start < currentData.length; ) {
        const reason = reasons.get(currentData[start].id);
        const heading =
          !start || reasons.get(currentData[start - 1].id) !== reason
            ? reason
            : undefined;
        let end = start + 1;
        while (
          end < currentData.length &&
          end - start < metrics.columns &&
          reasons.get(currentData[end].id) === reason
        )
          end++;
        rows.push({ start, end, heading });
        start = end;
      }
      return rows;
    }, [currentData, reasons, measured, metrics.columns]);
    const rowCount = measured
      ? groups?.length ?? Math.ceil(currentData.length / metrics.columns)
      : 0;
    const pinnedRowIndex =
      activeSearchIndex !== null &&
      activeSearchIndex >= 0 &&
      activeSearchIndex < currentData.length
        ? groups?.findIndex((row) => activeSearchIndex < row.end) ??
          Math.floor(activeSearchIndex / metrics.columns)
        : null;

    const resolveScrollElement = useCallback((): HTMLElement | null => {
      // 切到卡组广场后停止监听共用滚动区，保留卡片行和已测量的网格。
      if (!active || !measured) return null;
      const fromParent = getScrollElement();
      if (fromParent) return fromParent;
      return (
        listContainerRef.current?.closest<HTMLElement>(
          "[data-overlayscrollbars-viewport]",
        ) ?? null
      );
    }, [active, measured, getScrollElement]);

    const rangeExtractor = useCallback(
      (range: VirtualGridRange) => {
        const rows = extractPinnedVirtualRange(range, pinnedRowIndex);
        // The guide may need a legal card outside the currently rendered rows.
        if (exampleRow !== null && !rows.includes(exampleRow)) {
          rows.push(exampleRow);
          rows.sort((a, b) => a - b);
        }
        return rows;
      },
      [pinnedRowIndex, exampleRow],
    );

    const rowVirtualizer = useVirtualizer({
      count: rowCount,
      getScrollElement: resolveScrollElement,
      estimateSize: (index) =>
        metrics.cardHeight + (groups?.[index]?.heading ? 20 + metrics.gap : 0),
      gap: metrics.gap,
      overscan: VIRTUAL_OVERSCAN,
      rangeExtractor,
    });

    // 首次量到尺寸时虚拟轨道尚无缓存；只在已有轨道改变行高时失效。
    const measuredHeight = useRef(0);
    useLayoutEffect(() => {
      if (
        groups ||
        (measuredHeight.current &&
          measuredHeight.current !== metrics.cardHeight)
      )
        rowVirtualizer.measure();
      measuredHeight.current = metrics.cardHeight;
    }, [rowVirtualizer, metrics.cardHeight, groups]);

    /** 中键和右键的加卡快捷操作通过 mouseup 处理，以兼容 Safari。 */
    const handleMouseUp = useCallback(
      (payload: DeckCardMouseUpEvent) => {
        const { event, card } = payload;
        switch (event.button) {
          // 中键
          case 1:
            add(card, "side");
            break;
          // 右键
          case 2:
            add(card, primaryZone(card));
            break;
          default:
            break;
        }
      },
      [add],
    );

    const virtualRows = rowVirtualizer.getVirtualItems();

    return (
      <>
        {results.length ? (
          <DeckCardRulesProvider>
            <p className={styles.touchHint}>{t("BuildDeck:TouchCardHint")}</p>
            <div
              className={styles["search-cards"]}
              ref={listContainerRef}
              data-tour-card={example?.id}
              // Let the card list pan without the drag backend cancelling touchmove.
              onTouchMoveCapture={(event) => event.stopPropagation()}
            >
              <div
                className={styles["virtual-track"]}
                style={{ height: rowVirtualizer.getTotalSize() }}
              >
                {virtualRows.map((virtualRow) => {
                  const group = groups?.[virtualRow.index];
                  const rowStartIndex =
                    group?.start ?? virtualRow.index * metrics.columns;
                  const rowCards = currentData.slice(
                    rowStartIndex,
                    group?.end ?? rowStartIndex + metrics.columns,
                  );
                  const offscreenPinned = isPinnedRowOffscreen(
                    virtualRow.index,
                    rowVirtualizer.range,
                    VIRTUAL_OVERSCAN,
                    pinnedRowIndex,
                  );

                  return (
                    <div
                      key={virtualRow.index}
                      className={classNames(styles["virtual-row"], {
                        [styles["pinned-offscreen"]]: offscreenPinned,
                      })}
                      ref={group ? rowVirtualizer.measureElement : undefined}
                      data-index={group ? virtualRow.index : undefined}
                      data-virtual-row={virtualRow.index}
                      data-pinned-offscreen={offscreenPinned || undefined}
                      style={{
                        transform: `translateY(${virtualRow.start}px)`,
                        gridTemplateColumns: `repeat(${metrics.columns}, minmax(0, 1fr))`,
                        gap: `${metrics.gap}px`,
                      }}
                    >
                      {group?.heading && (
                        <h3
                          className={styles.group}
                          data-relation={group.heading}
                        >
                          {t(`BuildDeck:${group.heading}`)} ·{" "}
                          {totals.get(group.heading)}
                        </h3>
                      )}
                      {rowCards.map((card, offset) => {
                        const itemIndex = rowStartIndex + offset;
                        return (
                          <DeckCard
                            value={card}
                            key={`${card.id}:${itemIndex}`}
                            index={itemIndex}
                            source="search"
                            onClick={showSelectedCard}
                            onMouseUp={handleMouseUp}
                          />
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
            {results.length > ITEMS_PER_PAGE && (
              <div
                style={{ textAlign: "center", padding: "0.625rem 0 1.25rem" }}
              >
                <Pagination
                  className={styles.pages}
                  current={currentPage}
                  onChange={(page) => {
                    setPagination({ results, page });
                    scrollToTop();
                  }}
                  total={results.length}
                  pageSize={ITEMS_PER_PAGE}
                />
              </div>
            )}
          </DeckCardRulesProvider>
        ) : (
          <div className={styles.empty}>
            <IconFont type="icon-empty" size={40} />
            <div>{t("NoCardsFound")}</div>
          </div>
        )}
      </>
    );
  },
);
