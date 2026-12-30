// 零 DOM/Pixi 依赖的同源 2.5D 透视投影、棋盘几何与动态锚点提权纯函数模块，
// 供 PixiJS 渲染层、透明 DOM 交互锚点层与 Node 单元测试共用同一套精确公式。

import { deckShuffleX } from "../Card/springs/deckShuffle.ts";
import {
  DUEL_CARD_ZONE,
  isCardRestingFaceup,
  isDefensePosition,
} from "../ZoneCounts/perfHelpers.ts";

/** 与 src/ui/Duel/PlayMat/css.ts 严格对齐的决斗盘几何常数（零 DOM 依赖）。 */
export const MAT_METRICS = {
  PERSPECTIVE: 1500,
  PLANE_ROTATE_X: 0,
  BLOCK_WIDTH: 120,
  BLOCK_HEIGHT_M: 120,
  BLOCK_HEIGHT_S: 110,
  ROW_GAP: 10,
  COL_GAP: 10,
  CARD_RATIO: 5.9 / 8.6,
  HAND_MARGIN_TOP: 0,
  HAND_CIRCLE_CENTER_OFFSET_Y: 6000,
  HAND_CARD_HEIGHT: 130,
  HAND_MAT_OFFSET_Y: 140,
  DECK_OFFSET_X: 140,
  DECK_OFFSET_Y: 80,
  DECK_ROTATE_Z: 30,
  DECK_CARD_HEIGHT: 120,
  CARD_HEIGHT_O: 100,
  BLOCK_OUTSIDE_OFFSET_X: 15,
} as const;

/** 棋盘中间 5x5 主区域基准包围尺寸（与原 .mat-bg flex 排布完全一致）。 */
export const MAT_BOARD_BASE_WIDTH =
  MAT_METRICS.BLOCK_WIDTH * 5 + MAT_METRICS.COL_GAP * 4; // 640
export const MAT_BOARD_BASE_HEIGHT =
  MAT_METRICS.BLOCK_HEIGHT_S * 2 +
  MAT_METRICS.BLOCK_HEIGHT_M * 3 +
  MAT_METRICS.ROW_GAP * 4; // 620

export interface ViewportProjectionParams {
  /** 决斗舞台容器宽度（px）。 */
  width: number;
  /** 决斗舞台容器高度（px）。 */
  height: number;
  /** 自适应缩放倍率 `--neos-adaptive-scale`（即公式中的 s）。 */
  scale: number;
  /** 棋盘平面绕 X 轴倾角（度），默认 0。 */
  planeRotateX?: number;
  /** 基准透视距离（px），默认 1500。 */
  perspective?: number;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface ProjectedPoint {
  /** 相对舞台左上角的屏幕横坐标（px）。 */
  u: number;
  /** 相对舞台左上角的屏幕纵坐标（px）。 */
  v: number;
  /** 相对舞台中心点的屏幕偏移 X（px）。 */
  dx: number;
  /** 相对舞台中心点的屏幕偏移 Y（px）。 */
  dy: number;
  /** 透视放大因子 k = d / (d - Z)。 */
  k: number;
  /** 透视投影前的 3D 世界坐标（已乘 scale s）。 */
  worldX: number;
  worldY: number;
  worldZ: number;
}

export interface CardPose3D {
  x: number;
  y: number;
  z: number;
  rx: number;
  ry: number;
  rz: number;
  height: number;
  subZ: number;
  hitX: number;
  hitY: number;
  deckCut: number;
  zIndex: number;
  opacity: number;
  focusScale: number;
  focusOpacity: number;
  focusFlash: number;
  focusActive: boolean;
}

export interface ProjectedBounds {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface ProjectedCardQuad {
  /** 顺时针四角屏幕坐标（相对舞台左上角）：左上、右上、右下、左下。 */
  tl: Point2D;
  tr: Point2D;
  br: Point2D;
  bl: Point2D;
  /** 卡片中心屏幕投影结果。 */
  center: ProjectedPoint;
  /** 投影后沿卡片局部宽/高方向的视觉像素尺寸（已含 s 与透视因子 k）。 */
  projectedWidth: number;
  projectedHeight: number;
  /** 相对基准卡片高度（120px）的最终屏幕缩放因子（供透明 DOM 锚点 1:1 缩放）。 */
  domScale: number;
  /** 屏幕平面旋转角（度）。 */
  rotationDeg: number;
  /** 由投影四角在屏幕上的绕向确定当前可见面。 */
  facingFront: boolean;
  /** cos(ry)，用于平滑水平透视缩放与正反切换。 */
  cosRy: number;
  /** 精确 2D 屏幕轴对齐包围盒（相对舞台左上角）。 */
  bounds: ProjectedBounds;
  /** 是否需要启用 3D 透视四边形网格（翻转或 X 轴倾斜时为 true）。 */
  needsPerspectiveMesh: boolean;
}

const DEG_TO_RAD = Math.PI / 180;

/**
 * 将决斗盘平面局部 3D 坐标 `(x, y, z)` 经由同源 `scale3d(s, s, s) rotateX(planeRotateX)`
 * 与 `perspective: d = 1500 * s` 投影至舞台屏幕坐标 `(u, v)`。
 */
export function projectPlanePoint(
  x: number,
  y: number,
  z: number,
  viewport: ViewportProjectionParams,
): ProjectedPoint {
  return projectPlanePointInto(createProjectedPoint(), x, y, z, viewport);
}

export function createProjectedPoint(): ProjectedPoint {
  return { u: 0, v: 0, dx: 0, dy: 0, k: 1, worldX: 0, worldY: 0, worldZ: 0 };
}

export function projectPlanePointInto(
  out: ProjectedPoint,
  x: number,
  y: number,
  z: number,
  viewport: ViewportProjectionParams,
): ProjectedPoint {
  const s = Math.max(0.01, viewport.scale);
  const perspective = viewport.perspective ?? MAT_METRICS.PERSPECTIVE;
  const planeRotateX = viewport.planeRotateX ?? MAT_METRICS.PLANE_ROTATE_X;

  let py = y;
  let pz = z;
  if (planeRotateX !== 0) {
    const phi = planeRotateX * DEG_TO_RAD;
    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);
    py = y * cosPhi - z * sinPhi;
    pz = y * sinPhi + z * cosPhi;
  }

  const worldX = x * s;
  const worldY = py * s;
  const worldZ = pz * s;
  const d = perspective * s;
  const denom = Math.max(1, d - worldZ);
  const k = d / denom;
  const dx = worldX * k;
  const dy = worldY * k;
  const cx = viewport.width / 2;
  const cy = viewport.height / 2;

  out.u = cx + dx;
  out.v = cy + dy;
  out.dx = dx;
  out.dy = dy;
  out.k = k;
  out.worldX = worldX;
  out.worldY = worldY;
  out.worldZ = worldZ;
  return out;
}

/** 计算与 CSS `translateZ(z + min(subZ, 100 - subZ) * 4 + 0.1)` 完全一致的有效深度值。 */
export function computeEffectiveCardZ(z: number, subZ: number): number {
  return z + Math.min(subZ, 100 - subZ) * 4 + 0.1;
}

/** 洗切时同组卡片按重叠位置的深度绘制，平放的手牌仍按扇形序号叠放。 */
export function cardDrawOrder(
  pose: CardPose3D,
  quad: ProjectedCardQuad,
  zone: number,
  shuffling: boolean,
  lifted: boolean,
  setShuffleBase = 50,
): number {
  const z = computeEffectiveCardZ(pose.z, pose.subZ);
  if (
    shuffling &&
    (zone === DUEL_CARD_ZONE.MZONE || zone === DUEL_CARD_ZONE.SZONE)
  ) {
    return setShuffleBase * 1000 + quad.center.worldZ;
  }
  if (zone === DUEL_CARD_ZONE.HAND && quad.needsPerspectiveMesh) {
    const sinRy = Math.sin(pose.ry * DEG_TO_RAD);
    if (Math.abs(sinRy) > 1e-3) {
      // 在手牌中央横坐标零处反解局部横坐标，再代回平面深度。竖直时取卡面中心。
      const a = pose.height / MAT_METRICS.DECK_CARD_HEIGHT;
      const f = quad.facingFront ? 0.5 : 0;
      const x = -(pose.x + pose.hitX) * Math.cos(pose.rz * DEG_TO_RAD);
      const u =
        Math.abs(a * quad.cosRy) < 1e-3 ? 0 : (x / a - f * sinRy) / quad.cosRy;
      return 50000 + z - u * sinRy + f * quad.cosRy;
    }
  }
  return pose.zIndex * 1000 + (lifted ? 450 : 0) + Math.round(z * 2);
}

/**
 * 将单张卡的完整 3D 姿态同源投影到舞台屏幕坐标：
 * - 返回四角点供 PixiJS 渲染（Sprite 或 PerspectiveMesh）；
 * - 返回精准中心、缩放因子、旋转角与屏幕包围盒供顶层透明 DOM 锚点 1 像素对齐。
 */
export function projectCardPose(
  pose: CardPose3D,
  viewport: ViewportProjectionParams,
  sequence = 0,
  insetRatio = 1,
  frontFaceOffset = 0.5,
): ProjectedCardQuad {
  return projectCardPoseInto(
    createProjectedCardQuad(),
    pose,
    viewport,
    sequence,
    insetRatio,
    frontFaceOffset,
  );
}

export function createProjectedCardQuad(): ProjectedCardQuad {
  return {
    tl: { x: 0, y: 0 },
    tr: { x: 0, y: 0 },
    br: { x: 0, y: 0 },
    bl: { x: 0, y: 0 },
    center: createProjectedPoint(),
    projectedWidth: 0,
    projectedHeight: 0,
    domScale: 0,
    rotationDeg: 0,
    facingFront: true,
    cosRy: 1,
    bounds: { left: 0, top: 0, width: 0, height: 0 },
    needsPerspectiveMesh: false,
  };
}

/** 复用调用方的四角和包围盒。可同时返回零卡面偏移的热区投影。 */
export function projectCardPoseInto(
  out: ProjectedCardQuad,
  pose: CardPose3D,
  viewport: ViewportProjectionParams,
  sequence = 0,
  insetRatio = 1,
  frontFaceOffset = 0.5,
  hitQuad?: ProjectedCardQuad,
): ProjectedCardQuad {
  const effectiveZ = computeEffectiveCardZ(pose.z, pose.subZ);
  const cutOffsetX =
    pose.deckCut > 0 && pose.deckCut < 1
      ? deckShuffleX(pose.deckCut, sequence, pose.y, pose.height)
      : 0;
  const tx = pose.x + pose.hitX + cutOffsetX;
  const ty = pose.y + pose.hitY;

  const a = Math.max(0, pose.height) / MAT_METRICS.DECK_CARD_HEIGHT;
  const baseH = MAT_METRICS.DECK_CARD_HEIGHT * insetRatio;
  const baseW = baseH * MAT_METRICS.CARD_RATIO;
  const halfW = baseW / 2;
  const halfH = baseH / 2;

  const ryRad = pose.ry * DEG_TO_RAD;
  const rzRad = pose.rz * DEG_TO_RAD;
  const rxRad = pose.rx * DEG_TO_RAD;

  const cosRy = Math.cos(ryRad);
  const sinRy = Math.sin(ryRad);
  const cosRz = Math.cos(rzRad);
  const sinRz = Math.sin(rzRad);
  const cosRx = Math.cos(rxRad);
  const sinRx = Math.sin(rxRad);
  const planeRx = viewport.planeRotateX ?? MAT_METRICS.PLANE_ROTATE_X;
  const needsPerspectiveMesh =
    Math.abs(sinRy) > 1e-3 ||
    Math.abs(pose.rx) > 1e-3 ||
    Math.abs(planeRx) > 1e-3;

  const zeroQuad = hitQuad ?? out;
  let facingFront = true;
  let quad = zeroQuad;
  let faceOffset = 0;
  for (;;) {
    const { tl, tr, br, bl, center, bounds } = quad;
    for (let i = 0; i < 5; i++) {
      const u = i === 4 ? 0 : i === 0 || i === 3 ? -halfW : halfW;
      const v = i === 4 ? 0 : i < 2 ? -halfH : halfH;
      // 外层二维缩放只作用于旋转后的平面坐标，局部深度仍以基准卡宽计算。
      const x1 = a * (u * cosRy + faceOffset * sinRy);
      const y1 = a * v;
      const z1 = effectiveZ - u * sinRy + faceOffset * cosRy;
      const x2 = x1 * cosRz - y1 * sinRz;
      const y2 = x1 * sinRz + y1 * cosRz;
      const x3 = x2 + tx;
      const y3 = y2 * cosRx - z1 * sinRx + ty;
      const z3 = y2 * sinRx + z1 * cosRx;
      projectPlanePointInto(center, x3, y3, z3, viewport);
      if (i < 4) {
        const point = i === 0 ? tl : i === 1 ? tr : i === 2 ? br : bl;
        point.x = center.u;
        point.y = center.v;
      }
    }

    if (faceOffset === 0) {
      // 屏幕纵轴向下，正面积为正面。偏轴时换面时刻不一定在九十度。
      const area =
        (tr.x - tl.x) * (bl.y - tl.y) - (tr.y - tl.y) * (bl.x - tl.x);
      facingFront = Math.abs(area) <= 1e-4 ? cosRy >= 0 : area > 0;
      if (!facingFront) {
        swapProjectedPoints(tl, tr);
        swapProjectedPoints(br, bl);
      }
      if (facingFront && frontFaceOffset !== 0 && quad === out) {
        faceOffset = frontFaceOffset;
        continue;
      }
    }

    const minX = Math.min(tl.x, tr.x, br.x, bl.x);
    const minY = Math.min(tl.y, tr.y, br.y, bl.y);
    bounds.left = minX;
    bounds.top = minY;
    bounds.width = Math.max(0, Math.max(tl.x, tr.x, br.x, bl.x) - minX);
    bounds.height = Math.max(0, Math.max(tl.y, tr.y, br.y, bl.y) - minY);

    const domScale = a * (Math.max(0.01, viewport.scale) * center.k);
    quad.domScale = domScale;
    quad.projectedWidth = baseW * domScale;
    quad.projectedHeight = baseH * domScale;
    quad.rotationDeg = pose.rz;
    quad.facingFront = facingFront;
    quad.cosRy = cosRy;
    quad.needsPerspectiveMesh = needsPerspectiveMesh;

    if (quad === out) return out;
    if (!facingFront || frontFaceOffset === 0) {
      copyProjectedCardQuad(out, quad);
      return out;
    }
    quad = out;
    faceOffset = frontFaceOffset;
  }
}

function swapProjectedPoints(a: Point2D, b: Point2D): void {
  const x = a.x;
  const y = a.y;
  a.x = b.x;
  a.y = b.y;
  b.x = x;
  b.y = y;
}

function copyProjectedCardQuad(
  out: ProjectedCardQuad,
  quad: ProjectedCardQuad,
) {
  Object.assign(out.tl, quad.tl);
  Object.assign(out.tr, quad.tr);
  Object.assign(out.br, quad.br);
  Object.assign(out.bl, quad.bl);
  Object.assign(out.center, quad.center);
  Object.assign(out.bounds, quad.bounds);
  out.domScale = quad.domScale;
  out.projectedWidth = quad.projectedWidth;
  out.projectedHeight = quad.projectedHeight;
  out.rotationDeg = quad.rotationDeg;
  out.facingFront = quad.facingFront;
  out.cosRy = quad.cosRy;
  out.needsPerspectiveMesh = quad.needsPerspectiveMesh;
}

export interface HitSurfaceCompensation {
  /** 内层 .hitSurface 相对 .cardAnchor 局部坐标系的 X 补偿平移（px）。 */
  hitTx: number;
  /** 内层 .hitSurface 相对 .cardAnchor 局部坐标系的 Y 补偿平移（px）。 */
  hitTy: number;
  /** 内层 .hitSurface 的透视放大补偿倍率（对应 quad.center.k）。 */
  hitScale: number;
}

/**
 * 计算内层透明热区 `.hitSurface` 的 3D 透视补偿参数：
 * - 外层 `.cardAnchor` 严格保持平面 `translate(tx, ty) rotateZ(rz) scale(height / 120)` 不变；
 * - 将非零 Z 卡片（卡组顶卡 z=39~59、聚焦卡 z=55、攻击抬升卡 z=200）的透视屏幕偏移差
 *   `(quad.center.dx - s*tx, quad.center.dy - s*ty)` 折算掉外层已有的 `--neos-adaptive-scale`、
 *   `scale(height / 120)` 与 `rotateZ(rz)`，同透视放大倍率 `quad.center.k` 一并驱动 `.hitSurface`，
 *   使 `.hitSurface` 的屏幕四角包围盒与 Canvas 投射出的卡面严格 1:1 重合。
 */
export function computeHitSurfaceCompensation(
  pose: CardPose3D,
  viewport: ViewportProjectionParams,
  sequence = 0,
  precomputedQuad?: ProjectedCardQuad,
): HitSurfaceCompensation {
  return computeHitSurfaceCompensationInto(
    { hitTx: 0, hitTy: 0, hitScale: 1 },
    pose,
    viewport,
    sequence,
    precomputedQuad,
  );
}

export function computeHitSurfaceCompensationInto(
  out: HitSurfaceCompensation,
  pose: CardPose3D,
  viewport: ViewportProjectionParams,
  sequence: number,
  precomputedQuad?: ProjectedCardQuad,
): HitSurfaceCompensation {
  const quad =
    precomputedQuad ?? projectCardPose(pose, viewport, sequence, 0.96, 0);
  const s = Math.max(0.01, viewport.scale);
  const baseScale = Math.max(0, pose.height / MAT_METRICS.DECK_CARD_HEIGHT);
  const denom = s * baseScale;
  if (denom <= 1e-6) {
    out.hitTx = out.hitTy = 0;
    out.hitScale = 1;
    return out;
  }

  const cutOffsetX =
    pose.deckCut > 0 && pose.deckCut < 1
      ? deckShuffleX(pose.deckCut, sequence, pose.y, pose.height)
      : 0;
  const tx = pose.x + pose.hitX + cutOffsetX;
  const ty = pose.y + pose.hitY;

  const deltaScreenX = quad.center.dx - s * tx;
  const deltaScreenY = quad.center.dy - s * ty;

  const ux = deltaScreenX / denom;
  const uy = deltaScreenY / denom;
  const rzRad = pose.rz * DEG_TO_RAD;
  const cosRz = Math.cos(rzRad);
  const sinRz = Math.sin(rzRad);

  out.hitTx = ux * cosRz + uy * sinRz;
  out.hitTy = -ux * sinRz + uy * cosRz;
  out.hitScale = quad.center.k;
  return out;
}

export interface StaticCardPoseCardLike {
  readonly code: number;
  readonly location: {
    readonly controller: number;
    readonly zone: number;
    readonly sequence: number;
    readonly position: number;
    readonly is_overlay?: boolean;
  };
}

export interface StaticCardPoseContext {
  readonly isMe: (controller: number) => boolean;
  readonly handCount: number;
  readonly isCoarsePointer: boolean;
  readonly extraStackIndex?: number;
  readonly deckReserved: boolean;
}

/** 己方静止手牌悬停或打开动作菜单时的平面微上浮与透视抬升量。 */
export const HAND_HOVER_LIFT_Y = 9;
export const HAND_HOVER_LIFT_Z = 10;

/**
 * 计算己方静止手牌悬停/打开动作菜单时的同源 3D 视觉位姿（供 Canvas 渲染与透明热区同步复用）。
 */
export function computeHoveredHandVisualPose(
  pose: CardPose3D,
  lift = HAND_HOVER_LIFT_Y,
): CardPose3D {
  return computeHoveredHandVisualPoseInto(createCardPose3D(), pose, lift);
}

export function computeHoveredHandVisualPoseInto(
  out: CardPose3D,
  pose: CardPose3D,
  lift = HAND_HOVER_LIFT_Y,
): CardPose3D {
  if (out !== pose) Object.assign(out, pose);
  out.y -= lift;
  out.z += HAND_HOVER_LIFT_Z * (lift / HAND_HOVER_LIFT_Y);
  return out;
}

/**
 * 计算卡片发动效果期间（enter + hold + leave）的卡面强光泛白闪烁脉冲包络 [0..1]：
 * 与原版 CSS `@keyframes focus`（0% -> 0, 50% -> 1, 100% -> 0, ease-in-out）严格等价。
 */
export function computeFocusFlashPulse(
  elapsedMs: number,
  durationMs: number,
): number {
  if (durationMs <= 0) return 0;
  const u = Math.max(0, Math.min(1, elapsedMs / durationMs));
  return 0.5 * (1 - Math.cos(2 * Math.PI * u));
}

/**
 * 常规非重建态下同步同区域静止卡片的堆叠层级与手牌公开朝向：
 * - 严格对齐原版 `Card/index.tsx:160-170`；
 * - 绝不瞬移覆写 `MZONE / SZONE` 的 `ry / rz / height`，保留反转召唤与表示形式变更的 3D 动画起点。
 */
export function syncIdleRestingPoseInPlace(
  targetPose: CardPose3D,
  staticPose: CardPose3D,
  params: {
    readonly zone: number;
    readonly sequence: number;
    readonly isOverlay: boolean;
    readonly stackIndex: number;
    readonly deckReservedChanged: boolean;
  },
): boolean {
  if (params.isOverlay) return false;
  const { zone, sequence, stackIndex, deckReservedChanged } = params;
  if (zone === DUEL_CARD_ZONE.GRAVE || zone === DUEL_CARD_ZONE.REMOVED) {
    targetPose.zIndex = sequence;
    return true;
  }
  if (zone === DUEL_CARD_ZONE.DECK || zone === DUEL_CARD_ZONE.EXTRA) {
    targetPose.z = stackIndex;
    targetPose.zIndex = stackIndex;
    if (zone === DUEL_CARD_ZONE.DECK && deckReservedChanged) {
      targetPose.ry = staticPose.ry;
    }
    return true;
  }
  if (zone === DUEL_CARD_ZONE.HAND) {
    targetPose.x = staticPose.x;
    targetPose.y = staticPose.y;
    targetPose.z = staticPose.z;
    targetPose.rx = staticPose.rx;
    targetPose.ry = staticPose.ry;
    targetPose.rz = staticPose.rz;
    targetPose.height = staticPose.height;
    targetPose.zIndex = staticPose.zIndex;
    return true;
  }
  // MZONE / SZONE 等场上区域绝不在 syncCardStore 中直接覆写位姿，交由 callCardMove 缓动驱动。
  return false;
}

/** 创建默认静止 3D 姿态（字段完整，避免隐藏类退化）。 */
export function createCardPose3D(partial?: Partial<CardPose3D>): CardPose3D {
  return {
    x: 0,
    y: 0,
    z: 0,
    rx: 0,
    ry: 0,
    rz: 0,
    height: MAT_METRICS.DECK_CARD_HEIGHT,
    subZ: 0,
    hitX: 0,
    hitY: 0,
    deckCut: 0,
    zIndex: 0,
    opacity: 1,
    focusScale: 1,
    focusOpacity: 0,
    focusFlash: 0,
    focusActive: false,
    ...partial,
  };
}

/**
 * 计算与原版 springs（moveToGround / moveToHand / moveToDeck / moveToOutside / moveToToken）
 * 严格 1:1 一致的卡片静止目标姿态。
 */
export function computeStaticCardPose(
  card: StaticCardPoseCardLike,
  ctx: StaticCardPoseContext,
): CardPose3D {
  const { controller, zone, sequence, position, is_overlay } = card.location;
  const own = ctx.isMe(controller);
  const {
    BLOCK_WIDTH,
    BLOCK_HEIGHT_M,
    BLOCK_HEIGHT_S,
    CARD_RATIO,
    COL_GAP,
    ROW_GAP,
    BLOCK_OUTSIDE_OFFSET_X,
    CARD_HEIGHT_O,
    HAND_MARGIN_TOP,
    HAND_CARD_HEIGHT,
    HAND_CIRCLE_CENTER_OFFSET_Y,
    HAND_MAT_OFFSET_Y,
    DECK_OFFSET_X,
    DECK_OFFSET_Y,
    DECK_ROTATE_Z,
    DECK_CARD_HEIGHT,
  } = MAT_METRICS;

  const faceup = isCardRestingFaceup({
    zone,
    position,
    code: card.code,
    deckReserved: zone === DUEL_CARD_ZONE.DECK ? ctx.deckReserved : false,
  });
  const ry = faceup ? 0 : 180;

  switch (zone) {
    case DUEL_CARD_ZONE.MZONE:
    case DUEL_CARD_ZONE.SZONE: {
      let height: number =
        zone === DUEL_CARD_ZONE.SZONE ? BLOCK_HEIGHT_S : BLOCK_HEIGHT_M;
      let x = 0;
      let y = 0;
      if (zone === DUEL_CARD_ZONE.SZONE) {
        if (sequence === 5) {
          height = CARD_HEIGHT_O;
          x = -(
            BLOCK_WIDTH * 2.5 +
            COL_GAP * 2 +
            BLOCK_OUTSIDE_OFFSET_X +
            CARD_HEIGHT_O * CARD_RATIO * 0.5
          );
          y = ROW_GAP + BLOCK_HEIGHT_M + (BLOCK_HEIGHT_M - CARD_HEIGHT_O) / 2;
        } else {
          x = (sequence - 2) * (BLOCK_WIDTH + COL_GAP);
          y =
            2 * (BLOCK_HEIGHT_M + ROW_GAP) -
            (BLOCK_HEIGHT_M - BLOCK_HEIGHT_S) / 2;
        }
      } else {
        if (sequence > 4) {
          x = (sequence > 5 ? 1 : -1) * (BLOCK_WIDTH + COL_GAP);
          y = 0;
        } else {
          x = (sequence - 2) * (BLOCK_WIDTH + COL_GAP);
          y = BLOCK_HEIGHT_M + ROW_GAP;
        }
      }
      if (!own) {
        x = -x;
        y = -y;
      }
      const defence = isDefensePosition(position);
      height = defence ? BLOCK_WIDTH : height;
      const rz = (own ? 0 : 180) + (defence ? -90 : 0);
      return createCardPose3D({
        x,
        y,
        z: 0,
        ry,
        rz,
        height,
        zIndex: is_overlay ? 1 : 3,
        opacity: is_overlay ? 0 : 1,
      });
    }

    case DUEL_CARD_ZONE.HAND: {
      const handCircleCenterY =
        BLOCK_HEIGHT_M +
        BLOCK_HEIGHT_S +
        2 * ROW_GAP +
        (HAND_MARGIN_TOP + HAND_CARD_HEIGHT + HAND_CIRCLE_CENTER_OFFSET_Y);
      const handCardWidth = CARD_RATIO * HAND_CARD_HEIGHT;
      const theta =
        2 *
        Math.atan(
          handCardWidth / 2 / (HAND_CIRCLE_CENTER_OFFSET_Y + HAND_CARD_HEIGHT),
        ) *
        0.9;
      const handsLength = Math.max(1, ctx.handCount);
      const spacing = ctx.isCoarsePointer
        ? theta * Math.min(1, 9 / Math.max(1, handsLength - 1))
        : theta;
      const angle = (sequence - (handsLength - 1) / 2) * spacing;
      const r = HAND_CIRCLE_CENTER_OFFSET_Y + HAND_CARD_HEIGHT / 2;
      const negativeX = Math.sin(angle) * r;
      const negativeY = Math.cos(angle) * r + HAND_CARD_HEIGHT / 2;
      const x = negativeX * (own ? 1 : -1);
      const y = handCircleCenterY - negativeY + HAND_MAT_OFFSET_Y;
      const rzDeg = (angle * 180) / Math.PI;
      return createCardPose3D({
        x: own ? x : -x,
        y: own ? y : -y,
        z: sequence + 5,
        rz: own ? rzDeg : 180 - rzDeg,
        ry,
        height: HAND_CARD_HEIGHT,
        zIndex: sequence,
      });
    }

    case DUEL_CARD_ZONE.DECK:
    case DUEL_CARD_ZONE.EXTRA: {
      const rightX = DECK_OFFSET_X + 2 * (BLOCK_WIDTH + COL_GAP);
      const leftX = -rightX;
      const bottomY = DECK_OFFSET_Y + 2 * BLOCK_HEIGHT_M + 2 * ROW_GAP;
      const topY = -bottomY;
      let x = own ? rightX : leftX;
      const y = own ? bottomY : topY;
      if (zone === DUEL_CARD_ZONE.EXTRA) {
        x = own ? leftX : rightX;
      }
      let rz = zone === DUEL_CARD_ZONE.EXTRA ? DECK_ROTATE_Z : -DECK_ROTATE_Z;
      rz += own ? 0 : 180;
      const z =
        zone === DUEL_CARD_ZONE.EXTRA
          ? ctx.extraStackIndex ?? sequence
          : sequence;
      return createCardPose3D({
        x,
        y,
        z,
        rz,
        ry,
        height: DECK_CARD_HEIGHT,
        zIndex: z,
      });
    }

    case DUEL_CARD_ZONE.GRAVE:
    case DUEL_CARD_ZONE.REMOVED: {
      let x =
        BLOCK_WIDTH * 2.5 +
        COL_GAP * 2 +
        BLOCK_OUTSIDE_OFFSET_X +
        CARD_HEIGHT_O * CARD_RATIO * 0.5;
      let y = ROW_GAP + BLOCK_HEIGHT_M + (BLOCK_HEIGHT_M - CARD_HEIGHT_O) / 2;
      if (zone === DUEL_CARD_ZONE.REMOVED) y -= ROW_GAP + CARD_HEIGHT_O;
      if (!own) {
        x = -x;
        y = -y;
      }
      return createCardPose3D({
        x,
        y,
        z: 0,
        rz: own ? 0 : 180,
        ry,
        height: CARD_HEIGHT_O,
        zIndex: sequence,
      });
    }

    case DUEL_CARD_ZONE.TZONE:
    default:
      return createCardPose3D({
        height: 0,
        opacity: 0,
        zIndex: 0,
      });
  }
}

export type BoardZoneVisualKind =
  | "mzone"
  | "szone"
  | "extra-monster"
  | "field"
  | "grave"
  | "removed"
  | "deck"
  | "extra-deck";

export interface BoardZoneGeometry {
  readonly id: string;
  readonly kind: BoardZoneVisualKind;
  readonly zone: number;
  readonly zoneName: string;
  readonly controller: number;
  readonly sequence?: number;
  readonly isMeSide: boolean;
  /** 平面坐标系中的格子中心 X/Y。 */
  readonly x: number;
  readonly y: number;
  /** 平面坐标系中的未旋转宽高。 */
  readonly width: number;
  readonly height: number;
  /** 平面坐标系中的旋转角（度）。 */
  readonly rotationDeg: number;
}

/**
 * 生成全部 24 个棋盘格子的同源几何描述符（供 Pixi 底座渲染与透明 DOM 选区锚点共用）。
 */
export function computeBoardZoneGeometries(
  meController: number,
): BoardZoneGeometry[] {
  const opController = meController === 0 ? 1 : 0;
  const {
    BLOCK_WIDTH: bw,
    BLOCK_HEIGHT_M: bm,
    BLOCK_HEIGHT_S: bs,
    COL_GAP: cg,
    ROW_GAP: rg,
    BLOCK_OUTSIDE_OFFSET_X: ox,
    CARD_HEIGHT_O: ho,
    CARD_RATIO: ratio,
    DECK_OFFSET_X: dx,
    DECK_OFFSET_Y: dy,
    DECK_ROTATE_Z: drz,
    DECK_CARD_HEIGHT: dh,
  } = MAT_METRICS;

  const zones: BoardZoneGeometry[] = [];
  const szoneY = 2 * (bm + rg) - (bm - bs) / 2;
  const mzoneY = bm + rg;
  const outsideW = ho * ratio;
  const outsideX = bw * 2.5 + cg * 2 + ox + outsideW / 2;
  const graveY = rg + bm + (bm - ho) / 2;
  const removedY = graveY - rg - ho;
  const deckW = dh * ratio;
  const deckX = dx + 2 * (bw + cg);
  const deckY = dy + 2 * bm + 2 * rg;

  // 1. 对方魔陷区 5 格
  for (let seq = 0; seq < 5; seq++) {
    zones.push({
      id: `SZONE-${opController}-${seq}`,
      kind: "szone",
      zone: DUEL_CARD_ZONE.SZONE,
      zoneName: "SZONE",
      controller: opController,
      sequence: seq,
      isMeSide: false,
      x: -(seq - 2) * (bw + cg) || 0,
      y: -szoneY,
      width: bw,
      height: bs,
      rotationDeg: 0,
    });
  }
  // 2. 对方主怪兽区 5 格
  for (let seq = 0; seq < 5; seq++) {
    zones.push({
      id: `MZONE-${opController}-${seq}`,
      kind: "mzone",
      zone: DUEL_CARD_ZONE.MZONE,
      zoneName: "MZONE",
      controller: opController,
      sequence: seq,
      isMeSide: false,
      x: -(seq - 2) * (bw + cg) || 0,
      y: -mzoneY,
      width: bw,
      height: bm,
      rotationDeg: 0,
    });
  }
  // 3. 共享额外怪兽区 2 格（协议归属以 meController 的 sequence 5/6 标注，与 BgExtraRow 一致）
  for (let i = 0; i < 2; i++) {
    const seq = i + 5;
    zones.push({
      id: `MZONE-EMZ-${seq}`,
      kind: "extra-monster",
      zone: DUEL_CARD_ZONE.MZONE,
      zoneName: "MZONE",
      controller: meController,
      sequence: seq,
      isMeSide: true,
      x: (i === 0 ? -1 : 1) * (bw + cg),
      y: 0,
      width: bw,
      height: bm,
      rotationDeg: 0,
    });
  }
  // 4. 我方主怪兽区 5 格
  for (let seq = 0; seq < 5; seq++) {
    zones.push({
      id: `MZONE-${meController}-${seq}`,
      kind: "mzone",
      zone: DUEL_CARD_ZONE.MZONE,
      zoneName: "MZONE",
      controller: meController,
      sequence: seq,
      isMeSide: true,
      x: (seq - 2) * (bw + cg),
      y: mzoneY,
      width: bw,
      height: bm,
      rotationDeg: 0,
    });
  }
  // 5. 我方魔陷区 5 格
  for (let seq = 0; seq < 5; seq++) {
    zones.push({
      id: `SZONE-${meController}-${seq}`,
      kind: "szone",
      zone: DUEL_CARD_ZONE.SZONE,
      zoneName: "SZONE",
      controller: meController,
      sequence: seq,
      isMeSide: true,
      x: (seq - 2) * (bw + cg),
      y: szoneY,
      width: bw,
      height: bs,
      rotationDeg: 0,
    });
  }
  // 6. 双方外围 5 格（除外、墓地、场地、主卡组、额外卡组） -> 共 22 + 10 = 32 格（其中 24 个可交互/标准槽）
  for (const isMeSide of [true, false]) {
    const sign = isMeSide ? 1 : -1;
    const controller = isMeSide ? meController : opController;
    const baseRot = isMeSide ? 0 : 180;

    zones.push({
      id: `REMOVED-${controller}`,
      kind: "removed",
      zone: DUEL_CARD_ZONE.REMOVED,
      zoneName: "REMOVED",
      controller,
      isMeSide,
      x: sign * outsideX,
      y: sign * removedY,
      width: outsideW,
      height: ho,
      rotationDeg: baseRot,
    });
    zones.push({
      id: `GRAVE-${controller}`,
      kind: "grave",
      zone: DUEL_CARD_ZONE.GRAVE,
      zoneName: "GRAVE",
      controller,
      isMeSide,
      x: sign * outsideX,
      y: sign * graveY,
      width: outsideW,
      height: ho,
      rotationDeg: baseRot,
    });
    zones.push({
      id: `FIELD-${controller}`,
      kind: "field",
      zone: DUEL_CARD_ZONE.SZONE,
      zoneName: "SZONE",
      controller,
      sequence: 5,
      isMeSide,
      x: -sign * outsideX,
      y: sign * graveY,
      width: outsideW,
      height: ho,
      rotationDeg: baseRot,
    });
    zones.push({
      id: `DECK-${controller}`,
      kind: "deck",
      zone: DUEL_CARD_ZONE.DECK,
      zoneName: "DECK",
      controller,
      isMeSide,
      x: sign * deckX,
      y: sign * deckY,
      width: deckW,
      height: dh,
      rotationDeg: baseRot - drz,
    });
    zones.push({
      id: `EXTRA-${controller}`,
      kind: "extra-deck",
      zone: DUEL_CARD_ZONE.EXTRA,
      zoneName: "EXTRA",
      controller,
      isMeSide,
      x: -sign * deckX,
      y: sign * deckY,
      width: deckW,
      height: dh,
      rotationDeg: baseRot + drz,
    });
  }

  return zones;
}

/**
 * 与 ZoneCounts/index.module.scss 严格对齐的牌堆数量角标平面坐标（支持竖屏紧凑布局）。
 */
export function computeZoneCountPlanePoint(
  zone: number,
  isMeSide: boolean,
  isPortrait: boolean,
): Point2D {
  const {
    BLOCK_WIDTH: bw,
    BLOCK_HEIGHT_M: bm,
    COL_GAP: cg,
    ROW_GAP: rg,
    BLOCK_OUTSIDE_OFFSET_X: ox,
    CARD_HEIGHT_O: ho,
    CARD_RATIO: ratio,
    DECK_OFFSET_X: dx,
    DECK_OFFSET_Y: dy,
    DECK_CARD_HEIGHT: dh,
  } = MAT_METRICS;
  const dir = isMeSide ? 1 : -1;
  const outsideX = 2.5 * bw + 2 * cg + ox + ho * ratio;
  const outsideY = rg + bm + (bm - ho) / 2;

  if (zone === DUEL_CARD_ZONE.GRAVE) {
    return { x: dir * (outsideX + 24), y: dir * outsideY };
  }
  if (zone === DUEL_CARD_ZONE.REMOVED) {
    return { x: dir * (outsideX + 24), y: dir * (outsideY - rg - ho) };
  }
  const deckBaseX = isPortrait
    ? dx + 2 * (bw + cg) + 32
    : dx + 2 * (bw + cg) + dh * 0.5 + 10;
  const deckBaseY = isPortrait
    ? dy + 2 * (bm + rg) - 78
    : dy + 2 * (bm + rg) - dh / 3;
  if (zone === DUEL_CARD_ZONE.EXTRA) {
    return { x: dir * -deckBaseX, y: dir * deckBaseY };
  }
  return { x: dir * deckBaseX, y: dir * deckBaseY };
}

export interface AnchorBucketCardLike {
  readonly uuid: string;
  readonly location: {
    readonly controller: number;
    readonly zone: number;
    readonly sequence: number;
    readonly is_overlay?: boolean;
  };
  readonly idleInteractivities: readonly unknown[];
  readonly selectInfo: {
    readonly selectable: boolean;
    readonly selected: boolean;
  };
}

export interface AnchorBucketOptions {
  readonly stackSizes: ReadonlyMap<string, number>;
  readonly extraStackIndices: ReadonlyMap<string, number>;
  /** 正在播放动画（聚焦/确认/洗切/移卡/破坏/超量吸入）的卡片 UUID。 */
  readonly activeAnimationUuids?: ReadonlySet<string>;
  /** 携带可见连锁标或关系角标的卡片 UUID。 */
  readonly badgedUuids?: ReadonlySet<string>;
}

export interface AnchorCardBuckets<T extends AnchorBucketCardLike> {
  /** 挂载真实屏幕包围盒、可交互点击/悬停/键盘聚焦的锚点卡片集合。 */
  interactive: T[];
  /** 其余纯静态无操作牌堆底卡/隐藏超量素材/TZONE，输出 display:none 空节点。 */
  passive: T[];
}

const STACK_ZONES = new Set<number>([
  DUEL_CARD_ZONE.DECK,
  DUEL_CARD_ZONE.EXTRA,
  DUEL_CARD_ZONE.GRAVE,
  DUEL_CARD_ZONE.REMOVED,
]);

/**
 * 强制审计补丁 A · 动态提权透明交互锚点分类器：
 * 满足以下任一条件即进入 `interactive`（真实屏幕包围盒可交互锚点）：
 * 1. 场上非超量卡（MZONE / SZONE）或手牌（HAND）；
 * 2. 8 个牌堆各自的栈顶代表卡；
 * 3. 任何满足 `idleInteractivities.length > 0 || selectInfo.selectable || selectInfo.selected` 的牌堆内可操作卡；
 * 4. 正在播放动画或携带可见徽章的卡片。
 * 其余纯静态底卡进入 `passive`（`display: none` 0 LayoutObject 占位，保持 DOM 统计 100% 兼容）。
 */
export function selectAnchorCardBuckets<T extends AnchorBucketCardLike>(
  cards: readonly T[],
  options: AnchorBucketOptions,
): AnchorCardBuckets<T> {
  const { stackSizes, extraStackIndices, activeAnimationUuids, badgedUuids } =
    options;
  const interactive: T[] = [];
  const passive: T[] = [];

  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const { controller, zone, sequence, is_overlay } = card.location;
    const isActionable =
      card.idleInteractivities.length > 0 ||
      card.selectInfo.selectable ||
      card.selectInfo.selected;
    const isAnimating = activeAnimationUuids?.has(card.uuid) ?? false;
    const isBadged = badgedUuids?.has(card.uuid) ?? false;

    if (is_overlay || zone === DUEL_CARD_ZONE.TZONE) {
      if (isAnimating) {
        interactive.push(card);
      } else {
        passive.push(card);
      }
      continue;
    }

    if (
      zone === DUEL_CARD_ZONE.MZONE ||
      zone === DUEL_CARD_ZONE.SZONE ||
      zone === DUEL_CARD_ZONE.HAND
    ) {
      interactive.push(card);
      continue;
    }

    if (STACK_ZONES.has(zone)) {
      const stackSize = stackSizes.get(`${controller}-${zone}`) ?? 0;
      const stackIndex =
        zone === DUEL_CARD_ZONE.EXTRA
          ? extraStackIndices.get(card.uuid) ?? sequence
          : sequence;
      // 主卡组保留栈顶 3 张锚点（兼容连续多卡错峰抽卡与 3 层洗切动画不卸载节点），其余牌堆保留栈顶 1 张 + 可操作/动画卡。
      const topWindow = zone === DUEL_CARD_ZONE.DECK ? 3 : 1;
      const isStackTop = stackSize > 0 && stackIndex >= stackSize - topWindow;
      if (isStackTop || isActionable || isAnimating || isBadged) {
        interactive.push(card);
      } else {
        passive.push(card);
      }
      continue;
    }

    passive.push(card);
  }

  return { interactive, passive };
}
