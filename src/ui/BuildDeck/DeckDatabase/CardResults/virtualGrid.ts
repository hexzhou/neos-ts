/**
 * 组卡器搜索结果虚拟网格纯计算模块。
 *
 * 负责响应式动态列数计算，以及活跃拖拽源钉住保活（Active Drag Source Pinning）
 * 所需的虚拟行索引提取与离屏状态判定，独立于 React/DOM 以便单元测试直接验证。
 */

/** 标准游戏王卡片宽高比（59 / 86）。 */
export const DEFAULT_CARD_ASPECT_RATIO = (5.9 / 86) * 10;

export interface VirtualGridRange {
  startIndex: number;
  endIndex: number;
  overscan: number;
  count: number;
}

export interface VirtualGridMetrics {
  columns: number;
  cardWidth: number;
  cardHeight: number;
  gap: number;
}

/**
 * 按容器内容宽度、最小卡宽与列间距计算动态列数与单卡精确像素尺寸，
 * 数学上严格等价于 CSS Grid `repeat(auto-fill, minmax(minCardWidth, 1fr))`。
 */
export function computeVirtualGridMetrics(
  contentWidth: number,
  minCardWidth: number,
  gap: number,
  cardRatio = DEFAULT_CARD_ASPECT_RATIO,
): VirtualGridMetrics {
  const safeMinWidth = Math.max(1, minCardWidth);
  const safeGap = Math.max(0, gap);
  const safeRatio = cardRatio > 0 ? cardRatio : DEFAULT_CARD_ASPECT_RATIO;
  const safeContentWidth = Math.max(safeMinWidth, contentWidth);

  const columns = Math.max(
    1,
    Math.floor((safeContentWidth + safeGap) / (safeMinWidth + safeGap)),
  );
  const cardWidth = Math.max(
    1,
    (safeContentWidth - (columns - 1) * safeGap) / columns,
  );
  const cardHeight = cardWidth / safeRatio;

  return {
    columns,
    cardWidth,
    cardHeight,
    gap: safeGap,
  };
}

/**
 * 定制给 @tanstack/react-virtual 的 rangeExtractor：
 * 在保留常规 `[startIndex - overscan, endIndex + overscan]` 窗口的基础上，
 * 若存在正在拖出的活跃搜索卡片所在行 `pinnedRowIndex`，即使该行已滚出视口，
 * 仍将其强制保留在返回索引中并保证结果严格升序且无重复，杜绝移动端 touchmove 断触。
 */
export function extractPinnedVirtualRange(
  range: VirtualGridRange,
  pinnedRowIndex: number | null,
): number[] {
  const { count, overscan, startIndex, endIndex } = range;
  if (count <= 0) return [];

  const safeOverscan = Math.max(0, Math.floor(overscan));
  const start = Math.max(startIndex - safeOverscan, 0);
  const end = Math.min(endIndex + safeOverscan, count - 1);

  const indexes: number[] = [];
  const hasValidPinned =
    pinnedRowIndex !== null &&
    Number.isInteger(pinnedRowIndex) &&
    pinnedRowIndex >= 0 &&
    pinnedRowIndex < count;

  if (hasValidPinned && pinnedRowIndex < start) {
    indexes.push(pinnedRowIndex);
  }

  for (let i = start; i <= end; i += 1) {
    indexes.push(i);
  }

  if (hasValidPinned && pinnedRowIndex > end) {
    indexes.push(pinnedRowIndex);
  }

  return indexes;
}

/**
 * 判断某一虚拟行是否属于“仅因拖拽源保活而滞留挂载的离屏行”。
 * 离屏保活行仍保持原 DOM 与 React key 不卸载，但应用 `opacity: 0; pointer-events: none`。
 */
export function isPinnedRowOffscreen(
  rowIndex: number,
  visibleRange: Pick<VirtualGridRange, "startIndex" | "endIndex"> | null,
  overscan: number,
  pinnedRowIndex: number | null,
): boolean {
  if (pinnedRowIndex === null || rowIndex !== pinnedRowIndex) {
    return false;
  }
  if (!visibleRange) {
    return false;
  }
  const safeOverscan = Math.max(0, Math.floor(overscan));
  const start = Math.max(visibleRange.startIndex - safeOverscan, 0);
  const end = visibleRange.endIndex + safeOverscan;
  return rowIndex < start || rowIndex > end;
}
