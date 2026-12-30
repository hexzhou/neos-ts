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
  cardDrawOrder,
  computeBoardZoneGeometries,
  computeEffectiveCardZ,
  computeHitSurfaceCompensation,
  computeHoveredHandVisualPose,
  computeStaticCardPose,
  createCardPose3D,
  createProjectedCardQuad,
  HAND_HOVER_LIFT_Y,
  HAND_HOVER_LIFT_Z,
  MAT_BOARD_BASE_HEIGHT,
  MAT_BOARD_BASE_WIDTH,
  MAT_METRICS,
  projectCardPose,
  projectCardPoseInto,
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
  const expectedK = 1500 / (1500 - effectiveZ - 0.5);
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
    (z) =>
      z.zone === DUEL_CARD_ZONE.MZONE && z.controller === 0 && z.sequence === 2,
  );
  const opMzone2 = zones.find(
    (z) =>
      z.zone === DUEL_CARD_ZONE.MZONE && z.controller === 1 && z.sequence === 2,
  );
  assert.ok(myMzone2 && opMzone2);
  assert.equal(myMzone2.x, 0);
  assert.equal(opMzone2.x, 0);
  assert.equal(myMzone2.y, -opMzone2.y);
});

test("手牌收拢 118 毫秒时偏轴卡已换背，二维缩放不改变卡边的局部深度", () => {
  const vp = { width: 1280, height: 720, scale: 1 };
  const ry = 90 * (1 - Math.cos((Math.PI * 118) / 240));
  const pose = createCardPose3D({ x: 102, y: 390, z: 10, height: 130, ry });
  const quad = projectCardPose(pose, vp, 5, 0.96);
  assert.ok(quad.cosRy > 0);
  assert.equal(quad.facingFront, false);
  const u = 120 * 0.48 * MAT_METRICS.CARD_RATIO;
  const expected = projectPlanePoint(
    pose.x + (130 / 120) * u * quad.cosRy,
    pose.y - 130 * 0.48,
    10.1 - u * Math.sin((ry * Math.PI) / 180),
    vp,
  );
  assert.ok(Math.abs(quad.tl.x - expected.u) < 1e-8);
  assert.ok(Math.abs(quad.tl.y - expected.v) < 1e-8);
  assert.ok(quad.tr.x > quad.tl.x);
  for (const angle of [89.99, 90, 90.01]) {
    assert.equal(
      projectCardPose({ ...pose, ry: angle }, vp).facingFront,
      false,
    );
    assert.equal(
      projectCardPose({ ...pose, ry: angle, x: -102 }, vp).facingFront,
      true,
    );
  }
  const front = projectCardPose({ ...pose, x: -102, ry: 90 }, vp);
  assert.ok(Math.abs(front.center.worldX - (-102 + (0.5 * 130) / 120)) < 1e-8);
  assert.equal(projectCardPose({ ...pose, height: 0 }, vp).facingFront, true);
});

test("同一帧复用卡面和热区的四角，保留倾斜翻面与卡面偏移", () => {
  const vp = {
    width: 1320,
    height: 910,
    scale: 0.72,
    planeRotateX: 16,
    perspective: 1300,
  };
  const pose = createCardPose3D({
    x: -105,
    y: 150,
    z: 20,
    subZ: 12,
    hitX: -3,
    hitY: 5,
    rx: 13,
    ry: 72,
    rz: -31,
    height: 135,
    deckCut: 0.52,
  });
  const face = createProjectedCardQuad();
  const hit = createProjectedCardQuad();
  const parts = (quad: typeof face) => [
    quad.tl,
    quad.tr,
    quad.br,
    quad.bl,
    quad.center,
    quad.bounds,
  ];
  const originalFace = parts(face);
  const originalHit = parts(hit);
  const project = () => projectCardPoseInto(face, pose, vp, 7, 0.96, 0.5, hit);
  const geometry = (quad: typeof face) =>
    [
      quad.tl.x,
      quad.tl.y,
      quad.tr.x,
      quad.tr.y,
      quad.br.x,
      quad.br.y,
      quad.bl.x,
      quad.bl.y,
      quad.center.u,
      quad.center.v,
      quad.domScale,
    ].map((n) => Number(n.toFixed(8)));

  assert.equal(project(), face);
  assert.equal(face.facingFront && hit.facingFront, true);
  assert.deepEqual(
    geometry(face),
    [
      545.38510519, 498.36179432, 569.46608528, 513.72785062, 617.18528033,
      591.68852494, 595.01487751, 580.58205399, 581.56610429, 545.39029181,
      0.87917552,
    ],
  );
  assert.deepEqual(
    geometry(hit),
    [
      545.02407127, 498.61054938, 569.1258087, 513.96226426, 616.82975999,
      591.93329695, 594.63663628, 580.84250527, 581.20784836, 545.63703928,
      0.87917438,
    ],
  );

  pose.ry = 130;
  project();
  assert.equal(face.facingFront || hit.facingFront, false);
  assert.deepEqual(
    geometry(face),
    [
      540.596908, 526.4407621, 574.80767108, 485.94759829, 625.08256613,
      566.37606271, 587.68963671, 606.08760275, 581.20784836, 545.63703928,
      0.87917438,
    ],
  );
  assert.deepEqual(face, hit);
  parts(face).forEach((part, index) => assert.equal(part, originalFace[index]));
  parts(hit).forEach((part, index) => assert.equal(part, originalHit[index]));
});

test("六张手牌收拢 160 毫秒按交叠中心的卡面深度排序，盖卡按两叠真实高度排序", () => {
  const vp = { width: 1280, height: 720, scale: 1 };
  const order = (pose: ReturnType<typeof createCardPose3D>, zone: number) =>
    cardDrawOrder(pose, projectCardPose(pose, vp), zone, true, false);
  const hand = [1, 2, 3, 4].map((sequence) =>
    computeStaticCardPose(
      {
        code: 1,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.HAND,
          sequence,
          position: 0,
        },
      },
      {
        isMe: () => true,
        handCount: 6,
        isCoarsePointer: false,
        deckReserved: false,
      },
    ),
  );
  const depths = hand.map(
    (pose) =>
      order(
        { ...pose, x: pose.x / 4, rz: pose.rz / 4, ry: 135 },
        DUEL_CARD_ZONE.HAND,
      ) - 50000,
  );
  assert.deepEqual(
    depths.map((d) => Number(d.toFixed(1))),
    [33.6, 16.3, -1.1, -18.4],
  );
  assert.ok(
    order(hand[0], DUEL_CARD_ZONE.HAND) < order(hand[3], DUEL_CARD_ZONE.HAND),
  );
  for (const [first, second] of [
    [88.5, 71.5],
    [102.5, 57.5],
  ]) {
    const set = (z: number, zIndex: number) =>
      order(createCardPose3D({ z, zIndex, ry: 180 }), DUEL_CARD_ZONE.SZONE);
    assert.ok(set(first, 50) > set(second, 51));
  }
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

  assert.equal(DUEL_CARD_POSITION.DEFENSE, 7);
  for (const controller of [0, 1]) {
    const defense = computeStaticCardPose(
      {
        code: 1,
        location: {
          controller,
          zone: DUEL_CARD_ZONE.SZONE,
          sequence: 2,
          position: 7,
        },
      },
      ctx,
    );
    assert.equal(defense.rz, controller === 0 ? -90 : 90);
    assert.equal(defense.height, 120);
    assert.equal(defense.ry, 0);
  }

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

test("computeHitSurfaceCompensation 使内层 .hitSurface 屏幕包围盒与 Canvas 非零 Z 投射卡面严格重合", () => {
  const viewport = { width: 1440, height: 900, scale: 0.78 };
  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  const baseH = MAT_METRICS.DECK_CARD_HEIGHT;
  const baseW = baseH * MAT_METRICS.CARD_RATIO;
  // .hitSurface 具有 inset: 2%，未缩放局部半宽高为 0.48 * baseW / 0.48 * baseH
  const halfHitW = baseW * 0.48;
  const halfHitH = baseH * 0.48;

  const scenarios = [
    // 我方主卡组顶卡 z=39, rz=-30°
    {
      pose: createCardPose3D({
        x: 400,
        y: 340,
        z: 39,
        rz: -30,
        ry: 180,
        height: 120,
      }),
      sequence: 39,
    },
    // 对方主卡组顶卡 z=59, rz=150°
    {
      pose: createCardPose3D({
        x: -400,
        y: -340,
        z: 59,
        rz: 150,
        ry: 180,
        height: 120,
      }),
      sequence: 59,
    },
    // 除外区发动聚焦抬升卡 z=55, height=150
    {
      pose: createCardPose3D({
        x: 380,
        y: 25,
        z: 55,
        rz: 0,
        ry: 0,
        height: 150,
      }),
      sequence: 2,
    },
    // 攻击宣言飞跃抬升卡 z=200, 任意旋转角 rz=37°, 带受击偏移
    {
      pose: createCardPose3D({
        x: 115,
        y: -85,
        z: 200,
        subZ: 20,
        hitX: 6,
        hitY: -4,
        rz: 37,
        ry: 0,
        height: 120,
      }),
      sequence: 1,
    },
  ];

  for (const { pose, sequence } of scenarios) {
    const quad = projectCardPose(pose, viewport, sequence, 0.96);
    const comp = computeHitSurfaceCompensation(pose, viewport, sequence, quad);

    // 模拟真实 DOM 变换链：.cardOrigin(scale(s)) -> .cardAnchor(translate(tx, ty) rotateZ(rz) scale(height/120)) -> .hitSurface(translate(hitTx, hitTy) scale(hitScale))
    const outerScale = pose.height / baseH;
    const rad = (pose.rz * Math.PI) / 180;
    const cosR = Math.cos(rad);
    const sinR = Math.sin(rad);
    const tx = pose.x + pose.hitX;
    const ty = pose.y + pose.hitY;

    const projectDomHitCorner = (lx: number, ly: number) => {
      // 1. .hitSurface: translate(hitTx, hitTy) scale(hitScale)
      const hx = comp.hitTx + lx * comp.hitScale;
      const hy = comp.hitTy + ly * comp.hitScale;
      // 2. .cardAnchor: translate(tx, ty) rotateZ(rz) scale(outerScale)
      const sx = hx * outerScale;
      const sy = hy * outerScale;
      const rx = sx * cosR - sy * sinR + tx;
      const ry = sx * sinR + sy * cosR + ty;
      // 3. .cardOrigin: center + scale(viewport.scale)
      return {
        x: cx + rx * viewport.scale,
        y: cy + ry * viewport.scale,
      };
    };

    const domCenter = projectDomHitCorner(0, 0);
    assert.ok(Math.abs(domCenter.x - quad.center.u) < 1e-6);
    assert.ok(Math.abs(domCenter.y - quad.center.v) < 1e-6);

    const domCorners = [
      projectDomHitCorner(-halfHitW, -halfHitH),
      projectDomHitCorner(halfHitW, -halfHitH),
      projectDomHitCorner(halfHitW, halfHitH),
      projectDomHitCorner(-halfHitW, halfHitH),
    ];
    const domMinX = Math.min(...domCorners.map((p) => p.x));
    const domMaxX = Math.max(...domCorners.map((p) => p.x));
    const domMinY = Math.min(...domCorners.map((p) => p.y));
    const domMaxY = Math.max(...domCorners.map((p) => p.y));

    assert.ok(Math.abs(domMinX - quad.bounds.left) < 1e-5);
    assert.ok(Math.abs(domMinY - quad.bounds.top) < 1e-5);
    assert.ok(Math.abs(domMaxX - domMinX - quad.bounds.width) < 1e-5);
    assert.ok(Math.abs(domMaxY - domMinY - quad.bounds.height) < 1e-5);
  }
});

test("手牌悬停上浮、守备(-90°)、对方(180°)、斜放额外(+30°)与墓地 Dropdown 顶边锚点零偏差且不缩底振荡", () => {
  const viewport = { width: 1440, height: 900, scale: 0.78 };
  const cx = viewport.width / 2;
  const cy = viewport.height / 2;
  const baseH = MAT_METRICS.DECK_CARD_HEIGHT;
  const baseW = baseH * MAT_METRICS.CARD_RATIO;
  const halfHitW = baseW * 0.48;
  const halfHitH = baseH * 0.48;

  const ctx = {
    isMe: (c: number) => c === 0,
    handCount: 6,
    isCoarsePointer: false,
    extraStackIndex: 14,
    deckReserved: false,
  };

  // 1. 己方新抽第 6 张边缘斜放手牌悬停上浮
  const sixthHandBase = computeStaticCardPose(
    {
      code: 46986414,
      location: {
        controller: 0,
        zone: DUEL_CARD_ZONE.HAND,
        sequence: 5,
        position: DUEL_CARD_POSITION.FACEUP_ATTACK,
      },
    },
    ctx,
  );
  const sixthHandVisual = computeHoveredHandVisualPose(sixthHandBase);
  assert.equal(sixthHandVisual.y, sixthHandBase.y - HAND_HOVER_LIFT_Y);
  assert.equal(sixthHandVisual.z, sixthHandBase.z + HAND_HOVER_LIFT_Z);

  const restQuad = projectCardPose(sixthHandBase, viewport, 5, 0.96);
  const liftedQuad = projectCardPose(sixthHandVisual, viewport, 5, 0.96);
  const liftedComp = computeHitSurfaceCompensation(
    sixthHandBase,
    viewport,
    5,
    liftedQuad,
  );

  const projectAnchorLocal = (
    pose: ReturnType<typeof createCardPose3D>,
    comp: ReturnType<typeof computeHitSurfaceCompensation>,
    lx: number,
    ly: number,
  ) => {
    const outerScale = pose.height / baseH;
    const rad = (pose.rz * Math.PI) / 180;
    const cosR = Math.cos(rad);
    const sinR = Math.sin(rad);
    const hx = comp.hitTx + lx * comp.hitScale;
    const hy = comp.hitTy + ly * comp.hitScale;
    const sx = hx * outerScale;
    const sy = hy * outerScale;
    return {
      x: cx + (sx * cosR - sy * sinR + pose.x) * viewport.scale,
      y: cy + (sx * sinR + sy * cosR + pose.y) * viewport.scale,
    };
  };

  const liftedCorners = [
    projectAnchorLocal(sixthHandBase, liftedComp, -halfHitW, -halfHitH),
    projectAnchorLocal(sixthHandBase, liftedComp, halfHitW, -halfHitH),
    projectAnchorLocal(sixthHandBase, liftedComp, halfHitW, halfHitH),
    projectAnchorLocal(sixthHandBase, liftedComp, -halfHitW, halfHitH),
  ];
  const liftedLeft = Math.min(...liftedCorners.map((p) => p.x));
  const liftedRight = Math.max(...liftedCorners.map((p) => p.x));
  const liftedTop = Math.min(...liftedCorners.map((p) => p.y));

  // Dropdown placement="top" 取 target.getBoundingClientRect() 的顶边水平中点 tc：
  // 必须与上浮后 Canvas 视觉卡面水平中心及最高顶边严格一致
  assert.ok(
    Math.abs((liftedLeft + liftedRight) / 2 - liftedQuad.center.u) < 1e-5,
  );
  assert.ok(Math.abs(liftedTop - liftedQuad.bounds.top) < 1e-5);

  // 验证底部 16px 伪元素透明护垫完整覆盖原静止卡底（杜绝鼠标在卡底边缘触发 mouseleave/mouseenter 振荡）
  const padBottomLeft = projectAnchorLocal(
    sixthHandBase,
    liftedComp,
    -halfHitW,
    halfHitH + 16,
  );
  const padBottomRight = projectAnchorLocal(
    sixthHandBase,
    liftedComp,
    halfHitW,
    halfHitH + 16,
  );
  const restBottomY = restQuad.bounds.top + restQuad.bounds.height;
  assert.ok(Math.min(padBottomLeft.y, padBottomRight.y) > restBottomY);

  // 2. 守备表示怪兽(-90°)、对方怪兽(180°)、斜放额外卡组(+30°)、墓地(0°) 视觉顶边中心对齐校验
  const pointingTargets = [
    computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.MZONE,
          sequence: 1,
          position: DUEL_CARD_POSITION.FACEUP_DEFENSE,
        },
      },
      ctx,
    ),
    computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 1,
          zone: DUEL_CARD_ZONE.MZONE,
          sequence: 3,
          position: DUEL_CARD_POSITION.FACEUP_ATTACK,
        },
      },
      ctx,
    ),
    computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.EXTRA,
          sequence: 14,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
        },
      },
      ctx,
    ),
    computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.GRAVE,
          sequence: 4,
          position: DUEL_CARD_POSITION.FACEUP_ATTACK,
        },
      },
      ctx,
    ),
  ];

  for (const pose of pointingTargets) {
    const quad = projectCardPose(pose, viewport, 0, 0.96);
    const comp = computeHitSurfaceCompensation(pose, viewport, 0, quad);
    const corners = [
      projectAnchorLocal(pose, comp, -halfHitW, -halfHitH),
      projectAnchorLocal(pose, comp, halfHitW, -halfHitH),
      projectAnchorLocal(pose, comp, halfHitW, halfHitH),
      projectAnchorLocal(pose, comp, -halfHitW, halfHitH),
    ];
    const minX = Math.min(...corners.map((p) => p.x));
    const maxX = Math.max(...corners.map((p) => p.x));
    const minY = Math.min(...corners.map((p) => p.y));
    assert.ok(Math.abs((minX + maxX) / 2 - quad.center.u) < 1e-5);
    assert.ok(Math.abs(minY - quad.bounds.top) < 1e-5);
  }
});

test("SummonEffect 平面桥接圆心与 Z=0 棋盘格投影在桌面、矮横屏及竖屏手机偏移下 100% 重合", () => {
  const viewports = [
    { width: 1440, height: 900, scale: 0.92, boardOffsetY: 0 },
    { width: 667, height: 375, scale: 0.48, boardOffsetY: 0 },
    { width: 375, height: 667, scale: 0.44, boardOffsetY: -28 },
  ];
  const monsterZones = computeBoardZoneGeometries(0).filter(
    (z) => z.zone === DUEL_CARD_ZONE.MZONE,
  );
  assert.equal(monsterZones.length, 12);

  for (const vp of viewports) {
    // 模拟 .flatCamera (居中 W x H) -> .flatPlane (flex:none, 640x620, transform: scale(s)) -> SummonEffect (left: 50% + x, top: 50% + y, 160x160, margin: -80)
    const planeCenterX = vp.width / 2;
    const planeCenterY = vp.height / 2 + vp.boardOffsetY;
    assert.equal(MAT_BOARD_BASE_WIDTH, 640);
    assert.equal(MAT_BOARD_BASE_HEIGHT, 620);

    for (const mz of monsterZones) {
      const proj = projectPlanePoint(mz.x, mz.y, 0, vp);
      // Z=0 平面严格消除透视外扩因子（k === 1），使关系虚线箭头与光箭 100% 贴合真实边缘格
      assert.equal(proj.k, 1);

      const canvasScreenX = proj.u;
      const canvasScreenY = proj.v + vp.boardOffsetY;

      const localLeft = MAT_BOARD_BASE_WIDTH * 0.5 + mz.x - 80;
      const localTop = MAT_BOARD_BASE_HEIGHT * 0.5 + mz.y - 80;
      const localCenterDx = localLeft + 80 - MAT_BOARD_BASE_WIDTH * 0.5;
      const localCenterDy = localTop + 80 - MAT_BOARD_BASE_HEIGHT * 0.5;
      const summonScreenX = planeCenterX + localCenterDx * vp.scale;
      const summonScreenY = planeCenterY + localCenterDy * vp.scale;

      assert.ok(Math.abs(summonScreenX - canvasScreenX) < 1e-9);
      assert.ok(Math.abs(summonScreenY - canvasScreenY) < 1e-9);
    }
  }
});
