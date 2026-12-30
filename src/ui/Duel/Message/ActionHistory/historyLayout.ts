const MAX_INLINE_HISTORY = 25;
const HISTORY_GAP = 8;
const HISTORY_ACTION_HEIGHT = 84;
const STRIDE = HISTORY_ACTION_HEIGHT + HISTORY_GAP;

interface HistoryRow {
  readonly operation: number;
  readonly card: number;
  readonly text?: string;
}

/** 每次切换历史快照或宽度时计算一次前缀和。滚动时按像素桶定位，不扫描表格或测量节点。 */
export function createHistoryLayout(
  rows: readonly HistoryRow[],
  hint: number,
  width: number,
) {
  const length = rows.length;
  const virtual = length > MAX_INLINE_HISTORY;
  const offsets: number[] = [];
  const heights: number[] = [];
  const buckets: number[] = [];
  let total = 0;
  if (virtual) {
    for (const row of rows) {
      let height = HISTORY_ACTION_HEIGHT;
      if (row.operation === hint) {
        const columns = Math.max(
          6,
          Math.floor((width - (row.card ? 96 : 54)) / 13),
        );
        let lines = 0;
        for (const line of (row.text ?? "").split("\n"))
          lines += Math.max(1, Math.ceil(line.length / columns));
        height = Math.max(row.card ? 64 : 44, lines * 18 + 18);
      }
      const index = offsets.length;
      offsets.push(total);
      heights.push(height);
      total += height + HISTORY_GAP;
      while (buckets.length * STRIDE < total) buckets.push(index);
    }
  }
  if (total) total -= HISTORY_GAP;
  // 矮提示和普通记录混排时桶首可能落在前一行，四项缓冲覆盖这个偏差。
  const at = (px: number) => buckets[Math.floor(px / STRIDE)] ?? length;
  return {
    virtual,
    total,
    offsets,
    heights,
    window(scrollTop: number | undefined, viewportHeight: number) {
      if (!virtual) return { start: 0, end: length };
      const bottom = Math.max(0, total - viewportHeight);
      const top = Math.max(0, Math.min(bottom, scrollTop ?? bottom));
      return {
        start: Math.max(0, at(top) - 4),
        end: Math.min(length, at(top + viewportHeight) + 6),
      };
    },
  };
}
