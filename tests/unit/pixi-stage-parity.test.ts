import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

import { build } from "esbuild";
import * as pixi from "pixi.js";

import {
  DEFAULT_THUMB_REVOKE_DELAY_MS,
  LruThumbCache,
} from "../../src/infra/cardThumbCache.ts";
import type { DuelPresentationHandlers } from "../../src/infra/duelPresentationBus.ts";
import type { CardType } from "../../src/stores/index.ts";
import {
  deckShuffleProgress,
  deckShuffleX,
} from "../../src/ui/Duel/PlayMat/Card/springs/deckShuffle.ts";
import { CardAtlasAllocator } from "../../src/ui/Duel/PlayMat/PixiStage/atlasAllocator.ts";
import {
  computeEffectiveCardZ,
  computeFocusFlashPulse,
  computeStaticCardPose,
  projectCardPose,
  projectPlanePoint,
  syncIdleRestingPoseInPlace,
} from "../../src/ui/Duel/PlayMat/PixiStage/projection.ts";
import {
  computeBoardStackMetrics,
  DUEL_CARD_POSITION,
  DUEL_CARD_ZONE,
  isCardRestingFaceup,
} from "../../src/ui/Duel/PlayMat/ZoneCounts/perfHelpers.ts";

describe("LruThumbCache 延迟回收与 clear 立即清理契约", () => {
  it("开启延迟回收后淘汰旧 blob URL 不立即失效，clear() 立即清理定时器并全量回收", () => {
    assert.equal(DEFAULT_THUMB_REVOKE_DELAY_MS, 30_000);

    const revoked: string[] = [];
    const cache = new LruThumbCache({
      capacity: 2,
      revokeDelayMs: 30_000,
      revokeObjectURL: (url) => revoked.push(url),
    });

    cache.set("card-1", "blob:1");
    cache.set("card-2", "blob:2");
    // 访问 card-1 刷新活跃度，插入第 3 张将淘汰最久未用的 card-2，在 30s 窗口内不立即 revoke 以保护拖拽 Drag Ghost
    assert.equal(cache.get("card-1"), "blob:1");
    cache.set("card-3", "blob:3");
    assert.equal(cache.size, 2);
    assert.equal(cache.has("card-2"), false);
    assert.equal(cache.pendingRevokeCount, 1);
    assert.deepEqual(revoked, []);

    // 若同一 blob:2 在延迟窗口内重新入驻缓存，自动取消其待回收定时器
    cache.set("card-2-reused", "blob:2");
    assert.equal(cache.pendingRevokeCount, 1); // 此时被淘汰转为待回收的是 blob:1
    assert.deepEqual(revoked, []);

    // 覆盖已有键时旧 URL 也走延迟回收
    cache.set("card-3", "blob:3-v2");
    assert.equal(cache.pendingRevokeCount, 2);
    assert.deepEqual(revoked, []);

    // clear() 立即取消所有定时器并同步回收全部待回收与活跃条目（不遗留任何挂起句柄）
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.pendingRevokeCount, 0);
    assert.deepEqual(
      new Set(revoked),
      new Set(["blob:1", "blob:3", "blob:2", "blob:3-v2"]),
    );
  });

  it("短延迟到期后自动执行回收", async () => {
    const revoked: string[] = [];
    const cache = new LruThumbCache({
      capacity: 1,
      revokeDelayMs: 15,
      revokeObjectURL: (url) => revoked.push(url),
    });

    cache.set("a", "blob:a");
    cache.set("b", "blob:b");
    assert.deepEqual(revoked, []);

    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.deepEqual(revoked, ["blob:a"]);
    cache.clear();
    assert.deepEqual(revoked, ["blob:a", "blob:b"]);
  });
});

describe("动态图集实时钉住集合回调与双模式几何深度精度契约", () => {
  it("异步解码完成瞬间通过 getPinnedKeys() 实时读取最新场上钉住集合，保护刚上场卡片不被淘汰", () => {
    const allocator = new CardAtlasAllocator();
    const livePinned = new Set<string>();
    const getPinnedKeys = () => livePinned;

    // 先填满 80 个槽位（此时 card-0 尚未上场，发起请求时不在 pinned 中）
    for (let i = 0; i < 80; i++) {
      allocator.allocate(`url-${i}`, getPinnedKeys());
    }

    // 模拟异步解码等待期间 url-0 对应的卡刚刚拍上场进入实时钉住集合
    livePinned.add("url-0");

    // 异步回调到达时实时调用 getPinnedKeys()，成功保护刚上场的 url-0，转而淘汰 url-1
    const result = allocator.allocate("url-80", getPinnedKeys());
    assert.equal(result.evictedKey, "url-1");
    assert.equal(allocator.has("url-0"), true);
    assert.equal(allocator.has("url-80"), true);
  });

  it("浮点深度与 PassiveCardAnchor 静态朝向/深度契约严格吻合", () => {
    // 验证 subZ 为非整数动画中间态时，深度不发生 Math.round 截断失真
    const z = 12.375;
    const subZ = 18.4;
    const exactDepth = z + Math.min(subZ, 100 - subZ) * 4;
    assert.ok(
      Math.abs(computeEffectiveCardZ(z, subZ) - 0.1 - exactDepth) < 1e-9,
    );
    assert.notEqual(exactDepth, Math.round(exactDepth));

    // 验证被动牌堆底卡（主卡组卡组反转、额外卡组表侧/里侧叠放序号）深度与朝向一致
    const cards = [
      {
        uuid: "deck-bottom",
        code: 1000001,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.DECK,
          sequence: 7,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
          is_overlay: false,
        },
      },
      {
        uuid: "extra-fd",
        code: 0,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.EXTRA,
          sequence: 0,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
          is_overlay: false,
        },
      },
      {
        uuid: "extra-fu",
        code: 1000002,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.EXTRA,
          sequence: 0,
          position: DUEL_CARD_POSITION.FACEUP_ATTACK,
          is_overlay: false,
        },
      },
    ];

    const { extraStackIndices } = computeBoardStackMetrics(cards);
    assert.equal(extraStackIndices.get("extra-fd"), 0);
    assert.equal(extraStackIndices.get("extra-fu"), 1);

    for (const deckReserved of [false, true]) {
      const faceup = isCardRestingFaceup({
        zone: cards[0].location.zone,
        position: cards[0].location.position,
        code: cards[0].code,
        deckReserved,
      });
      const pose = computeStaticCardPose(cards[0], {
        isMe: (c) => c === 0,
        handCount: 5,
        isCoarsePointer: false,
        deckReserved,
      });
      assert.equal(faceup, deckReserved);
      assert.equal(pose.ry === 0, faceup);
      assert.equal(pose.z, 7);
    }
  });

  it("常规态 syncIdleRestingPoseInPlace 绝不抢跑覆写 MZONE/SZONE 反转召唤 3D 翻面与攻守旋转起点", () => {
    const ctx = {
      isMe: (c: number) => c === 0,
      handCount: 5,
      isCoarsePointer: false,
      deckReserved: false,
    };

    // 1. 里侧守备怪兽（ry=180, rz=-90）反转召唤为表侧攻击（staticPose: ry=0, rz=0）：
    // React 先触发 syncCardStore 时，必须完整保留当前起点 ry=180, rz=-90，交由 callCardMove 插值驱动
    const liveMonsterPose = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.MZONE,
          sequence: 2,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
        },
      },
      ctx,
    );
    const flippedStaticPose = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.MZONE,
          sequence: 2,
          position: DUEL_CARD_POSITION.FACEUP_ATTACK,
        },
      },
      ctx,
    );
    assert.equal(liveMonsterPose.ry, 180);
    assert.equal(liveMonsterPose.rz, -90);
    assert.equal(flippedStaticPose.ry, 0);
    assert.equal(flippedStaticPose.rz, 0);

    const touchedMzone = syncIdleRestingPoseInPlace(
      liveMonsterPose,
      flippedStaticPose,
      {
        zone: DUEL_CARD_ZONE.MZONE,
        sequence: 2,
        isOverlay: false,
        stackIndex: 2,
        deckReservedChanged: false,
      },
    );
    assert.equal(touchedMzone, false);
    assert.equal(liveMonsterPose.ry, 180);
    assert.equal(liveMonsterPose.rz, -90);

    // 2. 魔陷区里侧盖卡发动翻开为表侧时，同样不得在 syncCardStore 中提前抹平 ry=180
    const liveSpellPose = computeStaticCardPose(
      {
        code: 5318639,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.SZONE,
          sequence: 2,
          position: DUEL_CARD_POSITION.FACEDOWN,
        },
      },
      ctx,
    );
    const faceupSpellPose = computeStaticCardPose(
      {
        code: 5318639,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.SZONE,
          sequence: 2,
          position: DUEL_CARD_POSITION.FACEUP,
        },
      },
      ctx,
    );
    const touchedSzone = syncIdleRestingPoseInPlace(
      liveSpellPose,
      faceupSpellPose,
      {
        zone: DUEL_CARD_ZONE.SZONE,
        sequence: 2,
        isOverlay: false,
        stackIndex: 2,
        deckReservedChanged: false,
      },
    );
    assert.equal(touchedSzone, false);
    assert.equal(liveSpellPose.ry, 180);

    // 3. 牌堆层级与天邪鬼卡组反转开关正常同步
    const gravePose = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.GRAVE,
          sequence: 1,
          position: DUEL_CARD_POSITION.FACEUP_ATTACK,
        },
      },
      ctx,
    );
    assert.equal(
      syncIdleRestingPoseInPlace(gravePose, gravePose, {
        zone: DUEL_CARD_ZONE.GRAVE,
        sequence: 4,
        isOverlay: false,
        stackIndex: 4,
        deckReservedChanged: false,
      }),
      true,
    );
    assert.equal(gravePose.zIndex, 4);

    const deckPose = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.DECK,
          sequence: 10,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
        },
      },
      ctx,
    );
    const reversedDeckStatic = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.DECK,
          sequence: 11,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
        },
      },
      { ...ctx, deckReserved: true },
    );
    assert.equal(deckPose.ry, 180);
    assert.equal(
      syncIdleRestingPoseInPlace(deckPose, reversedDeckStatic, {
        zone: DUEL_CARD_ZONE.DECK,
        sequence: 11,
        isOverlay: false,
        stackIndex: 11,
        deckReservedChanged: true,
      }),
      true,
    );
    assert.equal(deckPose.z, 11);
    assert.equal(deckPose.zIndex, 11);
    assert.equal(deckPose.ry, 0);
  });

  it("computeFocusFlashPulse 精确输出 0 -> 1 -> 0 余弦平滑强光脉冲包络", () => {
    assert.equal(computeFocusFlashPulse(0, 600), 0);
    assert.ok(Math.abs(computeFocusFlashPulse(150, 600) - 0.5) < 1e-9);
    assert.ok(Math.abs(computeFocusFlashPulse(300, 600) - 1) < 1e-9);
    assert.ok(Math.abs(computeFocusFlashPulse(450, 600) - 0.5) < 1e-9);
    assert.ok(Math.abs(computeFocusFlashPulse(600, 600) - 0) < 1e-9);
    assert.equal(computeFocusFlashPulse(100, 0), 0);
  });
});

// 内存打包真实动画器、图集和 Pixi 场景，时钟、浏览器图像和对局数据由用例控制。
const { outputFiles } = await build({
  stdin: {
    contents:
      'export * from "./animator.ts"; export * from "./atlasPool.ts"; export * from "./stageRenderer.ts";',
    resolveDir: fileURLToPath(
      new URL("../../src/ui/Duel/PlayMat/PixiStage/", import.meta.url),
    ),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  alias: { "@/infra/duelAnimation": "./src/infra/duelAnimation.ts" },
  external: [
    "@/*",
    "./packetLookahead",
    "./replayPresentation",
    "pixi.js",
    "valtio",
    "neos-filed/*",
  ],
});
const loadStage = compileFunction(outputFiles[0].text, [
  "module",
  "require",
  "document",
  "Image",
  "window",
]);
const { DECK, HAND, MZONE, SZONE, GRAVE } = DUEL_CARD_ZONE;
function testCard(zone: number, sequence = 0, code = 1): CardType {
  return {
    uuid: String(zone) + "-" + sequence,
    code,
    location: {
      controller: 0,
      zone,
      sequence,
      is_overlay: false,
      overlay_sequence: 0,
      position:
        zone === DECK
          ? DUEL_CARD_POSITION.FACEDOWN_DEFENSE
          : DUEL_CARD_POSITION.FACEUP_ATTACK,
    },
    meta: { id: code, data: {}, text: {} },
    selectInfo: { selectable: false, selected: false },
    idleInteractivities: [],
    counters: {},
    isToken: false,
    targeted: false,
    status: 0,
  };
}
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
function setup(
  cards: CardType[],
  placeImmediately = true,
  isRestoringReplay?: () => boolean,
  window?: Pick<Window, "innerWidth" | "innerHeight" | "matchMedia">,
) {
  const clock = { now: 0, rebuilding: false, settling: false };
  const settlements = new Set<() => void>();
  const animation = { enabled: true, speed: 0.7 };
  const replayStore = {
    isReplay: false,
    paused: false,
    waiting: false,
    ended: false,
    seeking: false,
    renderPending: false,
  };
  const isMe = (controller: number) => controller === 0;
  const matStore = {
    isMe,
    deckReserved: false,
    chainCards: [],
    hint: { zoneHintAt: 0, zones: [] as CardType["location"][] },
    attackDeclaration: undefined as
      | { attackerUuid: string; targetUuid?: string; directAttack: boolean }
      | undefined,
  };
  const cardStore = {
    inner: cards,
    byUuid: (uuid: string) => cards.find((c) => c.uuid === uuid),
    at: (zone: number) => cards.filter((c) => c.location.zone === zone),
  };
  const bus = {} as DuelPresentationHandlers;
  const replay = {
    replayDuration: (ms: number) => ms,
    isSettlingReplayPresentation: () => clock.settling,
    isRebuilding: () => clock.rebuilding,
  };
  const images: string[] = [];
  const draws: number[][] = [];
  const fills: string[] = [];
  const gradientFills: {
    composite: string;
    coords: number[];
    stops: [number, string][];
  }[] = [];
  const strokes: { color: string; blur: number }[] = [];
  const pending = new Set<string>();
  const failed = new Set<string>();
  const requestedImages = new Map<string, TestImage>();
  class TestImage {
    naturalWidth = 400;
    naturalHeight = 200;
    complete = true;
    onload?: (() => void) | null;
    onerror?: (() => void) | null;
    set src(url: string) {
      images.push(url);
      requestedImages.set(url, this);
      this.complete = !pending.has(url);
    }
  }
  const linearGradient = (...coords: number[]) => {
    const stops: [number, string][] = [];
    return {
      coords,
      stops,
      addColorStop: (at: number, color: string) => stops.push([at, color]),
    };
  };
  const context = {
    fillStyle: "" as string | ReturnType<typeof linearGradient>,
    strokeStyle: "",
    shadowBlur: 0,
    globalCompositeOperation: "source-over",
    fillRect: () => {
      const { fillStyle, globalCompositeOperation } = context;
      if (typeof fillStyle === "string") fills.push(fillStyle);
      else if ("stops" in fillStyle) {
        gradientFills.push({
          composite: globalCompositeOperation,
          coords: fillStyle.coords,
          stops: fillStyle.stops,
        });
      }
    },
    drawImage: (_image: unknown, ...args: number[]) => draws.push(args),
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: linearGradient,
    strokeRect() {
      strokes.push({ color: context.strokeStyle, blur: context.shadowBlur });
    },
    beginPath() {},
    ellipse() {},
    moveTo() {},
    lineTo() {},
    fill() {},
    stroke() {},
  };
  const document = {
    createElement: () => ({ getContext: () => context }),
    addEventListener() {},
    removeEventListener() {},
  };
  const inspection = {
    hovered: null as string | null,
    pinned: null as string | null,
  };
  const imports: Record<string, unknown> = {
    "pixi.js": pixi,
    "neos-filed/artwork/manifest.json": [],
    valtio: { subscribe: () => () => {} },
    "@/api": {
      ygopro: { CardZone: DUEL_CARD_ZONE, CardPosition: DUEL_CARD_POSITION },
      getCardImgUrl: String,
    },
    "@/api/duelAssets": {},
    "@/common": { isExtraDeckCard: () => false },
    "@/config": { useConfig: () => ({ assetsPath: "" }) },
    "@/infra": { eventbus: { emit() {} }, Task: {} },
    "@/infra/cardImageRegistry": {
      shouldUseAnonymousCrossOrigin: () => false,
      cardImageRegistry: {
        isReady: (url: string) => !failed.has(url),
        acquireSyncOrLoad: (url: string) =>
          failed.has(url)
            ? { promise: Promise.reject(new Error(url)) }
            : { immediate: new TestImage() },
      },
    },
    "@/infra/duelImageWarmup": { preloadDuelCardCodes() {} },
    "@/infra/duelPresentationBus": {
      mountedCards: new Set(),
      registerDuelPresentation: (handlers: DuelPresentationHandlers) =>
        Object.assign(bus, handlers),
    },
    "@/infra/packetLookahead": { defaultNow: () => clock.now },
    "./packetLookahead": { getLiveTimeScale: () => 1 },
    "./replayPresentation": replay,
    "@/infra/replayPresentation": replay,
    "@/infra/presentationDelay": { presentationDelay: () => Promise.resolve() },
    "@/infra/presentationSettlement": {
      registerPresentationSettlement: (finish: () => void) => {
        settlements.add(finish);
        return () => settlements.delete(finish);
      },
    },
    "@/stores": {
      cardStore,
      isMe,
      matStore,
      replayStore,
      placeStore: {
        inner: { [MZONE]: { me: [], op: [] }, [SZONE]: { me: [], op: [] } },
      },
      isCardDisabled: () => false,
    },
    "@/stores/settingStore": {
      settingStore: { animation, duel: { fieldArtwork: false } },
    },
    "@/stores/appearanceStore": {
      appearanceStore: {},
      sleeveUrl: () => "sleeve",
    },
    "@/stores/duelDialogs": { registerDuelDialogReset: () => () => {} },
    "@/stores/fieldInspection": { fieldInspection: inspection },
  };
  const mod = {
    exports:
      {} as typeof import("../../src/ui/Duel/PlayMat/PixiStage/animator.ts") &
        typeof import("../../src/ui/Duel/PlayMat/PixiStage/atlasPool.ts") &
        typeof import("../../src/ui/Duel/PlayMat/PixiStage/stageRenderer.ts"),
  };
  loadStage(
    mod,
    (id: string) => {
      assert.ok(id in imports, id);
      return imports[id];
    },
    document,
    TestImage,
    window,
  );
  const animator = new mod.exports.PixiDuelAnimator(isRestoringReplay);
  animator.attach();
  animator.syncCardStore(cards, { placeImmediately, deckReserved: false });
  const pool = new mod.exports.PixiCardTexturePool();
  const canvas = new EventTarget() as HTMLCanvasElement;
  const stage = new mod.exports.PixiDuelStageRenderer({
    canvas,
    animator,
  });
  stage["pool"] = pool;
  const draw = () => {
    pool.commitPendingFronts(() => new Set<string>());
    stage["syncSceneGraph"](clock.now, pool);
    if (stage["hasContinuousVisuals"])
      stage["updateContinuousVisuals"](clock.now);
    return stage["cardSlotPool"].filter((slot) => slot.root.visible);
  };
  const tick = async (dt: number, clamp = false) => {
    await drain();
    clock.now += dt;
    animator.step(clock.now, clamp);
    await drain();
  };
  return {
    animator,
    canvas,
    matStore,
    replayStore,
    stage,
    bus,
    tick,
    draw,
    pool,
    images,
    draws,
    fills,
    gradientFills,
    strokes,
    requestedImages,
    pending,
    failed,
    animation,
    inspection,
    clock,
    settleReplay() {
      clock.settling = true;
      replayStore.isReplay = true;
      replayStore.paused = true;
      settlements.forEach((finish) => finish());
    },
  };
}

it("首帧同步取得真实卡套和场地图，主图在途时不抢跑备用图", () => {
  const { pool, pending, images } = setup([]);
  const sleeve = pool.getSleeveTexture("custom");
  assert.notEqual(sleeve, pool.getFallbackBackTexture());
  assert.equal(sleeve, pool.getSleeveTexture("custom"));
  const field = pool.getFieldTexture("field", "fallback");
  assert.ok(field);
  assert.equal(field, pool.getFieldTexture("field"));
  pending.add("slow");
  assert.equal(pool.getFieldTexture("slow", "fallback"), null);
  assert.equal(pool.getFieldTexture("slow", "fallback"), null);
  assert.deepEqual(images, ["field", "slow"]);
});

it("同一场地图等待一次解码，为双方分别烘焙纵向和横向羽化", () => {
  const { pool, pending, images, requestedImages, draws, gradientFills } =
    setup([]);
  pending.add("field");
  assert.equal(pool.getFieldTexture("field", "fallback", "me"), null);
  assert.equal(pool.getFieldTexture("field", "fallback", "op"), null);
  assert.deepEqual(images, ["field"]);
  requestedImages.get("field")!.onload?.();

  const me = pool.getFieldTexture("field", "fallback", "me");
  const op = pool.getFieldTexture("field", "fallback", "op");
  assert.ok(me && op);
  assert.notEqual(me, op);
  assert.deepEqual(draws[0], draws[1]);
  assert.equal(draws.length, 2);
  const [myVertical, myHorizontal, opVertical, opHorizontal] = gradientFills;
  const transparent = "rgba(255, 255, 255, 0)";
  assert.deepEqual(myVertical.stops, [
    [0, transparent],
    [0.2, "#fff"],
    [1, "#fff"],
  ]);
  assert.deepEqual(opVertical.stops, [
    [0, "#fff"],
    [0.8, "#fff"],
    [1, transparent],
  ]);
  assert.deepEqual(myHorizontal.stops, [
    [0, transparent],
    [0.05, "#fff"],
    [0.95, "#fff"],
    [1, transparent],
  ]);
  assert.deepEqual(myHorizontal, opHorizontal);
  assert.deepEqual(myVertical.coords, [0, 0, 0, draws[0][7]]);
  assert.deepEqual(myHorizontal.coords, [0, 0, draws[0][6], 0]);
  assert.ok(
    gradientFills.every(({ composite }) => composite === "destination-in"),
  );
});

it("选卡和悬停光边共用白色图集，呼吸只改变透明度", () => {
  const selected = testCard(MZONE, 0);
  const selectable = testCard(MZONE, 1);
  const hand = testCard(HAND);
  selected.selectInfo.selected = true;
  selectable.selectInfo.selectable = true;
  const { animator, draw, clock, strokes, stage } = setup([
    selected,
    selectable,
    hand,
  ]);
  animator.setHoveredCard(hand.uuid);
  const [blue, mint, hovered] = draw();
  assert.equal(blue.rims[0].tint, 0x0099ff);
  assert.equal(mint.rims[0].tint, 0x74f5ba);
  assert.deepEqual(
    hovered.rims.map((sprite) => sprite.tint),
    [0x73e1ff, 0x9be8ff],
  );
  assert.equal(blue.rims[0].texture, mint.rims[0].texture);
  assert.equal(blue.rims[0].texture.source, hovered.rims[0].texture.source);
  assert.ok(
    strokes.some(
      ({ blur, color }) => blur > 0 && color === "rgba(255, 255, 255, 0.2)",
    ),
  );
  for (const { root } of [blue, mint, hovered]) {
    assert.ok(
      root.children.every((child) => !(child instanceof pixi.Graphics)),
    );
  }
  assert.equal(stage["cardOverlayBatch"].graphics.visible, false);

  const geometry = (sprite: pixi.Sprite) => [
    sprite.x,
    sprite.y,
    sprite.width,
    sprite.height,
    sprite.rotation,
  ];
  const rim = blue.rims[0];
  const before = geometry(rim);
  const alpha = rim.alpha;
  const bakedStrokes = strokes.length;
  clock.now += 500;
  draw();
  assert.equal(blue.rims[0], rim);
  assert.notEqual(rim.alpha, alpha);
  assert.equal(blue.rims[1].alpha, 0.96);
  assert.deepEqual(geometry(rim), before);
  assert.equal(strokes.length, bakedStrokes);
});

it("取对象的静止覆盖层复用几何，同时保留重叠卡片的遮挡顺序", () => {
  const lower = testCard(MZONE, 0);
  const upper = testCard(MZONE, 1);
  lower.targeted = true;
  const { animator, stage, draw, clock, animation } = setup([lower, upper]);
  animation.enabled = false;
  const lowerPose = animator.getPose(lower.uuid)!;
  const upperPose = animator.getPose(upper.uuid)!;
  upperPose.x = lowerPose.x;
  upperPose.zIndex = lowerPose.zIndex;
  const [, upperSlot] = draw();
  const [batch] = stage["depthOverlayBatches"];
  assert.ok(batch?.graphics.visible);
  assert.equal(stage["cardOverlayBatch"].graphics.visible, false);
  const layer = stage["cardLayer"];
  layer.sortChildren();
  assert.equal(
    layer.getChildAt(layer.getChildIndex(batch.root) + 1),
    upperSlot.root,
  );

  const instruction = batch.graphics.context.instructions[0];
  clock.now += 500;
  draw();
  assert.equal(batch.graphics.context.instructions[0], instruction);
  upperPose.x += 260;
  draw();
  assert.equal(batch.graphics.visible, false);
  assert.equal(stage["cardOverlayBatch"].graphics.visible, true);
});

it("关系线和攻击箭头仅在可见端点或视口变化时重建", () => {
  const source = testCard(MZONE, 0);
  const target = testCard(MZONE, 3);
  const other = testCard(HAND);
  const { animator, matStore, stage } = setup([source, target, other]);
  stage["collectPiles"]([source, target, other]);
  const viewport = animator.getViewport();
  const relations = [{ source, target, kind: "chain" as const, number: 1 }];
  const draw = (inspected: string | null = source.uuid, vp = viewport) => {
    stage["renderRelationsAndAttack"](relations, inspected, vp);
    return stage["relationGraphics"].context.instructions[0];
  };
  const line = draw();
  assert.ok(line);
  animator.getPose(other.uuid)!.x += 150;
  assert.equal(draw(), line);
  assert.equal(draw(target.uuid, { ...viewport }), line);

  const enlarged = draw(source.uuid, { ...viewport, scale: 0.8 });
  assert.ok(enlarged && enlarged !== line);
  const restored = draw();
  target.location = { ...target.location, sequence: 4 };
  assert.notEqual(draw(), restored);
  target.location = {
    ...target.location,
    position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
  };
  assert.equal(draw(), undefined);

  matStore.attackDeclaration = {
    attackerUuid: source.uuid,
    directAttack: true,
  };
  const direct = draw(null);
  assert.ok(direct);
  assert.ok(stage["attackLabel"]?.visible);
  assert.equal(draw(null), direct);
  matStore.attackDeclaration = {
    attackerUuid: source.uuid,
    targetUuid: target.uuid,
    directAttack: false,
  };
  const targeted = draw(null);
  assert.ok(targeted && targeted !== direct);
  assert.equal(stage["attackLabel"]?.visible, false);
  matStore.attackDeclaration = undefined;
  assert.equal(draw(null), undefined);
});

it("正面图失败后可从共享池恢复，宽图等比居中填入深色槽位", async () => {
  const { pool, failed, draws, fills } = setup([]);
  const pinned = () => new Set<string>();
  failed.add("front");
  assert.equal(pool.getFrontTexture("front"), null);
  await drain();
  failed.delete("front");
  assert.equal(pool.getFrontTexture("front"), null);
  pool.commitPendingFronts(pinned);
  assert.ok(pool.getFrontTexture("front"));
  assert.equal(fills.at(-1), "#313746");
  assert.deepEqual(draws.at(-1), [0, 122.5, 256, 128]);
});

function anchorFor(
  animator: ReturnType<typeof setup>["animator"],
  card: CardType,
) {
  const anchor = {
    style: { setProperty() {} },
    dataset: {},
  } as unknown as HTMLElement;
  animator.registerDomAnchor(card.uuid, anchor);
  return anchor.dataset;
}

it("可见卡提级，每帧最多提交三张，丢失上下文时清除余队", (t) => {
  const { pool, draws } = setup([]);
  const pinned = () => new Set<string>();
  t.mock.method(performance, "now", () => 0);
  for (let i = 0; i < 10; i++) pool.preloadFrontTexture(String(i));
  pool.getFrontTexture("9");
  const before = draws.length;
  pool.commitPendingFronts(pinned);
  assert.equal(draws.length - before, 3);
  assert.ok(pool.getFrontTexture("9"));
  assert.equal(pool.getFrontTexture("2"), null);
  assert.equal(pool.hasPendingFronts, true);
  pool.handleContextLost();
  assert.equal(pool.hasPendingFronts, false);
  assert.equal(pool.commitPendingFronts(pinned), false);
});

it("提交达到 2ms 时让出本帧，队列排空后不再绘制", (t) => {
  const { pool, stage, replayStore, animation } = setup([]);
  animation.enabled = false;
  Object.assign(replayStore, { isReplay: true, paused: true });
  const render = t.mock.fn();
  stage["app"] = {
    render,
    ticker: { minFPS: 20, started: true },
  } as unknown as pixi.Application;
  let now = 0;
  t.mock.method(performance, "now", () => (now += 2));
  for (let i = 0; i < 4; i++) pool.getFrontTexture(String(i));
  stage["renderFrame"](0);
  assert.equal(pool["frontTextures"].size, 1);
  assert.equal(pool.hasPendingFronts, true);
  for (let i = 1; i <= 4; i++) stage["renderFrame"](i * 10);
  assert.equal(pool["frontTextures"].size, 4);
  assert.equal(render.mock.callCount(), 4);
  assert.equal(pool.hasPendingFronts, false);
  const calls = render.mock.callCount();
  stage["renderFrame"](840);
  assert.equal(render.mock.callCount(), calls);
  assert.equal(stage["sceneDirty"], false);
});

it("图集初次上传整页，后续只提交新增槽位，异常恢复绑定并回退整页", (t) => {
  const { pool } = setup([]);
  const pinned = () => new Set<string>();
  const add = (url: string) => {
    pool.getFrontTexture(url);
    pool.commitPendingFronts(pinned);
  };
  add("one");
  const page = pool["pages"][0];
  const update = t.mock.method(page.source, "update");
  const previous = {};
  const bindTexture = t.mock.fn();
  const texSubImage2D = t.mock.fn();
  const gl = {
    TEXTURE_2D: 1,
    TEXTURE_BINDING_2D: 2,
    RGBA: 3,
    UNSIGNED_BYTE: 4,
    NO_ERROR: 0,
    isContextLost: () => false,
    isTexture: () => true,
    getParameter: (key: number) => (key === 2 ? previous : false),
    bindTexture,
    pixelStorei() {},
    texSubImage2D,
    getError: () => 0,
  };
  const renderer = { uid: 1, gl } as unknown as pixi.Renderer;
  pool.flushUpdates(renderer);
  assert.equal(update.mock.callCount(), 1);
  Object.assign(page.source._gpuData, {
    1: {
      texture: {},
      width: 2048,
      height: 2048,
      target: 1,
      format: 3,
      type: 4,
    },
  });
  add("two");
  pool.flushUpdates(renderer);
  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(
    texSubImage2D.mock.calls[0].arguments.slice(0, 6),
    [1, 0, 256, 0, 3, 4],
  );
  texSubImage2D.mock.mockImplementation(() => {
    throw new Error("upload");
  });
  add("three");
  pool.flushUpdates(renderer);
  assert.equal(update.mock.callCount(), 2);
  assert.deepEqual(bindTexture.mock.calls.at(-1)?.arguments, [1, previous]);
  pool.flushUpdates(renderer);
  assert.equal(update.mock.callCount(), 2);
});

it("回放定位的移动在目标帧统一落位，重复同步不再写入样式", async () => {
  const card = testCard(MZONE);
  let restoring = false;
  const { animator, bus } = setup([card], true, () => restoring);
  let writes = 0;
  let transform = "";
  const anchor = {
    style: {
      get transform() {
        return transform;
      },
      set transform(value: string) {
        transform = value;
        writes++;
      },
      setProperty() {
        writes++;
      },
    },
    dataset: {},
  } as unknown as HTMLElement;
  animator.registerDomAnchor(card.uuid, anchor);
  const before = transform;
  writes = 0;

  restoring = true;
  card.location = { ...card.location, sequence: 2 };
  await bus.callCardMove(card.uuid, { immediate: true });
  assert.equal(transform, before);
  assert.equal(writes, 0);

  restoring = false;
  animator.snapAllToResting();
  assert.notEqual(transform, before);
  assert.ok(writes > 0);
  writes = 0;
  animator.snapAllToResting();
  assert.equal(writes, 0);
});

it("手牌洗切从悬停位置收拢，偏轴换面时锚点和可见纹理同时转背", async () => {
  const cards = Array.from({ length: 6 }, (_, i) => testCard(HAND, i));
  const { animator, tick, bus, draw, pool } = setup(cards);
  const card = cards[5];
  const { uuid } = card;
  const dataset = anchorFor(animator, card);
  const pose = animator.getPose(uuid)!;
  const start = { ...pose };
  animator.setHoveredCard(uuid);
  const before = projectCardPose(
    animator.getVisualPose(card, pose),
    animator.getViewport(),
  );
  let covered = 0;
  const done = bus.callCardShuffle(uuid, { onCovered: () => covered++ });
  await drain();
  assert.equal(animator.isHandCardLifted(uuid), false);
  assert.equal(pose.y, start.y - 9);
  assert.equal(pose.z, start.z + 10);
  assert.deepEqual(projectCardPose(pose, animator.getViewport()), before);
  await tick(118);
  assert.equal(dataset.cardFacing, "back");
  assert.equal(draw()[5].mesh.texture, pool.getSleeveTexture("sleeve"));
  assert.equal(covered, 0);
  await tick(42);
  assert.ok(Math.abs(pose.ry - 135) < 1e-6);
  await tick(80);
  assert.equal(covered, 1);
  animator.setRenderingAvailable(false);
  await done;
  assert.equal(covered, 1);
  assert.deepEqual(pose, start);
  assert.equal(animator.isHandCardLifted(uuid), true);
});

it("收拢期间丢失上下文、卸载或替换条目均释放等待，只有未取消的连接补换码", async () => {
  for (const action of ["lost", "detach", "replace", "cancel", "queued"]) {
    const card = testCard(HAND);
    const { animator, bus, canvas, stage } = setup([card]);
    const conn = new AbortController();
    let covered = 0;
    const done = bus.callCardShuffle(card.uuid, {
      signal: conn.signal,
      onCovered: () => covered++,
    });
    if (action !== "queued") await drain();
    if (action === "lost") {
      stage["bindContextEvents"]();
      canvas.dispatchEvent(new Event("webglcontextlost"));
    } else if (action === "cancel") conn.abort();
    else if (action === "replace") {
      animator.syncCardStore([], {
        placeImmediately: true,
        deckReserved: false,
      });
      animator.snapAllToResting();
    } else animator.detach();
    await done;
    assert.equal(covered, action === "cancel" ? 0 : 1, action);
    assert.equal(animator.getActiveAnimationUuids().size, 0);
    if (action === "lost") {
      canvas.dispatchEvent(new Event("webglcontextrestored"));
      const resumed = bus.callCardShuffle(card.uuid, {
        onCovered: () => covered++,
      });
      await drain();
      assert.equal(animator.getFlags(card.uuid).shuffling, true);
      animator.detach();
      await resumed;
      assert.equal(covered, 2);
    }
  }
});

it("静止主卡组无需等移动帧，洗切逐张分层，底牌落定后顶牌仍在", async () => {
  const deck = Array.from({ length: 40 }, (_, i) => testCard(DECK, 39 - i, 0));
  const { animator, bus, stage, tick, draw } = setup(deck);
  await Promise.all(deck.map((card) => bus.callCardMove(card.uuid)));
  const done = Promise.all(
    deck.map((card) => bus.callCardShuffle(card.uuid, { deckSize: 40 })),
  );
  await tick(760);
  assert.equal(draw().length, 0);
  const sprites = stage["stackShuffleSprites"];
  assert.equal(sprites.length, 40);
  assert.equal(stage["stackThicknessGraphics"].context.instructions.length, 0);
  assert.equal(animator.getPose(deck[39].uuid)!.deckCut, 1);
  for (let i = 0; i < 40; i++) {
    const cut = deckShuffleProgress(0.95, i, 40);
    const center = projectPlanePoint(
      400 + deckShuffleX(cut, i, 340, 120),
      340,
      i + 0.1,
      animator.getViewport(),
    );
    assert.ok(Math.abs(sprites[i].x - center.u) < 1e-6);
    assert.ok(Math.abs(sprites[i].y - center.v) < 1e-6);
    assert.equal(sprites[i].alpha, 1);
    assert.equal(sprites[i].visible, true);
  }
  await tick(40);
  await done;
  assert.equal(draw().length, 1);
  assert.ok(sprites.every((sp) => !sp.visible));
  assert.ok(stage["stackThicknessGraphics"].context.instructions.length > 0);
});

it("新卡中心入场，真实长帧只推进 64 毫秒，手动单步与重建仍能直接落位", async () => {
  const card = testCard(DECK);
  const { animator, tick, clock } = setup([card], false);
  const pose = animator.getPose(card.uuid)!;
  assert.deepEqual([pose.x, pose.y, pose.z, pose.height], [0, 0, 0, 0]);
  await tick(500, true);
  assert.equal(pose.x, 128);
  await tick(500);
  assert.equal(pose.x, 400);
  assert.equal(pose.height, 120);
  clock.rebuilding = true;
  const next = testCard(DECK, 1);
  animator.syncCardStore([card, next], {
    placeImmediately: false,
    deckReserved: false,
  });
  assert.equal(animator.getPose(next.uuid)!.x, 400);
});

it("已知抽牌和未知回手途中保持平面，锚点朝向不受内部转角影响", async () => {
  for (const known of [true, false]) {
    const card = testCard(known ? DECK : GRAVE);
    const { bus, animator, tick, draw } = setup([card]);
    const dataset = anchorFor(animator, card);
    card.code = known ? 1 : 0;
    card.location = { ...card.location, zone: HAND };
    const done = bus.callCardMove(card.uuid);
    await tick(100);
    const pose = animator.getPose(card.uuid)!;
    assert.equal(pose.ry, 90);
    assert.equal(dataset.cardFacing, known ? "front" : "back");
    assert.equal(dataset.cardRy, known ? "0" : "180");
    const [slot] = draw();
    assert.ok(slot.sprite.visible && !slot.mesh.visible);
    const flat = projectCardPose(
      { ...pose, ry: known ? 0 : 180 },
      animator.getViewport(),
      0,
      0.96,
    );
    assert.ok(Math.abs(slot.sprite.width - flat.projectedWidth) < 1e-6);
    await tick(100);
    await done;
  }
});

it("场上移动和落地的缓动分别由横坐标和深度继承，确认和洗切后恢复原曲线", async () => {
  const card = testCard(DECK);
  const { bus, animator, tick } = setup([card]);
  const pose = animator.getPose(card.uuid)!;
  card.location = { ...card.location, zone: MZONE };
  card.location = {
    ...card.location,
    position: DUEL_CARD_POSITION.FACEUP_ATTACK,
  };
  const enter = bus.callCardMove(card.uuid);
  await tick(200);
  await tick(80);
  await enter;
  assert.deepEqual([pose.x, pose.z], [-260, 0]);
  const confirm = bus.callCardConfirm(card.uuid);
  await tick(100);
  await tick(100);
  await confirm;
  card.location = { ...card.location, zone: HAND };
  const move = bus.callCardMove(card.uuid);
  await tick(100);
  assert.ok(Math.abs(pose.x - (-260 + 260 * Math.SQRT1_2)) < 1e-6);
  assert.equal(pose.z, 1.25);
  assert.equal(pose.height, 125);
  await tick(100);
  await move;
  const shuffle = bus.callCardShuffle(card.uuid, { onCovered: () => {} });
  for (const dt of [240, 150, 190, 270]) await tick(dt);
  await shuffle;
  card.location = { ...card.location, zone: GRAVE };
  const leave = bus.callCardMove(card.uuid);
  await tick(100);
  const x = pose.x;
  assert.equal(pose.z, 3.75);
  assert.equal(pose.subZ, 50);
  await tick(100);
  await leave;
  assert.ok(Math.abs(x - pose.x * Math.SQRT1_2) < 1e-6);
});

it("栈顶确认时底座固定且保留次顶牌，确认结束后恢复单张代表牌", async () => {
  const deck = [testCard(DECK, 0), testCard(DECK, 1), testCard(DECK, 2)];
  const { bus, stage, tick, draw } = setup(deck);
  assert.equal(draw().length, 1);
  const done = bus.callCardConfirm(deck[2].uuid);
  await tick(50);
  const [second, top] = draw();
  assert.ok(second.sprite.visible && top.mesh.visible);
  const base = stage["stackThicknessGraphics"].getBounds().rectangle.clone();
  await tick(50);
  assert.equal(draw().length, 2);
  assert.deepEqual(stage["stackThicknessGraphics"].getBounds().rectangle, base);
  await tick(100);
  await done;
  assert.equal(draw().length, 1);
});

it("对方牌堆五张牌并发铺开供正向阅读，结束和取消后都恢复牌堆", async () => {
  const cards = Array.from({ length: 7 }, (_, i) => {
    const card = testCard(GRAVE, i, 1000001 + i);
    card.location = { ...card.location, controller: 1 };
    return card;
  });
  const { animator, bus, stage, tick, draw } = setup(cards);
  const resting = cards.map(({ uuid }) => ({ ...animator.getPose(uuid)! }));
  const confirm = (group: CardType[], signal?: AbortSignal) =>
    Promise.all(
      group.map(({ uuid }, index) =>
        bus.callCardConfirm(uuid, {
          spread: { index, count: group.length },
          signal,
        }),
      ),
    );

  const group = cards.slice(-5).reverse();
  const done = confirm(group);
  await tick(200);
  assert.deepEqual(
    [...animator.getActiveAnimationUuids()],
    group.map(({ uuid }) => uuid),
  );
  for (const { uuid } of group) {
    assert.ok(animator.getFlags(uuid).confirmSpread);
    assert.ok(Math.abs(animator.getPose(uuid)!.ry - 180) < 1e-6);
  }
  assert.equal(
    stage["collectPiles"](cards).values().next().value?.top,
    cards[1],
  );
  await tick(200);
  const revealed = draw().slice(1).reverse();
  assert.equal(revealed.length, 5);
  for (const [index, { sprite }] of revealed.entries()) {
    assert.ok(sprite.visible);
    assert.ok(Math.cos(sprite.rotation) > 0.999);
    if (index > 0) {
      const previous = revealed[index - 1].sprite;
      assert.ok(sprite.x - sprite.width / 2 > previous.x + previous.width / 2);
    }
  }
  await tick(220);
  await done;
  assert.equal(draw().length, 1);

  const controller = new AbortController();
  const cancelled = confirm(cards.slice(0, 2).reverse(), controller.signal);
  await tick(200);
  assert.equal(animator.getActiveAnimationUuids().size, 2);
  controller.abort();
  await cancelled;
  assert.equal(animator.getActiveAnimationUuids().size, 0);
  assert.deepEqual(
    cards.map(({ uuid }) => animator.getPose(uuid)),
    resting,
  );
  assert.equal(draw().length, 1);
});

it("可操作盘面的盖卡预览按原时长呼吸，随反面网格收窄，关闭动画后静止", async () => {
  const card = testCard(SZONE);
  card.location = { ...card.location, position: DUEL_CARD_POSITION.FACEDOWN };
  card.selectInfo.selectable = true;
  const { animator, animation, draw, stage, tick } = setup([card]);
  await tick(300);
  draw();
  const [slot] = draw();
  assert.equal(slot.previewSprite.alpha, 0.5);
  await tick(1570);
  draw();
  assert.ok(Math.abs(slot.previewSprite.alpha - 0.9) < 1e-6);
  animator.getPose(card.uuid)!.ry = 135;
  draw();
  assert.equal(slot.previewSprite.visible, false);
  assert.ok(slot.previewMesh?.visible);
  assert.deepEqual(
    slot.previewMesh.geometry.positions,
    slot.mesh.geometry.positions,
  );
  animation.enabled = false;
  draw();
  assert.equal(stage["hasContinuousVisuals"], false);
  assert.ok(Math.abs(slot.previewMesh.alpha - 0.7) < 1e-6);
  assert.equal(slot.previewMesh.tint, 0xb3b3b3);
});

it("超量素材吸入和宿主洗切时不重复绘制卡背，展开阶段层级平滑回落", async () => {
  const host = testCard(MZONE, 1);
  const other = testCard(MZONE, 3);
  host.location = { ...host.location, position: DUEL_CARD_POSITION.FACEDOWN };
  other.location = { ...other.location, position: DUEL_CARD_POSITION.FACEDOWN };
  const material = testCard(MZONE, 1);
  material.uuid = "material";
  material.location = { ...material.location, is_overlay: true };
  const { stage, bus, tick, draw, animator } = setup([host, material, other]);
  const layers = () => {
    draw();
    return stage["overlayUnderlaySprites"].filter((sp) => sp.visible).length;
  };
  assert.equal(layers(), 1);
  const attach = bus.callCardMove(material.uuid, {
    overlayAnimation: "summon",
  });
  await tick(100);
  assert.equal(layers(), 0);
  await tick(190);
  await tick(60);
  await attach;
  assert.equal(layers(), 1);
  const shuffle = bus.callSetCardShuffle(
    [host, other],
    new AbortController().signal,
  );
  for (const dt of [200, 160, 230, 150, 100]) {
    await tick(dt);
    assert.equal(layers(), 0);
    const [first, second] = draw();
    assert.ok(first.root.zIndex > second.root.zIndex);
  }
  const pose = animator.getPose(host.uuid)!;
  assert.ok(Math.abs(pose.zIndex - 26.5) < 1e-6);
  await tick(100);
  await shuffle;
  assert.equal(pose.zIndex, 3);
  assert.equal(layers(), 1);
});

it("表侧破坏缺图时十一块碎片用正面底板，上下文丢失后直接完成余下阶段", async () => {
  const card = testCard(MZONE, 2);
  const { animator, stage, bus, tick, pool, failed } = setup([card]);
  failed.add(String(card.code));
  card.location = { ...card.location, zone: GRAVE };
  const done = bus.callCardMove(card.uuid, {
    destruction: { position: DUEL_CARD_POSITION.FACEUP_ATTACK },
  });
  await tick(60);
  stage["renderDestructions"](animator.getViewport(), pool);
  const [shards] = stage["shardMeshPool"];
  assert.equal(shards.mesh.texture, pool.getFallbackFrontTexture());
  assert.equal(shards.indices.length, (9 * 2 + 2) * 3);
  assert.ok(shards.vertices.every(Number.isFinite));
  animator.setRenderingAvailable(false);
  await done;
  assert.equal(animator.getDestructions().length, 0);
  assert.equal(animator.getFlags(card.uuid).hiddenByDestruction, false);
  assert.equal(animator.getPose(card.uuid)?.height, 100);
});

it("菜单上浮只计一次，确认和聚焦结束后恢复静止坐标，移出手牌仍从上浮处出发", async () => {
  const card = testCard(HAND);
  const { animator, bus, tick } = setup([card]);
  const pose = animator.getPose(card.uuid)!;
  const { y, z } = pose;
  animator.setMenuOpenCard(card.uuid);
  for (const [effect, dt] of [
    [bus.callCardConfirm, 100],
    [bus.callCardFocus, 150],
  ] as const) {
    const done = effect(card.uuid);
    await drain();
    assert.deepEqual([pose.y, pose.z], [y - 9, z + 10]);
    await tick(dt);
    await tick(dt);
    await done;
    assert.deepEqual([pose.y, pose.z], [y, z]);
  }
  card.location = { ...card.location, zone: GRAVE };
  const move = bus.callCardMove(card.uuid);
  await drain();
  assert.deepEqual([pose.y, pose.z], [y - 9, z + 10]);
  await tick(200);
  await move;
  assert.equal(animator.isHandCardLifted(card.uuid), false);
});

it("手牌上浮只更新自己的卡槽，保持纹理缓存和静止卡位姿", (t) => {
  const hand = testCard(HAND);
  hand.targeted = true;
  const other = testCard(MZONE, 2);
  const { stage, animator, pool, clock } = setup([hand, other]);
  const render = t.mock.fn();
  stage["app"] = {
    render,
    ticker: { minFPS: 20, started: true },
  } as unknown as pixi.Application;
  const rebuild = t.mock.fn(stage["syncSceneGraph"].bind(stage));
  stage["syncSceneGraph"] = rebuild;
  const textures = t.mock.method(pool, "getFrontTexture");
  stage["renderFrame"](0);
  stage["renderFrame"](1);
  const slot = stage["cardSlotByUuid"].get(hand.uuid)!;
  const stationary = stage["cardSlotByUuid"].get(other.uuid)!;
  const originalY = slot.sprite.y;
  const originalDepth = slot.root.zIndex;
  const stationaryY = stationary.sprite.y;
  const queries = textures.mock.callCount();
  const edge = slot.quad!.tl.y;
  animator.setHoveredCard(hand.uuid, false);
  for (let frame = 1; frame <= 12; frame++) {
    clock.now = frame * 16;
    stage["renderFrame"](clock.now);
  }
  assert.equal(rebuild.mock.callCount(), 2);
  assert.equal(textures.mock.callCount(), queries);
  assert.ok(slot.sprite.y < originalY);
  assert.ok(slot.quad!.tl.y < edge);
  assert.ok(
    stage["streamingBatches"].some((batch) => batch.streamSlots.includes(slot)),
  );
  assert.ok(slot.root.zIndex > originalDepth);
  assert.equal(stationary.sprite.y, stationaryY);
  assert.equal(stage["cardSlotByUuid"].get(hand.uuid), slot);
  animator.clearHoveredCard(hand.uuid);
  stage["renderFrame"](clock.now + 16);
  assert.equal(slot.sprite.y, originalY);
  assert.equal(slot.root.zIndex, originalDepth);
  assert.equal(rebuild.mock.callCount(), 2);
});

it("普通检查卡不唤醒画布，但切换到关联端点和离开端点都重绘", () => {
  const source = testCard(MZONE, 0);
  const target = testCard(MZONE, 1);
  const other = testCard(MZONE, 2);
  source.equipTarget = target.uuid;
  const { inspection, stage, draw } = setup([source, target, other]);
  draw();
  inspection.pinned = other.uuid;
  stage["updateInspection"]();
  assert.equal(stage["sceneDirty"], false);
  inspection.hovered = source.uuid;
  stage["updateInspection"]();
  assert.equal(stage["sceneDirty"], true);
  draw();
  inspection.hovered = null;
  stage["updateInspection"]();
  assert.equal(stage["sceneDirty"], true);
});

it("同卡的新聚焦抢占收尾项，连锁结束释放正在播放和排队的聚焦", async () => {
  const card = testCard(HAND);
  const { animator, bus, tick } = setup([card]);
  const resting = { ...animator.getPose(card.uuid) };
  let returning = false;
  const first = bus.callCardFocus(card.uuid, {
    onReturnStart: () => {
      returning = true;
    },
  });
  await tick(1000);
  assert.equal(returning, true);
  const next = bus.callCardFocus(card.uuid);
  await first;
  await drain();
  assert.equal(animator.getFlags(card.uuid).focusing, true);
  const queued = bus.callCardFocus(card.uuid);
  bus.settleCardFocus([card.uuid]);
  await Promise.all([next, queued]);
  await drain();
  assert.equal(animator.getFlags(card.uuid).focusing, false);
  assert.deepEqual(animator.getPose(card.uuid), resting);
});

it("呼吸帧跳过投影与纹理查询，暂停回放或仅展示盖卡时停止绘制", (t) => {
  const hand = testCard(HAND);
  const cover = testCard(SZONE);
  hand.selectInfo.selectable = true;
  cover.location = {
    ...cover.location,
    position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
  };
  const { stage, animator, pool, replayStore } = setup([hand, cover]);
  const render = t.mock.fn();
  stage["app"] = {
    render,
    ticker: { minFPS: 20, started: true },
  } as unknown as pixi.Application;
  stage["renderFrame"](-1);
  render.mock.resetCalls();
  const step = t.mock.method(animator, "step");
  const getTexture = t.mock.method(pool, "getFrontTexture");

  stage["renderFrame"](0);
  const rim = stage["cardSlotPool"][0].rims[0];
  const alpha = rim.alpha;
  const textureQueries = getTexture.mock.callCount();
  assert.ok(textureQueries > 0);
  stage["renderFrame"](500);
  assert.notEqual(rim.alpha, alpha);
  assert.equal(render.mock.callCount(), 2);
  assert.equal(step.mock.callCount(), 1);
  assert.equal(getTexture.mock.callCount(), textureQueries);

  Object.assign(replayStore, { isReplay: true, paused: true });
  stage.requestRedraw();
  stage["renderFrame"](600);
  stage["renderFrame"](1400);
  assert.equal(render.mock.callCount(), 3);

  replayStore.isReplay = false;
  hand.selectInfo.selectable = false;
  stage.requestRedraw();
  stage["renderFrame"](1500);
  stage["renderFrame"](2300);
  assert.equal(render.mock.callCount(), 4);
  assert.equal(stage["cardSlotPool"][1].previewSprite.alpha, 0.7);
});

it("暂停回放立即停表，在途聚焦落位后只提交最后一帧", async (t) => {
  const card = testCard(HAND);
  const { animator, bus, clock, settleReplay, stage } = setup([card]);
  t.after(() => animator.detach());
  const render = t.mock.fn();
  const ticker = {
    minFPS: 20,
    started: false,
    start() {
      this.started = true;
    },
    stop() {
      this.started = false;
    },
  };
  stage["app"] = { render, ticker } as unknown as pixi.Application;
  stage["bindStoreSubscriptions"]();
  stage["renderFrame"](0);
  const resting = { ...animator.getPose(card.uuid) };
  const focus = bus.callCardFocus(card.uuid);
  await drain();
  assert.ok(ticker.started);
  clock.now = 70;
  stage["renderFrame"](clock.now);
  assert.ok(animator.getFlags(card.uuid).focusing);
  assert.notDeepEqual(animator.getPose(card.uuid), resting);

  const framesBeforePause = render.mock.callCount();
  settleReplay();
  assert.equal(ticker.started, false);
  await focus;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(animator.getPose(card.uuid), resting);
  assert.equal(animator.getFlags(card.uuid).focusing, false);
  assert.equal(render.mock.callCount(), framesBeforePause + 1);
  stage["renderFrame"](1200);
  assert.equal(render.mock.callCount(), framesBeforePause + 1);
  assert.equal(ticker.started, false);
});

it("攻击宣言静止，关闭动画后区域提示只在到期时唤醒一次", (t) => {
  const card = testCard(MZONE, 1);
  const { stage, draw, matStore, animation } = setup([card]);
  matStore.attackDeclaration = { attackerUuid: card.uuid, directAttack: true };
  draw();
  assert.equal(stage["hasContinuousVisuals"], false);
  card.targeted = true;
  draw();
  assert.equal(stage["hasContinuousVisuals"], true);
  animation.enabled = false;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  matStore.hint = { zoneHintAt: Date.now(), zones: [card.location] };
  draw();
  assert.equal(stage["hasContinuousVisuals"], false);
  t.mock.timers.tick(1000);
  draw();
  t.mock.timers.tick(600);
  assert.equal(stage["sceneDirty"], false);
  t.mock.timers.tick(16);
  assert.equal(stage["sceneDirty"], true);
  draw();
  t.mock.timers.tick(2000);
  assert.equal(stage["sceneDirty"], false);
});

it("场上卡变换直接写入实际热区和徽章，重复同步无样式写入", () => {
  function element() {
    const writes: string[] = [];
    let transform = "";
    const node = {
      style: {
        get transform() {
          return transform;
        },
        set transform(value: string) {
          writes.push(value);
          transform = value;
        },
        setProperty() {
          assert.fail("位姿不能写入继承的样式属性");
        },
      },
      dataset: {},
    } as unknown as HTMLElement;
    return { node, writes };
  }

  const card = testCard(MZONE);
  const { animator } = setup([card]);
  const pose = animator.getPose(card.uuid)!;
  Object.assign(pose, { x: 120, y: 0, z: 149.9, height: 100, rz: 90 });
  const root = element();
  const surface = element();
  const arrows = element();
  const chain = element();
  const info = element();
  const parts = {
    hitSurface: surface.node,
    linkArrows: arrows.node as unknown as SVGSVGElement,
    chainMarkers: chain.node,
    fieldInfo: info.node,
  };
  animator.registerDomAnchor(card.uuid, root.node, false, parts);

  assert.equal(
    root.node.style.transform,
    `translate(120px, 0px) rotateZ(90deg) scale(${100 / 120})`,
  );
  const [, offset, scale] = surface.node.style.transform.match(
    /^translate[(]0px, ([-.0-9]+)px[)] scale[(]([.0-9]+)[)]$/,
  )!;
  assert.ok(Math.abs(Number(offset) + 16) < 1e-8);
  assert.ok(Math.abs(Number(scale) - 10 / 9) < 1e-8);
  assert.equal(arrows.node.style.transform, surface.node.style.transform);
  assert.equal(
    chain.node.style.transform,
    `translate(0px, ${offset}px) translate(-50%, -50%) rotateZ(-90deg)`,
  );
  assert.equal(
    info.node.style.transform,
    chain.node.style.transform + " scale(1.2)",
  );

  animator.registerDomAnchor(card.uuid, root.node, false, parts);
  for (const { writes } of [root, surface, arrows, chain, info]) {
    assert.equal(writes.length, 1);
  }

  // 卡片旋转 90 度后，热区的局部纵向偏移成为屏幕横向偏移。
  const frame = { left: 13.5, top: 37.25, width: 1000, height: 640 } as DOMRect;
  const initial = animator.getViewport();
  animator.cacheStageFrame(frame, initial.width, initial.height);
  const menu = animator.cardMenuBounds(card.uuid, surface.node)!;
  const centerX =
    frame.left +
    (initial.width / 2 + (120 - (Number(offset) * 100) / 120) * initial.scale) *
      (frame.width / initial.width);
  const centerY = frame.top + frame.height / 2;
  assert.ok(Math.abs((menu.left + menu.right) / 2 - centerX) < 0.5);
  assert.ok(Math.abs((menu.top + menu.bottom) / 2 - centerY) < 0.5);
  assert.ok(
    Math.abs(
      menu.right -
        menu.left -
        (96 * Number(scale) * initial.scale * frame.width) / initial.width,
    ) < 0.5,
  );
  assert.equal(animator.cardMenuBounds(card.uuid, root.node), undefined);
  const quad = animator.getVisualProjection(card, pose);
  const originalX = quad.center.u;
  const viewport = { ...animator.getViewport(), scale: 0.8, planeRotateX: 10 };
  // 角标卸载后，视口仍可更新热区，不再写入原来的角标元素。
  animator.registerDomAnchor(card.uuid, root.node, false, {
    hitSurface: surface.node,
  });
  animator.setViewport(viewport);
  assert.equal(surface.writes.length, 2);
  assert.equal(info.writes.length, 1);
  assert.equal(chain.writes.length, 1);
  assert.equal(arrows.writes.length, 1);
  assert.equal(animator.getVisualProjection(card, pose), quad);
  assert.notEqual(quad.center.u, originalX);
  assert.deepEqual(
    quad,
    projectCardPose(pose, viewport, card.location.sequence, 0.96),
  );
});

it("粗指针变化重新排布静止手牌，同步普通卡片信息时不重查媒体条件", () => {
  const cards = Array.from({ length: 12 }, (_, i) => testCard(HAND, i));
  const media = "(any-pointer: coarse)";
  const query = Object.assign(new EventTarget(), {
    media,
    matches: false,
    onchange: null,
    addListener() {},
    removeListener() {},
  });
  let queries = 0;
  const { animator } = setup(cards, true, undefined, {
    innerWidth: 1280,
    innerHeight: 720,
    matchMedia(value) {
      assert.equal(value, media);
      queries++;
      return query;
    },
  });
  const card = cards.at(-1)!;
  const pose = animator.getPose(card.uuid)!;
  const originalX = pose.x;
  card.counters[1] = 2;
  animator.syncCardStore(cards, {
    placeImmediately: false,
    deckReserved: false,
  });
  assert.equal(pose.x, originalX);
  query.matches = true;
  query.dispatchEvent(new Event("change"));
  assert.ok(pose.x < originalX);
  assert.equal(queries, 1);
  animator.clearDirtyFlag();
  assert.equal(animator.step(), false);
  animator.detach();
  query.matches = false;
  query.dispatchEvent(new Event("change"));
  assert.equal(animator.isVisualDirty(), false);
});
