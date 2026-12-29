import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { LruThumbCache } from "../../src/infra/cardThumbCache.ts";
import {
  computeVirtualGridMetrics,
  extractPinnedVirtualRange,
  isPinnedRowOffscreen,
} from "../../src/ui/BuildDeck/DeckDatabase/CardResults/virtualGrid.ts";
import {
  computeCardDropAfter,
  isPointerNearCardCell,
  resolveGridDropTarget,
} from "../../src/ui/Shared/DeckCard/gridGeometry.ts";

describe("CardResults 虚拟网格与活跃拖拽源钉住保活", () => {
  it("无活跃拖拽时返回标准 overscan 窗口并正确裁剪边界", () => {
    assert.deepEqual(
      extractPinnedVirtualRange(
        { startIndex: 0, endIndex: 3, overscan: 1, count: 40 },
        null,
      ),
      [0, 1, 2, 3, 4],
    );
    assert.deepEqual(
      extractPinnedVirtualRange(
        { startIndex: 38, endIndex: 39, overscan: 2, count: 40 },
        null,
      ),
      [36, 37, 38, 39],
    );
    assert.deepEqual(
      extractPinnedVirtualRange(
        { startIndex: 0, endIndex: 0, overscan: 1, count: 0 },
        0,
      ),
      [],
    );
  });

  it("拖拽源所在行滚出视口上方或下方时强制钉住保留，且严格升序无重复", () => {
    // 拖拽源在第 1 行，视口已向下滚到第 10~15 行（含 overscan 9~16）
    const pinnedAbove = extractPinnedVirtualRange(
      { startIndex: 10, endIndex: 15, overscan: 1, count: 40 },
      1,
    );
    assert.deepEqual(pinnedAbove, [1, 9, 10, 11, 12, 13, 14, 15, 16]);

    // 拖拽源在第 32 行，视口已向上滚回第 2~6 行（含 overscan 1~7）
    const pinnedBelow = extractPinnedVirtualRange(
      { startIndex: 2, endIndex: 6, overscan: 1, count: 40 },
      32,
    );
    assert.deepEqual(pinnedBelow, [1, 2, 3, 4, 5, 6, 7, 32]);
  });

  it("拖拽源所在行位于可视区或 overscan 内时去重不重复挂载", () => {
    const insideVisible = extractPinnedVirtualRange(
      { startIndex: 5, endIndex: 9, overscan: 1, count: 40 },
      7,
    );
    assert.deepEqual(insideVisible, [4, 5, 6, 7, 8, 9, 10]);

    const insideOverscan = extractPinnedVirtualRange(
      { startIndex: 5, endIndex: 9, overscan: 1, count: 40 },
      4,
    );
    assert.deepEqual(insideOverscan, [4, 5, 6, 7, 8, 9, 10]);
    assert.equal(new Set(insideOverscan).size, insideOverscan.length);
  });

  it("非法或越界的拖拽行索引会被忽略，拖拽结束置空后立即释放离屏行", () => {
    const range = { startIndex: 10, endIndex: 14, overscan: 1, count: 20 };
    assert.deepEqual(
      extractPinnedVirtualRange(range, -1),
      [9, 10, 11, 12, 13, 14, 15],
    );
    assert.deepEqual(
      extractPinnedVirtualRange(range, 20),
      [9, 10, 11, 12, 13, 14, 15],
    );

    // 拖拽进行中钉住第 0 行，拖拽结束后（pinnedRowIndex = null）立即回收第 0 行
    const duringDrag = extractPinnedVirtualRange(range, 0);
    assert.equal(duringDrag[0], 0);
    const afterDragEnd = extractPinnedVirtualRange(range, null);
    assert.deepEqual(afterDragEnd, [9, 10, 11, 12, 13, 14, 15]);
    assert.equal(afterDragEnd.includes(0), false);
  });

  it("离屏钉住状态判定与动态列宽计算保持准确", () => {
    const visibleRange = { startIndex: 8, endIndex: 12 };
    assert.equal(isPinnedRowOffscreen(2, visibleRange, 1, 2), true);
    assert.equal(isPinnedRowOffscreen(15, visibleRange, 1, 15), true);
    assert.equal(isPinnedRowOffscreen(7, visibleRange, 1, 7), false);
    assert.equal(isPinnedRowOffscreen(10, visibleRange, 1, 10), false);
    assert.equal(isPinnedRowOffscreen(2, visibleRange, 1, null), false);

    // 桌面容器 440px、最小卡宽 80px、间距 10px：floor((440 + 10) / 90) = 5 列
    const desktop = computeVirtualGridMetrics(440, 80, 10);
    assert.equal(desktop.columns, 5);
    assert.ok(Math.abs(desktop.cardWidth - 80) < 0.001);
    assert.ok(Math.abs(desktop.cardHeight - 80 / (5.9 / 8.6)) < 0.01);

    // 移动端竖屏容器 357px、最小卡宽 50px、间距 6.25px：floor((357 + 6.25) / 56.25) = 6 列
    const mobile = computeVirtualGridMetrics(357, 50, 6.25);
    assert.equal(mobile.columns, 6);
    assert.ok(mobile.cardWidth > 50);
  });
});

describe("编辑区零回流算术网格 before/after 定位", () => {
  const geometry = {
    originX: 100,
    originY: 200,
    cellWidth: 80,
    cellHeight: 116,
    columnGap: 5,
    rowGap: 5,
    columns: 10,
    cardCount: 23,
  };

  it("按卡片左右半区准确判定 before 与 after，跨行卡片沿用同样中线规则", () => {
    // 第 0 张卡区间 [100, 180]，中线 140
    assert.equal(computeCardDropAfter(geometry, 0, 102), false);
    assert.equal(computeCardDropAfter(geometry, 0, 140), false);
    assert.equal(computeCardDropAfter(geometry, 0, 140.5), true);
    assert.equal(computeCardDropAfter(geometry, 0, 178), true);

    // 第 2 行首卡 index = 10（col = 0），区间仍为 [100, 180]，中线 140
    assert.equal(computeCardDropAfter(geometry, 10, 120), false);
    assert.equal(computeCardDropAfter(geometry, 10, 165), true);

    // 第 2 行第 4 张 index = 13（col = 3），left = 100 + 3 * 85 = 355，中线 395
    assert.equal(computeCardDropAfter(geometry, 13, 394), false);
    assert.equal(computeCardDropAfter(geometry, 13, 396), true);

    // 含横向滚动位移 deltaScrollX = 20 时，第 0 张卡视觉中线左移至 120
    assert.equal(computeCardDropAfter(geometry, 0, 119, 20), false);
    assert.equal(computeCardDropAfter(geometry, 0, 121, 20), true);
  });

  it("可校验指针是否落在目标卡片合理盒内并支持跨行坐标反推", () => {
    // 第 13 张卡（row = 1, col = 3）：left = 355, top = 200 + 121 = 321
    assert.equal(isPointerNearCardCell(geometry, 13, 395, 370), true);
    assert.equal(isPointerNearCardCell(geometry, 13, 900, 370), false);
    // 纵向滚动向下偏移 100px 后，视觉 top 变为 221
    assert.equal(isPointerNearCardCell(geometry, 13, 395, 250, 0, 100), true);

    assert.deepEqual(resolveGridDropTarget(geometry, 110, 230), {
      index: 0,
      position: "before",
    });
    assert.deepEqual(resolveGridDropTarget(geometry, 170, 230), {
      index: 0,
      position: "after",
    });
    // 第 2 行第 4 张（index = 13）右半区
    assert.deepEqual(resolveGridDropTarget(geometry, 420, 360), {
      index: 13,
      position: "after",
    });
    // 末行非满列（仅 23 张，第 3 行只有 index 20, 21, 22）落到空白处夹紧到最后一张 after
    assert.deepEqual(resolveGridDropTarget(geometry, 600, 480), {
      index: 22,
      position: "after",
    });
  });
});

describe("缩略图 LRU ObjectURL 缓存回收", () => {
  it("命中刷新访问顺序并在超出容量时自动 revokeObjectURL", () => {
    const revoked: string[] = [];
    const cache = new LruThumbCache({
      capacity: 2,
      revokeObjectURL: (url) => revoked.push(url),
    });

    cache.set("card-1", "blob:1");
    cache.set("card-2", "blob:2");
    // 访问 card-1 使其成为最新，接下来插入 card-3 应淘汰 card-2
    assert.equal(cache.get("card-1"), "blob:1");
    cache.set("card-3", "blob:3");

    assert.equal(cache.size, 2);
    assert.equal(cache.has("card-2"), false);
    assert.equal(cache.get("card-1"), "blob:1");
    assert.equal(cache.get("card-3"), "blob:3");
    assert.deepEqual(revoked, ["blob:2"]);

    // 覆盖旧条目应释放旧 ObjectURL
    cache.set("card-1", "blob:1-v2");
    assert.deepEqual(revoked, ["blob:2", "blob:1"]);

    // 清空时释放剩余全部 ObjectURL
    cache.clear();
    assert.equal(cache.size, 0);
    assert.deepEqual(revoked, ["blob:2", "blob:1", "blob:3", "blob:1-v2"]);
  });
});
