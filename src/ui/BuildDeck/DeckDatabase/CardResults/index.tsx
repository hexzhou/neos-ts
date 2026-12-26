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
import { subscribe, useSnapshot } from "valtio";

import { CardMeta } from "@/api";
import { banlistStore } from "@/stores/banlistStore";
import { Pagination } from "@/ui/controls";
import {
  DeckCard,
  DeckCardDragItem,
  DeckCardMouseUpEvent,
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
  guideAdd: boolean;
  results: CardMeta[];
  scrollToTop: () => void;
  getScrollElement: () => HTMLElement | null;
  scrollVersion?: number;
}> = memo(
  ({ guideAdd, results, scrollToTop, getScrollElement, scrollVersion = 0 }) => {
    const { t } = useTranslation("CardDetails");
    const add = useAddCard();
    const { environment } = useSnapshot(banlistStore);
    const dragDropManager = useDragDropManager();
    const [currentPage, setCurrentPage] = useState(1);

    useEffect(() => {
      setCurrentPage(1);
    }, [results]);

    const currentData = useMemo(() => {
      const startIndex = (currentPage - 1) * ITEMS_PER_PAGE;
      return results.slice(startIndex, startIndex + ITEMS_PER_PAGE);
    }, [results, currentPage]);

    const currentDataRef = useRef(currentData);
    currentDataRef.current = currentData;

    const listContainerRef = useRef<HTMLDivElement>(null);
    const [metrics, setMetrics] = useState<VirtualGridMetrics>(() =>
      measureMetricsFromWidth(420),
    );

    // 单个容器 ResizeObserver 依据容器实际可用宽度动态推算列数与行高。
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

      const computed = window.getComputedStyle(container);
      const horizontalPadding =
        (parseFloat(computed.paddingLeft) || 0) +
        (parseFloat(computed.paddingRight) || 0);
      updateFromWidth(container.clientWidth - horizontalPadding);

      if (typeof ResizeObserver !== "function") return;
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

    const rowCount = Math.ceil(currentData.length / metrics.columns);
    const pinnedRowIndex =
      activeSearchIndex !== null &&
      activeSearchIndex >= 0 &&
      activeSearchIndex < currentData.length
        ? Math.floor(activeSearchIndex / metrics.columns)
        : null;

    const resolveScrollElement = useCallback((): HTMLElement | null => {
      const fromParent = getScrollElement();
      if (fromParent) return fromParent;
      return (
        listContainerRef.current?.closest<HTMLElement>(
          "[data-overlayscrollbars-viewport]",
        ) ?? null
      );
    }, [getScrollElement]);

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
      estimateSize: () => metrics.cardHeight,
      gap: metrics.gap,
      overscan: VIRTUAL_OVERSCAN,
      initialRect: { width: 420, height: 640 },
      rangeExtractor,
    });

    // 响应式列数、行高或底层滚动容器切换（桌面 OverlayScrollbars / 移动端原生滚动）时重测虚拟轨道。
    useLayoutEffect(() => {
      rowVirtualizer.measure();
    }, [
      rowVirtualizer,
      metrics.columns,
      metrics.cardHeight,
      metrics.gap,
      scrollVersion,
      currentPage,
      results,
    ]);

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
          <>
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
                  const rowStartIndex = virtualRow.index * metrics.columns;
                  const rowCards = currentData.slice(
                    rowStartIndex,
                    rowStartIndex + metrics.columns,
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
                      data-virtual-row={virtualRow.index}
                      data-pinned-offscreen={offscreenPinned || undefined}
                      style={{
                        transform: `translateY(${virtualRow.start}px)`,
                        gridTemplateColumns: `repeat(${metrics.columns}, minmax(0, 1fr))`,
                        gap: `${metrics.gap}px`,
                      }}
                    >
                      {rowCards.map((card, offset) => (
                        <DeckCard
                          value={card}
                          key={card.id}
                          index={rowStartIndex + offset}
                          source="search"
                          is408={environment === "408"}
                          onClick={showSelectedCard}
                          onMouseUp={handleMouseUp}
                        />
                      ))}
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
                    setCurrentPage(page);
                    scrollToTop();
                  }}
                  total={results.length}
                  pageSize={ITEMS_PER_PAGE}
                />
              </div>
            )}
          </>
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
