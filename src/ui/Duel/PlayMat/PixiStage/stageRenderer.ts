import availableArt from "neos-filed/artwork/manifest.json";
import {
  Application,
  Container,
  Graphics,
  MeshSimple,
  PerspectiveMesh,
  Sprite,
  Text,
  type Texture,
} from "pixi.js";

import { getCardImgUrl, ygopro } from "@/api";
import { duelAssetUrl } from "@/api/duelAssets";
import {
  isExtraDeckCard,
  TYPE_LINK,
  TYPE_MONSTER,
  TYPE_PENDULUM,
  TYPE_SPELL,
  TYPE_TRAP,
  TYPE_TUNER,
  TYPE_XYZ,
} from "@/common";
import { useConfig } from "@/config";
import {
  cardStore,
  type CardType,
  isCardDisabled,
  isMe,
  matStore,
  placeStore,
} from "@/stores";
import { appearanceStore, sleeveUrl } from "@/stores/appearanceStore";
import { fieldInspection } from "@/stores/fieldInspection";
import { settingStore } from "@/stores/settingStore";

import { deckShuffleX } from "../Card/springs/deckShuffle";
import {
  directAttackPoint,
  faceupField,
  fieldPoint,
  linkDirections,
  linkedZoneKeys,
  zoneKey,
} from "../fieldGeometry";
import { fieldRelations } from "../fieldRelations";
import {
  computeBoardStackMetrics,
  countZoneCards,
  DUEL_CARD_ZONE,
  type PlayerZoneCounts,
} from "../ZoneCounts/perfHelpers";
import { type DestructionVisualState, type PixiDuelAnimator } from "./animator";
import { PixiCardTexturePool } from "./atlasPool";
import {
  type BoardZoneGeometry,
  type CardPose3D,
  computeBoardZoneGeometries,
  computeEffectiveCardZ,
  computeZoneCountPlanePoint,
  MAT_BOARD_BASE_HEIGHT,
  MAT_BOARD_BASE_WIDTH,
  MAT_METRICS,
  projectCardPose,
  projectPlanePoint,
  type ViewportProjectionParams,
} from "./projection";

const { DECK, EXTRA, GRAVE, HAND, MZONE, REMOVED, SZONE, TZONE } =
  ygopro.CardZone;
const {
  FACEUP,
  FACEUP_ATTACK,
  FACEUP_DEFENSE,
  FACEDOWN,
  FACEDOWN_ATTACK,
  FACEDOWN_DEFENSE,
} = ygopro.CardPosition;

const AVAILABLE_FIELD_ART = new Set<number>(availableArt);
const ATTRIBUTE_GLYPHS = ["地", "水", "炎", "风", "光", "暗", "神"] as const;
const ATTRIBUTE_COLORS = [
  0xc9a36a, // 地
  0x57c5ff, // 水
  0xff7a59, // 炎
  0x6fe3a5, // 风
  0xffe478, // 光
  0xc78bff, // 暗
  0xffc94d, // 神
] as const;

/** 与 DestructionEffect.tsx 完全一致的 6 块中心无缝裂片多边形（归一化 [0..1]）。 */
const RAW_SHARD_VERTICES: readonly (readonly (readonly [number, number])[])[] =
  [
    [
      [0, 0],
      [0.48, 0],
      [0.5, 0.48],
      [0, 0.38],
    ],
    [
      [0.48, 0],
      [1, 0],
      [1, 0.34],
      [0.5, 0.48],
    ],
    [
      [0, 0.38],
      [0.5, 0.48],
      [0, 0.74],
    ],
    [
      [1, 0.34],
      [1, 0.7],
      [0.5, 0.48],
    ],
    [
      [0, 0.74],
      [0.5, 0.48],
      [0.54, 1],
      [0, 1],
    ],
    [
      [0.5, 0.48],
      [1, 0.7],
      [1, 1],
      [0.54, 1],
    ],
  ];

const SHARD_POLYGONS: readonly {
  readonly vertices: readonly (readonly [number, number])[];
  readonly dx: number;
  readonly dy: number;
  readonly dir: number;
}[] = RAW_SHARD_VERTICES.map((vertices, index) => {
  const cx = vertices.reduce((sum, [vx]) => sum + vx, 0) / vertices.length;
  const cy = vertices.reduce((sum, [, vy]) => sum + vy, 0) / vertices.length;
  return {
    vertices,
    dx: (cx - 0.5) * 160,
    dy: (cy - 0.5) * 140,
    dir: index % 2 ? 1 : -1,
  };
});

interface CardVisualSlot {
  root: Container;
  sprite: Sprite;
  mesh: PerspectiveMesh;
  previewSprite: Sprite;
  overlayGraphics: Graphics;
}

interface ShardMeshSlot {
  mesh: MeshSimple;
  vertices: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
}

interface TextPoolEntry {
  node: Text;
  lastText: string;
  lastFill: number;
  lastSize: number;
}

function isFaceupPosition(position: ygopro.CardPosition): boolean {
  return (
    position === FACEUP ||
    position === FACEUP_ATTACK ||
    position === FACEUP_DEFENSE
  );
}

function isFacedownPosition(position: ygopro.CardPosition): boolean {
  return (
    position === FACEDOWN ||
    position === FACEDOWN_ATTACK ||
    position === FACEDOWN_DEFENSE
  );
}

function resolveCardSleeveUrl(card: CardType): string {
  const side = matStore.isMe(card.sleeveOwner ?? card.location.controller)
    ? "me"
    : "op";
  const deck =
    card.sleeveType === "extra" || isExtraDeckCard(card.meta.data.type ?? 0)
      ? "Extra"
      : "Main";
  return sleeveUrl(appearanceStore[`${side}${deck}`]);
}

function statColor(value?: number, original?: number): number {
  if (value === undefined || original === undefined || value === original) {
    return 0xffffff;
  }
  return value > original ? 0x59d8ff : 0xff7979;
}

function formatStatValue(value?: number): string {
  return value === undefined || value < 0 ? "?" : String(value);
}

/**
 * 在 Graphics 上绘制虚线（兼容二次与三次贝塞尔及直线采样）。
 */
function strokeDashedPolyline(
  g: Graphics,
  points: readonly { x: number; y: number }[],
  dashLen: number,
  gapLen: number,
  color: number,
  width: number,
  alpha = 0.92,
): void {
  if (points.length < 2) return;
  let drawing = true;
  let remain = dashLen;
  for (let i = 1; i < points.length; i++) {
    let x0 = points[i - 1].x;
    let y0 = points[i - 1].y;
    const x1 = points[i].x;
    const y1 = points[i].y;
    const segLen = Math.hypot(x1 - x0, y1 - y0);
    if (segLen < 1e-3) continue;
    const ux = (x1 - x0) / segLen;
    const uy = (y1 - y0) / segLen;
    let walked = 0;
    while (walked < segLen) {
      const step = Math.min(remain, segLen - walked);
      const nx = x0 + ux * step;
      const ny = y0 + uy * step;
      if (drawing) {
        g.moveTo(x0, y0).lineTo(nx, ny);
      }
      x0 = nx;
      y0 = ny;
      walked += step;
      remain -= step;
      if (remain <= 1e-3) {
        drawing = !drawing;
        remain = drawing ? dashLen : gapLen;
      }
    }
  }
  g.stroke({ width, color, alpha, cap: "round", join: "round" });
}

function drawRotatedRectCorners(
  cx: number,
  cy: number,
  w: number,
  h: number,
  angleRad: number,
): [number, number, number, number, number, number, number, number] {
  const hw = w / 2;
  const hh = h / 2;
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const x0 = cx + (-hw * c - -hh * s);
  const y0 = cy + (-hw * s + -hh * c);
  const x1 = cx + (hw * c - -hh * s);
  const y1 = cy + (hw * s + -hh * c);
  const x2 = cx + (hw * c - hh * s);
  const y2 = cy + (hw * s + hh * c);
  const x3 = cx + (-hw * c - hh * s);
  const y3 = cy + (-hw * s + hh * c);
  return [x0, y0, x1, y1, x2, y2, x3, y3];
}

/**
 * 决斗盘 PixiJS v8 单画布全景渲染器：
 * - 单 `<canvas>` 绘制全部决斗盘视觉层（场地图、24 棋盘格、8 牌堆立体厚度与洗切 3 层交错、
 *   可见卡片正反 3D 翻转/盖卡呼吸/发光流光/超量素材错位堆叠、攻守星阶指示物、连接箭头、
 *   连锁徽章、牌堆数量角标、贝塞尔关系虚线、攻击宣言光箭、破坏多边形破碎粒子）；
 * - 完整处理 `webglcontextlost` 与 `webglcontextrestored`（< 80ms 零黑屏自愈）。
 */
export class PixiDuelStageRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly animator: PixiDuelAnimator;
  private readonly onContextLostCallback?: () => void;
  private readonly onContextRestoredCallback?: () => void;

  private app: Application | null = null;
  private pool: PixiCardTexturePool | null = null;

  private fieldArtLayer = new Container();
  private boardGridGraphics = new Graphics();
  private stackThicknessGraphics = new Graphics();
  private stackShuffleLayer = new Container();
  private overlayUnderlayLayer = new Container();
  private cardLayer = new Container();
  private hudGraphics = new Graphics();
  private hudTextLayer = new Container();
  private relationGraphics = new Graphics();
  private combatTextLayer = new Container();
  private vfxShardLayer = new Container();
  private vfxGraphics = new Graphics();

  private fieldSprites: { me: Sprite; op: Sprite } | null = null;
  private readonly cardSlotPool: CardVisualSlot[] = [];
  private readonly stackShuffleSprites: Sprite[] = [];
  private readonly overlayUnderlaySprites: Sprite[] = [];
  private readonly shardMeshPool: ShardMeshSlot[] = [];
  private readonly textPool: TextPoolEntry[] = [];

  private width = 1280;
  private height = 720;
  private contextLost = false;
  private destroyed = false;
  private needsRedraw = true;
  private handleLostBound?: (event: Event) => void;
  private handleRestoredBound?: () => void;

  constructor(options: {
    canvas: HTMLCanvasElement;
    animator: PixiDuelAnimator;
    onContextLost?: () => void;
    onContextRestored?: () => void;
  }) {
    this.canvas = options.canvas;
    this.animator = options.animator;
    this.onContextLostCallback = options.onContextLost;
    this.onContextRestoredCallback = options.onContextRestored;
  }

  async init(width: number, height: number): Promise<void> {
    this.width = Math.max(1, Math.round(width));
    this.height = Math.max(1, Math.round(height));

    const resolution = Math.min(
      typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
      2,
    );

    const app = new Application();
    await app.init({
      canvas: this.canvas,
      width: this.width,
      height: this.height,
      resolution,
      autoDensity: true,
      backgroundAlpha: 0,
      antialias: true,
      powerPreference: "high-performance",
      preference: "webgl",
    });

    if (this.destroyed) {
      app.destroy(false, { children: true });
      return;
    }

    this.app = app;
    this.pool = new PixiCardTexturePool(() => {
      this.needsRedraw = true;
    });

    // 预加载默认卡背，确保首帧卡背最快就绪
    this.pool.getSleeveTexture(getCardImgUrl(0, true));

    // 按视觉层级依次挂载到舞台
    this.cardLayer.sortableChildren = true;
    app.stage.addChild(
      this.fieldArtLayer,
      this.boardGridGraphics,
      this.stackThicknessGraphics,
      this.stackShuffleLayer,
      this.overlayUnderlayLayer,
      this.cardLayer,
      this.hudGraphics,
      this.hudTextLayer,
      this.relationGraphics,
      this.combatTextLayer,
      this.vfxShardLayer,
      this.vfxGraphics,
    );

    this.fieldSprites = {
      me: new Sprite(),
      op: new Sprite(),
    };
    this.fieldSprites.me.visible = false;
    this.fieldSprites.op.visible = false;
    this.fieldArtLayer.addChild(this.fieldSprites.op, this.fieldSprites.me);

    this.bindContextEvents();

    app.ticker.add(() => {
      if (this.destroyed || this.contextLost) return;
      this.renderFrame(performance.now());
    });

    // 立即绘制首帧，避免等待下一帧闪烁
    this.renderFrame(performance.now());
  }

  resize(width: number, height: number): void {
    const nextW = Math.max(1, Math.round(width));
    const nextH = Math.max(1, Math.round(height));
    if (nextW === this.width && nextH === this.height) return;
    this.width = nextW;
    this.height = nextH;
    if (this.app && !this.destroyed && !this.contextLost) {
      this.app.renderer.resize(nextW, nextH);
    }
    this.needsRedraw = true;
  }

  requestRedraw(): void {
    this.needsRedraw = true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.handleLostBound) {
      this.canvas.removeEventListener("webglcontextlost", this.handleLostBound);
    }
    if (this.handleRestoredBound) {
      this.canvas.removeEventListener(
        "webglcontextrestored",
        this.handleRestoredBound,
      );
    }
    this.pool?.destroy();
    this.pool = null;
    if (this.app) {
      // 保留外部 React 管理的 <canvas> DOM 节点，销毁 Pixi 内部渲染器与场景对象。
      this.app.destroy(false, { children: true, texture: false });
      this.app = null;
    }
    this.cardSlotPool.length = 0;
    this.stackShuffleSprites.length = 0;
    this.overlayUnderlaySprites.length = 0;
    this.shardMeshPool.length = 0;
    this.textPool.length = 0;
    this.fieldSprites = null;
  }

  private bindContextEvents(): void {
    this.handleLostBound = (event: Event) => {
      event.preventDefault();
      this.contextLost = true;
      this.app?.ticker.stop();
      this.pool?.handleContextLost();
      this.onContextLostCallback?.();
    };
    this.handleRestoredBound = () => {
      if (this.destroyed) return;
      this.contextLost = false;
      // 1. 重建空动态图集 + 程序化兜底卡背（零黑屏）
      this.pool?.handleContextRestored();
      // 2. 从实时 Store 同步全部卡片到静止坐标
      this.animator.snapAllToResting();
      // 3. 恢复渲染循环并立即画出一帧
      this.needsRedraw = true;
      this.app?.ticker.start();
      this.renderFrame(performance.now());
      this.onContextRestoredCallback?.();
    };
    this.canvas.addEventListener("webglcontextlost", this.handleLostBound);
    this.canvas.addEventListener(
      "webglcontextrestored",
      this.handleRestoredBound,
    );
  }

  private acquireCardSlot(index: number): CardVisualSlot {
    while (this.cardSlotPool.length <= index) {
      const root = new Container();
      const sprite = new Sprite();
      sprite.anchor.set(0.5);
      const mesh = new PerspectiveMesh({
        texture: this.pool!.getFallbackBackTexture(),
        verticesX: 6,
        verticesY: 6,
      });
      mesh.visible = false;
      const previewSprite = new Sprite();
      previewSprite.anchor.set(0.5);
      previewSprite.visible = false;
      const overlayGraphics = new Graphics();
      root.addChild(sprite, mesh, previewSprite, overlayGraphics);
      this.cardLayer.addChild(root);
      this.cardSlotPool.push({
        root,
        sprite,
        mesh,
        previewSprite,
        overlayGraphics,
      });
    }
    const slot = this.cardSlotPool[index];
    slot.root.visible = true;
    slot.overlayGraphics.clear();
    return slot;
  }

  private acquireText(
    usedCount: number,
    text: string,
    fontSize: number,
    fill: number,
    bold = true,
  ): Text {
    while (this.textPool.length <= usedCount) {
      const node = new Text({
        text: "",
        style: {
          fontFamily: "Electrolize, sans-serif",
          fontSize: 16,
          fontWeight: "bold",
          fill: 0xffffff,
          stroke: { color: 0x0b1520, width: 3 },
        },
      });
      node.anchor.set(0.5);
      this.hudTextLayer.addChild(node);
      this.textPool.push({
        node,
        lastText: "",
        lastFill: 0xffffff,
        lastSize: 16,
      });
    }
    const entry = this.textPool[usedCount];
    const roundedSize = Math.max(9, Math.round(fontSize));
    if (entry.lastText !== text) {
      entry.node.text = text;
      entry.lastText = text;
    }
    if (entry.lastFill !== fill || entry.lastSize !== roundedSize) {
      entry.node.style.fill = fill;
      entry.node.style.fontSize = roundedSize;
      entry.node.style.fontWeight = bold ? "bold" : "600";
      entry.node.style.stroke = {
        color: 0x0b1520,
        width: Math.max(2, Math.round(roundedSize * 0.18)),
      };
      entry.lastFill = fill;
      entry.lastSize = roundedSize;
    }
    entry.node.scale.set(1);
    entry.node.visible = true;
    return entry.node;
  }

  private acquireUnderlaySprite(index: number): Sprite {
    while (this.overlayUnderlaySprites.length <= index) {
      const sp = new Sprite();
      sp.anchor.set(0.5);
      this.overlayUnderlayLayer.addChild(sp);
      this.overlayUnderlaySprites.push(sp);
    }
    const sp = this.overlayUnderlaySprites[index];
    sp.visible = true;
    return sp;
  }

  private acquireShuffleSprite(index: number): Sprite {
    while (this.stackShuffleSprites.length <= index) {
      const sp = new Sprite();
      sp.anchor.set(0.5);
      this.stackShuffleLayer.addChild(sp);
      this.stackShuffleSprites.push(sp);
    }
    const sp = this.stackShuffleSprites[index];
    sp.visible = true;
    return sp;
  }

  private acquireShardMesh(index: number): ShardMeshSlot {
    while (this.shardMeshPool.length <= index) {
      // 6 块多边形总共 22 个顶点、10 个三角形（30 个索引），单批次绘制
      let totalVerts = 0;
      let totalTris = 0;
      for (const poly of SHARD_POLYGONS) {
        totalVerts += poly.vertices.length;
        totalTris += poly.vertices.length - 2;
      }
      const vertices = new Float32Array(totalVerts * 2);
      const uvs = new Float32Array(totalVerts * 2);
      const indices = new Uint32Array(totalTris * 3);
      let vCursor = 0;
      let iCursor = 0;
      for (const poly of SHARD_POLYGONS) {
        const base = vCursor;
        for (const [ux, uy] of poly.vertices) {
          uvs[vCursor * 2] = ux;
          uvs[vCursor * 2 + 1] = uy;
          vCursor += 1;
        }
        for (let t = 1; t < poly.vertices.length - 1; t++) {
          indices[iCursor++] = base;
          indices[iCursor++] = base + t;
          indices[iCursor++] = base + t + 1;
        }
      }
      const mesh = new MeshSimple({
        texture: this.pool!.getFallbackBackTexture(),
        vertices,
        uvs,
        indices,
      });
      mesh.visible = false;
      this.vfxShardLayer.addChild(mesh);
      this.shardMeshPool.push({ mesh, vertices, uvs, indices });
    }
    const slot = this.shardMeshPool[index];
    slot.mesh.visible = true;
    return slot;
  }

  private renderFrame(nowMs: number): void {
    const pool = this.pool;
    if (!pool || !this.app) return;

    const viewport = this.animator.getViewport();
    const cards = cardStore.inner;
    const { stackSizes, extraStackIndices } = computeBoardStackMetrics(cards);
    const zoneCounts = countZoneCards(cards);
    const meController = isMe(0) ? 0 : 1;

    // 1. 收集当前场上/手牌/活跃显示卡的正面 URL 作为 LRU 钉住集合（保护场上卡不被淘汰）
    const pinnedFrontUrls = new Set<string>();
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (c.code <= 0 || c.location.is_overlay || c.location.zone === TZONE) {
        continue;
      }
      const z = c.location.zone;
      if (z === MZONE || z === SZONE || z === HAND) {
        pinnedFrontUrls.add(getCardImgUrl(c.code));
      } else {
        const size = stackSizes.get(`${c.location.controller}-${z}`) ?? 0;
        const idx =
          z === EXTRA
            ? extraStackIndices.get(c.uuid) ?? c.location.sequence
            : c.location.sequence;
        if (idx >= size - 1) {
          pinnedFrontUrls.add(getCardImgUrl(c.code));
        }
      }
    }

    // 2. 绘制场地魔法背景艺术图
    this.renderFieldArtwork(cards, viewport, pool);

    // 3. 绘制 24+ 个棋盘格子底座、可选高亮、禁用红叉、连接与区域提示
    this.renderBoardGrid(cards, meController, viewport, nowMs);

    // 4. 绘制 8 个牌堆的立体厚度块与洗切 3 层交错滑出演出
    this.renderStackThicknessAndShuffle(
      cards,
      stackSizes,
      extraStackIndices,
      viewport,
      pool,
    );

    // 5. 绘制所有可见卡片、超量素材错位堆叠、发光/流光、连接箭头、攻守/星级/连锁徽章与牌堆数字
    let usedTexts = 0;
    usedTexts = this.renderCardsAndHud(
      cards,
      stackSizes,
      extraStackIndices,
      zoneCounts,
      viewport,
      pool,
      pinnedFrontUrls,
      nowMs,
      usedTexts,
    );

    // 6. 绘制关联贝塞尔虚线与攻击宣言光箭
    usedTexts = this.renderRelationsAndAttack(
      cards,
      viewport,
      nowMs,
      usedTexts,
    );

    // 7. 绘制单批次多边形破坏破碎粒子
    this.renderDestructions(viewport, pool, pinnedFrontUrls);

    // 隐藏本帧未使用的文字池节点
    for (let i = usedTexts; i < this.textPool.length; i++) {
      this.textPool[i].node.visible = false;
    }

    this.animator.clearDirtyFlag();
    this.needsRedraw = false;
  }

  private renderFieldArtwork(
    cards: readonly CardType[],
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
  ): void {
    if (!this.fieldSprites) return;
    this.fieldSprites.me.visible = false;
    this.fieldSprites.op.visible = false;
    if (!settingStore.duel.fieldArtwork) return;

    const releaseImg = useConfig().releaseResource.img;
    const artW = MAT_BOARD_BASE_WIDTH * 1.36;
    const artH = MAT_BOARD_BASE_HEIGHT * 0.5;

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (
        card.location.zone !== SZONE ||
        card.location.sequence !== 5 ||
        card.location.is_overlay ||
        !isFaceupPosition(card.location.position) ||
        card.code <= 0
      ) {
        continue;
      }
      const remoteUrl = `${releaseImg}/field/${card.code}.jpg`;
      const primaryUrl = AVAILABLE_FIELD_ART.has(card.code)
        ? duelAssetUrl(`fields/${card.code}.webp`)
        : remoteUrl;
      const tex = pool.getFieldTexture(primaryUrl, remoteUrl);
      if (!tex) continue;

      const player = matStore.isMe(card.location.controller) ? "me" : "op";
      const sprite = this.fieldSprites[player];
      const topY = player === "me" ? 0 : -artH;
      const tl = projectPlanePoint(-artW / 2, topY, -1, viewport);
      const br = projectPlanePoint(artW / 2, topY + artH, -1, viewport);

      sprite.texture = tex;
      sprite.position.set(tl.u, tl.v);
      sprite.width = Math.max(1, br.u - tl.u);
      sprite.height = Math.max(1, br.v - tl.v);
      sprite.alpha = 0.65;
      sprite.visible = true;
    }
  }

  private renderBoardGrid(
    cards: readonly CardType[],
    meController: number,
    viewport: ViewportProjectionParams,
    nowMs: number,
  ): void {
    const g = this.boardGridGraphics;
    g.clear();

    const zones = computeBoardZoneGeometries(meController);
    const snap = placeStore.inner;

    // 悬停/固定卡的连接区高亮集合
    const inspectedUuid = fieldInspection.hovered ?? fieldInspection.pinned;
    let linkedSet: ReadonlySet<string> | null = null;
    if (inspectedUuid) {
      const inspectedCard = cardStore.byUuid(inspectedUuid);
      if (inspectedCard) {
        const computed = linkedZoneKeys(inspectedCard);
        if (computed.size > 0) linkedSet = computed;
      }
    }

    // 临时区域提示（1600ms 窗口）
    const hint = matStore.hint;
    let hintedSet: Set<string> | null = null;
    if (
      hint.zones?.length &&
      hint.zoneHintAt &&
      hint.zoneHintAt + 1600 > Date.now()
    ) {
      hintedSet = new Set<string>();
      for (const hz of hint.zones) {
        hintedSet.add(
          hz.zone === MZONE
            ? `monster:${zoneKey(hz.controller, hz.sequence)}`
            : `${hz.zone}:${hz.controller}:${hz.sequence}`,
        );
      }
    }

    // 检查己方牌堆是否存在可发动效果（黄光脉冲）
    const glowingZones = new Set<number>();
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (
        !c.location.is_overlay &&
        c.location.controller === meController &&
        c.idleInteractivities.length > 0 &&
        (c.location.zone === EXTRA ||
          c.location.zone === GRAVE ||
          c.location.zone === REMOVED)
      ) {
        glowingZones.add(c.location.zone);
      }
    }

    const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.004);

    for (let i = 0; i < zones.length; i++) {
      const z = zones[i];
      const state = this.resolveZoneState(z, snap, glowingZones);
      const linked =
        z.zone === MZONE &&
        z.sequence !== undefined &&
        linkedSet?.has(zoneKey(z.controller, z.sequence)) === true;
      const hinted =
        hintedSet !== null &&
        z.sequence !== undefined &&
        hintedSet.has(
          z.zone === MZONE
            ? `monster:${zoneKey(z.controller, z.sequence)}`
            : `${z.zone}:${z.controller}:${z.sequence}`,
        );

      const center = projectPlanePoint(z.x, z.y, 0, viewport);
      const scale = Math.max(0.01, viewport.scale) * center.k;
      const w = z.width * scale;
      const h = z.height * scale;
      const rotRad = (z.rotationDeg * Math.PI) / 180;

      this.drawSingleBoardBlock(g, {
        kind: z.kind,
        cx: center.u,
        cy: center.v,
        w,
        h,
        rotRad,
        scale,
        highlight: state.highlight,
        disabled: state.disabled,
        glowing: state.glowing,
        linked,
        hinted,
        pulse,
      });
    }
  }

  private resolveZoneState(
    z: BoardZoneGeometry,
    snap: typeof placeStore.inner,
    glowingZones: ReadonlySet<number>,
  ): { highlight: boolean; disabled: boolean; glowing: boolean } {
    if (z.kind === "extra-monster" && z.sequence !== undefined) {
      const idx = z.sequence - 5;
      const meBlock = snap[MZONE].me[z.sequence];
      const opBlock = snap[MZONE].op[6 - idx];
      return {
        highlight: Boolean(meBlock?.interactivity || opBlock?.interactivity),
        disabled: Boolean(meBlock?.disabled || opBlock?.disabled),
        glowing: false,
      };
    }
    if (z.kind === "mzone" && z.sequence !== undefined) {
      const block = (z.isMeSide ? snap[MZONE].me : snap[MZONE].op)[z.sequence];
      return {
        highlight: Boolean(block?.interactivity),
        disabled: Boolean(block?.disabled),
        glowing: false,
      };
    }
    if (
      (z.kind === "szone" || z.kind === "field") &&
      z.sequence !== undefined
    ) {
      const block = (z.isMeSide ? snap[SZONE].me : snap[SZONE].op)[z.sequence];
      return {
        highlight: Boolean(block?.interactivity),
        disabled: Boolean(block?.disabled),
        glowing: false,
      };
    }
    if (z.isMeSide && glowingZones.has(z.zone)) {
      return { highlight: false, disabled: false, glowing: true };
    }
    return { highlight: false, disabled: false, glowing: false };
  }

  private drawSingleBoardBlock(
    g: Graphics,
    params: {
      kind: BoardZoneGeometry["kind"];
      cx: number;
      cy: number;
      w: number;
      h: number;
      rotRad: number;
      scale: number;
      highlight: boolean;
      disabled: boolean;
      glowing: boolean;
      linked: boolean;
      hinted: boolean;
      pulse: number;
    },
  ): void {
    const {
      kind,
      cx,
      cy,
      w,
      h,
      rotRad,
      scale,
      highlight,
      disabled,
      glowing,
      linked,
      hinted,
      pulse,
    } = params;
    const isMainRow =
      kind === "mzone" || kind === "szone" || kind === "extra-monster";

    const corners = drawRotatedRectCorners(cx, cy, w, h, rotRad);

    if (highlight) {
      g.poly(corners).fill({ color: 0xe1eb51, alpha: 0.34 });
      g.poly(corners).stroke({
        width: Math.max(1.5, 2 * scale),
        color: 0xebf57a,
        alpha: 0.95,
      });
    } else if (linked) {
      g.poly(corners).fill({ color: 0x287b99, alpha: 0.28 });
      g.poly(corners).stroke({
        width: Math.max(1.5, 2 * scale),
        color: 0x65deff,
        alpha: 0.95,
      });
    } else if (hinted) {
      g.poly(corners).fill({ color: 0xb79945, alpha: 0.28 });
      g.poly(corners).stroke({
        width: Math.max(1.5, 2 * scale),
        color: 0xe5c76a,
        alpha: 0.95,
      });
    } else if (glowing) {
      g.poly(corners).fill({
        color: 0xdfea53,
        alpha: 0.24 + 0.16 * pulse,
      });
      g.poly(corners).stroke({
        width: Math.max(2, 2.5 * scale),
        color: 0xdfea53,
        alpha: 0.75 + 0.25 * pulse,
      });
    } else if (isMainRow) {
      // 还原 Bg/index.module.scss 的 9px 切角科技框与对角光轨
      const cut = 9 * scale;
      const hw = w / 2;
      const hh = h / 2;
      const edgeColor =
        kind === "extra-monster"
          ? 0xb19dd4
          : kind === "szone"
          ? 0x6294aa
          : 0x62b7bf;
      const railColor =
        kind === "extra-monster"
          ? 0xc6b6fb
          : kind === "szone"
          ? 0x85bacb
          : 0x85e3e3;
      const hex = [
        cx - hw + cut,
        cy - hh,
        cx + hw,
        cy - hh,
        cx + hw,
        cy + hh - cut,
        cx + hw - cut,
        cy + hh,
        cx - hw,
        cy + hh,
        cx - hw,
        cy - hh + cut,
      ];
      g.poly(hex).fill({ color: 0x162f3b, alpha: 0.28 });
      g.poly(hex).stroke({
        width: Math.max(1, scale),
        color: edgeColor,
        alpha: 0.55,
      });
      // 右上角与左下角光轨
      const railW = w * 0.22;
      const railH = h * 0.18;
      const rw = Math.max(1.5, 2 * scale);
      g.moveTo(cx + hw - railW, cy - hh)
        .lineTo(cx + hw, cy - hh)
        .lineTo(cx + hw, cy - hh + railH)
        .moveTo(cx - hw, cy + hh - railH)
        .lineTo(cx - hw, cy + hh)
        .lineTo(cx - hw + railW, cy + hh)
        .stroke({ width: rw, color: railColor, alpha: 0.8 });
    } else {
      // 墓地、除外、场地、卡组、额外卡组槽位
      g.poly(corners).fill({ color: 0xe5eee2, alpha: 0.11 });
      g.poly(corners).stroke({
        width: Math.max(1, scale),
        color: 0xd7e4de,
        alpha: 0.3,
      });
    }

    if (disabled) {
      // 禁用红叉
      g.moveTo(corners[0], corners[1])
        .lineTo(corners[4], corners[5])
        .moveTo(corners[2], corners[3])
        .lineTo(corners[6], corners[7])
        .stroke({
          width: Math.max(2, 3 * scale),
          color: 0xff2a2a,
          alpha: 0.95,
        });
    }
  }

  /**
   * 为 8 个非空牌堆各绘制 1 个立体厚度块（彻底取代 80 张 .stack-surface DOM 节点），
   * 并在牌堆洗切期间额外绘制 3 层交错滑出卡包。
   */
  private renderStackThicknessAndShuffle(
    cards: readonly CardType[],
    stackSizes: ReadonlyMap<string, number>,
    extraStackIndices: ReadonlyMap<string, number>,
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
  ): void {
    const g = this.stackThicknessGraphics;
    g.clear();
    let usedShuffleSprites = 0;

    // 按 (controller, zone) 收集每堆的代表卡（顶卡）与活跃洗切进度
    const topByPile = new Map<
      string,
      {
        card: CardType;
        topIndex: number;
        size: number;
        shuffleProgress: number;
      }
    >();

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const { controller, zone, sequence, is_overlay } = card.location;
      if (
        is_overlay ||
        (zone !== DECK && zone !== EXTRA && zone !== GRAVE && zone !== REMOVED)
      ) {
        continue;
      }
      const key = `${controller}-${zone}`;
      const size = stackSizes.get(key) ?? 0;
      if (size <= 0) continue;
      const idx =
        zone === EXTRA
          ? extraStackIndices.get(card.uuid) ?? sequence
          : sequence;
      const pose = this.animator.getPose(card.uuid);
      const cut = pose?.deckCut ?? 0;
      const existing = topByPile.get(key);
      if (!existing || idx > existing.topIndex) {
        topByPile.set(key, {
          card,
          topIndex: idx,
          size,
          shuffleProgress: Math.max(existing?.shuffleProgress ?? 0, cut),
        });
      } else if (cut > existing.shuffleProgress) {
        existing.shuffleProgress = cut;
      }
    }

    for (const pile of topByPile.values()) {
      const { card, size, shuffleProgress } = pile;
      const pose = this.animator.getPose(card.uuid);
      if (!pose) continue;
      const { zone } = card.location;

      // 立体厚度：主/额外卡组按真实 Z 厚度投影，墓地/除外按张数给轻微厚度层次
      const basePose: CardPose3D = {
        ...pose,
        z: 0,
        subZ: 0,
        deckCut: 0,
      };
      const topZ =
        zone === DECK || zone === EXTRA
          ? Math.max(1, size - 1)
          : Math.min(size - 1, 14) * 0.45;
      const topPose: CardPose3D = {
        ...pose,
        z: topZ,
        subZ: 0,
        deckCut: 0,
      };

      if (size > 1) {
        const botQuad = projectCardPose(basePose, viewport, 0, 0.96);
        const topQuad = projectCardPose(topPose, viewport, 0, 0.96);

        // 立体底面阴影 + 连接四条侧面构成完整卡叠厚度块
        const botPoly = [
          botQuad.tl.x,
          botQuad.tl.y,
          botQuad.tr.x,
          botQuad.tr.y,
          botQuad.br.x,
          botQuad.br.y,
          botQuad.bl.x,
          botQuad.bl.y,
        ];
        g.poly(botPoly).fill({ color: 0x10141c, alpha: 0.72 });

        const sideEdges: readonly [
          { x: number; y: number },
          { x: number; y: number },
          { x: number; y: number },
          { x: number; y: number },
          number,
        ][] = [
          [botQuad.tl, botQuad.tr, topQuad.tr, topQuad.tl, 0x3b4454],
          [botQuad.tr, botQuad.br, topQuad.br, topQuad.tr, 0x2c3340],
          [botQuad.br, botQuad.bl, topQuad.bl, topQuad.br, 0x242a36],
          [botQuad.bl, botQuad.tl, topQuad.tl, topQuad.bl, 0x333b4a],
        ];
        for (const [b0, b1, t1, t0, color] of sideEdges) {
          g.poly([b0.x, b0.y, b1.x, b1.y, t1.x, t1.y, t0.x, t0.y]).fill({
            color,
            alpha: 0.92,
          });
        }
        // 在厚度侧面刻画 2~4 条精致卡边层纹
        const stripes = Math.min(4, Math.max(1, Math.floor(size / 10)));
        for (let s = 1; s <= stripes; s++) {
          const frac = s / (stripes + 1);
          const lx0 = botQuad.bl.x + (topQuad.bl.x - botQuad.bl.x) * frac;
          const ly0 = botQuad.bl.y + (topQuad.bl.y - botQuad.bl.y) * frac;
          const lx1 = botQuad.br.x + (topQuad.br.x - botQuad.br.x) * frac;
          const ly1 = botQuad.br.y + (topQuad.br.y - botQuad.br.y) * frac;
          g.moveTo(lx0, ly0)
            .lineTo(lx1, ly1)
            .stroke({ width: 1, color: 0xd8cdb8, alpha: 0.25 });
        }
      }

      // 主卡组洗切 3 层交错滑出演出（用 3 个 Sprite 替代 40 张卡同时位移）
      if (shuffleProgress > 0.001 && shuffleProgress < 0.999) {
        const backTex = pool.getSleeveTexture(resolveCardSleeveUrl(card));
        for (let packet = 0; packet < 3; packet++) {
          const sp = this.acquireShuffleSprite(usedShuffleSprites++);
          const cutX = deckShuffleX(
            shuffleProgress,
            packet,
            pose.y,
            pose.height,
          );
          const packetZ = topZ * ((packet + 1) / 3);
          const packetPose: CardPose3D = {
            ...pose,
            x: pose.x + cutX,
            z: packetZ,
            deckCut: 0,
            ry: 180,
          };
          const quad = projectCardPose(packetPose, viewport, packet, 0.96);
          sp.texture = backTex;
          sp.position.set(quad.center.u, quad.center.v);
          sp.width = Math.max(1, quad.projectedWidth);
          sp.height = Math.max(1, quad.projectedHeight);
          sp.rotation = (quad.rotationDeg * Math.PI) / 180;
          sp.alpha = 0.96;
        }
      }
    }

    for (let i = usedShuffleSprites; i < this.stackShuffleSprites.length; i++) {
      this.stackShuffleSprites[i].visible = false;
    }
  }

  private renderCardsAndHud(
    cards: readonly CardType[],
    stackSizes: ReadonlyMap<string, number>,
    extraStackIndices: ReadonlyMap<string, number>,
    zoneCounts: readonly [PlayerZoneCounts, PlayerZoneCounts],
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
    pinnedFrontUrls: ReadonlySet<string>,
    nowMs: number,
    usedTexts: number,
  ): number {
    const hudG = this.hudGraphics;
    hudG.clear();

    // 预计算超量素材统计：hostSlotKey -> count
    const overlayCounts = new Map<string, number>();
    for (let i = 0; i < cards.length; i++) {
      const loc = cards[i].location;
      if (loc.is_overlay && (loc.zone === MZONE || loc.zone === SZONE)) {
        const key = `${loc.controller}-${loc.zone}-${loc.sequence}`;
        overlayCounts.set(key, (overlayCounts.get(key) ?? 0) + 1);
      }
    }

    // 预计算活跃关联卡片集合（用于紫色描边）
    const relations = fieldRelations(cards, matStore.chainCards);
    const inspected = fieldInspection.hovered ?? fieldInspection.pinned;
    const activeRelationUuids = new Set<string>();
    if (inspected) {
      for (const rel of relations) {
        if (rel.source.uuid === inspected || rel.target.uuid === inspected) {
          activeRelationUuids.add(rel.source.uuid);
          activeRelationUuids.add(rel.target.uuid);
        }
      }
    }

    // 预计算每张卡的连锁索引列表
    const chainBadgesByUuid = new Map<
      string,
      Array<{
        index: number;
        negated?: "activation" | "effect";
        resolving?: boolean;
      }>
    >();
    const chainTargetNumsByUuid = new Map<string, number[]>();
    for (let idx = 0; idx < matStore.chainCards.length; idx++) {
      const entry = matStore.chainCards[idx];
      if (entry.cardUuid) {
        let arr = chainBadgesByUuid.get(entry.cardUuid);
        if (!arr) {
          arr = [];
          chainBadgesByUuid.set(entry.cardUuid, arr);
        }
        arr.push({
          index: idx + 1,
          negated: entry.negated,
          resolving: entry.resolving,
        });
      }
      if (entry.targets?.length) {
        for (const targetUuid of entry.targets) {
          let arr = chainTargetNumsByUuid.get(targetUuid);
          if (!arr) {
            arr = [];
            chainTargetNumsByUuid.set(targetUuid, arr);
          }
          arr.push(idx + 1);
        }
      }
    }

    let usedSlots = 0;
    let usedUnderlays = 0;
    const glowWave = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(nowMs * 0.00314));
    const setPreviewAlpha = 0.5 + 0.4 * (0.5 + 0.5 * Math.sin(nowMs * 0.002));
    const streamPhase = (nowMs % 2000) / 2000;

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const { controller, zone, sequence, position, is_overlay } =
        card.location;
      const flags = this.animator.getFlags(card.uuid);
      const pose = this.animator.getPose(card.uuid);
      if (!pose || flags.hiddenByDestruction) continue;

      const isAnimatingOverlay = is_overlay && Boolean(flags.overlayAnimation);
      if (zone === TZONE && !flags.presenting) continue;
      if (is_overlay && !isAnimatingOverlay) continue;

      // 4 个牌堆仅渲染栈顶代表卡或正在聚焦/确认/洗切/移卡的卡（底层已由立体厚度块表达）
      if (
        !is_overlay &&
        (zone === DECK || zone === EXTRA || zone === GRAVE || zone === REMOVED)
      ) {
        const size = stackSizes.get(`${controller}-${zone}`) ?? 0;
        const idx =
          zone === EXTRA
            ? extraStackIndices.get(card.uuid) ?? sequence
            : sequence;
        const isTop = size > 0 && idx >= size - 1;
        const isActive =
          flags.presenting ||
          flags.focusing ||
          flags.confirming ||
          flags.shuffling;
        if (!isTop && !isActive) continue;
      }

      if (pose.height <= 0.5 || pose.opacity <= 0.01) continue;

      // 若是拥有超量素材的场上宿主，在其下方绘制 1~3 层错位素材卡背
      if (!is_overlay && (zone === MZONE || zone === SZONE)) {
        const matCount =
          overlayCounts.get(`${controller}-${zone}-${sequence}`) ?? 0;
        if (matCount > 0) {
          const visibleLayers = Math.min(3, matCount);
          const backTex = pool.getSleeveTexture(resolveCardSleeveUrl(card));
          const dir = isMe(controller) ? 1 : -1;
          for (let m = visibleLayers; m >= 1; m--) {
            const sp = this.acquireUnderlaySprite(usedUnderlays++);
            const matPose: CardPose3D = {
              ...pose,
              x: pose.x + dir * m * 5,
              y: pose.y + dir * m * 4,
              z: Math.max(0, pose.z - 0.5),
            };
            const mq = projectCardPose(matPose, viewport, sequence, 0.94);
            sp.texture = backTex;
            sp.position.set(mq.center.u, mq.center.v);
            sp.width = Math.max(1, mq.projectedWidth);
            sp.height = Math.max(1, mq.projectedHeight);
            sp.rotation = (mq.rotationDeg * Math.PI) / 180;
            sp.tint = 0xbfd0df;
            sp.alpha = 0.88;
          }
        }
      }

      const slot = this.acquireCardSlot(usedSlots++);
      const quad = projectCardPose(pose, viewport, sequence, 0.96);
      const effectiveZ = computeEffectiveCardZ(pose.z, pose.subZ);
      // 严格按 zIndex + 微小 Z 高度排序，确保抬升、聚焦和顶卡永不被遮挡
      slot.root.zIndex =
        pose.zIndex * 1000 + Math.round(effectiveZ * 2) + i * 0.001;
      slot.root.alpha = pose.opacity;

      const backTex = pool.getSleeveTexture(resolveCardSleeveUrl(card));
      const frontCode = card.code === 0 ? card.meta.id : card.code;
      const frontTex: Texture | null =
        frontCode > 0
          ? pool.getFrontTexture(getCardImgUrl(frontCode), pinnedFrontUrls)
          : null;

      const knownHand = zone === HAND && card.code > 0;
      const restingHand =
        zone === HAND &&
        !flags.confirming &&
        !flags.focusing &&
        !flags.shuffling;
      const showingFront = restingHand ? knownHand : quad.facingFront;
      const activeTexture = showingFront ? frontTex ?? backTex : backTex;

      // 对方公开/确认/聚焦手牌需额外旋转 180° 让己方正向阅读
      const invertOpponentHand =
        showingFront &&
        zone === HAND &&
        !isMe(controller) &&
        (flags.confirming || flags.focusing || knownHand);

      const disabled = isCardDisabled(card);
      const cardTint = disabled ? 0x9aa4b2 : 0xffffff;

      if (quad.needsPerspectiveMesh) {
        slot.sprite.visible = false;
        slot.mesh.visible = true;
        slot.mesh.texture = activeTexture;
        slot.mesh.tint = cardTint;
        if (invertOpponentHand) {
          slot.mesh.setCorners(
            quad.br.x,
            quad.br.y,
            quad.bl.x,
            quad.bl.y,
            quad.tl.x,
            quad.tl.y,
            quad.tr.x,
            quad.tr.y,
          );
        } else {
          slot.mesh.setCorners(
            quad.tl.x,
            quad.tl.y,
            quad.tr.x,
            quad.tr.y,
            quad.br.x,
            quad.br.y,
            quad.bl.x,
            quad.bl.y,
          );
        }
      } else {
        slot.mesh.visible = false;
        slot.sprite.visible = true;
        slot.sprite.texture = activeTexture;
        slot.sprite.tint = cardTint;
        slot.sprite.position.set(quad.center.u, quad.center.v);
        slot.sprite.width = Math.max(1, quad.projectedWidth);
        slot.sprite.height = Math.max(1, quad.projectedHeight);
        slot.sprite.rotation =
          ((quad.rotationDeg + (invertOpponentHand ? 180 : 0)) * Math.PI) / 180;
      }

      // 己方魔陷盖卡半透明呼吸叠加（清晰辨认自己盖放的卡同时保留里侧卡套视觉）
      const previewSetCard =
        !showingFront &&
        zone === SZONE &&
        !is_overlay &&
        isFacedownPosition(position) &&
        card.code > 0 &&
        !flags.confirming &&
        !flags.focusing &&
        !flags.shuffling &&
        frontTex !== null;
      if (previewSetCard && frontTex) {
        slot.previewSprite.visible = true;
        slot.previewSprite.texture = frontTex;
        slot.previewSprite.position.set(quad.center.u, quad.center.v);
        slot.previewSprite.width = Math.max(1, quad.projectedWidth);
        slot.previewSprite.height = Math.max(1, quad.projectedHeight);
        slot.previewSprite.rotation = (quad.rotationDeg * Math.PI) / 180;
        slot.previewSprite.alpha = setPreviewAlpha;
      } else {
        slot.previewSprite.visible = false;
      }

      // 卡片特效叠加层（发光描边、聚焦脉冲、取对象流光、无效灰框、连接箭头）
      const og = slot.overlayGraphics;
      const poly = [
        quad.tl.x,
        quad.tl.y,
        quad.tr.x,
        quad.tr.y,
        quad.br.x,
        quad.br.y,
        quad.bl.x,
        quad.bl.y,
      ];
      const scale = Math.max(0.01, viewport.scale) * quad.center.k;

      if (disabled) {
        og.poly(poly).fill({ color: 0x0b1018, alpha: 0.25 });
      }

      const glowing =
        (card.idleInteractivities.length > 0 &&
          (zone === MZONE ||
            zone === SZONE ||
            zone === HAND ||
            zone === TZONE)) ||
        card.selectInfo.selected;
      const shining = card.selectInfo.selectable;

      if (glowing || shining) {
        const strokeColor = glowing ? 0x0099ff : 0xf4ff00;
        og.poly(poly).stroke({
          width: Math.max(2, 3.2 * scale),
          color: strokeColor,
          alpha: 0.45 * glowWave,
        });
        og.poly(poly).stroke({
          width: Math.max(1.5, 2 * scale),
          color: strokeColor,
          alpha: 0.95,
        });
      }

      if (activeRelationUuids.has(card.uuid)) {
        og.poly(poly).stroke({
          width: Math.max(2, 2.5 * scale),
          color: 0xc6a5f5,
          alpha: 0.95,
        });
      }

      // 发动聚焦脉冲外框
      if (pose.focusActive && pose.focusOpacity > 0.01) {
        const fScale = pose.focusScale;
        const fPoly = [
          quad.center.u + (quad.tl.x - quad.center.u) * fScale,
          quad.center.v + (quad.tl.y - quad.center.v) * fScale,
          quad.center.u + (quad.tr.x - quad.center.u) * fScale,
          quad.center.v + (quad.tr.y - quad.center.v) * fScale,
          quad.center.u + (quad.br.x - quad.center.u) * fScale,
          quad.center.v + (quad.br.y - quad.center.v) * fScale,
          quad.center.u + (quad.bl.x - quad.center.u) * fScale,
          quad.center.v + (quad.bl.y - quad.center.v) * fScale,
        ];
        og.poly(fPoly).stroke({
          width: Math.max(2.5, 4 * scale),
          color: 0xfff0b3,
          alpha: Math.min(1, pose.focusOpacity),
        });
      }

      // 取对象流光边框（单批次沿四边巡航的青色高亮流光）
      if (card.targeted) {
        og.poly(poly).stroke({
          width: Math.max(2, 2.5 * scale),
          color: 0x45f3ff,
          alpha: 0.35,
        });
        const pts = [quad.tl, quad.tr, quad.br, quad.bl];
        const edgeIdx = Math.floor(streamPhase * 4) % 4;
        const frac = (streamPhase * 4) % 1;
        const pA = pts[edgeIdx];
        const pB = pts[(edgeIdx + 1) % 4];
        const pC = pts[(edgeIdx + 2) % 4];
        const sX = pA.x + (pB.x - pA.x) * frac;
        const sY = pA.y + (pB.y - pA.y) * frac;
        const eX = pB.x + (pC.x - pB.x) * frac;
        const eY = pB.y + (pC.y - pB.y) * frac;
        og.moveTo(sX, sY)
          .lineTo(pB.x, pB.y)
          .lineTo(eX, eY)
          .stroke({
            width: Math.max(2.5, 3.5 * scale),
            color: 0x45f3ff,
            alpha: 0.98,
            cap: "round",
          });
      }

      // Link 怪兽 8 方向连接箭头
      if (
        faceupField(card) &&
        zone === MZONE &&
        ((card.meta.data.type ?? 0) & TYPE_LINK) !== 0
      ) {
        const mask =
          card.meta.data.linkMarkers ??
          card.originalData?.linkMarkers ??
          card.meta.data.def ??
          0;
        const rotRad = (quad.rotationDeg * Math.PI) / 180;
        const cosR = Math.cos(rotRad);
        const sinR = Math.sin(rotRad);
        const halfW = quad.projectedWidth * 0.44;
        const halfH = quad.projectedHeight * 0.44;
        const arrowSize = Math.max(4.5, 7 * scale);

        for (const dir of linkDirections) {
          if (!(mask & dir.bit)) continue;
          const lx = dir.dx * halfW;
          const ly = dir.dy * halfH;
          const ax = quad.center.u + lx * cosR - ly * sinR;
          const ay = quad.center.v + lx * sinR + ly * cosR;
          const aRad = rotRad + (dir.angle * Math.PI) / 180;
          const ca = Math.cos(aRad);
          const sa = Math.sin(aRad);
          const toWorld = (px: number, py: number): [number, number] => [
            ax + px * ca - py * sa,
            ay + px * sa + py * ca,
          ];
          const [tx, ty] = toWorld(0, -arrowSize);
          const [rx, ry] = toWorld(arrowSize * 0.85, arrowSize * 0.65);
          const [bx, by] = toWorld(0, arrowSize * 0.2);
          const [lx2, ly2] = toWorld(-arrowSize * 0.85, arrowSize * 0.65);
          og.poly([tx, ty, rx, ry, bx, by, lx2, ly2])
            .fill({ color: 0x65deff, alpha: 0.96 })
            .stroke({ width: 1, color: 0x0d354b, alpha: 0.95 });
        }
      }

      // 场上表侧卡攻守/等级/星阶/Link/超量素材/指示物/属性/灵摆刻度 HUD 绘制
      if (!is_overlay && faceupField(card)) {
        usedTexts = this.renderFieldCardHud(
          hudG,
          card,
          quad.center.u,
          quad.center.v,
          scale,
          overlayCounts.get(`${controller}-${zone}-${sequence}`) ?? 0,
          usedTexts,
        );
      }

      // 连锁序号徽章绘制
      const badges = chainBadgesByUuid.get(card.uuid);
      if (badges && badges.length > 0) {
        const coveredOutside =
          !flags.focusing &&
          (zone === GRAVE || zone === REMOVED) &&
          sequence < (stackSizes.get(`${controller}-${zone}`) ?? 0) - 1;
        if (!coveredOutside) {
          const r = Math.max(10, 14 * scale);
          const gap = r * 2.15;
          const startX = quad.center.u - ((badges.length - 1) * gap) / 2;
          for (let b = 0; b < badges.length; b++) {
            const badge = badges[b];
            const bx = startX + b * gap;
            const by = quad.center.v;
            const ringColor = badge.negated
              ? 0xff5a67
              : badge.resolving
              ? 0xfff3a8
              : 0xf0c75e;
            hudG
              .circle(bx, by, r)
              .fill({ color: 0x101c2a, alpha: 0.88 })
              .stroke({
                width: Math.max(1.8, 2.4 * scale),
                color: ringColor,
                alpha: 0.98,
              });
            const txt = this.acquireText(
              usedTexts++,
              String(badge.index),
              Math.max(12, 16 * scale),
              ringColor,
            );
            txt.position.set(bx, by);
          }
        }
      }

      // 非表侧场上卡的连锁对象序号提示
      const targetNums = chainTargetNumsByUuid.get(card.uuid);
      if (targetNums && targetNums.length > 0 && !faceupField(card)) {
        const r = Math.max(9, 11 * scale);
        for (let t = 0; t < targetNums.length; t++) {
          const bx =
            quad.center.u + (t - (targetNums.length - 1) / 2) * r * 2.1;
          const by = quad.center.v + quad.projectedHeight * 0.25;
          hudG
            .circle(bx, by, r)
            .fill({ color: 0x101e2b, alpha: 0.9 })
            .stroke({ width: 1.5, color: 0xc6a5f5, alpha: 0.95 });
          const txt = this.acquireText(
            usedTexts++,
            `◎${targetNums[t]}`,
            Math.max(10, 11 * scale),
            0xc6a5f5,
          );
          txt.position.set(bx, by);
        }
      }
    }

    // 隐藏未用到的槽位
    for (let i = usedSlots; i < this.cardSlotPool.length; i++) {
      this.cardSlotPool[i].root.visible = false;
    }
    for (let i = usedUnderlays; i < this.overlayUnderlaySprites.length; i++) {
      this.overlayUnderlaySprites[i].visible = false;
    }

    // 绘制 8 个牌堆数量角标（与 ZoneCounts/index.module.scss 精确对齐）
    usedTexts = this.renderZoneCounts(hudG, zoneCounts, viewport, usedTexts);
    return usedTexts;
  }

  private renderFieldCardHud(
    g: Graphics,
    card: CardType,
    cx: number,
    cy: number,
    scale: number,
    overlayCount: number,
    usedTexts: number,
  ): number {
    const data = card.meta.data;
    const orig = card.originalData;
    const isOp = !isMe(card.location.controller);
    const halfH = (MAT_METRICS.BLOCK_HEIGHT_M / 2) * scale;
    const halfW = (MAT_METRICS.BLOCK_WIDTH / 2) * scale;
    const type = data.type ?? 0;
    const isMonster =
      card.location.zone === MZONE && (type & TYPE_MONSTER) !== 0;
    const isLink = (type & TYPE_LINK) !== 0;
    const isXyz = (type & TYPE_XYZ) !== 0;

    // 1. 怪兽攻守数值（底部 / 对方顶部）
    if (isMonster) {
      const statsY = isOp ? cy - halfH + 10 * scale : cy + halfH - 10 * scale;
      const atkText = formatStatValue(data.atk);
      const defText = formatStatValue(data.def);
      const atkColor = statColor(data.atk, orig?.atk);
      const defColor = statColor(data.def, orig?.def);

      const statsFontSize = Math.max(10, 15 * scale);
      const maxContentW = Math.max(40, (MAT_METRICS.BLOCK_WIDTH - 4) * scale);
      const barH = Math.max(14, 19 * scale);
      if (isLink) {
        const atkNode = this.acquireText(
          usedTexts++,
          atkText,
          statsFontSize,
          atkColor,
        );
        const fit =
          atkNode.width > maxContentW ? maxContentW / atkNode.width : 1;
        atkNode.scale.set(fit);
        const barW = Math.max(36 * scale, atkNode.width + 10 * scale);
        g.roundRect(
          cx - barW / 2,
          statsY - barH / 2,
          barW,
          barH,
          4 * scale,
        ).fill({
          color: 0x09131e,
          alpha: 0.72,
        });
        atkNode.position.set(cx, statsY);
      } else {
        const atkNode = this.acquireText(
          usedTexts++,
          atkText,
          card.location.position === FACEUP_ATTACK
            ? statsFontSize
            : statsFontSize * 0.86,
          card.location.position === FACEUP_ATTACK || atkColor !== 0xffffff
            ? atkColor
            : 0xc0c6cd,
        );
        const sepNode = this.acquireText(
          usedTexts++,
          "/",
          statsFontSize * 0.84,
          0xc0c6cd,
          false,
        );
        const defNode = this.acquireText(
          usedTexts++,
          defText,
          card.location.position === FACEUP_DEFENSE
            ? statsFontSize
            : statsFontSize * 0.86,
          card.location.position === FACEUP_DEFENSE || defColor !== 0xffffff
            ? defColor
            : 0xc0c6cd,
        );
        const gap = Math.max(1.5, 2.5 * scale);
        const rawW = atkNode.width + sepNode.width + defNode.width + gap * 2;
        const fit = rawW > maxContentW ? maxContentW / rawW : 1;
        atkNode.scale.set(fit);
        sepNode.scale.set(fit);
        defNode.scale.set(fit);
        const finalGap = gap * fit;
        const finalW =
          atkNode.width + sepNode.width + defNode.width + finalGap * 2;
        const barW = Math.min(
          MAT_METRICS.BLOCK_WIDTH * scale,
          Math.max(44 * scale, finalW + 8 * scale),
        );
        g.roundRect(
          cx - barW / 2,
          statsY - barH / 2,
          barW,
          barH,
          4 * scale,
        ).fill({
          color: 0x09131e,
          alpha: 0.72,
        });
        let cursor = cx - finalW / 2;
        atkNode.position.set(cursor + atkNode.width / 2, statsY);
        cursor += atkNode.width + finalGap;
        sepNode.position.set(cursor + sepNode.width / 2, statsY);
        cursor += sepNode.width + finalGap;
        defNode.position.set(cursor + defNode.width / 2, statsY);
      }

      // 2. 等级/阶级/Link 与超量素材徽章
      const level = isLink
        ? data.link ?? data.level
        : isXyz
        ? data.rank ?? data.level
        : data.level;
      const origLevel = isLink
        ? orig?.link ?? orig?.level
        : isXyz
        ? orig?.rank ?? orig?.level
        : orig?.level;
      const badgeY = isOp ? cy - halfH + 30 * scale : cy + halfH - 30 * scale;
      const badgeX = isOp ? cx - halfW + 20 * scale : cx + halfW - 20 * scale;
      const badgeColor = isLink ? 0x126eab : isXyz ? 0x171e2a : 0xa5462b;
      const badgeR = Math.max(7, 9 * scale);

      g.circle(badgeX, badgeY, badgeR)
        .fill({ color: badgeColor, alpha: 0.92 })
        .stroke({
          width: 1.2,
          color: isLink ? 0x69ccff : 0xefd68a,
          alpha: 0.95,
        });
      const lvlText = this.acquireText(
        usedTexts++,
        `${isLink ? "L" : ""}${formatStatValue(level)}`,
        Math.max(10, 12.5 * scale),
        statColor(level, origLevel),
      );
      lvlText.position.set(badgeX, badgeY);

      if (isXyz) {
        const matX = isOp ? badgeX + 24 * scale : badgeX - 24 * scale;
        g.circle(matX, badgeY, badgeR * 0.92)
          .fill({ color: 0x253346, alpha: 0.92 })
          .stroke({ width: 1.2, color: 0xffe393, alpha: 0.95 });
        const matTxt = this.acquireText(
          usedTexts++,
          String(overlayCount),
          Math.max(10, 12 * scale),
          0xffe393,
        );
        matTxt.position.set(matX, badgeY);
      }

      // 3. 属性圆标（左上/对方左下）
      const attrMask = data.attribute ?? 0;
      const signY = isOp ? cy + halfH - 12 * scale : cy - halfH + 12 * scale;
      let signX = cx - halfW + 12 * scale;
      for (let bit = 0; bit < ATTRIBUTE_GLYPHS.length; bit++) {
        if (!(attrMask & (1 << bit))) continue;
        const r = Math.max(7, 9 * scale);
        g.circle(signX, signY, r)
          .fill({ color: 0x202834, alpha: 0.9 })
          .stroke({ width: 1.2, color: ATTRIBUTE_COLORS[bit], alpha: 0.95 });
        const attrNode = this.acquireText(
          usedTexts++,
          ATTRIBUTE_GLYPHS[bit],
          Math.max(9, 11.5 * scale),
          ATTRIBUTE_COLORS[bit],
        );
        attrNode.position.set(signX, signY);
        signX += r * 2.1;
      }

      if ((type & TYPE_TUNER) !== 0) {
        const tNode = this.acquireText(
          usedTexts++,
          "调",
          Math.max(9, 11 * scale),
          0xeee4c0,
        );
        tNode.position.set(signX, signY);
      }
    } else if ((type & (TYPE_SPELL | TYPE_TRAP)) !== 0) {
      // 灵摆刻度徽章
      const isPendulumZone =
        (type & TYPE_PENDULUM) !== 0 &&
        !card.equipTarget &&
        [0, 4, 6, 7].includes(card.location.sequence);
      if (isPendulumZone) {
        const leftSide = [0, 6].includes(card.location.sequence);
        const pScale = leftSide ? data.lscale : data.rscale;
        const origScale = leftSide ? orig?.lscale : orig?.rscale;
        const py = isOp ? cy - halfH + 14 * scale : cy + halfH - 14 * scale;
        g.roundRect(
          cx - 18 * scale,
          py - 10 * scale,
          36 * scale,
          20 * scale,
          5 * scale,
        )
          .fill({ color: 0x102230, alpha: 0.82 })
          .stroke({ width: 1.2, color: 0xc0e9ff, alpha: 0.9 });
        const pNode = this.acquireText(
          usedTexts++,
          `◇${formatStatValue(pScale)}`,
          Math.max(11, 14 * scale),
          statColor(pScale, origScale) === 0xffffff
            ? 0xc0e9ff
            : statColor(pScale, origScale),
        );
        pNode.position.set(cx, py);
      }
    }

    // 4. 回合计数与各类指示物徽章
    const counterItems: Array<{ label: string; color: number }> = [];
    if (card.hint?.type === 1) {
      counterItems.push({ label: `⏱${card.hint.value}`, color: 0xefd987 });
    }
    for (const [, count] of Object.entries(card.counters)) {
      if (count > 0) {
        counterItems.push({ label: `◆${count}`, color: 0xefd987 });
      }
    }
    if (counterItems.length > 0) {
      const cyBadge = isOp ? cy + 16 * scale : cy - 16 * scale;
      let cxBadge = cx - ((counterItems.length - 1) * 28 * scale) / 2;
      for (const item of counterItems) {
        g.roundRect(
          cxBadge - 14 * scale,
          cyBadge - 9 * scale,
          28 * scale,
          18 * scale,
          9 * scale,
        )
          .fill({ color: 0x192535, alpha: 0.9 })
          .stroke({ width: 1.2, color: 0xe5c76a, alpha: 0.95 });
        const cTxt = this.acquireText(
          usedTexts++,
          item.label,
          Math.max(10, 12 * scale),
          item.color,
        );
        cTxt.position.set(cxBadge, cyBadge);
        cxBadge += 30 * scale;
      }
    }

    return usedTexts;
  }

  private renderZoneCounts(
    g: Graphics,
    zoneCounts: readonly [PlayerZoneCounts, PlayerZoneCounts],
    viewport: ViewportProjectionParams,
    usedTexts: number,
  ): number {
    const isPortrait =
      typeof document !== "undefined" &&
      document.documentElement.hasAttribute("data-duel-portrait");
    const scale = Math.max(0.01, viewport.scale);
    const fontSize = isPortrait
      ? Math.max(11, 18 * scale)
      : Math.max(13, 20 * scale);
    const zones: readonly [number, keyof PlayerZoneCounts][] = [
      [DUEL_CARD_ZONE.DECK, "deck"],
      [DUEL_CARD_ZONE.EXTRA, "extra"],
      [DUEL_CARD_ZONE.GRAVE, "grave"],
      [DUEL_CARD_ZONE.REMOVED, "removed"],
    ];

    for (const controller of [0, 1] as const) {
      const own = isMe(controller);
      const counts = zoneCounts[controller];
      for (const [zone, key] of zones) {
        const count = counts[key];
        const pt = computeZoneCountPlanePoint(zone, own, isPortrait);
        const proj = projectPlanePoint(pt.x, pt.y, 1, viewport);
        const text = String(count);
        const padX = Math.max(6, fontSize * 0.42);
        const boxW = Math.max(
          fontSize * 1.6,
          text.length * fontSize * 0.65 + padX * 2,
        );
        const boxH = fontSize * 1.38;

        g.roundRect(
          proj.u - boxW / 2,
          proj.v - boxH / 2,
          boxW,
          boxH,
          Math.max(4, 5 * scale),
        )
          .fill({ color: 0x07101c, alpha: 0.56 })
          .stroke({ width: 1, color: 0xadc9de, alpha: 0.45 });

        const node = this.acquireText(
          usedTexts++,
          text,
          fontSize,
          count === 0 ? 0xd5e1ed : 0xe7eef6,
          false,
        );
        node.position.set(proj.u, proj.v);
        node.alpha = count === 0 ? 0.75 : 0.94;
      }
    }
    return usedTexts;
  }

  private renderRelationsAndAttack(
    cards: readonly CardType[],
    viewport: ViewportProjectionParams,
    nowMs: number,
    usedTexts: number,
  ): number {
    const g = this.relationGraphics;
    g.clear();
    const scale = Math.max(0.01, viewport.scale);

    // 1. 活跃关联贝塞尔虚线（与 FieldConnections/index.tsx 数学曲线严格同源）
    const inspected = fieldInspection.hovered ?? fieldInspection.pinned;
    if (inspected) {
      const relations = fieldRelations(cards, matStore.chainCards);
      for (const rel of relations) {
        if (
          !faceupField(rel.source) ||
          !faceupField(rel.target) ||
          (rel.source.uuid !== inspected && rel.target.uuid !== inspected)
        ) {
          continue;
        }
        const origin = fieldPoint(rel.source.location);
        const dest = fieldPoint(rel.target.location);
        const dist = Math.hypot(dest.x - origin.x, dest.y - origin.y);
        if (!dist) continue;
        const dx = (dest.x - origin.x) / dist;
        const dy = (dest.y - origin.y) / dist;
        const from = this.cardEdge(rel.source, dx, dy);
        const to = this.cardEdge(rel.target, -dx, -dy);
        const color =
          rel.kind === "equip"
            ? 0xf4d77c
            : rel.kind === "chain"
            ? 0xc6a5f5
            : 0x6bdfff;

        const close =
          Math.abs(dy) > Math.abs(dx) &&
          Math.hypot(to.x - from.x, to.y - from.y) < 36;
        const samples: { x: number; y: number }[] = [];
        const steps = 18;
        if (close) {
          const side = rel.kind === "equip" ? 1 : -1;
          const sf = this.cardEdge(rel.source, side, 0);
          const st = this.cardEdge(rel.target, side, 0);
          const rail =
            side > 0 ? Math.max(sf.x, st.x) + 22 : Math.min(sf.x, st.x) - 22;
          for (let s = 0; s <= steps; s++) {
            const t = s / steps;
            const mt = 1 - t;
            const px =
              mt ** 3 * sf.x +
              3 * mt ** 2 * t * rail +
              3 * mt * t ** 2 * rail +
              t ** 3 * st.x;
            const py =
              mt ** 3 * sf.y +
              3 * mt ** 2 * t * sf.y +
              3 * mt * t ** 2 * st.y +
              t ** 3 * st.y;
            const proj = projectPlanePoint(px, py, 8, viewport);
            samples.push({ x: proj.u, y: proj.v });
          }
        } else {
          const bend = rel.kind === "equip" ? 14 : -14;
          const midX = (from.x + to.x) / 2 - dy * bend;
          const midY = (from.y + to.y) / 2 + dx * bend;
          for (let s = 0; s <= steps; s++) {
            const t = s / steps;
            const mt = 1 - t;
            const px = mt * mt * from.x + 2 * mt * t * midX + t * t * to.x;
            const py = mt * mt * from.y + 2 * mt * t * midY + t * t * to.y;
            const proj = projectPlanePoint(px, py, 8, viewport);
            samples.push({ x: proj.u, y: proj.v });
          }
        }

        strokeDashedPolyline(
          g,
          samples,
          Math.max(4, 5 * scale),
          Math.max(4, 5 * scale),
          color,
          Math.max(1.6, 2 * scale),
          0.95,
        );

        // 起点圆点
        const first = samples[0];
        const last = samples[samples.length - 1];
        const prev = samples[samples.length - 2];
        g.circle(first.x, first.y, Math.max(2.5, 3 * scale))
          .fill({ color: 0x142130, alpha: 1 })
          .stroke({ width: Math.max(1.4, 1.6 * scale), color });

        // 终点方向箭头
        const angle = Math.atan2(last.y - prev.y, last.x - prev.x);
        const head = Math.max(6, 8 * scale);
        g.moveTo(
          last.x - head * Math.cos(angle - 0.55),
          last.y - head * Math.sin(angle - 0.55),
        )
          .lineTo(last.x, last.y)
          .lineTo(
            last.x - head * Math.cos(angle + 0.55),
            last.y - head * Math.sin(angle + 0.55),
          )
          .stroke({
            width: Math.max(1.8, 2 * scale),
            color,
            cap: "round",
            join: "round",
          });
      }
    }

    // 2. 攻击宣言光箭（与 AttackDeclaration/index.tsx 严格同源）
    const decl = matStore.attackDeclaration;
    if (decl) {
      const attacker = cardStore.byUuid(decl.attackerUuid);
      const target = decl.targetUuid
        ? cardStore.byUuid(decl.targetUuid)
        : undefined;
      if (
        attacker &&
        attacker.location.zone === MZONE &&
        (decl.directAttack || (target && target.location.zone === MZONE))
      ) {
        const fromPt = fieldPoint(attacker.location);
        const toPt = target
          ? fieldPoint(target.location)
          : directAttackPoint(attacker.location.controller);
        const dx = toPt.x - fromPt.x;
        const dy = toPt.y - fromPt.y;
        const dist = Math.hypot(dx, dy);
        if (dist > 0) {
          const offset = Math.min(48, dist / 4);
          const p0 = projectPlanePoint(
            fromPt.x + (dx / dist) * offset,
            fromPt.y + (dy / dist) * offset,
            14,
            viewport,
          );
          const p1 = projectPlanePoint(
            toPt.x - (dx / dist) * offset,
            toPt.y - (dy / dist) * offset,
            14,
            viewport,
          );
          const pulse = 0.78 + 0.22 * Math.sin(nowMs * 0.008);
          // 暗色外描边 + 灼红亮橙核心光箭
          g.moveTo(p0.u, p0.v)
            .lineTo(p1.u, p1.v)
            .stroke({
              width: Math.max(6, 9 * scale),
              color: 0x24090c,
              alpha: 0.78,
              cap: "round",
            });
          g.moveTo(p0.u, p0.v)
            .lineTo(p1.u, p1.v)
            .stroke({
              width: Math.max(3.5, 5 * scale),
              color: 0xff5a47,
              alpha: pulse,
              cap: "round",
            });

          const ang = Math.atan2(p1.v - p0.v, p1.u - p0.u);
          const headLen = Math.max(14, 22 * scale);
          const wing = headLen * 0.65;
          const tail = headLen * 0.35;
          const ca = Math.cos(ang);
          const sa = Math.sin(ang);
          const tipX = p1.u + ca * (headLen * 0.25);
          const tipY = p1.v + sa * (headLen * 0.25);
          const lx = tipX - ca * headLen - sa * wing;
          const ly = tipY - sa * headLen + ca * wing;
          const rx = tipX - ca * headLen + sa * wing;
          const ry = tipY - sa * headLen - ca * wing;
          const midX = tipX - ca * (headLen - tail);
          const midY = tipY - sa * (headLen - tail);
          g.poly([tipX, tipY, lx, ly, midX, midY, rx, ry])
            .fill({ color: 0xff785a, alpha: 0.98 })
            .stroke({ width: 1.5, color: 0xffe4b3, alpha: 0.9 });

          if (!target) {
            const labelProj = projectPlanePoint(
              toPt.x,
              toPt.y + (toPt.y < 0 ? -14 : 24),
              14,
              viewport,
            );
            const labelTxt = this.acquireText(
              usedTexts++,
              "直接攻击",
              Math.max(13, 18 * scale),
              0xffe0a8,
            );
            labelTxt.position.set(labelProj.u, labelProj.v);
          }
        }
      }
    }

    return usedTexts;
  }

  private renderDestructions(
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
    pinnedFrontUrls: ReadonlySet<string>,
  ): void {
    const g = this.vfxGraphics;
    g.clear();
    const list = this.animator.getDestructions();
    let usedShardMeshes = 0;

    for (let i = 0; i < list.length; i++) {
      const item: DestructionVisualState = list[i];
      const p = Math.max(0, Math.min(1, item.progress));
      const color = item.banished ? 0xd9a0ff : 0xa9e7ff;
      const scale = Math.max(0.01, viewport.scale);

      if (item.stage === "break") {
        // 单批次 6 块多边形破碎卡面 Mesh
        const quad = projectCardPose(item.source, viewport, 0, 1);
        const slot = this.acquireShardMesh(usedShardMeshes++);
        const tex =
          pool.getFrontTexture(item.imageUrl, pinnedFrontUrls) ??
          pool.getSleeveTexture(item.imageUrl);
        slot.mesh.texture = tex;
        slot.mesh.alpha = p < 0.35 ? 1 : Math.max(0, 1 - (p - 0.35) / 0.65);

        const spread = 1 - (1 - p) ** 3;
        const shrink = 1 - p * 0.25;
        const verts = slot.vertices;
        let cursor = 0;
        const w = quad.projectedWidth;
        const h = quad.projectedHeight;
        const baseRot = (quad.rotationDeg * Math.PI) / 180;
        const cosB = Math.cos(baseRot);
        const sinB = Math.sin(baseRot);

        for (const poly of SHARD_POLYGONS) {
          const cxNorm =
            poly.vertices.reduce((s, [vx]) => s + vx, 0) / poly.vertices.length;
          const cyNorm =
            poly.vertices.reduce((s, [, vy]) => s + vy, 0) /
            poly.vertices.length;
          const shardRot = (poly.dir * spread * 24 * Math.PI) / 180;
          const cosS = Math.cos(shardRot);
          const sinS = Math.sin(shardRot);
          const shiftX = poly.dx * spread * scale;
          const shiftY = poly.dy * spread * scale;

          for (const [ux, uy] of poly.vertices) {
            const dxLocal = (ux - cxNorm) * w * shrink;
            const dyLocal = (uy - cyNorm) * h * shrink;
            const rx = dxLocal * cosS - dyLocal * sinS + (cxNorm - 0.5) * w;
            const ry = dxLocal * sinS + dyLocal * cosS + (cyNorm - 0.5) * h;
            const wx = quad.center.u + (rx * cosB - ry * sinB) + shiftX;
            const wy = quad.center.v + (rx * sinB + ry * cosB) + shiftY;
            verts[cursor++] = wx;
            verts[cursor++] = wy;
          }
        }
        slot.mesh.geometry.getBuffer("aPosition").update();

        // 中心闪光与冲击波环
        const flashAlpha =
          p < 0.12
            ? 0.3 + (p / 0.12) * 0.7
            : p < 0.65
            ? 1 - (p - 0.12) / 0.53
            : 0;
        if (flashAlpha > 0.01) {
          g.circle(quad.center.u, quad.center.v, (18 + p * 68) * scale).fill({
            color: 0xffffff,
            alpha: flashAlpha * 0.7,
          });
        }
        g.circle(quad.center.u, quad.center.v, (22 + p * 95) * scale).stroke({
          width: Math.max(2, 3.5 * scale),
          color,
          alpha: (1 - p) * 0.95,
        });
      } else if (item.stage === "travel" && item.target) {
        for (let k = 0; k < 9; k++) {
          const sp = Math.max(0, Math.min(1, p - k * 0.025));
          const px = item.source.x + (item.target.x - item.source.x) * sp;
          const py =
            item.source.y +
            (item.target.y - item.source.y) * sp -
            Math.sin(sp * Math.PI) * 65;
          const proj = projectPlanePoint(px, py, 20, viewport);
          const radius = Math.max(2, (10 - k * 0.8) * scale);
          const alpha =
            (1 - k / 10) * Math.min(1, sp * 12) * Math.min(1, (1 - sp) * 12);
          if (alpha > 0.01) {
            g.circle(proj.u, proj.v, radius).fill({ color, alpha });
          }
        }
      } else if (item.stage === "land" && item.target) {
        const proj = projectPlanePoint(
          item.target.x,
          item.target.y,
          6,
          viewport,
        );
        g.circle(proj.u, proj.v, (16 + p * 54) * scale).stroke({
          width: Math.max(2, 3 * scale),
          color,
          alpha: (1 - p) * 0.95,
        });
      }
    }

    for (let i = usedShardMeshes; i < this.shardMeshPool.length; i++) {
      this.shardMeshPool[i].mesh.visible = false;
    }
  }

  private cardEdge(card: CardType, dx: number, dy: number) {
    const { BLOCK_HEIGHT_M, BLOCK_HEIGHT_S, CARD_HEIGHT_O, CARD_RATIO } =
      MAT_METRICS;
    let height: number =
      card.location.zone === MZONE
        ? BLOCK_HEIGHT_M
        : card.location.sequence === 5
        ? CARD_HEIGHT_O
        : BLOCK_HEIGHT_S;
    let width = height * CARD_RATIO;
    if (card.location.position === FACEUP_DEFENSE) {
      [width, height] = [height, width];
    }
    const offset = Math.min(
      (width / 2 + 5) / Math.max(1e-4, Math.abs(dx)),
      (height / 2 + 5) / Math.max(1e-4, Math.abs(dy)),
    );
    const center = fieldPoint(card.location);
    return { x: center.x + dx * offset, y: center.y + dy * offset };
  }
}
