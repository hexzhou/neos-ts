import {
  Application,
  Container,
  Graphics,
  MeshSimple,
  PerspectiveMesh,
  Sprite,
  Text,
  Texture,
  Ticker,
} from "pixi.js";
import { subscribe } from "valtio";

import { getCardImgUrl, ygopro } from "@/api";
import { isExtraDeckCard, TYPE_LINK } from "@/common";
import { useConfig } from "@/config";
import { cardImageRegistry } from "@/infra/cardImageRegistry";
import { registerPresentationSettlement } from "@/infra/presentationSettlement";
import { isSettlingReplayPresentation } from "@/infra/replayPresentation";
import {
  cardStore,
  type CardType,
  isCardDisabled,
  isMe,
  matStore,
  placeStore,
  replayStore,
} from "@/stores";
import { appearanceStore, sleeveUrl } from "@/stores/appearanceStore";
import { fieldInspection } from "@/stores/fieldInspection";
import { settingStore } from "@/stores/settingStore";

import {
  fieldArtworkCode,
  fieldArtworkSources,
} from "../Bg/fieldArtworkSources";
import { changesChainTopology } from "../chainTopology";
import {
  directAttackPoint,
  faceupField,
  fieldPoint,
  linkedZoneKeys,
  zoneKey,
} from "../fieldGeometry";
import { fieldRelations } from "../fieldRelations";
import { PLAYABLE_COLOR } from "../palette";
import {
  computeExtraDeckStackIndices,
  isDefensePosition,
} from "../ZoneCounts/perfHelpers";
import {
  type CardAnimationFlags,
  type DestructionVisualState,
  type PixiDuelAnimator,
} from "./animator";
import {
  CARD_RIM_HEIGHT_SCALE,
  CARD_RIM_WIDTH_SCALE,
  DISABLED_FALLBACK_OVERSCAN,
  PixiCardTexturePool,
} from "./atlasPool";
import {
  type BoardZoneGeometry,
  cardDrawOrder,
  type CardPose3D,
  computeBoardZoneGeometries,
  computeStaticCardPose,
  createCardPose3D,
  createProjectedCardQuad,
  createProjectedPoint,
  MAT_BOARD_BASE_HEIGHT,
  MAT_BOARD_BASE_WIDTH,
  MAT_METRICS,
  type Point2D,
  projectCardPoseInto,
  type ProjectedCardQuad,
  projectPlanePoint,
  projectPlanePointInto,
  type ViewportProjectionParams,
} from "./projection";
import { StaticLayerCache } from "./staticLayerCache";

const { DECK, EXTRA, GRAVE, HAND, MZONE, REMOVED, SZONE, TZONE } =
  ygopro.CardZone;
const { FACEDOWN, FACEDOWN_ATTACK, FACEDOWN_DEFENSE } = ygopro.CardPosition;

const BOARD_ZONES = [
  computeBoardZoneGeometries(0),
  computeBoardZoneGeometries(1),
];
const PILE_ZONES = [DECK, EXTRA, GRAVE, REMOVED];
function pileKey(controller: number, zone: number): number {
  return controller * 256 + zone;
}
function materialKey(
  controller: number,
  zone: number,
  sequence: number,
): number {
  return pileKey(controller, zone) * 256 + sequence;
}
const PILE_KEYS = [0, 1].flatMap((controller) =>
  PILE_ZONES.map((zone) => pileKey(controller, zone)),
);
const HIGHLIGHT = 1;
const DISABLED = 2;
const LINKED = 4;
const HINTED = 8;
const GLOWING = 16;
const CARD_SELECTED = 1;
const CARD_SELECTABLE = 2;
const CARD_HAND_HOVER = 4;
const CARD_RELATED = 8;
const CARD_FOCUS_FLASH = 16;
const CARD_FOCUS_OUTLINE = 32;
const CARD_TARGETED = 64;
const CARD_BREATHING = CARD_SELECTED | CARD_SELECTABLE;
const CARD_FACE_INSET = 0.96;
const RELATION_STEPS = 18;
const ATTACK_HEAD = [
  [2, 2],
  [17, 10],
  [2, 18],
  [7, 10],
] as const;

function makeHintZoneKey(
  zone: number,
  controller: number,
  sequence: number,
): string {
  return zone === MZONE
    ? `monster:${zoneKey(controller, sequence)}`
    : `${zone}:${controller}:${sequence}`;
}

/** 破坏特效与原版共用的十一块卡面区域，坐标归一化到卡图范围。 */
const RAW_SHARD_VERTICES: readonly (readonly (readonly [number, number])[])[] =
  [
    [
      [0, 0],
      [0.38, 0],
      [0.43, 0.32],
      [0, 0.23],
    ],
    [
      [0.38, 0],
      [1, 0],
      [0.71, 0.28],
      [0.43, 0.32],
    ],
    [
      [1, 0],
      [1, 0.4],
      [0.71, 0.28],
    ],
    [
      [0, 0.23],
      [0.43, 0.32],
      [0.31, 0.58],
      [0, 0.65],
    ],
    [
      [0.43, 0.32],
      [0.71, 0.28],
      [0.66, 0.53],
      [0.31, 0.58],
    ],
    [
      [0.71, 0.28],
      [1, 0.4],
      [1, 0.69],
      [0.66, 0.53],
    ],
    [
      [0, 0.65],
      [0.31, 0.58],
      [0.46, 0.78],
      [0, 1],
    ],
    [
      [0.31, 0.58],
      [0.66, 0.53],
      [0.72, 0.82],
      [0.46, 0.78],
    ],
    [
      [0.66, 0.53],
      [1, 0.69],
      [1, 1],
      [0.72, 0.82],
    ],
    [
      [0, 1],
      [0.46, 0.78],
      [0.72, 0.82],
      [0.62, 1],
    ],
    [
      [0.62, 1],
      [0.72, 0.82],
      [1, 1],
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

interface PileVisual {
  cards: CardType[];
  top?: CardType;
  topIndex: number;
  restingCount: number;
  shuffling: boolean;
}

interface CardVisualSlot {
  root: Container;
  sprite: Sprite;
  mesh: PerspectiveMesh;
  previewSprite: Sprite;
  previewMesh?: PerspectiveMesh;
  activePreview?: Sprite | PerspectiveMesh;
  previewStart: number;
  disabledSprite: Sprite;
  rims: Sprite[];
  quad?: ProjectedCardQuad;
  effects: number;
  graphicEffects: number;
  rimPadding: number;
  focusScale: number;
  focusOpacity: number;
  focusFlash: number;
  backTexture?: Texture;
  frontTexture?: Texture | null;
  disabledTexture?: Texture | null;
  knownFront: boolean;
  underlayCount: number;
  motionPose: CardPose3D;
  drawnBounds: ProjectedCardQuad["bounds"];
  motionEffects: number;
  breathingRim?: Sprite;
}

interface CardOverlayBatch {
  root: Container;
  graphics: Graphics;
  breath: Graphics;
  stream: Graphics;
  streamSlots: CardVisualSlot[];
  cache: StaticLayerCache;
}

function createCardOverlayBatch(): CardOverlayBatch {
  const root = new Container();
  const graphics = new Graphics();
  const breath = new Graphics();
  const stream = new Graphics();
  root.addChild(breath, graphics, stream);
  return {
    root,
    graphics,
    breath,
    stream,
    streamSlots: [],
    cache: new StaticLayerCache(),
  };
}

interface ShardMeshSlot {
  mesh: MeshSimple;
  vertices: Float32Array;
  uvs: Float32Array;
  indices: Uint32Array;
  outlines: number[][];
}

interface FieldArtVisualSet {
  me: Sprite;
  op: Sprite;
}

function setMeshCorners(
  mesh: PerspectiveMesh,
  quad: ProjectedCardQuad,
  invert = false,
): void {
  const { tl, tr, br, bl } = quad;
  if (invert) {
    mesh.setCorners(br.x, br.y, bl.x, bl.y, tl.x, tl.y, tr.x, tr.y);
  } else {
    mesh.setCorners(tl.x, tl.y, tr.x, tr.y, br.x, br.y, bl.x, bl.y);
  }
}

function previewBrightness(elapsed: number): number {
  const phase = (elapsed % 3140) / 1570;
  const x = phase <= 1 ? phase : 2 - phase;
  // 反解 CSS ease-in-out 的横坐标，再求贝塞尔曲线的纵坐标。
  let t = x;
  for (let i = 0; i < 4; i++) {
    const error = t * (1.26 + t * (-0.78 + 0.52 * t)) - x;
    t -= error / (1.26 + 1.56 * t * (t - 1));
  }
  return 0.5 + 0.4 * t * t * (3 - 2 * t);
}

function isFacedownPosition(position: ygopro.CardPosition): boolean {
  return (
    position === FACEDOWN ||
    position === FACEDOWN_ATTACK ||
    position === FACEDOWN_DEFENSE
  );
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

function drawQuad(
  graphics: Graphics,
  quad: ProjectedCardQuad,
  factor = 1,
): Graphics {
  const { tl, tr, br, bl, center } = quad;
  const { u, v } = center;
  return graphics
    .moveTo(u + (tl.x - u) * factor, v + (tl.y - v) * factor)
    .lineTo(u + (tr.x - u) * factor, v + (tr.y - v) * factor)
    .lineTo(u + (br.x - u) * factor, v + (br.y - v) * factor)
    .lineTo(u + (bl.x - u) * factor, v + (bl.y - v) * factor)
    .closePath();
}

function cardVisualsOverlap(a: CardVisualSlot, b: CardVisualSlot): boolean {
  return boundsOverlap(
    a.quad!.bounds,
    b.quad!.bounds,
    a.rimPadding + b.rimPadding,
  );
}

function cardRimPadding(
  quad: ProjectedCardQuad,
  effects: number,
  focusScale: number,
  viewportScale: number,
): number {
  if (!effects) return 1;
  const expand = effects & CARD_FOCUS_OUTLINE ? focusScale + 0.045 : 1.055;
  return (
    Math.max(quad.bounds.width, quad.bounds.height) * Math.max(0, expand - 1) +
    Math.max(5, viewportScale * quad.center.k * 8)
  );
}

function boundsOverlap(
  ab: ProjectedCardQuad["bounds"],
  bb: ProjectedCardQuad["bounds"],
  padding: number,
): boolean {
  return (
    ab.left < bb.left + bb.width + padding &&
    bb.left < ab.left + ab.width + padding &&
    ab.top < bb.top + bb.height + padding &&
    bb.top < ab.top + ab.height + padding
  );
}

function appendLocationSignature(signature: number[], card: CardType): void {
  const { zone, controller, sequence, position, is_overlay } = card.location;
  signature.push(zone, controller, sequence, position, is_overlay ? 1 : 0);
}

/**
 * 沿任意透视四边形周长区间 [startFrac, startFrac + spanFrac] 绘制一段闭合连续折线，
 * 用于 1:1 还原原版 `.streamer` 360° 中心对称双段旋转青色追逐流光。
 */
function strokePerimeterSegment(
  g: Graphics,
  corners: readonly [Point2D, Point2D, Point2D, Point2D],
  edgeLengths: readonly [number, number, number, number],
  perimeter: number,
  startFrac: number,
  spanFrac: number,
  style: { width: number; color: number; alpha: number },
): void {
  if (perimeter <= 1e-3 || spanFrac <= 0) return;
  let remain = spanFrac * perimeter;
  let cursor = (((startFrac % 1) + 1) % 1) * perimeter;

  // 找到起始边与边内偏移
  let edgeIdx = 0;
  while (edgeIdx < 3 && cursor >= edgeLengths[edgeIdx]) {
    cursor -= edgeLengths[edgeIdx];
    edgeIdx += 1;
  }

  let started = false;
  let guard = 0;
  while (remain > 1e-3 && guard < 6) {
    guard += 1;
    const edgeLen = edgeLengths[edgeIdx];
    const p0 = corners[edgeIdx];
    const p1 = corners[(edgeIdx + 1) & 3];
    if (edgeLen > 1e-3) {
      const t0 = Math.min(1, cursor / edgeLen);
      const stepDist = Math.min(remain, edgeLen - cursor);
      const t1 = Math.min(1, (cursor + stepDist) / edgeLen);
      const sx = p0.x + (p1.x - p0.x) * t0;
      const sy = p0.y + (p1.y - p0.y) * t0;
      const ex = p0.x + (p1.x - p0.x) * t1;
      const ey = p0.y + (p1.y - p0.y) * t1;
      if (!started) {
        g.moveTo(sx, sy);
        started = true;
      }
      g.lineTo(ex, ey);
      remain -= stepDist;
    }
    cursor = 0;
    edgeIdx = (edgeIdx + 1) & 3;
  }

  if (started) {
    g.stroke({
      width: style.width,
      color: style.color,
      alpha: style.alpha,
      cap: "round",
      join: "round",
    });
  }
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
 * - 单 `<canvas>` 绘制决斗盘底层视觉（柔和遮罩场地图、棋盘格、牌堆立体厚度与逐张洗切、
 *   可见卡片正反 3D 翻转/盖卡呼吸/发光流光/超量素材错位堆叠/无效图标/手牌悬停反馈、
 *   贝塞尔关系虚线、攻击宣言光箭、破坏多边形破碎粒子）；
 * - 场上信息 HUD、连接箭头、连锁金属徽章与 8 个牌堆计数复用原版精致 SVG/DOM 组件，零视觉重影；
 * - 单一 ticker 统一驱动动画步进，并在静止无连续特效时精准休眠 0 重绘。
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
  private boardGlowFill = new Graphics();
  private boardGlowStroke = new Graphics();
  private stackThicknessGraphics = new Graphics();
  private stackShuffleLayer = new Container();
  private overlayUnderlayLayer = new Container();
  private cardLayer = new Container();
  private readonly cardOverlayBatch = createCardOverlayBatch();
  private relationGraphics = new Graphics();
  private combatTextLayer = new Container();
  private vfxShardLayer = new Container();
  private vfxGraphics = new Graphics();

  private readonly boardGridCache = new StaticLayerCache();
  private readonly stackThicknessCache = new StaticLayerCache();
  private readonly relationCache = new StaticLayerCache();
  private readonly zoneSignature = new Uint8Array(BOARD_ZONES[0].length);
  private readonly pileSignature = new Uint16Array(PILE_KEYS.length);
  private readonly relationSignature: number[] = [];
  private readonly relationSamples = Array.from(
    { length: RELATION_STEPS + 1 },
    () => ({ x: 0, y: 0 }),
  );
  private readonly pileTops: (string | undefined)[] = [];
  private hasBoardGlow = false;
  private hasPlacementChoice = false;
  private hasContinuousVisuals = false;
  private readonly breathingRims = new Set<Sprite | Graphics>();
  private readonly breathingPreviews = new Set<CardVisualSlot>();
  private readonly breathingGridGlows: Graphics[] = [];
  private readonly streamingBatches: CardOverlayBatch[] = [];
  private readonly cardByUuid = new Map<string, CardType>();
  private readonly relationshipCards: CardType[] = [];
  private readonly fieldCodes = [0, 0];
  private glowingPiles = 0;
  private setShuffleBase = 50;
  private readonly piles = new Map<number, PileVisual>();
  private readonly pilePool = new Map<number, PileVisual>(
    PILE_KEYS.map((key) => [
      key,
      { cards: [], topIndex: -1, restingCount: 0, shuffling: false },
    ]),
  );
  private extraStackIndices?: ReadonlyMap<string, number>;
  private relations?: ReturnType<typeof fieldRelations>;
  private activeRelationSource?: ReturnType<typeof fieldRelations>;
  private activeInspected?: string | null;
  private readonly activeRelations: ReturnType<typeof fieldRelations> = [];
  private readonly activeRelationUuids = new Set<string>();
  private readonly overlayCounts = new Map<number, number>();
  private readonly animatingOverlayHosts = new Set<number>();

  private fieldSprites: FieldArtVisualSet | null = null;
  private readonly cardSlotPool: CardVisualSlot[] = [];
  private readonly cardSlotByRoot = new Map<Container, CardVisualSlot>();
  private readonly cardSlotByUuid = new Map<string, CardVisualSlot>();
  private readonly graphicSlots: CardVisualSlot[] = [];
  private animatePhase = false;
  private lastInspectedUuid: string | null = null;
  private readonly sleeves = ["", "", "", ""];
  private sleeveIds?: string[];
  private sleeveSelfType?: number;
  private sleeveObserverSide?: number;
  private readonly ownSleeveSeats: boolean[] = [];
  private readonly extraSleeveTypes = new Map<number, boolean>();
  private readonly disabledIconUrl = useConfig().assetsPath + "/disabled.png";
  private settledReplayFrame?: ReturnType<typeof setTimeout>;
  private readonly depthOverlayBatches: CardOverlayBatch[] = [];
  private readonly overlaySignature: number[] = [];
  private readonly sortedCardSlots: CardVisualSlot[] = [];
  private readonly pendingGraphicSlots: CardVisualSlot[] = [];
  private readonly overlayCorners: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0, y: 0 },
    { x: 0, y: 0 },
    { x: 0, y: 0 },
    { x: 0, y: 0 },
  ];
  private readonly overlayEdgeLengths: [number, number, number, number] = [
    0, 0, 0, 0,
  ];
  private readonly stackShuffleSprites: Sprite[] = [];
  private readonly overlayUnderlaySprites: Sprite[] = [];
  private readonly shardMeshPool: ShardMeshSlot[] = [];
  private readonly destructionStates: DestructionVisualState[] = [];
  private readonly visualPose = createCardPose3D();
  private readonly auxPose = createCardPose3D();
  private readonly auxQuad = createProjectedCardQuad();
  private readonly stackBottomQuad = createProjectedCardQuad();
  private readonly planePoint = createProjectedPoint();
  private readonly secondPlanePoint = createProjectedPoint();
  private attackLabel?: Text;
  private readonly storeUnsubscribers: Array<() => void> = [];

  private readonly currentPinnedFrontUrls = new Set<string>();
  private pinnedFrontUrlsDirty = true;
  private unregisterRegistryPinned?: () => void;
  private readonly getPinnedFrontUrlsBound = (): ReadonlySet<string> =>
    this.getLatestPinnedFrontUrls();

  private width = 1280;
  private height = 720;
  private contextLost = false;
  private destroyed = false;
  private sceneDirty = true;
  private motionInProgress = false;
  private hintExpiresAt = 0;
  private hintTimestamp?: number;
  private hintView = 0;
  private hintZones?: typeof matStore.hint.zones;
  private readonly hintedZones = new Set<string>();
  private hintTimer?: ReturnType<typeof setTimeout>;
  private previewStartedAt = new Map<string, number>();
  private nextPreviewStartedAt = new Map<string, number>();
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

    // 关闭 PixiJS 全局 system / shared ticker 的后台默认 60Hz 空转 rAF（Scheduler 定时任务合并至活跃帧单循环按需推进）
    Ticker.system.autoStart = false;
    Ticker.system.stop();
    Ticker.shared.autoStart = false;
    Ticker.shared.stop();

    const app = new Application();
    await app.init({
      canvas: this.canvas,
      width: this.width,
      height: this.height,
      resolution,
      autoDensity: true,
      autoStart: false,
      backgroundAlpha: 0,
      antialias: true,
      powerPreference: "high-performance",
      preference: "webgl",
    });

    // SchedulerSystem.init() 在 app.init 期间会向 Ticker.system 注册监听，再次确保全局空转 ticker 彻底停表
    Ticker.system.autoStart = false;
    Ticker.system.stop();
    Ticker.shared.autoStart = false;
    Ticker.shared.stop();

    if (this.destroyed) {
      app.destroy(false, { children: true });
      Ticker.system.stop();
      return;
    }

    this.app = app;
    // 若在异步 app.init 窗口期内外部容器尺寸已发生变更，立即补齐物理画布尺寸，防止 resize 短路自锁。
    if (app.screen.width !== this.width || app.screen.height !== this.height) {
      app.renderer.resize(this.width, this.height);
    }
    // 摘除 PixiJS TickerPlugin 默认每帧无条件执行的 app.render，由 renderFrame 独占提交并在静止态彻底停表休眠。
    app.ticker.stop();
    app.ticker.remove(app.render, app);
    app.ticker.maxFPS = 0;
    app.ticker.minFPS = 20;

    this.pool = new PixiCardTexturePool(() => {
      this.wake();
    });
    this.unregisterRegistryPinned =
      cardImageRegistry.registerPinnedUrlsProvider(
        this.getPinnedFrontUrlsBound,
      );

    // 预加载默认卡背与无效卡图标，确保首帧资源最快就绪
    this.pool.getSleeveTexture(getCardImgUrl(0, true));

    // 按视觉层级依次挂载到舞台
    this.cardLayer.sortableChildren = true;
    app.stage.addChild(
      this.fieldArtLayer,
      this.boardGridGraphics,
      this.boardGlowFill,
      this.boardGlowStroke,
      this.stackThicknessGraphics,
      this.stackShuffleLayer,
      this.overlayUnderlayLayer,
      this.cardLayer,
      this.cardOverlayBatch.root,
      this.relationGraphics,
      this.combatTextLayer,
      this.vfxShardLayer,
      this.vfxGraphics,
    );

    this.setupFieldArtSprites();
    this.bindStoreSubscriptions();
    this.bindContextEvents();

    // 合并帧循环：单一 Pixi ticker 统一驱动 animator.step，盘面静止且无连续相位动画时调用 stop() 真正零 rAF / 零 WebGL 空转休眠
    app.ticker.add(() => {
      if (this.destroyed || this.contextLost || this.isRestoringReplay()) {
        app.ticker.stop();
        Ticker.system.stop();
        return;
      }
      this.renderFrame(performance.now());
      if (
        !this.sceneDirty &&
        !this.motionInProgress &&
        !this.animator.isVisualDirty() &&
        !this.hasContinuousVisuals
      ) {
        app.ticker.stop();
        Ticker.system.stop();
      }
    });

    // 立即绘制首帧，仅在存在在途运动或连续相位特效时按需启动 ticker
    if (!this.isRestoringReplay()) this.renderFrame(performance.now());
    if (
      !this.isRestoringReplay() &&
      (this.sceneDirty || this.motionInProgress || this.hasContinuousVisuals)
    ) {
      this.ensureFrame();
    }
  }

  /** Structural invalidation is distinct from waking a frame for a moving card. */
  private wake(): void {
    this.sceneDirty = true;
    this.ensureFrame();
  }

  private ensureFrame(): void {
    const app = this.app;
    if (!app || this.destroyed || this.contextLost || this.isRestoringReplay())
      return;
    if (isSettlingReplayPresentation()) {
      if (app.ticker.started) app.ticker.stop();
      if (Ticker.system.started) Ticker.system.stop();
      if (this.settledReplayFrame === undefined) {
        // Let the current packet's async continuations land before one final draw.
        this.settledReplayFrame = setTimeout(() => {
          this.settledReplayFrame = undefined;
          if (!this.destroyed && !this.contextLost && !this.isRestoringReplay())
            this.renderFrame(performance.now());
        }, 0);
      }
    } else {
      if (this.settledReplayFrame !== undefined)
        clearTimeout(this.settledReplayFrame);
      this.settledReplayFrame = undefined;
      if (!app.ticker.started) app.ticker.start();
    }
  }

  private refreshSleeves(): void {
    const { meMain, meExtra, opMain, opExtra } = appearanceStore;
    if (
      !this.sleeveIds ||
      this.sleeveIds[0] !== meMain ||
      this.sleeveIds[1] !== meExtra ||
      this.sleeveIds[2] !== opMain ||
      this.sleeveIds[3] !== opExtra
    ) {
      this.sleeveIds = [meMain, meExtra, opMain, opExtra];
      for (let i = 0; i < this.sleeveIds.length; i++)
        this.sleeves[i] = sleeveUrl(this.sleeveIds[i]);
    }
    if (
      this.sleeveSelfType !== matStore.selfType ||
      this.sleeveObserverSide !== matStore.observerSide ||
      !this.ownSleeveSeats.length
    ) {
      this.sleeveSelfType = matStore.selfType;
      this.sleeveObserverSide = matStore.observerSide;
      for (let controller = 0; controller < 4; controller++)
        this.ownSleeveSeats[controller] = isMe(controller);
    }
  }

  private resolveCardSleeveUrl(card: CardType): string {
    const controller = card.sleeveOwner ?? card.location.controller;
    const own = this.ownSleeveSeats[controller] ?? isMe(controller);
    const type = card.meta.data.type ?? 0;
    let extra = this.extraSleeveTypes.get(type);
    if (extra === undefined) {
      extra = isExtraDeckCard(type);
      this.extraSleeveTypes.set(type, extra);
    }
    return this.sleeves[
      (own ? 0 : 2) + (card.sleeveType === "extra" || extra ? 1 : 0)
    ];
  }

  private isRelevantInspection(uuid: string | null): boolean {
    if (!uuid) return false;
    if (
      this.relations?.some(
        ({ source, target }) => source.uuid === uuid || target.uuid === uuid,
      )
    )
      return true;
    const card = this.cardByUuid.get(uuid);
    return !!(
      card &&
      card.location.zone === MZONE &&
      faceupField(card) &&
      (card.meta.data.type ?? 0) & TYPE_LINK &&
      (card.meta.data.linkMarkers ??
        card.originalData?.linkMarkers ??
        card.meta.data.def)
    );
  }

  private updateInspection(): void {
    const next = fieldInspection.hovered ?? fieldInspection.pinned;
    const previous = this.lastInspectedUuid;
    if (previous === next) return;
    this.lastInspectedUuid = next;
    if (this.isRelevantInspection(previous) || this.isRelevantInspection(next))
      this.wake();
  }

  private isRestoringReplay(): boolean {
    return replayStore.seeking && !replayStore.renderPending;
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
    this.wake();
  }

  requestRedraw(): void {
    this.wake();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this.hintTimer);
    clearTimeout(this.settledReplayFrame);
    this.previewStartedAt.clear();
    this.nextPreviewStartedAt.clear();
    this.breathingRims.clear();
    this.breathingPreviews.clear();
    this.breathingGridGlows.length = 0;
    this.streamingBatches.length = 0;
    this.cardByUuid.clear();
    this.relationshipCards.length = 0;
    this.animator.setWakeListener(undefined);
    this.animator.setPreloadListener(undefined);
    for (const unsub of this.storeUnsubscribers) {
      unsub();
    }
    this.storeUnsubscribers.length = 0;

    if (this.handleLostBound) {
      this.canvas.removeEventListener("webglcontextlost", this.handleLostBound);
    }
    if (this.handleRestoredBound) {
      this.canvas.removeEventListener(
        "webglcontextrestored",
        this.handleRestoredBound,
      );
    }
    this.unregisterRegistryPinned?.();
    this.unregisterRegistryPinned = undefined;
    this.pool?.destroy();
    this.pool = null;
    if (this.app) {
      // 保留外部 React 管理的 <canvas> DOM 节点，销毁 Pixi 内部渲染器与场景对象。
      this.app.destroy(false, { children: true, texture: false });
      this.app = null;
    }
    Ticker.system.stop();
    Ticker.shared.stop();
    this.cardSlotPool.length = 0;
    this.cardSlotByRoot.clear();
    this.cardSlotByUuid.clear();
    this.sortedCardSlots.length = 0;
    this.pendingGraphicSlots.length = 0;
    this.depthOverlayBatches.length = 0;
    this.stackShuffleSprites.length = 0;
    this.overlayUnderlaySprites.length = 0;
    this.shardMeshPool.length = 0;
    this.attackLabel = undefined;
    this.fieldSprites = null;
  }

  private setupFieldArtSprites(): void {
    const me = new Sprite();
    const op = new Sprite();
    me.visible = false;
    op.visible = false;
    this.fieldArtLayer.addChild(op, me);
    this.fieldSprites = { me, op };
  }

  private bindStoreSubscriptions(): void {
    const markCardsDirty = () => {
      this.pinnedFrontUrlsDirty = true;
      if (!replayStore.batching) this.wake();
    };
    const markDirty = () => {
      if (!replayStore.batching) this.wake();
    };

    this.animator.setWakeListener(() => this.ensureFrame());
    this.animator.setPreloadListener((code) => {
      if (code > 0 && this.pool) {
        this.pool.preloadFrontTexture(getCardImgUrl(code));
      }
    });

    this.storeUnsubscribers.push(
      subscribe(cardStore, () => {
        this.extraStackIndices = undefined;
        this.relations = undefined;
        markCardsDirty();
      }),
      this.animator.subscribeActiveAnimationSet(() => {
        this.pinnedFrontUrlsDirty = true;
      }),
      registerPresentationSettlement(markDirty),
      subscribe(matStore, (ops) => {
        for (const [, path] of ops) {
          const [field, nestedField] = path;
          if (field === "chainCards") {
            if (!changesChainTopology(path)) continue;
            this.relations = undefined;
            this.wake();
          } else if (
            field === "selfType" ||
            field === "observerSide" ||
            field === "deckReserved" ||
            field === "attackDeclaration" ||
            (field === "hint" &&
              (nestedField === undefined ||
                nestedField === "zones" ||
                nestedField === "zoneHintAt"))
          ) {
            this.wake();
          }
        }
      }),
      subscribe(placeStore, markDirty),
      subscribe(fieldInspection, () => this.updateInspection()),
      subscribe(replayStore, (ops) => {
        if (replayStore.batching) return;
        // 增量重放只更新协议状态，等牌面落位后再提交画布。
        if (this.isRestoringReplay()) {
          this.app?.ticker.stop();
          Ticker.system.stop();
          return;
        }
        for (const [, [field]] of ops) {
          if (
            field === "batching" ||
            field === "renderPending" ||
            field === "seeking" ||
            field === "isReplay" ||
            field === "paused" ||
            field === "waiting" ||
            field === "ended"
          ) {
            this.wake();
            break;
          }
        }
      }),
      subscribe(settingStore, markDirty),
      subscribe(appearanceStore, markDirty),
    );
  }

  private bindContextEvents(): void {
    this.handleLostBound = (event: Event) => {
      event.preventDefault();
      this.contextLost = true;
      this.animator.setRenderingAvailable(false);
      this.app?.ticker.stop();
      Ticker.system.stop();
      this.pool?.handleContextLost();
      this.onContextLostCallback?.();
    };
    this.handleRestoredBound = () => {
      if (this.destroyed) return;
      this.contextLost = false;
      // 重建图集和保底纹理，场地图在可用时重新烘焙羽化。
      this.pool?.handleContextRestored();
      // 2. 从实时 Store 同步全部卡片到静止坐标
      this.animator.setRenderingAvailable(true);
      this.animator.snapAllToResting();
      // 3. 立即重绘恢复画面，并在存在连续动画时重新唤醒 ticker
      this.pinnedFrontUrlsDirty = true;
      this.sceneDirty = true;
      if (!this.isRestoringReplay()) this.renderFrame(performance.now());
      if (
        !this.isRestoringReplay() &&
        (this.sceneDirty || this.motionInProgress || this.hasContinuousVisuals)
      ) {
        this.ensureFrame();
      }
      this.onContextRestoredCallback?.();
    };
    this.canvas.addEventListener("webglcontextlost", this.handleLostBound);
    this.canvas.addEventListener(
      "webglcontextrestored",
      this.handleRestoredBound,
    );
  }

  /** 实时读取当前场上/手牌/栈顶/动画卡正面 URL 钉住集合（供异步纹理入驻 LRU 时精确免淘汰）。 */
  private getLatestPinnedFrontUrls(): ReadonlySet<string> {
    if (!this.pinnedFrontUrlsDirty) {
      return this.currentPinnedFrontUrls;
    }
    const cards = cardStore.inner;
    const piles = this.collectPiles(cards);
    this.refreshPinnedFrontUrls(cards, piles);
    return this.currentPinnedFrontUrls;
  }

  private refreshPinnedFrontUrls(
    cards: readonly CardType[],
    piles: ReadonlyMap<number, PileVisual>,
  ): void {
    this.currentPinnedFrontUrls.clear();
    const activeAnimUuids = this.animator.getActiveAnimationUuids();
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const frontCode = c.code === 0 ? c.meta.id : c.code;
      if (frontCode <= 0) continue;
      const { zone, controller, is_overlay } = c.location;
      if (activeAnimUuids.has(c.uuid)) {
        this.currentPinnedFrontUrls.add(getCardImgUrl(frontCode));
        continue;
      }
      if (is_overlay || zone === TZONE) continue;
      if (zone === MZONE || zone === SZONE || zone === HAND) {
        this.currentPinnedFrontUrls.add(getCardImgUrl(frontCode));
      } else {
        const pile = piles.get(pileKey(controller, zone));
        if (pile?.top?.uuid === c.uuid) {
          this.currentPinnedFrontUrls.add(getCardImgUrl(frontCode));
        }
      }
    }
    this.pinnedFrontUrlsDirty = false;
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
      const disabledSprite = new Sprite();
      disabledSprite.anchor.set(0.5);
      disabledSprite.visible = false;
      root.addChild(sprite, mesh, previewSprite, disabledSprite);
      this.cardLayer.addChild(root);
      const slot: CardVisualSlot = {
        root,
        sprite,
        mesh,
        previewSprite,
        previewStart: 0,
        disabledSprite,
        rims: [],
        effects: 0,
        graphicEffects: 0,
        rimPadding: 0,
        focusScale: 1,
        focusOpacity: 0,
        focusFlash: 0,
        knownFront: false,
        underlayCount: 0,
        motionPose: createCardPose3D(),
        drawnBounds: { left: 0, top: 0, width: 0, height: 0 },
        motionEffects: 0,
      };
      this.cardSlotPool.push(slot);
      this.cardSlotByRoot.set(root, slot);
    }
    const slot = this.cardSlotPool[index];
    slot.root.visible = true;
    return slot;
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
      // 所有碎片共用一份网格和材质。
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
      const outlines = SHARD_POLYGONS.map(
        ({ vertices }) => new Array<number>(vertices.length * 2),
      );
      this.shardMeshPool.push({ mesh, vertices, uvs, indices, outlines });
    }
    const slot = this.shardMeshPool[index];
    slot.mesh.visible = true;
    return slot;
  }

  private renderFrame(nowMs: number): void {
    const pool = this.pool;
    const app = this.app;
    if (!pool || !app) return;
    if (pool.commitPendingFronts(this.getPinnedFrontUrlsBound))
      this.sceneDirty = true;
    let drewScene = false;
    if (
      this.sceneDirty ||
      this.motionInProgress ||
      this.animator.isVisualDirty()
    ) {
      Ticker.system.update(nowMs);
      this.motionInProgress = this.animator.step(
        nowMs,
        true,
        1000 / app.ticker.minFPS,
      );
      if (
        this.sceneDirty ||
        this.animator.hasStructuralChanges() ||
        this.animator.hasDestructions()
      ) {
        this.syncSceneGraph(nowMs, pool);
        drewScene = true;
      } else if (this.animator.getMovedUuids().size > 0) {
        if (!this.syncMovingCardsOnly(nowMs, pool))
          this.syncSceneGraph(nowMs, pool);
        drewScene = true;
      }
      this.animator.clearDirtyFlag();
    }
    if (this.hasContinuousVisuals) this.updateContinuousVisuals(nowMs);
    if (drewScene || this.hasContinuousVisuals) app.render();
    if (pool.hasPendingFronts) this.wake();
  }

  private syncMovingCardsOnly(
    nowMs: number,
    pool: PixiCardTexturePool,
  ): boolean {
    const moved = this.animator.getMovedUuids();
    let redrawTargets = false;
    const viewport = this.animator.getViewport();
    for (const uuid of moved) {
      const slot = this.cardSlotByUuid.get(uuid);
      const card = this.cardByUuid.get(uuid);
      if (
        !slot ||
        !card ||
        !slot.root.visible ||
        slot.underlayCount ||
        slot.graphicEffects & ~CARD_TARGETED
      )
        return false;
      const flags = this.animator.getFlags(uuid);
      if (
        flags.shuffling ||
        flags.overlayAnimation ||
        flags.hiddenByDestruction ||
        this.animator.isEntering(uuid) ||
        this.getUnderlayCount(card, flags)
      )
        return false;
      const pose = this.animator.getVisualPoseInto(uuid, slot.motionPose, card);
      if (!pose || pose.height <= 0.5 || pose.opacity <= 0.01) return false;
      const quad = this.animator.getVisualProjection(card, pose);
      const effects = this.cardEffects(
        card,
        flags,
        pose,
        this.animator.isHandCardLifted(uuid),
      );
      if (quad.needsPerspectiveMesh && effects) return false;
      if (card.targeted !== Boolean(slot.graphicEffects & CARD_TARGETED))
        return false;
      if (card.targeted) redrawTargets = true;
      if (this.graphicSlots.length) {
        // A Graphics batch can be covered by a plain card entering its bounds.
        const nextPadding = Math.max(
          quad.needsPerspectiveMesh ? quad.projectedWidth : 0,
          cardRimPadding(
            quad,
            effects,
            pose.focusScale,
            Math.max(0.01, viewport.scale),
          ),
        );
        for (const graphic of this.graphicSlots) {
          if (graphic === slot) continue;
          if (
            boundsOverlap(
              slot.drawnBounds,
              graphic.drawnBounds,
              slot.rimPadding + graphic.rimPadding,
            ) ||
            boundsOverlap(
              quad.bounds,
              graphic.drawnBounds,
              nextPadding + graphic.rimPadding,
            )
          )
            return false;
        }
      }
      slot.quad = quad;
      slot.motionEffects = effects;
    }
    let depthChanged = false;
    for (const uuid of moved) {
      const slot = this.cardSlotByUuid.get(uuid)!;
      const card = this.cardByUuid.get(uuid)!;
      const flags = this.animator.getFlags(uuid);
      const oldDepth = slot.root.zIndex;
      this.updateCardVisual(
        slot,
        card,
        flags,
        slot.motionPose,
        slot.quad!,
        viewport,
        pool,
        nowMs,
        this.animatePhase,
        slot.motionEffects,
        false,
      );
      depthChanged ||= oldDepth !== slot.root.zIndex;
    }
    if (depthChanged) this.cardLayer.sortChildren();
    if (redrawTargets) {
      // 重算遮挡顺序与标线批次，复用未移动卡片的投影和纹理。
      this.streamingBatches.length = 0;
      this.renderCardOverlays(true, viewport, this.animatePhase);
    }
    this.updatePhaseAvailability();
    return true;
  }

  private syncSceneGraph(nowMs: number, pool: PixiCardTexturePool): void {
    this.sceneDirty = false;
    this.breathingRims.clear();
    this.breathingPreviews.clear();
    this.breathingGridGlows.length = 0;
    this.streamingBatches.length = 0;
    const animate =
      settingStore.animation.enabled &&
      !(
        replayStore.isReplay &&
        (replayStore.paused || replayStore.waiting || replayStore.ended)
      );

    this.animatePhase = animate;
    this.refreshSleeves();
    const viewport = this.animator.getViewport();
    const cards = cardStore.inner;
    const meController = isMe(0) ? 0 : 1;
    const piles = this.collectPiles(cards, meController);
    const inspected = (this.lastInspectedUuid =
      fieldInspection.hovered ?? fieldInspection.pinned);
    const relations = (this.relations ??= fieldRelations(
      this.relationshipCards,
      matStore.chainCards,
      this.cardByUuid,
    ));

    // 1. 刷新当前场上/手牌/活跃显示卡的正面 URL 钉住集合并积极预热已知卡图
    if (this.pinnedFrontUrlsDirty) {
      this.refreshPinnedFrontUrls(cards, piles);
      for (const pinnedUrl of this.currentPinnedFrontUrls) {
        pool.preloadFrontTexture(pinnedUrl);
      }
    }

    // 2. 绘制柔和渐变遮罩的场地魔法背景艺术图
    this.renderFieldArtwork(viewport, pool);

    // 3. 绘制 24+ 个棋盘格子底座、可选高亮、禁用红叉、连接与区域提示
    this.renderBoardGrid(meController, viewport, nowMs, inspected, animate);

    // 4. 底座和顶牌共用同一份静止牌统计，洗切时整叠改用逐张卡套。
    this.renderStackThicknessAndShuffle(piles, viewport, pool, meController);
    // 5. 绘制可见卡片、素材和卡面特效。
    this.renderCards(
      cards,
      piles,
      viewport,
      pool,
      nowMs,
      relations,
      inspected,
      animate,
    );

    // 6. 绘制关联贝塞尔虚线与攻击宣言光箭
    this.renderRelationsAndAttack(relations, inspected, viewport);

    // 7. 绘制单批次多边形破坏破碎粒子
    this.renderDestructions(viewport, pool);

    // 8. 首次使用上传整页，已初始化的 WebGL 纹理按脏槽上传。
    pool.flushUpdates(this.app?.renderer);

    this.updatePhaseAvailability();
    this.animator.clearDirtyFlag();
  }

  private updatePhaseAvailability(): void {
    // 单独展示已知盖卡时保留静态预览；只有可操作高亮或特效才持续唤醒画布。
    this.hasContinuousVisuals =
      this.breathingRims.size > 0 ||
      this.breathingGridGlows.length > 0 ||
      this.streamingBatches.length > 0 ||
      (this.hasPlacementChoice && this.breathingPreviews.size > 0);
  }

  /** 相位帧只更新可见特效，无需再次读卡片、投影或查询纹理。 */
  private updateContinuousVisuals(nowMs: number): void {
    if (this.breathingRims.size > 0) {
      const wave = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(nowMs * 0.00314));
      for (const rim of this.breathingRims) rim.alpha = wave;
    }
    for (const slot of this.breathingPreviews) {
      const preview = slot.activePreview!;
      const brightness = previewBrightness(nowMs - slot.previewStart);
      preview.alpha = brightness;
      preview.tint = Math.round(brightness * 255) * 0x010101;
    }
    if (this.breathingGridGlows.length > 0) {
      const pulse = 0.5 + 0.5 * Math.sin(nowMs * 0.004);
      this.breathingGridGlows[0].alpha = 0.24 + 0.16 * pulse;
      this.breathingGridGlows[1].alpha = 0.75 + 0.25 * pulse;
    }
    if (this.streamingBatches.length > 0) {
      // 对象流光需要更新线段，只重画正在播放流光的卡片。
      const phase = (nowMs % 2000) / 2000;
      const scale = Math.max(0.01, this.animator.getViewport().scale);
      for (let i = 0; i < this.streamingBatches.length; i++) {
        this.drawTargetStreams(this.streamingBatches[i], scale, phase);
      }
    }
  }

  private renderFieldArtwork(
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
  ): void {
    if (!this.fieldSprites) return;
    this.fieldSprites.me.visible = false;
    this.fieldSprites.op.visible = false;
    if (!settingStore.duel.fieldArtwork) return;

    const artW = MAT_BOARD_BASE_WIDTH * 1.36;
    const artH = MAT_BOARD_BASE_HEIGHT * 0.5;

    for (let i = 0; i < this.fieldCodes.length; i++) {
      const code = this.fieldCodes[i];
      if (!code) continue;
      const { primary, remote } = fieldArtworkSources(code);
      const player = i === 0 ? "me" : "op";
      const tex = pool.getFieldTexture(primary, remote, player);
      if (!tex) continue;

      const sprite = this.fieldSprites[player];
      const topY = player === "me" ? 0 : -artH;
      const tl = projectPlanePointInto(
        this.planePoint,
        -artW / 2,
        topY,
        -1,
        viewport,
      );
      const br = projectPlanePointInto(
        this.secondPlanePoint,
        artW / 2,
        topY + artH,
        -1,
        viewport,
      );
      const w = Math.max(1, br.u - tl.u);
      const h = Math.max(1, br.v - tl.v);

      sprite.texture = tex;
      sprite.position.set(tl.u, tl.v);
      sprite.width = w;
      sprite.height = h;
      sprite.alpha = 0.65;
      sprite.visible = true;
    }
  }

  private clearZoneHints(): void {
    clearTimeout(this.hintTimer);
    this.hintTimer = undefined;
    this.hintExpiresAt = 0;
    this.hintedZones.clear();
  }

  private updateZoneHints(nowMs: number, meController: number): void {
    const { zones, zoneHintAt } = matStore.hint;
    const changed =
      zoneHintAt !== this.hintTimestamp || zones !== this.hintZones;
    if (changed) {
      this.clearZoneHints();
      this.hintTimestamp = zoneHintAt;
      this.hintZones = zones;
      // 协议提示保存的是墙上时钟时间；只在提示变化时转换到帧时钟。
      const remaining =
        zoneHintAt && zones?.length ? zoneHintAt + 1600 - Date.now() : 0;
      if (remaining > 0) {
        this.hintExpiresAt = nowMs + remaining;
        this.hintTimer = setTimeout(() => {
          this.clearZoneHints();
          this.wake();
        }, remaining + 16);
      }
    }

    if (!this.hintExpiresAt || !zones) return;
    if (nowMs >= this.hintExpiresAt) {
      this.clearZoneHints();
    } else if (changed || meController !== this.hintView) {
      this.hintView = meController;
      this.hintedZones.clear();
      for (const { zone, controller, sequence } of zones) {
        this.hintedZones.add(makeHintZoneKey(zone, controller, sequence));
      }
    }
  }

  private renderBoardGrid(
    meController: number,
    viewport: ViewportProjectionParams,
    nowMs: number,
    inspected: string | null,
    animate: boolean,
  ): void {
    this.updateZoneHints(nowMs, meController);
    const card = inspected ? this.cardByUuid.get(inspected) : undefined;
    const linkedZones =
      card?.location.zone === MZONE ? linkedZoneKeys(card) : undefined;
    const zones = BOARD_ZONES[meController];
    const snap = placeStore.inner;
    this.hasPlacementChoice = false;
    for (let i = 0; i < zones.length; i++) {
      const z = zones[i];
      let state = this.resolveZoneState(z, snap);
      if (state & HIGHLIGHT) this.hasPlacementChoice = true;
      if (z.sequence !== undefined && !(state & HIGHLIGHT)) {
        if (
          z.zone === MZONE &&
          linkedZones?.has(zoneKey(z.controller, z.sequence))
        ) {
          state |= LINKED;
        } else if (
          this.hintedZones.size &&
          this.hintedZones.has(
            makeHintZoneKey(z.zone, z.controller, z.sequence),
          )
        ) {
          state |= HINTED;
        }
      } else if (
        z.sequence === undefined &&
        z.isMeSide &&
        this.glowingPiles & (1 << z.zone)
      ) {
        state |= GLOWING;
      }
      this.zoneSignature[i] = state;
    }

    if (
      this.boardGridCache.changed(viewport, meController, this.zoneSignature)
    ) {
      const g = this.boardGridGraphics.clear();
      const glowFill = this.boardGlowFill.clear();
      const glowStroke = this.boardGlowStroke.clear();
      this.hasBoardGlow = false;
      for (let i = 0; i < zones.length; i++) {
        const z = zones[i];
        const state = this.zoneSignature[i];
        const center = projectPlanePoint(z.x, z.y, 0, viewport);
        const scale = Math.max(0.01, viewport.scale) * center.k;
        const w = z.width * scale;
        const h = z.height * scale;
        const rotRad = (z.rotationDeg * Math.PI) / 180;
        if (state & GLOWING) {
          const corners = drawRotatedRectCorners(
            center.u,
            center.v,
            w,
            h,
            rotRad,
          );
          glowFill.poly(corners).fill({ color: 0xdfea53 });
          glowStroke
            .poly(corners)
            .stroke({ width: Math.max(2, 2.5 * scale), color: 0xdfea53 });
          this.hasBoardGlow = true;
        } else {
          this.drawSingleBoardBlock(g, {
            kind: z.kind,
            cx: center.u,
            cy: center.v,
            w,
            h,
            rotRad,
            scale,
            highlight: Boolean(state & HIGHLIGHT),
            disabled: Boolean(state & DISABLED),
            linked: Boolean(state & LINKED),
            hinted: Boolean(state & HINTED),
          });
        }
      }
    }

    // 呼吸只更新透明度，棋盘与光晕的几何保持不变。
    if (this.hasBoardGlow) {
      if (animate)
        this.breathingGridGlows.push(this.boardGlowFill, this.boardGlowStroke);
      else {
        this.boardGlowFill.alpha = 0.32;
        this.boardGlowStroke.alpha = 0.875;
      }
    }
  }

  private resolveZoneState(
    z: BoardZoneGeometry,
    snap: typeof placeStore.inner,
  ): number {
    if (z.sequence === undefined) return 0;
    if (z.kind === "extra-monster") {
      const meBlock = snap[MZONE].me[z.sequence];
      const opBlock = snap[MZONE].op[11 - z.sequence];
      return (
        (meBlock?.interactivity || opBlock?.interactivity ? HIGHLIGHT : 0) |
        (meBlock?.disabled || opBlock?.disabled ? DISABLED : 0)
      );
    }
    if (z.zone !== MZONE && z.zone !== SZONE) return 0;
    const block = snap[z.zone][z.isMeSide ? "me" : "op"][z.sequence];
    return (
      (block?.interactivity ? HIGHLIGHT : 0) | (block?.disabled ? DISABLED : 0)
    );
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
      linked: boolean;
      hinted: boolean;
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
      linked,
      hinted,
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

  /** 活动牌与静止牌分开统计，避免探出的栈顶牌带走整叠底座。 */
  private collectPiles(
    cards: readonly CardType[],
    meController = isMe(0) ? 0 : 1,
  ): Map<number, PileVisual> {
    const extraStackIndices = (this.extraStackIndices ??=
      computeExtraDeckStackIndices(cards));
    const piles = this.piles;
    piles.clear();
    this.cardByUuid.clear();
    this.relationshipCards.length = 0;
    this.fieldCodes.fill(0);
    this.overlayCounts.clear();
    this.animatingOverlayHosts.clear();
    this.glowingPiles = 0;
    this.setShuffleBase = 50;
    const active = this.animator.getActiveAnimationUuids();
    for (const card of cards) {
      const { controller, zone, sequence, is_overlay } = card.location;
      this.cardByUuid.set(card.uuid, card);
      if (zone === MZONE || zone === SZONE) {
        const flags = this.animator.getFlags(card.uuid);
        if (is_overlay) {
          const key = materialKey(controller, zone, sequence);
          if (flags.overlayAnimation) this.animatingOverlayHosts.add(key);
          else
            this.overlayCounts.set(key, (this.overlayCounts.get(key) ?? 0) + 1);
        } else {
          if (faceupField(card)) this.relationshipCards.push(card);
          const fieldCode = fieldArtworkCode(card);
          if (fieldCode) this.fieldCodes[isMe(controller) ? 0 : 1] = fieldCode;
          if (flags.shuffling) {
            this.setShuffleBase = Math.min(
              this.setShuffleBase,
              this.animator.getPose(card.uuid)?.zIndex ?? 50,
            );
          }
        }
        continue;
      }
      if (
        is_overlay ||
        (zone !== DECK && zone !== EXTRA && zone !== GRAVE && zone !== REMOVED)
      )
        continue;
      if (
        controller === meController &&
        zone !== DECK &&
        card.idleInteractivities.length > 0
      )
        this.glowingPiles |= 1 << zone;
      const key = pileKey(controller, zone);
      let pile = piles.get(key);
      if (!pile) {
        pile = this.pilePool.get(key);
        if (!pile) continue;
        pile.cards.length = 0;
        pile.top = undefined;
        pile.topIndex = -1;
        pile.restingCount = 0;
        pile.shuffling = false;
        piles.set(key, pile);
      }
      if (zone === DECK) {
        pile.cards[sequence] = card;
        if (this.animator.isDeckShuffling(card.uuid)) pile.shuffling = true;
      }
      if (active.has(card.uuid) || this.animator.isEntering(card.uuid))
        continue;
      pile.restingCount++;
      const index = extraStackIndices.get(card.uuid) ?? sequence;
      if (index > pile.topIndex) {
        pile.topIndex = index;
        pile.top = card;
      }
    }
    for (let i = 0; i < PILE_KEYS.length; i++) {
      const top = piles.get(PILE_KEYS[i])?.top?.uuid;
      if (this.pileTops[i] !== top) {
        this.pileTops[i] = top;
        this.pinnedFrontUrlsDirty = true;
      }
    }
    return piles;
  }

  private renderStackThicknessAndShuffle(
    piles: ReadonlyMap<number, PileVisual>,
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
    meController = isMe(0) ? 0 : 1,
  ): void {
    this.renderStackThickness(piles, viewport, meController);
    this.renderStackShuffle(piles, viewport, pool);
  }

  private renderStackShuffle(
    piles: ReadonlyMap<number, PileVisual>,
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
  ): void {
    let usedShuffleSprites = 0;
    for (const pile of piles.values()) {
      if (!pile.shuffling) continue;
      // 每张牌用自己的洗切进度投影，先落下的底牌仍然参与整叠绘制。
      for (const card of pile.cards) {
        if (!card) continue;
        const pose = this.animator.getPose(card.uuid);
        if (!pose) continue;
        const { sequence } = card.location;
        const cutPose = Object.assign(this.auxPose, pose);
        cutPose.z = sequence;
        cutPose.subZ = 0;
        cutPose.ry = 180;
        const quad = projectCardPoseInto(
          this.auxQuad,
          cutPose,
          viewport,
          sequence,
          CARD_FACE_INSET,
        );
        const sp = this.acquireShuffleSprite(usedShuffleSprites++);
        sp.texture = pool.getSleeveTexture(this.resolveCardSleeveUrl(card));
        sp.position.set(quad.center.u, quad.center.v);
        sp.width = quad.projectedWidth;
        sp.height = quad.projectedHeight;
        sp.rotation = (quad.rotationDeg * Math.PI) / 180;
        sp.alpha = 1;
      }
    }
    for (let i = usedShuffleSprites; i < this.stackShuffleSprites.length; i++) {
      this.stackShuffleSprites[i].visible = false;
    }
  }

  private renderStackThickness(
    piles: ReadonlyMap<number, PileVisual>,
    viewport: ViewportProjectionParams,
    meController: number,
  ): void {
    for (let i = 0; i < PILE_KEYS.length; i++) {
      const pile = piles.get(PILE_KEYS[i]);
      this.pileSignature[i] =
        pile?.top && !pile.shuffling && pile.restingCount > 1
          ? pile.restingCount
          : 0;
    }
    if (
      !this.stackThicknessCache.changed(
        viewport,
        meController,
        this.pileSignature,
      )
    )
      return;

    const g = this.stackThicknessGraphics.clear();
    for (const pile of piles.values()) {
      if (pile.shuffling) continue;
      const { top: card, restingCount: size } = pile;
      if (!card || size <= 1) continue;
      const { zone } = card.location;
      const basePose = computeStaticCardPose(card, {
        isMe,
        handCount: 0,
        isCoarsePointer: false,
        deckReserved: matStore.deckReserved,
      });
      basePose.z = 0;
      basePose.ry = 180;
      const topZ =
        zone === DECK || zone === EXTRA
          ? size - 1
          : Math.min(size - 1, 14) * 0.45;
      const botQuad = projectCardPoseInto(
        this.stackBottomQuad,
        basePose,
        viewport,
        0,
        CARD_FACE_INSET,
      );
      basePose.z = topZ;
      const topQuad = projectCardPoseInto(
        this.auxQuad,
        basePose,
        viewport,
        0,
        CARD_FACE_INSET,
      );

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
  }

  private renderCards(
    cards: readonly CardType[],
    piles: ReadonlyMap<number, PileVisual>,
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
    nowMs: number,
    relations: ReturnType<typeof fieldRelations>,
    inspected: string | null,
    animate: boolean,
  ): void {
    // 盖卡展开时整组层级一起回落，叠放次序只由实际深度决定。

    this.updateActiveRelations(relations, inspected);

    this.cardSlotByUuid.clear();
    let usedSlots = 0;
    let usedUnderlays = 0;
    this.graphicSlots.length = 0;
    const previews = this.nextPreviewStartedAt;
    previews.clear();
    const active = this.animator.getActiveAnimationUuids();

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const { controller, zone, sequence, is_overlay } = card.location;
      const flags = this.animator.getFlags(card.uuid);
      const pose = this.animator.getPose(card.uuid);
      if (!pose || flags.hiddenByDestruction) continue;

      const isAnimatingOverlay = is_overlay && Boolean(flags.overlayAnimation);
      if (zone === TZONE && !flags.presenting) continue;
      if (is_overlay && !isAnimatingOverlay) continue;

      if (
        !is_overlay &&
        (zone === DECK || zone === EXTRA || zone === GRAVE || zone === REMOVED)
      ) {
        const pile = piles.get(pileKey(controller, zone));
        if (pile?.shuffling) continue;
        if (
          pile?.top?.uuid !== card.uuid &&
          !active.has(card.uuid) &&
          !this.animator.isEntering(card.uuid)
        )
          continue;
      }

      if (pose.height <= 0.5 || pose.opacity <= 0.01) continue;

      const visualPose = this.animator.getVisualPoseInto(
        card.uuid,
        this.visualPose,
        card,
      )!;

      // 若是拥有超量素材的场上宿主，在其下方绘制 1~3 层错位素材卡背
      const visibleLayers = this.getUnderlayCount(card, flags);
      if (visibleLayers) {
        const backTex = pool.getSleeveTexture(this.resolveCardSleeveUrl(card));
        const dir = isMe(controller) ? 1 : -1;
        for (let m = visibleLayers; m >= 1; m--) {
          const sp = this.acquireUnderlaySprite(usedUnderlays++);
          const matPose = Object.assign(this.auxPose, visualPose);
          matPose.x += dir * m * 5;
          matPose.y += dir * m * 4;
          matPose.z = Math.max(0, visualPose.z - 0.5);
          const mq = projectCardPoseInto(
            this.auxQuad,
            matPose,
            viewport,
            sequence,
            0.94,
          );
          sp.texture = backTex;
          sp.position.set(mq.center.u, mq.center.v);
          sp.width = Math.max(1, mq.projectedWidth);
          sp.height = Math.max(1, mq.projectedHeight);
          sp.rotation = (mq.rotationDeg * Math.PI) / 180;
          sp.tint = 0xbfd0df;
          sp.alpha = 0.88;
        }
      }

      const slot = this.acquireCardSlot(usedSlots++);
      this.cardSlotByUuid.set(card.uuid, slot);
      slot.underlayCount = visibleLayers;
      slot.backTexture = pool.getSleeveTexture(this.resolveCardSleeveUrl(card));
      const frontCode = card.code || card.meta.id;
      slot.knownFront = frontCode > 0;
      const quad = this.animator.getVisualProjection(card, visualPose);
      slot.frontTexture = slot.knownFront
        ? pool.getFrontTexture(getCardImgUrl(frontCode), quad.facingFront)
        : null;
      slot.disabledTexture = isCardDisabled(card)
        ? pool.getUiIconTexture(this.disabledIconUrl)
        : null;
      const effects = this.cardEffects(
        card,
        flags,
        visualPose,
        this.animator.isHandCardLifted(card.uuid),
      );
      this.updateCardVisual(
        slot,
        card,
        flags,
        visualPose,
        quad,
        viewport,
        pool,
        nowMs,
        animate,
        effects,
        true,
      );
      if (slot.graphicEffects) this.graphicSlots.push(slot);
    }

    this.nextPreviewStartedAt = this.previewStartedAt;
    this.previewStartedAt = previews;
    // 隐藏未用到的槽位
    for (let i = usedSlots; i < this.cardSlotPool.length; i++) {
      this.cardSlotPool[i].root.visible = false;
    }
    for (let i = usedUnderlays; i < this.overlayUnderlaySprites.length; i++) {
      this.overlayUnderlaySprites[i].visible = false;
    }
    this.renderCardOverlays(this.graphicSlots.length > 0, viewport, animate);
  }

  private getUnderlayCount(card: CardType, flags: CardAnimationFlags): number {
    const { controller, zone, sequence, is_overlay } = card.location;
    if (
      is_overlay ||
      flags.shuffling ||
      flags.presenting ||
      (zone !== MZONE && zone !== SZONE)
    )
      return 0;
    const key = materialKey(controller, zone, sequence);
    return this.animatingOverlayHosts.has(key)
      ? 0
      : Math.min(3, this.overlayCounts.get(key) ?? 0);
  }

  private cardEffects(
    card: CardType,
    flags: CardAnimationFlags,
    visualPose: CardPose3D,
    isHoveredMyHand: boolean,
  ): number {
    const { zone } = card.location;
    const shining = card.selectInfo.selectable;
    const glowing =
      card.selectInfo.selected ||
      (!shining &&
        card.idleInteractivities.length > 0 &&
        (zone === MZONE || zone === SZONE || zone === HAND || zone === TZONE));
    let effects = glowing
      ? CARD_SELECTED
      : shining
      ? CARD_SELECTABLE
      : isHoveredMyHand
      ? CARD_HAND_HOVER
      : 0;
    if (this.activeRelationUuids.has(card.uuid)) effects |= CARD_RELATED;
    if (flags.focusing && visualPose.focusFlash > 0.005)
      effects |= CARD_FOCUS_FLASH;
    if (visualPose.focusActive && visualPose.focusOpacity > 0.01)
      effects |= CARD_FOCUS_OUTLINE;
    if (card.targeted) effects |= CARD_TARGETED;

    return effects;
  }

  private updateCardVisual(
    slot: CardVisualSlot,
    card: CardType,
    flags: CardAnimationFlags,
    visualPose: CardPose3D,
    quad: ProjectedCardQuad,
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
    nowMs: number,
    animate: boolean,
    effects: number,
    fullSync: boolean,
  ): void {
    const { controller, zone, position, is_overlay } = card.location;
    const knownHand = zone === HAND && card.code > 0;
    const scale = Math.max(0.01, viewport.scale);
    const backTex = slot.backTexture!;
    const frontTex = slot.frontTexture;
    const depth = cardDrawOrder(
      visualPose,
      quad,
      zone,
      flags.shuffling,
      this.animator.isHandCardLifted(card.uuid),
      this.setShuffleBase,
    );
    slot.quad = quad;
    Object.assign(slot.drawnBounds, quad.bounds);
    if (depth !== slot.root.zIndex) slot.root.zIndex = depth;
    slot.root.alpha = visualPose.opacity;
    this.breathingPreviews.delete(slot);
    if (slot.breathingRim) this.breathingRims.delete(slot.breathingRim);
    slot.breathingRim = undefined;
    const showingFront = quad.facingFront;
    // 正面已知卡图尚未解码完成的几毫秒内使用与 <YgoCard> 一致的深灰蓝正面底板（0x313746），绝不画成反面卡背误导玩家
    const activeTexture = showingFront
      ? frontTex ?? (slot.knownFront ? pool.getFallbackFrontTexture() : backTex)
      : backTex;

    // 对方手牌和铺开的牌堆卡片以当前玩家的方向显示正面。
    const invertFront =
      showingFront &&
      !isMe(controller) &&
      (flags.confirmSpread ||
        (zone === HAND && (flags.confirming || flags.focusing || knownHand)));

    const disabled = isCardDisabled(card);
    const cardTint = disabled && showingFront ? 0xe5ebf3 : 0xffffff;
    const cardRotRad =
      ((quad.rotationDeg + (invertFront ? 180 : 0)) * Math.PI) / 180;

    if (quad.needsPerspectiveMesh) {
      slot.sprite.visible = false;
      slot.mesh.visible = true;
      slot.mesh.texture = activeTexture;
      slot.mesh.tint = cardTint;
      setMeshCorners(slot.mesh, quad, invertFront);
    } else {
      slot.mesh.visible = false;
      slot.sprite.visible = true;
      slot.sprite.texture = activeTexture;
      slot.sprite.tint = cardTint;
      slot.sprite.position.set(quad.center.u, quad.center.v);
      slot.sprite.width = Math.max(1, quad.projectedWidth);
      slot.sprite.height = Math.max(1, quad.projectedHeight);
      slot.sprite.rotation = cardRotRad;
    }

    // 己方魔陷盖卡半透明呼吸叠加（保留里侧卡套视觉同时清晰辨认盖卡）
    const previewSetCard =
      !showingFront &&
      zone === SZONE &&
      !is_overlay &&
      isFacedownPosition(position) &&
      card.code > 0 &&
      !flags.confirming &&
      !flags.focusing &&
      !flags.shuffling;
    slot.previewSprite.visible = false;
    if (slot.previewMesh) slot.previewMesh.visible = false;
    slot.activePreview = undefined;
    if (previewSetCard) {
      const start = this.previewStartedAt.get(card.uuid) ?? nowMs;
      if (animate)
        (fullSync ? this.nextPreviewStartedAt : this.previewStartedAt).set(
          card.uuid,
          start,
        );
      if (frontTex) {
        if (quad.needsPerspectiveMesh) {
          if (!slot.previewMesh) {
            slot.previewMesh = new PerspectiveMesh({
              texture: frontTex,
              verticesX: 6,
              verticesY: 6,
            });
            slot.root.addChildAt(
              slot.previewMesh,
              slot.root.getChildIndex(slot.disabledSprite),
            );
          }
          const mesh = slot.previewMesh;
          mesh.visible = true;
          mesh.texture = frontTex;
          setMeshCorners(mesh, quad);
          slot.activePreview = mesh;
        } else {
          const sprite = slot.previewSprite;
          sprite.visible = true;
          sprite.texture = frontTex;
          sprite.position.set(quad.center.u, quad.center.v);
          sprite.width = quad.projectedWidth;
          sprite.height = quad.projectedHeight;
          sprite.rotation = cardRotRad;
          slot.activePreview = sprite;
        }
        slot.activePreview.alpha = 0.7;
        slot.activePreview.tint = 0xb3b3b3;
        if (animate) {
          slot.previewStart = start;
          this.breathingPreviews.add(slot);
        }
      }
    }

    if (!fullSync && !previewSetCard) this.previewStartedAt.delete(card.uuid);

    let iconPadding = 0;
    const icon = slot.disabledSprite;
    icon.visible = disabled && showingFront;
    if (icon.visible) {
      const disabledTex = slot.disabledTexture;
      const iconSize = disabledTex
        ? Math.max(10, quad.projectedWidth * 0.5)
        : Math.max(8, quad.projectedWidth * 0.22) *
          2 *
          DISABLED_FALLBACK_OVERSCAN;
      icon.texture = disabledTex ?? pool.getDisabledFallbackTexture();
      icon.position.set(quad.center.u, quad.center.v);
      icon.setSize(iconSize, iconSize);
      // 缺图时的禁止标志始终面向玩家，正式图标随卡面旋转。
      icon.rotation = disabledTex ? cardRotRad : 0;
      icon.alpha = disabledTex ? 0.92 : 1;
      if (quad.needsPerspectiveMesh) iconPadding = iconSize;
    }

    slot.effects = effects;
    if (!effects) {
      slot.graphicEffects = 0;
      slot.rimPadding = Math.max(1, iconPadding);
      for (const rim of slot.rims) rim.visible = false;
      return;
    }
    slot.graphicEffects = quad.needsPerspectiveMesh
      ? effects
      : effects & CARD_TARGETED;
    slot.focusFlash = visualPose.focusFlash;
    slot.focusScale = visualPose.focusScale;
    slot.focusOpacity = visualPose.focusOpacity;
    // Only split overlay batches when their outline would cover a higher card.
    slot.rimPadding = Math.max(
      iconPadding,
      cardRimPadding(quad, effects, visualPose.focusScale, scale),
    );

    this.renderAffineCardRims(slot, pool, quad, cardRotRad, animate);
  }

  private renderAffineCardRims(
    slot: CardVisualSlot,
    pool: PixiCardTexturePool,
    quad: ProjectedCardQuad,
    rotation: number,
    animate: boolean,
  ): void {
    let used = 0;
    const effects = slot.effects & ~slot.graphicEffects;
    if (effects & CARD_BREATHING) {
      const color = effects & CARD_SELECTED ? 0x0099ff : PLAYABLE_COLOR;
      const halo = this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        pool.getCardRimTexture("breath"),
        color,
        0.675,
      );
      slot.breathingRim = halo;
      if (animate) this.breathingRims.add(halo);
      this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        pool.getCardRimTexture("selection"),
        color,
        0.96,
      );
    } else if (effects & CARD_HAND_HOVER) {
      this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        pool.getCardRimTexture("handHalo"),
        0x73e1ff,
        0.28,
      );
      this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        pool.getCardRimTexture("handEdge"),
        0x9be8ff,
        0.88,
      );
    }
    if (effects & CARD_RELATED) {
      this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        pool.getCardRimTexture("relation"),
        0xc6a5f5,
        0.95,
      );
    }
    if (effects & CARD_FOCUS_FLASH) {
      const flash = 0.48 * Math.min(1, slot.focusFlash);
      this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        Texture.WHITE,
        0xffffff,
        flash,
      );
      this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        pool.getCardRimTexture("flash"),
        0xffffff,
        Math.min(0.88, flash * 1.5),
      );
    }
    if (effects & CARD_FOCUS_OUTLINE) {
      const opacity = Math.min(1, slot.focusOpacity);
      this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        pool.getCardRimTexture("focusOuter"),
        0xeef6ff,
        opacity * 0.34,
        slot.focusScale + 0.045,
      );
      this.setCardRim(
        slot,
        used++,
        quad,
        rotation,
        pool.getCardRimTexture("focusInner"),
        0xffffff,
        opacity * 0.85,
        slot.focusScale,
      );
    }
    for (let i = used; i < slot.rims.length; i++) slot.rims[i].visible = false;
  }

  private setCardRim(
    slot: CardVisualSlot,
    index: number,
    quad: ProjectedCardQuad,
    rotation: number,
    texture: Texture,
    color: number | string,
    alpha: number,
    expand = 1,
  ): Sprite {
    let sprite = slot.rims[index];
    if (!sprite) {
      sprite = new Sprite(texture);
      sprite.anchor.set(0.5);
      slot.rims.push(sprite);
      slot.root.addChild(sprite);
    }
    sprite.texture = texture;
    sprite.position.set(quad.center.u, quad.center.v);
    const isRim = texture !== Texture.WHITE;
    sprite.setSize(
      Math.max(1, quad.projectedWidth) *
        (isRim ? CARD_RIM_WIDTH_SCALE : 1) *
        expand,
      Math.max(1, quad.projectedHeight) *
        (isRim ? CARD_RIM_HEIGHT_SCALE : 1) *
        expand,
    );
    sprite.rotation = rotation;
    sprite.tint = color;
    sprite.alpha = alpha;
    sprite.visible = true;
    return sprite;
  }

  private renderCardOverlays(
    enabled: boolean,
    viewport: ViewportProjectionParams,
    animate: boolean,
  ): void {
    const pending = this.pendingGraphicSlots;
    let usedBatches = 0;
    if (enabled) {
      // 按 Pixi 实际绘制顺序遍历。只有共用覆盖层会遮挡更高层卡片时才拆批。
      this.cardLayer.sortChildren();
      const sorted = this.sortedCardSlots;
      sorted.length = 0;
      for (const root of this.cardLayer.children) {
        const slot = this.cardSlotByRoot.get(root);
        if (slot && root.visible) sorted.push(slot);
      }
      for (const slot of sorted) {
        for (const previous of pending) {
          if (!cardVisualsOverlap(previous, slot)) continue;
          this.renderCardOverlayBatch(
            this.acquireDepthOverlayBatch(usedBatches++, slot.root),
            pending,
            viewport,
            animate,
          );
          pending.length = 0;
          break;
        }
        if (slot.graphicEffects) pending.push(slot);
      }
    }
    this.renderCardOverlayBatch(
      this.cardOverlayBatch,
      pending,
      viewport,
      animate,
    );
    pending.length = 0;
    for (let i = usedBatches; i < this.depthOverlayBatches.length; i++) {
      const batch = this.depthOverlayBatches[i];
      batch.root.visible = false;
      batch.graphics.visible = false;
    }
  }

  private acquireDepthOverlayBatch(
    index: number,
    upperCard: Container,
  ): CardOverlayBatch {
    let batch = this.depthOverlayBatches[index];
    if (!batch) {
      batch = createCardOverlayBatch();
      this.depthOverlayBatches.push(batch);
      this.cardLayer.addChild(batch.root);
    }
    const { root } = batch;
    root.zIndex = upperCard.zIndex;
    const from = this.cardLayer.getChildIndex(root);
    const to = this.cardLayer.getChildIndex(upperCard);
    const insert = from < to ? to - 1 : to;
    if (from !== insert) this.cardLayer.setChildIndex(root, insert);
    return batch;
  }

  private renderCardOverlayBatch(
    batch: CardOverlayBatch,
    slots: readonly CardVisualSlot[],
    viewport: ViewportProjectionParams,
    animate: boolean,
  ): void {
    const { root, graphics: g, breath, stream, streamSlots } = batch;
    g.visible = root.visible = slots.length > 0;
    if (!root.visible) return;
    streamSlots.length = 0;
    let hasBreathing = false;
    const signature = this.overlaySignature;
    signature.length = 0;
    for (const slot of slots) {
      const { graphicEffects: mask, root } = slot;
      const { tl, tr, br, bl, center } = slot.quad!;
      signature.push(
        mask,
        root.alpha,
        center.u,
        center.v,
        center.k,
        tl.x,
        tl.y,
        tr.x,
        tr.y,
        br.x,
        br.y,
        bl.x,
        bl.y,
      );
      if (mask & CARD_BREATHING) hasBreathing = true;
      if (mask & CARD_TARGETED) streamSlots.push(slot);
      if (mask & CARD_FOCUS_FLASH) signature.push(slot.focusFlash);
      if (mask & CARD_FOCUS_OUTLINE)
        signature.push(slot.focusScale, slot.focusOpacity);
    }
    const scale = Math.max(0.01, viewport.scale);
    const changed = batch.cache.changed(viewport, 0, signature);
    if (changed) {
      g.clear();
      breath.clear();
      for (const slot of slots) this.drawCardOverlay(g, breath, slot, scale);
    }
    breath.visible = hasBreathing;
    if (hasBreathing) {
      if (animate) this.breathingRims.add(breath);
      else breath.alpha = 0.675;
    }
    stream.visible = streamSlots.length > 0;
    if (stream.visible) {
      if (animate) this.streamingBatches.push(batch);
      else this.drawTargetStreams(batch, scale, 0);
    }
  }

  private drawCardOverlay(
    g: Graphics,
    breath: Graphics,
    slot: CardVisualSlot,
    viewportScale: number,
  ): void {
    const { graphicEffects: mask } = slot;
    const quad = slot.quad!;
    const scale = viewportScale * quad.center.k;
    const opacity = slot.root.alpha;
    if (mask & CARD_BREATHING) {
      const color = mask & CARD_SELECTED ? 0x0099ff : PLAYABLE_COLOR;
      drawQuad(breath, quad, 1.055).stroke({
        width: Math.max(4.5, 6.8 * scale),
        color,
        alpha: opacity * 0.2,
        join: "round",
      });
      drawQuad(breath, quad, 1.026).stroke({
        width: Math.max(2.8, 4.2 * scale),
        color,
        alpha: opacity * 0.42,
        join: "round",
      });
      drawQuad(g, quad).stroke({
        width: Math.max(1.6, 2.1 * scale),
        color,
        alpha: opacity * 0.96,
        join: "round",
      });
    } else if (mask & CARD_HAND_HOVER) {
      drawQuad(g, quad, 1.022).stroke({
        width: Math.max(2.5, 3.6 * scale),
        color: 0x73e1ff,
        alpha: opacity * 0.28,
        join: "round",
      });
      drawQuad(g, quad).stroke({
        width: Math.max(1.6, 2.2 * scale),
        color: 0x9be8ff,
        alpha: opacity * 0.88,
      });
    }
    if (mask & CARD_RELATED) {
      drawQuad(g, quad).stroke({
        width: Math.max(2, 2.5 * scale),
        color: 0xc6a5f5,
        alpha: opacity * 0.95,
      });
    }
    if (mask & CARD_FOCUS_FLASH) {
      const flashAlpha = 0.48 * Math.min(1, slot.focusFlash);
      drawQuad(g, quad)
        .fill({ color: 0xffffff, alpha: opacity * flashAlpha })
        .stroke({
          width: Math.max(1.8, 2.6 * scale),
          color: 0xffffff,
          alpha: opacity * Math.min(0.88, flashAlpha * 1.5),
          join: "round",
        });
    }
    if (mask & CARD_FOCUS_OUTLINE) {
      const focusOpacity = Math.min(1, slot.focusOpacity) * opacity;
      drawQuad(g, quad, slot.focusScale + 0.045).stroke({
        width: Math.max(5.5, 8.5 * scale),
        color: 0xeef6ff,
        alpha: focusOpacity * 0.34,
        join: "round",
      });
      drawQuad(g, quad, slot.focusScale).stroke({
        width: Math.max(2.6, 4.0 * scale),
        color: 0xffffff,
        alpha: focusOpacity * 0.85,
        join: "round",
      });
    }
    if (mask & CARD_TARGETED) {
      drawQuad(g, quad).stroke({
        width: Math.max(2.2, 2.8 * scale),
        color: 0x092430,
        alpha: opacity * 0.62,
        join: "round",
      });
      drawQuad(g, quad).stroke({
        width: Math.max(1.5, 2.0 * scale),
        color: 0x45f3ff,
        alpha: opacity * 0.24,
        join: "round",
      });
    }
  }

  private drawTargetStreams(
    batch: CardOverlayBatch,
    viewportScale: number,
    streamPhase: number,
  ): void {
    const g = batch.stream.clear();
    for (let i = 0; i < batch.streamSlots.length; i++) {
      const slot = batch.streamSlots[i];
      const quad = slot.quad!;
      const opacity = slot.root.alpha;
      const scale = viewportScale * quad.center.k;
      const { tl, tr, br, bl } = quad;
      const corners = this.overlayCorners;
      corners[0] = tl;
      corners[1] = tr;
      corners[2] = br;
      corners[3] = bl;
      const edges = this.overlayEdgeLengths;
      edges[0] = Math.hypot(tr.x - tl.x, tr.y - tl.y);
      edges[1] = Math.hypot(br.x - tr.x, br.y - tr.y);
      edges[2] = Math.hypot(bl.x - br.x, bl.y - br.y);
      edges[3] = Math.hypot(tl.x - bl.x, tl.y - bl.y);
      const perimeter = edges[0] + edges[1] + edges[2] + edges[3];
      for (let arm = 0; arm < 2; arm++) {
        const phase = (streamPhase + arm * 0.5) % 1;
        strokePerimeterSegment(g, corners, edges, perimeter, phase, 0.24, {
          width: Math.max(4.2, 5.8 * scale),
          color: 0x45f3ff,
          alpha: opacity * 0.32,
        });
        strokePerimeterSegment(
          g,
          corners,
          edges,
          perimeter,
          phase + 0.03,
          0.18,
          {
            width: Math.max(2.3, 3.2 * scale),
            color: 0x45f3ff,
            alpha: opacity * 0.96,
          },
        );
        strokePerimeterSegment(
          g,
          corners,
          edges,
          perimeter,
          phase + 0.075,
          0.09,
          {
            width: Math.max(1.4, 2.0 * scale),
            color: 0xdffcff,
            alpha: opacity * 0.95,
          },
        );
      }
    }
  }

  private updateActiveRelations(
    relations: ReturnType<typeof fieldRelations>,
    inspected: string | null,
  ): void {
    if (
      this.activeRelationSource === relations &&
      this.activeInspected === inspected
    )
      return;
    this.activeRelationSource = relations;
    this.activeInspected = inspected;
    this.activeRelations.length = 0;
    this.activeRelationUuids.clear();
    if (!inspected) return;
    for (const rel of relations) {
      if (rel.source.uuid !== inspected && rel.target.uuid !== inspected)
        continue;
      this.activeRelations.push(rel);
      this.activeRelationUuids.add(rel.source.uuid);
      this.activeRelationUuids.add(rel.target.uuid);
    }
  }

  private renderRelationsAndAttack(
    relations: ReturnType<typeof fieldRelations>,
    inspected: string | null,
    viewport: ViewportProjectionParams,
  ): void {
    this.updateActiveRelations(relations, inspected);
    const decl = matStore.attackDeclaration;
    const attacker = decl ? this.cardByUuid.get(decl.attackerUuid) : undefined;
    const target = decl?.targetUuid
      ? this.cardByUuid.get(decl.targetUuid)
      : undefined;
    const canDrawAttack =
      attacker &&
      attacker.location.zone === MZONE &&
      (decl?.directAttack || target?.location.zone === MZONE);
    const signature = this.relationSignature;
    signature.length = 0;
    for (const rel of this.activeRelations) {
      signature.push(rel.kind === "equip" ? 1 : rel.kind === "chain" ? 2 : 3);
      // 关系和攻击箭头沿协议场区定位，不随卡片确认、抬升或受击动画移动。
      appendLocationSignature(signature, rel.source);
      appendLocationSignature(signature, rel.target);
    }
    signature.push(canDrawAttack ? 1 : 0);
    if (canDrawAttack) {
      appendLocationSignature(signature, attacker);
      if (target) appendLocationSignature(signature, target);
    }
    if (!this.relationCache.changed(viewport, isMe(0) ? 0 : 1, signature))
      return;

    if (this.attackLabel) this.attackLabel.visible = false;
    const g = this.relationGraphics;
    if (g.context.instructions.length > 0) g.clear();
    const scale = Math.max(0.01, viewport.scale);

    // 1. 活跃关联贝塞尔虚线（与 FieldConnections/index.tsx 数学曲线严格同源）
    if (this.activeRelations.length) {
      for (const rel of this.activeRelations) {
        if (!faceupField(rel.source) || !faceupField(rel.target)) {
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
        const samples = this.relationSamples;
        const steps = RELATION_STEPS;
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
            const proj = projectPlanePointInto(
              this.planePoint,
              px,
              py,
              0,
              viewport,
            );
            samples[s].x = proj.u;
            samples[s].y = proj.v;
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
            const proj = projectPlanePointInto(
              this.planePoint,
              px,
              py,
              0,
              viewport,
            );
            samples[s].x = proj.u;
            samples[s].y = proj.v;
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
    if (canDrawAttack) {
      const fromPt = fieldPoint(attacker.location);
      const toPt = target
        ? fieldPoint(target.location)
        : directAttackPoint(attacker.location.controller);
      const dx = toPt.x - fromPt.x;
      const dy = toPt.y - fromPt.y;
      const dist = Math.hypot(dx, dy);
      if (dist === 0) return;
      const offset = Math.min(48, dist / 4);
      const ux = dx / dist;
      const uy = dy / dist;
      const endX = toPt.x - ux * offset;
      const endY = toPt.y - uy * offset;
      const p0 = projectPlanePointInto(
        this.planePoint,
        fromPt.x + ux * offset,
        fromPt.y + uy * offset,
        8,
        viewport,
      );
      const p1 = projectPlanePointInto(
        this.secondPlanePoint,
        endX,
        endY,
        8,
        viewport,
      );
      const arrowScale = scale * p1.k;
      g.moveTo(p0.u, p0.v)
        .lineTo(p1.u, p1.v)
        .stroke({ width: 9 * arrowScale, color: 0x522c18, cap: "round" });
      g.moveTo(p0.u, p0.v)
        .lineTo(p1.u, p1.v)
        .stroke({ width: 4 * arrowScale, color: 0xffba69, cap: "round" });

      // 原箭头以 (16, 10) 为锚点，将二十单位的视框缩放到二十四像素。
      for (let i = 0; i < ATTACK_HEAD.length; i++) {
        const [x, y] = ATTACK_HEAD[i];
        const along = (x - 16) * 1.2;
        const across = (y - 10) * 1.2;
        const point = projectPlanePointInto(
          this.planePoint,
          endX + along * ux - across * uy,
          endY + along * uy + across * ux,
          8,
          viewport,
        );
        if (i === 0) g.moveTo(point.u, point.v);
        else g.lineTo(point.u, point.v);
      }
      g.closePath().fill({ color: 0xffba69 });
      if (!target) {
        const label = projectPlanePointInto(
          this.planePoint,
          toPt.x,
          toPt.y + (toPt.y < 0 ? -14 : 24),
          8,
          viewport,
        );
        if (!this.attackLabel) {
          this.attackLabel = new Text({
            text: "直接攻击",
            style: {
              fontFamily: "Electrolize, sans-serif",
              fontWeight: "bold",
              fontSize: 17,
              fill: 0xffe0b6,
              stroke: { color: 0x24140d, width: 4 },
            },
          });
          this.attackLabel.anchor.set(0.5, 0.8);
          this.combatTextLayer.addChild(this.attackLabel);
        }
        this.attackLabel.visible = true;
        this.attackLabel.scale.set(scale * label.k);
        this.attackLabel.position.set(label.u, label.v);
      }
    }
  }

  private renderDestructions(
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
  ): void {
    const g = this.vfxGraphics;
    if (g.context.instructions.length > 0) g.clear();
    const list = this.animator.getDestructions(this.destructionStates);
    let usedShardMeshes = 0;

    for (let i = 0; i < list.length; i++) {
      const item: DestructionVisualState = list[i];
      const p = Math.max(0, Math.min(1, item.progress));
      const color = item.banished ? 0xd9a0ff : 0xa9e7ff;
      const scale = Math.max(0.01, viewport.scale);

      if (item.stage === "break") {
        const center = projectPlanePointInto(
          this.planePoint,
          item.source.x,
          item.source.y,
          8,
          viewport,
        );
        const unit = scale * center.k;
        const slot = this.acquireShardMesh(usedShardMeshes++);
        slot.mesh.texture = item.faceup
          ? pool.getFrontTexture(item.imageUrl) ??
            pool.getFallbackFrontTexture()
          : pool.getSleeveTexture(item.imageUrl);
        slot.mesh.alpha = p < 0.35 ? 1 : Math.max(0, 1 - (p - 0.35) / 0.65);

        const spread = 1 - (1 - p) ** 3;
        const shrink = 1 - p * 0.25;
        const verts = slot.vertices;
        let cursor = 0;
        const h = item.source.height * unit;
        const w = h * MAT_METRICS.CARD_RATIO;
        const baseRot = (item.source.rz * Math.PI) / 180;
        const cosB = Math.cos(baseRot);
        const sinB = Math.sin(baseRot);
        for (let s = 0; s < SHARD_POLYGONS.length; s++) {
          const poly = SHARD_POLYGONS[s];
          // 裁切前的整张卡图绕中心缩放旋转，碎片位移方向也随守备角度旋转。
          const rot = baseRot + (poly.dir * spread * 24 * Math.PI) / 180;
          const cos = Math.cos(rot) * shrink;
          const sin = Math.sin(rot) * shrink;
          const x =
            center.u + (poly.dx * cosB - poly.dy * sinB) * spread * unit;
          const y =
            center.v + (poly.dx * sinB + poly.dy * cosB) * spread * unit;
          const start = cursor;
          for (const [ux, uy] of poly.vertices) {
            const dx = (ux - 0.5) * w;
            const dy = (uy - 0.5) * h;
            verts[cursor++] = x + dx * cos - dy * sin;
            verts[cursor++] = y + dx * sin + dy * cos;
          }
          // Graphics 保留多边形坐标，每片独占数组，下一帧在 clear 之后复用。
          const outline = slot.outlines[s];
          for (let v = start; v < cursor; v++) outline[v - start] = verts[v];
          g.poly(outline).fill({
            color: 0xffffff,
            alpha: 0.12 * slot.mesh.alpha,
          });
        }
        slot.mesh.geometry.getBuffer("aPosition").update();

        // 中心分层高亮爆闪与双层发光冲击波环（还原 DestructionEffect 径向炽白强光与发光环质感）
        const flashAlpha =
          p < 0.12
            ? 0.3 + (p / 0.12) * 0.7
            : p < 0.65
            ? 1 - (p - 0.12) / 0.53
            : 0;
        if (flashAlpha > 0.01) {
          const radius = 50 * (0.2 + p * 2.6) * unit;
          g.circle(center.u, center.v, radius * 0.85).fill({
            color,
            alpha: flashAlpha * 0.26,
          });
          g.circle(center.u, center.v, radius * 0.4).fill({
            color,
            alpha: flashAlpha * 0.52,
          });
          g.circle(center.u, center.v, radius * 0.17).fill({
            color: 0xffffff,
            alpha: flashAlpha * 0.92,
          });
        }
        const ringRadius = 50 * (0.3 + p * 2) * unit;
        const ringFade = 1 - p;
        g.circle(center.u, center.v, ringRadius).stroke({
          width: Math.max(5, 8.5 * scale),
          color,
          alpha: ringFade * 0.34,
        });
        g.circle(center.u, center.v, ringRadius).stroke({
          width: 2 * (0.3 + p * 2) * unit,
          color,
          alpha: ringFade * 0.96,
        });
        if (p < 0.5) {
          g.circle(center.u, center.v, ringRadius).stroke({
            width: Math.max(1, 1.5 * scale),
            color: 0xffffff,
            alpha: (1 - p / 0.5) * 0.72,
          });
        }
      } else if (item.stage === "travel" && item.target) {
        for (let k = 0; k < 9; k++) {
          const sp = Math.max(0, Math.min(1, p - k * 0.025));
          const px = item.source.x + (item.target.x - item.source.x) * sp;
          const py =
            item.source.y +
            (item.target.y - item.source.y) * sp -
            Math.sin(sp * Math.PI) * 65;
          const proj = projectPlanePointInto(
            this.planePoint,
            px,
            py,
            8,
            viewport,
          );
          const radius = Math.max(2, (10 - k * 0.8) * scale);
          const alpha =
            (1 - k / 10) * Math.min(1, p * 12) * Math.min(1, (1 - p) * 12);
          if (alpha > 0.01) {
            g.circle(proj.u, proj.v, radius * 1.9).fill({
              color,
              alpha: alpha * 0.28,
            });
            g.circle(proj.u, proj.v, radius * 1.15).fill({
              color,
              alpha: alpha * 0.78,
            });
            g.circle(proj.u, proj.v, Math.max(1.2, radius * 0.58)).fill({
              color: 0xffffff,
              alpha,
            });
          }
        }
      } else if (item.stage === "land" && item.target) {
        const proj = projectPlanePointInto(
          this.planePoint,
          item.target.x,
          item.target.y,
          8,
          viewport,
        );
        const landRadius = 50 * (0.25 + p * 1.1) * scale * proj.k;
        const landFade = 1 - p;
        if (p < 0.45) {
          g.circle(proj.u, proj.v, (12 + p * 26) * scale).fill({
            color: 0xffffff,
            alpha: (1 - p / 0.45) * 0.45,
          });
        }
        g.circle(proj.u, proj.v, landRadius).stroke({
          width: Math.max(4.5, 7 * scale),
          color,
          alpha: landFade * 0.34,
        });
        g.circle(proj.u, proj.v, landRadius).stroke({
          width: Math.max(2, 3 * scale),
          color,
          alpha: landFade * 0.95,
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
    if (isDefensePosition(card.location.position)) {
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
