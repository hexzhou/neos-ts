import assert from "node:assert/strict";
import test from "node:test";

import {
  ATLAS_COLS,
  ATLAS_MAX_PAGES,
  ATLAS_MAX_SLOTS,
  ATLAS_MAX_VRAM_BYTES,
  ATLAS_PAGE_SIZE,
  ATLAS_ROWS,
  ATLAS_SLOT_HEIGHT,
  ATLAS_SLOT_WIDTH,
  ATLAS_SLOTS_PER_PAGE,
  CardAtlasAllocator,
} from "../../src/ui/Duel/PlayMat/PixiStage/atlasAllocator.ts";
import {
  type AnchorBucketCardLike,
  computeBoardZoneGeometries,
  computeEffectiveCardZ,
  computeStaticCardPose,
  createCardPose3D,
  MAT_METRICS,
  projectCardPose,
  projectPlanePoint,
  selectAnchorCardBuckets,
} from "../../src/ui/Duel/PlayMat/PixiStage/projection.ts";
import {
  MAT_RENDERER_STORAGE_KEY,
  resolveMatRendererMode,
} from "../../src/ui/Duel/PlayMat/PixiStage/rendererMode.ts";
import {
  computeBoardStackMetrics,
  DUEL_CARD_POSITION,
  DUEL_CARD_ZONE,
} from "../../src/ui/Duel/PlayMat/ZoneCounts/perfHelpers.ts";

test("同源 3D 透视投影公式与 d = 1500*s、k = d/(d-Z) 严格一致", () => {
  const viewport = { width: 1280, height: 720, scale: 0.8 };
  const p = projectPlanePoint(130, -260, 200, viewport);

  const s = 0.8;
  const d = 1500 * s;
  const worldX = 130 * s;
  const worldY = -260 * s;
  const worldZ = 200 * s;
  const k = d / (d - worldZ);

  assert.ok(Math.abs(p.k - k) < 1e-12);
  assert.ok(Math.abs(p.u - (640 + worldX * k)) < 1e-9);
  assert.ok(Math.abs(p.v - (360 + worldY * k)) < 1e-9);
  assert.ok(Math.abs(p.dx - worldX * k) < 1e-9);
  assert.ok(Math.abs(p.dy - worldY * k) < 1e-9);

  // 验证 z 抬升带来的透视放大与四角包围盒精度
  const pose = createCardPose3D({
    x: 0,
    y: 130,
    z: 200,
    rz: 0,
    ry: 0,
    height: 120,
  });
  const quad = projectCardPose(pose, viewport);
  const effectiveZ = computeEffectiveCardZ(200, 0);
  const expectedK = 1500 / (1500 - effectiveZ);
  const expectedH = 120 * s * expectedK;
  const expectedW = expectedH * MAT_METRICS.CARD_RATIO;

  assert.equal(quad.facingFront, true);
  assert.equal(quad.needsPerspectiveMesh, false);
  assert.ok(Math.abs(quad.projectedHeight - expectedH) < 1e-6);
  assert.ok(Math.abs(quad.projectedWidth - expectedW) < 1e-6);
  assert.ok(Math.abs(quad.bounds.width - expectedW) < 1e-6);
  assert.ok(Math.abs(quad.bounds.height - expectedH) < 1e-6);

  // 验证 3D Y 轴翻转中段触发 PerspectiveMesh，超过 90° 切换背面且水平正向映射
  const flippingFront = projectCardPose(
    createCardPose3D({ x: 0, y: 0, ry: 60, height: 120 }),
    viewport,
  );
  assert.equal(flippingFront.facingFront, true);
  assert.equal(flippingFront.needsPerspectiveMesh, true);
  assert.ok(flippingFront.tr.x > flippingFront.tl.x);
  // 绕 Y 轴顺/逆旋转时左右边缘因近大远小产生真实梯形透视差
  const leftEdgeHeight = Math.hypot(
    flippingFront.bl.x - flippingFront.tl.x,
    flippingFront.bl.y - flippingFront.tl.y,
  );
  const rightEdgeHeight = Math.hypot(
    flippingFront.br.x - flippingFront.tr.x,
    flippingFront.br.y - flippingFront.tr.y,
  );
  assert.ok(Math.abs(leftEdgeHeight - rightEdgeHeight) > 0.5);

  const flippingBack = projectCardPose(
    createCardPose3D({ x: 0, y: 0, ry: 120, height: 120 }),
    viewport,
  );
  assert.equal(flippingBack.facingFront, false);
  assert.equal(flippingBack.needsPerspectiveMesh, true);
  // 背面自动反转局部 X 映射，保证屏幕上仍是左边缘在右边缘左侧（不镜像）
  assert.ok(flippingBack.tr.x > flippingBack.tl.x);

  // 验证非零平面倾角 planeRotateX 与棋盘对称几何
  const tilted = projectPlanePoint(0, 130, 0, {
    width: 1000,
    height: 600,
    scale: 1,
    planeRotateX: 20,
  });
  assert.ok(tilted.worldZ > 0);
  assert.ok(tilted.k > 1);

  const zones = computeBoardZoneGeometries(0);
  // 5 己怪 + 5 己魔 + 2 共享额外 + 5 敌怪 + 5 敌魔 + 双方各 5 外围格 = 32 格
  assert.equal(zones.length, 32);
  const myMzone2 = zones.find(
    (z) => z.zone === DUEL_CARD_ZONE.MZONE && z.controller === 0 && z.sequence === 2,
  );
  const opMzone2 = zones.find(
    (z) => z.zone === DUEL_CARD_ZONE.MZONE && z.controller === 1 && z.sequence === 2,
  );
  assert.ok(myMzone2 && opMzone2);
  assert.equal(myMzone2.x, 0);
  assert.equal(opMzone2.x, 0);
  assert.equal(myMzone2.y, -opMzone2.y);
});

test("computeStaticCardPose 对齐场上、守备、场地魔法、手牌与卡组姿态", () => {
  const ctx = {
    isMe: (c: number) => c === 0,
    handCount: 5,
    isCoarsePointer: false,
    deckReserved: false,
  };

  const myAtkMonster = computeStaticCardPose(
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
  assert.equal(myAtkMonster.x, 0);
  assert.equal(myAtkMonster.y, 130);
  assert.equal(myAtkMonster.rz, 0);
  assert.equal(myAtkMonster.ry, 0);

  const myDefMonster = computeStaticCardPose(
    {
      code: 46986414,
      location: {
        controller: 0,
        zone: DUEL_CARD_ZONE.MZONE,
        sequence: 1,
        position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
      },
    },
    ctx,
  );
  assert.equal(myDefMonster.x, -130);
  assert.equal(myDefMonster.rz, -90);
  assert.equal(myDefMonster.ry, 180);
  assert.equal(myDefMonster.height, MAT_METRICS.BLOCK_WIDTH);

  const deckCard = computeStaticCardPose(
    {
      code: 0,
      location: {
        controller: 0,
        zone: DUEL_CARD_ZONE.DECK,
        sequence: 39,
        position: DUEL_CARD_POSITION.FACEDOWN_ATTACK,
      },
    },
    ctx,
  );
  assert.equal(deckCard.z, 39);
  assert.equal(deckCard.rz, -MAT_METRICS.DECK_ROTATE_Z);
  assert.equal(deckCard.ry, 180);
});

test("2 页 2048x2048 动态 LRU 图集容量严格封顶 80 槽 / 32 MB 且优先淘汰非场上卡", () => {
  assert.equal(ATLAS_SLOT_WIDTH, 256);
  assert.equal(ATLAS_SLOT_HEIGHT, 373);
  assert.equal(ATLAS_PAGE_SIZE, 2048);
  assert.equal(ATLAS_COLS, 8);
  assert.equal(ATLAS_ROWS, 5);
  assert.equal(ATLAS_SLOTS_PER_PAGE, 40);
  assert.equal(ATLAS_MAX_PAGES, 2);
  assert.equal(ATLAS_MAX_SLOTS, 80);
  assert.equal(ATLAS_MAX_VRAM_BYTES, 32 * 1024 * 1024);

  const allocator = new CardAtlasAllocator();

  // 填满第 1 页（40 槽）
  for (let i = 0; i < 40; i++) {
    const res = allocator.allocate(`card-${i}`);
    assert.equal(res.record.pageIndex, 0);
    assert.equal(res.evictedKey, undefined);
  }
  assert.equal(allocator.allocatedPageCount, 1);
  assert.equal(allocator.vramBytes, 16 * 1024 * 1024);

  // 填满第 2 页（共 80 槽，显存封顶 32 MB）
  for (let i = 40; i < 80; i++) {
    const res = allocator.allocate(`card-${i}`);
    assert.equal(res.record.pageIndex, 1);
    assert.equal(res.evictedKey, undefined);
  }
  assert.equal(allocator.allocatedPageCount, 2);
  assert.equal(allocator.size, 80);
  assert.equal(allocator.vramBytes, 32 * 1024 * 1024);

  // 钉住最早进入的 card-0（代表仍在场上的卡），刷新 card-1 活跃度
  const pinned = new Set<string>(["card-0"]);
  allocator.touch("card-1");

  // 分配第 81 张卡：绝不创建第 3 页，跳过钉住的 card-0 与刚触碰的 card-1，精准淘汰 card-2
  const overflow = allocator.allocate("card-80", pinned);
  assert.equal(allocator.allocatedPageCount, 2);
  assert.equal(allocator.size, 80);
  assert.ok(allocator.vramBytes <= 32 * 1024 * 1024);
  assert.equal(overflow.evictedKey, "card-2");
  assert.equal(allocator.has("card-0"), true);
  assert.equal(allocator.has("card-1"), true);
  assert.equal(allocator.has("card-2"), false);
  assert.equal(allocator.has("card-80"), true);

  // 连续涌入 40 张新卡，显存始终封顶 32 MB 且钉住的场上卡 card-0 永不被淘汰
  for (let i = 81; i < 120; i++) {
    allocator.allocate(`card-${i}`, pinned);
  }
  assert.equal(allocator.allocatedPageCount, 2);
  assert.equal(allocator.size, 80);
  assert.equal(allocator.vramBytes, 32 * 1024 * 1024);
  assert.equal(allocator.has("card-0"), true);

  // 模拟 webglcontextrestored 清空重建
  allocator.reset();
  assert.equal(allocator.allocatedPageCount, 0);
  assert.equal(allocator.size, 0);
  assert.equal(allocator.vramBytes, 0);
});

test("强制审计补丁 A：动态提权墓地第 2 张可操作卡，其余静态牌堆底卡走 display:none", () => {
  const makeCard = (
    uuid: string,
    controller: number,
    zone: number,
    sequence: number,
    overrides: Partial<AnchorBucketCardLike> = {},
  ): AnchorBucketCardLike & {
    location: {
      controller: number;
      zone: number;
      sequence: number;
      position: number;
      is_overlay: boolean;
    };
  } => ({
    uuid,
    location: {
      controller,
      zone,
      sequence,
      position: DUEL_CARD_POSITION.FACEUP_ATTACK,
      is_overlay: false,
      ...(overrides.location ?? {}),
    },
    idleInteractivities: overrides.idleInteractivities ?? [],
    selectInfo: overrides.selectInfo ?? { selectable: false, selected: false },
  });

  const cards = [
    // 我方主卡组 40 张
    ...Array.from({ length: 40 }, (_, s) =>
      makeCard(`me-deck-${s}`, 0, DUEL_CARD_ZONE.DECK, s),
    ),
    // 我方额外卡组 15 张
    ...Array.from({ length: 15 }, (_, s) =>
      makeCard(`me-extra-${s}`, 0, DUEL_CARD_ZONE.EXTRA, s),
    ),
    // 我方墓地 5 张：其中第 2 张（sequence=1，被上层 3 张卡压住）带可发动效果！
    makeCard("me-grave-0", 0, DUEL_CARD_ZONE.GRAVE, 0),
    makeCard("me-grave-1-activatable", 0, DUEL_CARD_ZONE.GRAVE, 1, {
      idleInteractivities: [{ interactType: 6, response: 1 }],
    }),
    makeCard("me-grave-2-selectable", 0, DUEL_CARD_ZONE.GRAVE, 2, {
      selectInfo: { selectable: true, selected: false },
    }),
    makeCard("me-grave-3", 0, DUEL_CARD_ZONE.GRAVE, 3),
    makeCard("me-grave-4-top", 0, DUEL_CARD_ZONE.GRAVE, 4),
    // 我方除外区 3 张：其中第 1 张已被选中
    makeCard("me-removed-0-selected", 0, DUEL_CARD_ZONE.REMOVED, 0, {
      selectInfo: { selectable: false, selected: true },
    }),
    makeCard("me-removed-1", 0, DUEL_CARD_ZONE.REMOVED, 1),
    makeCard("me-removed-2-top", 0, DUEL_CARD_ZONE.REMOVED, 2),
    // 场上怪兽、魔陷、手牌、静态超量素材与 TZONE 衍生物
    makeCard("me-mzone-0", 0, DUEL_CARD_ZONE.MZONE, 0),
    makeCard("me-szone-0", 0, DUEL_CARD_ZONE.SZONE, 0),
    makeCard("me-hand-0", 0, DUEL_CARD_ZONE.HAND, 0),
    makeCard("me-overlay-0", 0, DUEL_CARD_ZONE.MZONE, 0, {
      location: {
        controller: 0,
        zone: DUEL_CARD_ZONE.MZONE,
        sequence: 0,
        is_overlay: true,
      },
    }),
    makeCard("me-tzone-0", 0, DUEL_CARD_ZONE.TZONE, 0),
  ];

  const { stackSizes, extraStackIndices } = computeBoardStackMetrics(cards);
  const { interactive, passive } = selectAnchorCardBuckets(cards, {
    stackSizes,
    extraStackIndices,
  });

  const interactiveIds = new Set(interactive.map((c) => c.uuid));
  const passiveIds = new Set(passive.map((c) => c.uuid));

  // 场上/手牌必须为可见交互锚点
  assert.equal(interactiveIds.has("me-mzone-0"), true);
  assert.equal(interactiveIds.has("me-szone-0"), true);
  assert.equal(interactiveIds.has("me-hand-0"), true);

  // 各牌堆栈顶代表卡必须为可见交互锚点（主卡组保留栈顶 3 张以平滑兼容连续抽卡/洗切）
  assert.equal(interactiveIds.has("me-deck-39"), true);
  assert.equal(interactiveIds.has("me-deck-38"), true);
  assert.equal(interactiveIds.has("me-deck-37"), true);
  assert.equal(interactiveIds.has("me-extra-14"), true);
  assert.equal(interactiveIds.has("me-grave-4-top"), true);
  assert.equal(interactiveIds.has("me-removed-2-top"), true);

  // 核心断言：墓地第 2 张可发动卡、第 3 张可选卡、除外第 1 张已选卡必须被动态提权！
  assert.equal(interactiveIds.has("me-grave-1-activatable"), true);
  assert.equal(interactiveIds.has("me-grave-2-selectable"), true);
  assert.equal(interactiveIds.has("me-removed-0-selected"), true);

  // 其余纯静态无操作牌堆底卡、静态超量素材、TZONE 全部走 passive (display: none)
  assert.equal(passiveIds.has("me-grave-0"), true);
  assert.equal(passiveIds.has("me-grave-3"), true);
  assert.equal(passiveIds.has("me-removed-1"), true);
  assert.equal(passiveIds.has("me-deck-0"), true);
  assert.equal(passiveIds.has("me-deck-36"), true);
  assert.equal(passiveIds.has("me-extra-0"), true);
  assert.equal(passiveIds.has("me-overlay-0"), true);
  assert.equal(passiveIds.has("me-tzone-0"), true);
  assert.equal(interactive.length + passive.length, cards.length);
  // 交互锚点总数严格受控（3 场上/手牌 + 6 牌堆顶窗 + 3 动态提权 = 12），绝不膨胀至 68
  assert.equal(interactive.length, 12);

  // 墓地底卡 me-grave-0 若正在播放发动聚焦动画，则临时提权为可见锚点
  const duringFocus = selectAnchorCardBuckets(cards, {
    stackSizes,
    extraStackIndices,
    activeAnimationUuids: new Set(["me-grave-0"]),
  });
  assert.equal(
    duringFocus.interactive.some((c) => c.uuid === "me-grave-0"),
    true,
  );
});

test("渲染模式路由支持 ?renderer=dom|webgl、localStorage 覆写与无 WebGL 自动降级", () => {
  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (key: string) => storageMap.get(key) ?? null,
  };

  // 默认优先 webgl
  assert.equal(
    resolveMatRendererMode({ search: "", storage, hasWebGL: () => true }),
    "webgl",
  );
  // 无 WebGL 自动平滑回退 dom
  assert.equal(
    resolveMatRendererMode({ search: "", storage, hasWebGL: () => false }),
    "dom",
  );
  // URL ?renderer=dom 优先级最高
  storageMap.set(MAT_RENDERER_STORAGE_KEY, "webgl");
  assert.equal(
    resolveMatRendererMode({
      search: "?renderer=dom",
      storage,
      hasWebGL: () => true,
    }),
    "dom",
  );
  // localStorage 设 dom 时生效，但 URL ?renderer=webgl 可覆盖之
  storageMap.set(MAT_RENDERER_STORAGE_KEY, "dom");
  assert.equal(
    resolveMatRendererMode({ search: "", storage, hasWebGL: () => true }),
    "dom",
  );
  assert.equal(
    resolveMatRendererMode({
      search: "?renderer=webgl",
      storage,
      hasWebGL: () => true,
    }),
    "webgl",
  );
  // 即便 URL 显式 ?renderer=webgl，极端无 WebGL 环境仍安全兜底 dom
  assert.equal(
    resolveMatRendererMode({
      search: "?renderer=webgl",
      storage,
      hasWebGL: () => false,
    }),
    "dom",
  );
});
