import availableArt from "neos-filed/artwork/manifest.json";
import {
  Application,
  CanvasSource,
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
import { duelAssetUrl } from "@/api/duelAssets";
import { isExtraDeckCard } from "@/common";
import { useConfig } from "@/config";
import { cardImageRegistry } from "@/infra/cardImageRegistry";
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

import { deckShuffleX } from "../Card/springs/deckShuffle";
import {
  directAttackPoint,
  faceupField,
  fieldPoint,
  linkedZoneKeys,
  zoneKey,
} from "../fieldGeometry";
import { fieldRelations } from "../fieldRelations";
import { computeBoardStackMetrics } from "../ZoneCounts/perfHelpers";
import { type DestructionVisualState, type PixiDuelAnimator } from "./animator";
import { PixiCardTexturePool } from "./atlasPool";
import {
  type BoardZoneGeometry,
  type CardPose3D,
  computeBoardZoneGeometries,
  computeEffectiveCardZ,
  computeHoveredHandVisualPose,
  MAT_BOARD_BASE_HEIGHT,
  MAT_BOARD_BASE_WIDTH,
  MAT_METRICS,
  type Point2D,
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
  disabledSprite: Sprite;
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

interface FieldArtVisualSet {
  me: Sprite;
  op: Sprite;
  meMask: Sprite;
  opMask: Sprite;
  meMaskSource: CanvasSource;
  opMaskSource: CanvasSource;
  meMaskTexture: Texture;
  opMaskTexture: Texture;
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

/**
 * 生成与 Bg/index.module.scss `mask-image: linear-gradient(to top/bottom, #000 80%, transparent)`
 * 完全一致的柔和半场遮罩纹理，并在左右边缘微羽化以自然融入舞台背景。
 */
function createFieldGradientMask(side: "me" | "op"): {
  source: CanvasSource;
  texture: Texture;
} {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    const vGrad = ctx.createLinearGradient(0, 0, 0, canvas.height);
    if (side === "op") {
      vGrad.addColorStop(0, "rgba(255, 255, 255, 1)");
      vGrad.addColorStop(0.78, "rgba(255, 255, 255, 1)");
      vGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
    } else {
      vGrad.addColorStop(0, "rgba(255, 255, 255, 0)");
      vGrad.addColorStop(0.22, "rgba(255, 255, 255, 1)");
      vGrad.addColorStop(1, "rgba(255, 255, 255, 1)");
    }
    ctx.fillStyle = vGrad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 左右外侧 5% 柔和羽化，消除生硬侧切边
    ctx.globalCompositeOperation = "destination-in";
    const hGrad = ctx.createLinearGradient(0, 0, canvas.width, 0);
    hGrad.addColorStop(0, "rgba(255, 255, 255, 0)");
    hGrad.addColorStop(0.05, "rgba(255, 255, 255, 1)");
    hGrad.addColorStop(0.95, "rgba(255, 255, 255, 1)");
    hGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = hGrad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = "source-over";
  }
  const source = new CanvasSource({
    resource: canvas,
    scaleMode: "linear",
    autoGenerateMipmaps: false,
  });
  return {
    source,
    texture: new Texture({ source }),
  };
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

function scaleQuadFromCenter(
  center: { u: number; v: number },
  quad: { tl: Point2D; tr: Point2D; br: Point2D; bl: Point2D },
  factor: number,
): [number, number, number, number, number, number, number, number] {
  return [
    center.u + (quad.tl.x - center.u) * factor,
    center.v + (quad.tl.y - center.v) * factor,
    center.u + (quad.tr.x - center.u) * factor,
    center.v + (quad.tr.y - center.v) * factor,
    center.u + (quad.br.x - center.u) * factor,
    center.v + (quad.br.y - center.v) * factor,
    center.u + (quad.bl.x - center.u) * factor,
    center.v + (quad.bl.y - center.v) * factor,
  ];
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
 * - 单 `<canvas>` 绘制决斗盘底层视觉（柔和遮罩场地图、棋盘格、牌堆立体厚度与洗切 3 层交错、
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
  private stackThicknessGraphics = new Graphics();
  private stackShuffleLayer = new Container();
  private overlayUnderlayLayer = new Container();
  private cardLayer = new Container();
  private relationGraphics = new Graphics();
  private combatTextLayer = new Container();
  private vfxShardLayer = new Container();
  private vfxGraphics = new Graphics();

  private fieldSprites: FieldArtVisualSet | null = null;
  private readonly cardSlotPool: CardVisualSlot[] = [];
  private readonly stackShuffleSprites: Sprite[] = [];
  private readonly overlayUnderlaySprites: Sprite[] = [];
  private readonly shardMeshPool: ShardMeshSlot[] = [];
  private readonly textPool: TextPoolEntry[] = [];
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
  private needsRedraw = true;
  private hadActiveZoneHint = false;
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
      this.stackThicknessGraphics,
      this.stackShuffleLayer,
      this.overlayUnderlayLayer,
      this.cardLayer,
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
      if (this.destroyed || this.contextLost) {
        app.ticker.stop();
        Ticker.system.stop();
        return;
      }
      const nowMs = performance.now();
      Ticker.system.update(nowMs);
      this.animator.step(nowMs);
      if (
        !this.needsRedraw &&
        !this.animator.hasActiveMotion() &&
        !this.hasContinuousVisualAnimation()
      ) {
        app.ticker.stop();
        Ticker.system.stop();
        return;
      }
      this.renderFrame(nowMs);
    });

    // 立即绘制首帧，仅在存在在途运动或连续相位特效时按需启动 ticker
    const firstNow = performance.now();
    this.animator.step(firstNow);
    this.renderFrame(firstNow);
    if (
      this.needsRedraw ||
      this.animator.hasActiveMotion() ||
      this.hasContinuousVisualAnimation()
    ) {
      app.ticker.start();
    }
  }

  /** 标记舞台需要重绘，并在休眠态下按需唤醒 Pixi ticker。 */
  private wake(): void {
    this.needsRedraw = true;
    if (
      this.app &&
      !this.destroyed &&
      !this.contextLost &&
      !this.app.ticker.started
    ) {
      this.app.ticker.start();
    }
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
    this.destroyFieldArtMaskResources();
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
    this.stackShuffleSprites.length = 0;
    this.overlayUnderlaySprites.length = 0;
    this.shardMeshPool.length = 0;
    this.textPool.length = 0;
    this.fieldSprites = null;
  }

  private setupFieldArtSprites(): void {
    this.destroyFieldArtMaskResources();
    this.fieldArtLayer.removeChildren();

    const meMaskRes = createFieldGradientMask("me");
    const opMaskRes = createFieldGradientMask("op");
    const me = new Sprite();
    const op = new Sprite();
    const meMask = new Sprite(meMaskRes.texture);
    const opMask = new Sprite(opMaskRes.texture);

    me.visible = false;
    op.visible = false;
    meMask.visible = false;
    opMask.visible = false;
    me.mask = meMask;
    op.mask = opMask;

    this.fieldArtLayer.addChild(op, opMask, me, meMask);
    this.fieldSprites = {
      me,
      op,
      meMask,
      opMask,
      meMaskSource: meMaskRes.source,
      opMaskSource: opMaskRes.source,
      meMaskTexture: meMaskRes.texture,
      opMaskTexture: opMaskRes.texture,
    };
  }

  private destroyFieldArtMaskResources(): void {
    if (!this.fieldSprites) return;
    this.fieldSprites.me.mask = null;
    this.fieldSprites.op.mask = null;
    this.fieldSprites.meMaskTexture.destroy(false);
    this.fieldSprites.opMaskTexture.destroy(false);
    this.fieldSprites.meMaskSource.destroy();
    this.fieldSprites.opMaskSource.destroy();
  }

  private bindStoreSubscriptions(): void {
    const markCardsDirty = () => {
      this.pinnedFrontUrlsDirty = true;
      this.wake();
    };
    const markDirty = () => {
      this.wake();
    };

    this.animator.setWakeListener(markDirty);
    this.animator.setPreloadListener((code) => {
      if (code > 0 && this.pool) {
        this.pool.preloadFrontTexture(
          getCardImgUrl(code),
          this.getPinnedFrontUrlsBound,
        );
      }
    });

    this.storeUnsubscribers.push(
      subscribe(cardStore, markCardsDirty),
      subscribe(matStore, markCardsDirty),
      subscribe(placeStore, markDirty),
      subscribe(fieldInspection, markDirty),
      subscribe(replayStore, markDirty),
      subscribe(settingStore, markDirty),
      subscribe(appearanceStore, markDirty),
    );
  }

  private bindContextEvents(): void {
    this.handleLostBound = (event: Event) => {
      event.preventDefault();
      this.contextLost = true;
      this.app?.ticker.stop();
      Ticker.system.stop();
      this.pool?.handleContextLost();
      this.onContextLostCallback?.();
    };
    this.handleRestoredBound = () => {
      if (this.destroyed) return;
      this.contextLost = false;
      // 1. 重建空动态图集 + 程序化兜底卡背与场地图渐变遮罩（零黑屏）
      this.pool?.handleContextRestored();
      this.setupFieldArtSprites();
      // 2. 从实时 Store 同步全部卡片到静止坐标
      this.animator.snapAllToResting();
      // 3. 立即重绘恢复画面，并在存在连续动画时重新唤醒 ticker
      this.pinnedFrontUrlsDirty = true;
      this.needsRedraw = true;
      this.renderFrame(performance.now());
      if (
        this.needsRedraw ||
        this.animator.hasActiveMotion() ||
        this.hasContinuousVisualAnimation()
      ) {
        this.app?.ticker.start();
      }
      this.onContextRestoredCallback?.();
    };
    this.canvas.addEventListener("webglcontextlost", this.handleLostBound);
    this.canvas.addEventListener(
      "webglcontextrestored",
      this.handleRestoredBound,
    );
  }

  /**
   * 检测当前盘面是否存在依赖时间相位的连续视觉特效：
   * - 无连续特效且无在途位姿缓动、无脏标记时，ticker 完全休眠 0 重绘。
   */
  private hasContinuousVisualAnimation(): boolean {
    const hint = matStore.hint;
    const activeZoneHint = Boolean(
      hint.zones?.length &&
        hint.zoneHintAt &&
        hint.zoneHintAt + 1600 > Date.now(),
    );
    // 1600ms 区域提示刚到期的那一帧仍需重绘 1 次擦除高亮框
    if (activeZoneHint || this.hadActiveZoneHint) {
      return true;
    }

    if (matStore.attackDeclaration) {
      return true;
    }

    const cards = cardStore.inner;
    const meController = isMe(0) ? 0 : 1;
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (this.animator.getFlags(c.uuid).focusing) {
        return true;
      }
      if (c.selectInfo.selectable || c.selectInfo.selected) {
        return true;
      }
      const { zone, position, is_overlay } = c.location;
      if (is_overlay) continue;
      if (c.targeted && zone !== TZONE) {
        return true;
      }
      if (c.idleInteractivities.length > 0) {
        if (
          zone === MZONE ||
          zone === SZONE ||
          zone === HAND ||
          zone === TZONE
        ) {
          return true;
        }
        if (
          c.location.controller === meController &&
          (zone === EXTRA || zone === GRAVE || zone === REMOVED)
        ) {
          return true;
        }
      }
      if (zone === SZONE && isFacedownPosition(position) && c.code > 0) {
        return true;
      }
    }

    return false;
  }

  /** 实时读取当前场上/手牌/栈顶/动画卡正面 URL 钉住集合（供异步纹理入驻 LRU 时精确免淘汰）。 */
  private getLatestPinnedFrontUrls(): ReadonlySet<string> {
    if (!this.pinnedFrontUrlsDirty) {
      return this.currentPinnedFrontUrls;
    }
    const cards = cardStore.inner;
    const { stackSizes, extraStackIndices } = computeBoardStackMetrics(cards);
    this.refreshPinnedFrontUrls(cards, stackSizes, extraStackIndices);
    return this.currentPinnedFrontUrls;
  }

  private refreshPinnedFrontUrls(
    cards: readonly CardType[],
    stackSizes: ReadonlyMap<string, number>,
    extraStackIndices: ReadonlyMap<string, number>,
  ): void {
    this.currentPinnedFrontUrls.clear();
    const activeAnimUuids = this.animator.getActiveAnimationUuids();
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      const frontCode = c.code === 0 ? c.meta.id : c.code;
      if (frontCode <= 0) continue;
      const { zone, controller, sequence, is_overlay } = c.location;
      if (activeAnimUuids.has(c.uuid)) {
        this.currentPinnedFrontUrls.add(getCardImgUrl(frontCode));
        continue;
      }
      if (is_overlay || zone === TZONE) continue;
      if (zone === MZONE || zone === SZONE || zone === HAND) {
        this.currentPinnedFrontUrls.add(getCardImgUrl(frontCode));
      } else {
        const size = stackSizes.get(`${controller}-${zone}`) ?? 0;
        const idx =
          zone === EXTRA ? extraStackIndices.get(c.uuid) ?? sequence : sequence;
        if (idx >= size - 1) {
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
      const overlayGraphics = new Graphics();
      root.addChild(
        sprite,
        mesh,
        previewSprite,
        disabledSprite,
        overlayGraphics,
      );
      this.cardLayer.addChild(root);
      this.cardSlotPool.push({
        root,
        sprite,
        mesh,
        previewSprite,
        disabledSprite,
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
      this.combatTextLayer.addChild(node);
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
    const meController = isMe(0) ? 0 : 1;

    // 1. 刷新当前场上/手牌/活跃显示卡的正面 URL 钉住集合并积极预热已知卡图
    this.refreshPinnedFrontUrls(cards, stackSizes, extraStackIndices);
    for (const pinnedUrl of this.currentPinnedFrontUrls) {
      pool.preloadFrontTexture(pinnedUrl, this.getPinnedFrontUrlsBound);
    }

    // 2. 绘制柔和渐变遮罩的场地魔法背景艺术图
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

    // 5. 绘制所有可见卡片、超量素材错位堆叠、发光/流光、手牌悬停反馈与无效图标
    this.renderCards(
      cards,
      stackSizes,
      extraStackIndices,
      viewport,
      pool,
      nowMs,
    );

    // 6. 绘制关联贝塞尔虚线与攻击宣言光箭
    let usedTexts = 0;
    usedTexts = this.renderRelationsAndAttack(
      cards,
      viewport,
      nowMs,
      usedTexts,
    );

    // 7. 绘制单批次多边形破坏破碎粒子
    this.renderDestructions(viewport, pool);

    // 8. 按帧合并上传所有脏图集页（每页每帧至多调用 1 次 page.source.update()）
    pool.flushUpdates();

    // 隐藏本帧未使用的文字池节点
    for (let i = usedTexts; i < this.textPool.length; i++) {
      this.textPool[i].node.visible = false;
    }

    this.animator.clearDirtyFlag();
    this.needsRedraw = false;
    this.app.render();
  }

  private renderFieldArtwork(
    cards: readonly CardType[],
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
  ): void {
    if (!this.fieldSprites) return;
    this.fieldSprites.me.visible = false;
    this.fieldSprites.op.visible = false;
    this.fieldSprites.meMask.visible = false;
    this.fieldSprites.opMask.visible = false;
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
      const maskSprite =
        player === "me" ? this.fieldSprites.meMask : this.fieldSprites.opMask;
      const topY = player === "me" ? 0 : -artH;
      const tl = projectPlanePoint(-artW / 2, topY, -1, viewport);
      const br = projectPlanePoint(artW / 2, topY + artH, -1, viewport);
      const w = Math.max(1, br.u - tl.u);
      const h = Math.max(1, br.v - tl.v);

      sprite.texture = tex;
      sprite.position.set(tl.u, tl.v);
      sprite.width = w;
      sprite.height = h;
      sprite.alpha = 0.65;
      sprite.visible = true;

      maskSprite.position.set(tl.u, tl.v);
      maskSprite.width = w;
      maskSprite.height = h;
      maskSprite.visible = true;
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
    this.hadActiveZoneHint = hintedSet !== null;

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

  private renderCards(
    cards: readonly CardType[],
    stackSizes: ReadonlyMap<string, number>,
    extraStackIndices: ReadonlyMap<string, number>,
    viewport: ViewportProjectionParams,
    pool: PixiCardTexturePool,
    nowMs: number,
  ): void {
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
    const hoveredUuid = fieldInspection.hovered;
    const inspected = hoveredUuid ?? fieldInspection.pinned;
    const activeRelationUuids = new Set<string>();
    if (inspected) {
      for (const rel of relations) {
        if (rel.source.uuid === inspected || rel.target.uuid === inspected) {
          activeRelationUuids.add(rel.source.uuid);
          activeRelationUuids.add(rel.target.uuid);
        }
      }
    }

    const disabledIconUrl = `${useConfig().assetsPath}/disabled.png`;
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

      // 4 个牌堆仅渲染栈顶代表卡或正在聚焦/确认/移卡的卡（底层已由立体厚度块表达；主卡组洗切由 stackShuffleLayer 3 层卡包统一绘制）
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
        const isDeckOnlyShuffle =
          zone === DECK &&
          flags.shuffling &&
          !flags.confirming &&
          !flags.focusing;
        if (isDeckOnlyShuffle && pose.deckCut > 0.001 && pose.deckCut < 0.999) {
          continue;
        }
        const isActive =
          (flags.presenting && !isDeckOnlyShuffle) ||
          flags.focusing ||
          flags.confirming ||
          (flags.shuffling && zone !== DECK);
        if (!isTop && !isActive) continue;
      }

      if (pose.height <= 0.5 || pose.opacity <= 0.01) continue;

      const knownHand = zone === HAND && card.code > 0;
      const restingHand =
        zone === HAND &&
        !flags.confirming &&
        !flags.focusing &&
        !flags.shuffling;
      // 己方静止手牌悬停或动作菜单展开反馈：与透明热区共享同源微上浮位姿，绝不污染外层 DOM 平面基准契约
      const isHoveredMyHand = this.animator.isHandCardLifted(card.uuid);
      const visualPose: CardPose3D = isHoveredMyHand
        ? computeHoveredHandVisualPose(pose)
        : pose;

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
              ...visualPose,
              x: visualPose.x + dir * m * 5,
              y: visualPose.y + dir * m * 4,
              z: Math.max(0, visualPose.z - 0.5),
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
      const quad = projectCardPose(visualPose, viewport, sequence, 0.96);
      const effectiveZ = computeEffectiveCardZ(visualPose.z, visualPose.subZ);
      // 严格按 zIndex + 微小 Z 高度排序；悬停的己方手牌微提权使边角不被邻牌压住
      slot.root.zIndex =
        visualPose.zIndex * 1000 +
        (isHoveredMyHand ? 450 : 0) +
        Math.round(effectiveZ * 2) +
        i * 0.001;
      slot.root.alpha = visualPose.opacity;

      const backTex = pool.getSleeveTexture(resolveCardSleeveUrl(card));
      const frontCode = card.code === 0 ? card.meta.id : card.code;
      const frontTex: Texture | null =
        frontCode > 0
          ? pool.getFrontTexture(
              getCardImgUrl(frontCode),
              this.getPinnedFrontUrlsBound,
            )
          : null;

      const showingFront = restingHand ? knownHand : quad.facingFront;
      // 正面已知卡图尚未解码完成的几毫秒内使用与 <YgoCard> 一致的深灰蓝正面底板（0x313746），绝不画成反面卡背误导玩家
      const activeTexture = showingFront
        ? frontTex ?? (frontCode > 0 ? pool.getFallbackFrontTexture() : backTex)
        : backTex;

      // 对方公开/确认/聚焦手牌需额外旋转 180° 让己方正向阅读
      const invertOpponentHand =
        showingFront &&
        zone === HAND &&
        !isMe(controller) &&
        (flags.confirming || flags.focusing || knownHand);

      const disabled = isCardDisabled(card);
      const cardTint = disabled && showingFront ? 0xe5ebf3 : 0xffffff;
      const cardRotRad =
        ((quad.rotationDeg + (invertOpponentHand ? 180 : 0)) * Math.PI) / 180;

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

      // 卡片特效叠加层（无效标志、手牌悬停亮边、发光描边、聚焦脉冲、取对象流光）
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

      // 原版无效卡表现：柔和保留卡面并居中叠加 50% 卡宽的 disabled.png 图标
      if (disabled && showingFront) {
        const disabledTex = pool.getUiIconTexture(disabledIconUrl);
        if (disabledTex) {
          const iconSize = Math.max(10, quad.projectedWidth * 0.5);
          slot.disabledSprite.visible = true;
          slot.disabledSprite.texture = disabledTex;
          slot.disabledSprite.position.set(quad.center.u, quad.center.v);
          slot.disabledSprite.width = iconSize;
          slot.disabledSprite.height = iconSize;
          slot.disabledSprite.rotation = cardRotRad;
          slot.disabledSprite.alpha = 0.92;
        } else {
          slot.disabledSprite.visible = false;
          const r = Math.max(8, quad.projectedWidth * 0.22);
          og.circle(quad.center.u, quad.center.v, r)
            .fill({ color: 0x101722, alpha: 0.42 })
            .stroke({
              width: Math.max(2, 2.8 * scale),
              color: 0xff5a5f,
              alpha: 0.88,
            });
          const diag = r * 0.7;
          og.moveTo(quad.center.u - diag, quad.center.v - diag)
            .lineTo(quad.center.u + diag, quad.center.v + diag)
            .stroke({
              width: Math.max(2, 2.8 * scale),
              color: 0xff5a5f,
              alpha: 0.88,
            });
        }
      } else {
        slot.disabledSprite.visible = false;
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
        // 双层外扩柔和呼吸光晕（还原原版 box-shadow: 0 0 6px var(--shadow-color) 2s 呼吸柔光）
        const outerHaloPoly = scaleQuadFromCenter(quad.center, quad, 1.055);
        const midHaloPoly = scaleQuadFromCenter(quad.center, quad, 1.026);
        og.poly(outerHaloPoly).stroke({
          width: Math.max(4.5, 6.8 * scale),
          color: strokeColor,
          alpha: 0.2 * glowWave,
          join: "round",
        });
        og.poly(midHaloPoly).stroke({
          width: Math.max(2.8, 4.2 * scale),
          color: strokeColor,
          alpha: 0.42 * glowWave,
          join: "round",
        });
        // 贴合卡面的常亮清晰 2px 边框
        og.poly(poly).stroke({
          width: Math.max(1.6, 2.1 * scale),
          color: strokeColor,
          alpha: 0.96,
          join: "round",
        });
      } else if (isHoveredMyHand) {
        const hoverHaloPoly = scaleQuadFromCenter(quad.center, quad, 1.022);
        og.poly(hoverHaloPoly).stroke({
          width: Math.max(2.5, 3.6 * scale),
          color: 0x73e1ff,
          alpha: 0.28,
          join: "round",
        });
        og.poly(poly).stroke({
          width: Math.max(1.6, 2.2 * scale),
          color: 0x9be8ff,
          alpha: 0.88,
        });
      }

      if (activeRelationUuids.has(card.uuid)) {
        og.poly(poly).stroke({
          width: Math.max(2, 2.5 * scale),
          color: 0xc6a5f5,
          alpha: 0.95,
        });
      }

      // 发动效果卡面白色强光泛白闪烁脉冲层（对照原版 .focusing .cover::before 峰值 ~0.48 强光闪烁）
      if (flags.focusing && visualPose.focusFlash > 0.005) {
        const flashAlpha = 0.48 * Math.min(1, visualPose.focusFlash);
        og.poly(poly).fill({
          color: 0xffffff,
          alpha: flashAlpha,
        });
        og.poly(poly).stroke({
          width: Math.max(1.8, 2.6 * scale),
          color: 0xffffff,
          alpha: Math.min(0.88, flashAlpha * 1.5),
          join: "round",
        });
      }

      // 发动聚焦双层柔和扩散光晕框（对照原版 .focus outline + blur(2.6px) 柔光扩散）
      if (visualPose.focusActive && visualPose.focusOpacity > 0.01) {
        const fOpacity = Math.min(1, visualPose.focusOpacity);
        const fScaleInner = visualPose.focusScale;
        const fScaleOuter = fScaleInner + 0.045;
        const outerFocusPoly = scaleQuadFromCenter(
          quad.center,
          quad,
          fScaleOuter,
        );
        const innerFocusPoly = scaleQuadFromCenter(
          quad.center,
          quad,
          fScaleInner,
        );
        og.poly(outerFocusPoly).stroke({
          width: Math.max(5.5, 8.5 * scale),
          color: 0xeef6ff,
          alpha: fOpacity * 0.34,
          join: "round",
        });
        og.poly(innerFocusPoly).stroke({
          width: Math.max(2.6, 4.0 * scale),
          color: 0xffffff,
          alpha: fOpacity * 0.85,
          join: "round",
        });
      }

      // 取对象中心对称双段青色追逐流光边框（1:1 还原原版 .streamer 360° 旋转青色亮带）
      if (card.targeted) {
        og.poly(poly).stroke({
          width: Math.max(2.2, 2.8 * scale),
          color: 0x092430,
          alpha: 0.62,
          join: "round",
        });
        og.poly(poly).stroke({
          width: Math.max(1.5, 2.0 * scale),
          color: 0x45f3ff,
          alpha: 0.24,
          join: "round",
        });
        const corners: readonly [Point2D, Point2D, Point2D, Point2D] = [
          quad.tl,
          quad.tr,
          quad.br,
          quad.bl,
        ];
        const e0 = Math.hypot(quad.tr.x - quad.tl.x, quad.tr.y - quad.tl.y);
        const e1 = Math.hypot(quad.br.x - quad.tr.x, quad.br.y - quad.tr.y);
        const e2 = Math.hypot(quad.bl.x - quad.br.x, quad.bl.y - quad.br.y);
        const e3 = Math.hypot(quad.tl.x - quad.bl.x, quad.tl.y - quad.bl.y);
        const edgeLengths: readonly [number, number, number, number] = [
          e0,
          e1,
          e2,
          e3,
        ];
        const perimeter = e0 + e1 + e2 + e3;

        for (let arm = 0; arm < 2; arm++) {
          const basePhase = (streamPhase + arm * 0.5) % 1;
          strokePerimeterSegment(
            og,
            corners,
            edgeLengths,
            perimeter,
            basePhase,
            0.24,
            {
              width: Math.max(4.2, 5.8 * scale),
              color: 0x45f3ff,
              alpha: 0.32,
            },
          );
          strokePerimeterSegment(
            og,
            corners,
            edgeLengths,
            perimeter,
            basePhase + 0.03,
            0.18,
            {
              width: Math.max(2.3, 3.2 * scale),
              color: 0x45f3ff,
              alpha: 0.96,
            },
          );
          strokePerimeterSegment(
            og,
            corners,
            edgeLengths,
            perimeter,
            basePhase + 0.075,
            0.09,
            {
              width: Math.max(1.4, 2.0 * scale),
              color: 0xdffcff,
              alpha: 0.95,
            },
          );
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
            const proj = projectPlanePoint(px, py, 0, viewport);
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
            const proj = projectPlanePoint(px, py, 0, viewport);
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
            0,
            viewport,
          );
          const p1 = projectPlanePoint(
            toPt.x - (dx / dist) * offset,
            toPt.y - (dy / dist) * offset,
            0,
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
              0,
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
          pool.getFrontTexture(item.imageUrl, this.getPinnedFrontUrlsBound) ??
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

        // 中心分层高亮爆闪与双层发光冲击波环（还原 DestructionEffect 径向炽白强光与发光环质感）
        const flashAlpha =
          p < 0.12
            ? 0.35 + (p / 0.12) * 0.65
            : p < 0.68
            ? 1 - (p - 0.12) / 0.56
            : 0;
        if (flashAlpha > 0.01) {
          g.circle(quad.center.u, quad.center.v, (28 + p * 112) * scale).fill({
            color,
            alpha: flashAlpha * 0.26,
          });
          g.circle(quad.center.u, quad.center.v, (18 + p * 76) * scale).fill({
            color,
            alpha: flashAlpha * 0.52,
          });
          g.circle(quad.center.u, quad.center.v, (11 + p * 44) * scale).fill({
            color: 0xffffff,
            alpha: flashAlpha * 0.92,
          });
        }
        const ringRadius = (20 + p * 98) * scale;
        const ringFade = 1 - p;
        g.circle(quad.center.u, quad.center.v, ringRadius).stroke({
          width: Math.max(5, 8.5 * scale),
          color,
          alpha: ringFade * 0.34,
        });
        g.circle(quad.center.u, quad.center.v, ringRadius).stroke({
          width: Math.max(2, 3.2 * scale),
          color,
          alpha: ringFade * 0.96,
        });
        if (p < 0.5) {
          g.circle(quad.center.u, quad.center.v, ringRadius).stroke({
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
          const proj = projectPlanePoint(px, py, 20, viewport);
          const radius = Math.max(2, (10 - k * 0.8) * scale);
          const alpha =
            (1 - k / 10) * Math.min(1, sp * 12) * Math.min(1, (1 - sp) * 12);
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
        const proj = projectPlanePoint(
          item.target.x,
          item.target.y,
          0,
          viewport,
        );
        const landRadius = (16 + p * 54) * scale;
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
