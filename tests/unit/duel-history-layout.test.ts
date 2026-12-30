import assert from "node:assert/strict";
import { test } from "node:test";

import { createHistoryLayout } from "../../src/ui/Duel/Message/ActionHistory/historyLayout.ts";

const note = (text: string) => ({ operation: 10, card: 0, text });
const action = { operation: 1, card: 1 };

test("历史记录 25 条以内全部直出，跨到虚拟窗口后仍发布最后一项，清空立即回到原点", () => {
  for (const count of [0, 1, 20, 25]) {
    const inline = createHistoryLayout(Array(count).fill(action), 10, 320);
    assert.equal(inline.virtual, false);
    assert.deepEqual(inline.window(undefined, 120), { start: 0, end: count });
  }
  const layout = createHistoryLayout(Array(26).fill(action), 10, 320);
  assert.equal(layout.total, 26 * 84 + 25 * 8);
  assert.equal(layout.window(undefined, 264).end, 26);
  assert.ok(layout.window(undefined, 264).start > 0);
});

test("850 行操作与长提示混合，顶部、末尾、跳滚及追加后覆盖所有可见行", () => {
  const rows = Array.from({ length: 850 }, (_, i) =>
    i % 5 === 0 ? note("操作记录".repeat(i % 60)) : action,
  );
  for (const width of [134, 320]) {
    const layout = createHistoryLayout(rows, 10, width);
    const height = 560;
    assert.equal(layout.window(undefined, height).end, 850);
    for (let px = 0; px < layout.total; px += 345) {
      const { start, end } = layout.window(px, height);
      assert.ok(end > start && end - start <= 25);
      if (start > 0)
        assert.ok(layout.offsets[start - 1] + layout.heights[start - 1] <= px);
      if (end < rows.length) assert.ok(layout.offsets[end] >= px + height);
    }
    const appended = createHistoryLayout([...rows, note("新消息")], 10, width);
    assert.equal(appended.offsets[850], layout.total + 8);
    assert.equal(appended.window(undefined, height).end, 851);
    assert.equal(appended.window(0, height).start, 0);
  }
});
