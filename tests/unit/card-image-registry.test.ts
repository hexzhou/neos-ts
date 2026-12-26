import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CardImageRegistry,
  type ManagedImageElement,
  shouldUseAnonymousCrossOrigin,
} from "../../src/infra/cardImageRegistry.ts";

class MockImage implements ManagedImageElement {
  src = "";
  crossOrigin: string | null = null;
  decoding?: "sync" | "async" | "auto";
  fetchPriority?: "high" | "low" | "auto";
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;
  onload: ((ev: Event) => unknown) | null = null;
  onerror: ((ev: Event | string) => unknown) | null = null;
  removedSrcCount = 0;

  private readonly syncUrls: ReadonlySet<string>;

  constructor(syncUrls: ReadonlySet<string> = new Set()) {
    this.syncUrls = syncUrls;
  }

  removeAttribute(qualifiedName: string): void {
    if (qualifiedName === "src") {
      this.src = "";
      this.removedSrcCount += 1;
    }
  }

  triggerLoad(width = 400, height = 580): void {
    this.complete = true;
    this.naturalWidth = width;
    this.naturalHeight = height;
    this.onload?.({} as Event);
  }

  triggerError(): void {
    this.complete = true;
    this.naturalWidth = 0;
    this.onerror?.("network-error");
  }

  markSyncIfMatched(): void {
    if (this.src && this.syncUrls.has(this.src)) {
      this.complete = true;
      this.naturalWidth = 400;
      this.naturalHeight = 580;
    }
  }
}

function createHarness(options?: {
  capacity?: number;
  maxHighConcurrency?: number;
  maxLowConcurrency?: number;
  syncUrls?: Iterable<string>;
}) {
  const created: MockImage[] = [];
  const syncSet = new Set<string>(options?.syncUrls ?? []);

  const registry = new CardImageRegistry({
    capacity: options?.capacity ?? 8,
    maxHighConcurrency: options?.maxHighConcurrency ?? 4,
    maxLowConcurrency: options?.maxLowConcurrency ?? 2,
    createImage: () => {
      let currentSrc = "";
      const img = new MockImage(syncSet);
      Object.defineProperty(img, "src", {
        get() {
          return currentSrc;
        },
        set(next: string) {
          currentSrc = next;
          img.markSyncIfMatched();
        },
        configurable: true,
        enumerable: true,
      });
      created.push(img);
      return img;
    },
  });

  return { registry, created, syncSet };
}

describe("CardImageRegistry 全局唯一卡图保活与高低优去重调度契约", () => {
  it("统一非 blob/data 地址为 crossOrigin=anonymous，并发在途与后续请求 100% 共享唯一 Image 实例", async () => {
    assert.equal(
      shouldUseAnonymousCrossOrigin(
        "https://sapi.moecube.com:444/cdn/images/ygopro-images-zh-CN/14558127.webp",
      ),
      true,
    );
    assert.equal(
      shouldUseAnonymousCrossOrigin("/neos-assets/card_back.webp"),
      true,
    );
    assert.equal(
      shouldUseAnonymousCrossOrigin("blob:https://neos.ihex.dev/abc"),
      false,
    );
    assert.equal(
      shouldUseAnonymousCrossOrigin("data:image/png;base64,AAA"),
      false,
    );

    const { registry, created } = createHarness();
    const url = "https://cdn.example.com/89631139.webp";

    // 模拟决斗盘正/横/反多方位 + CardModal + SelectCardsModal 同时请求同一张青眼白龙
    const p1 = registry.load(url, { priority: "high" });
    const p2 = registry.load(url, { priority: "high" });
    const syncProbe = registry.acquireSyncOrLoad(url, { priority: "high" });
    registry.preloadUrls([url], { priority: "low" });

    assert.equal(created.length, 1);
    assert.equal(created[0].crossOrigin, "anonymous");
    assert.equal(syncProbe.immediate, undefined);
    assert.equal(registry.inFlightCount, 1);

    created[0].triggerLoad();
    const [img1, img2, img3] = await Promise.all([p1, p2, syncProbe.promise]);
    assert.strictEqual(img1, img2);
    assert.strictEqual(img2, img3);
    assert.equal(registry.isReady(url), true);
    assert.equal(registry.inFlightCount, 0);

    // 弹窗再次打开时 0ms 同步直出同一内存保活实例，不再创建任何新 Image
    const afterReady = registry.acquireSyncOrLoad(url);
    assert.strictEqual(afterReady.immediate, img1);
    assert.equal(created.length, 1);
  });

  it("命中浏览器同步 MemoryCache 时 acquireSyncOrLoad 第 0 毫秒立即返回并入池保活", () => {
    const url = "https://cdn.example.com/46986414.webp";
    const { registry, created } = createHarness({ syncUrls: [url] });

    const result = registry.acquireSyncOrLoad(url, { priority: "high" });
    assert.ok(result.immediate);
    assert.equal(result.immediate.naturalWidth, 400);
    assert.equal(registry.isReady(url), true);
    assert.equal(registry.inFlightCount, 0);
    assert.equal(created.length, 1);
  });

  it("高低优先级并发隔离、高优繁忙让路与低优排队任务原地动态提权", async () => {
    const { registry, created } = createHarness({
      maxHighConcurrency: 4,
      maxLowConcurrency: 2,
    });

    // 先排入 5 张整卡组后台低优预热卡图：仅启动 2 路低优并发，后 3 张处于排队态
    registry.preloadUrls(
      ["low-1.webp", "low-2.webp", "low-3.webp", "low-4.webp", "low-5.webp"],
      { priority: "low", sessionTag: "deck-1" },
    );
    assert.equal(created.length, 2);
    assert.equal(created[0].src, "low-1.webp");
    assert.equal(created[0].fetchPriority, "low");
    assert.equal(created[1].src, "low-2.webp");

    // 此时对局中抽到了仍在低优排队的 low-5.webp，同时在途的 low-2.webp 也被弹窗打开请求高优：
    // low-5.webp 必须立即插队以高优启动，low-2.webp 原地提权且不重复创建新请求！
    const promotedQueued = registry.load("low-5.webp", { priority: "high" });
    const promotedActive = registry.load("low-2.webp", { priority: "high" });

    assert.equal(created.length, 3);
    assert.equal(created[2].src, "low-5.webp");
    assert.equal(created[2].fetchPriority, "high");
    assert.equal(created[1].fetchPriority, "high");

    // 此时玩家退出旧房间清理 deck-1 的低优预热队列：
    // 已被提权为高优的 low-2.webp 与 low-5.webp 绝不能被误杀取消！
    registry.cancelLowPriorityQueue("deck-1");
    assert.equal(registry.inFlightCount, 3);
    assert.equal(created[0].removedSrcCount, 0);
    assert.equal(created[1].removedSrcCount, 0);
    assert.equal(created[2].removedSrcCount, 0);

    created[0].triggerLoad();
    created[1].triggerLoad();
    created[2].triggerLoad();
    const [res2, res5] = await Promise.all([promotedActive, promotedQueued]);
    assert.ok(res2 && res5);
    assert.equal(registry.isReady("low-2.webp"), true);
    assert.equal(registry.isReady("low-5.webp"), true);
    assert.equal(registry.isReady("low-1.webp"), true);
    assert.equal(created.length, 3);
  });

  it("LRU 容量封顶优先保护决斗盘当前在屏钉住卡图，且 adopt 创建独立离屏保活副本", () => {
    const pinned = new Set<string>(["card-1.webp"]);
    const { registry, created, syncSet } = createHarness({ capacity: 3 });
    const unpin = registry.registerPinnedUrlsProvider(() => pinned);

    for (const name of [
      "card-1.webp",
      "card-2.webp",
      "card-3.webp",
      "card-4.webp",
    ]) {
      syncSet.add(name);
    }

    registry.acquireSyncOrLoad("card-1.webp");
    registry.acquireSyncOrLoad("card-2.webp");
    registry.acquireSyncOrLoad("card-3.webp");
    assert.equal(registry.size, 3);

    // 触碰 card-2 刷新其活跃度；插入第 4 张时应跳过在屏钉住的 card-1 与刚触碰的 card-2，精准淘汰 card-3
    assert.ok(registry.getReady("card-2.webp"));
    registry.acquireSyncOrLoad("card-4.webp");

    assert.equal(registry.size, 3);
    assert.equal(registry.isReady("card-1.webp"), true);
    assert.equal(registry.isReady("card-2.webp"), true);
    assert.equal(registry.isReady("card-3.webp"), false);
    assert.equal(registry.isReady("card-4.webp"), true);

    // 验证 DOM <img> onLoad 调用 adopt 时：创建独立离屏保活节点（不强引用传入的 DOM 节点本身）
    const fakeDomImg = { complete: true, naturalWidth: 400 };
    syncSet.add("dom-loaded.webp");
    const beforeCount = created.length;
    registry.adopt("dom-loaded.webp", fakeDomImg);
    assert.equal(created.length, beforeCount + 1);
    assert.equal(registry.isReady("dom-loaded.webp"), true);
    assert.notStrictEqual(registry.getReady("dom-loaded.webp"), fakeDomImg);

    unpin();
  });
});
