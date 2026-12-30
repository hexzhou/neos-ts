import { subscribe } from "valtio";

import { getCardImgUrl, ygopro } from "@/api";
import { isExtraDeckCard } from "@/common";
import { eventbus, Task } from "@/infra";
import { duelAnimation, duelDuration } from "@/infra/duelAnimation";
import { preloadDuelCardCodes } from "@/infra/duelImageWarmup";
import {
  type CardAttackOptions,
  type CardConfirmOptions,
  type CardFocusOptions,
  type CardHitOptions,
  type CardMoveOptions,
  type CardShuffleOptions,
  mountedCards,
  registerDuelPresentation,
} from "@/infra/duelPresentationBus";
import { defaultNow } from "@/infra/packetLookahead";
import { presentationDelay } from "@/infra/presentationDelay";
import { registerPresentationSettlement } from "@/infra/presentationSettlement";
import {
  isRebuilding,
  isSettlingReplayPresentation,
  replayDuration,
} from "@/infra/replayPresentation";
import { cardStore, type CardType, isMe, matStore } from "@/stores";
import { appearanceStore, sleeveUrl } from "@/stores/appearanceStore";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { settingStore } from "@/stores/settingStore";

import { deckShuffleProgress, deckShuffleX } from "../Card/springs/deckShuffle";
import { handShufflePath } from "../Card/springs/handShuffle";
import { outsidePoint } from "../Card/springs/moveToOutside";
import { setShufflePath } from "../Card/springs/setShuffle";
import { confirmStackPose } from "../confirmGeometry";
import { directAttackPoint, fieldPoint } from "../fieldGeometry";
import { computeBoardStackMetrics } from "../ZoneCounts/perfHelpers";
import { HandHoverMotion } from "./handHoverMotion";
import {
  type CardPose3D,
  computeFocusFlashPulse,
  computeHitSurfaceCompensationInto,
  computeHoveredHandVisualPoseInto,
  computeStaticCardPose,
  createCardPose3D,
  createProjectedCardQuad,
  MAT_METRICS,
  projectCardPoseInto,
  type ProjectedCardQuad,
  syncIdleRestingPoseInPlace,
  type ViewportProjectionParams,
} from "./projection";

const { DECK, EXTRA, GRAVE, HAND, MZONE, REMOVED, SZONE, TZONE } =
  ygopro.CardZone;

type EasingFn = (t: number) => number;

const EASINGS = {
  linear: (t: number) => t,
  easeOutSine: (t: number) => Math.sin((t * Math.PI) / 2),
  easeInOutSine: (t: number) => -(Math.cos(Math.PI * t) - 1) / 2,
  easeInQuad: (t: number) => t * t,
  easeOutQuad: (t: number) => 1 - (1 - t) * (1 - t),
  easeInCubic: (t: number) => t * t * t,
  easeOutCubic: (t: number) => 1 - (1 - t) ** 3,
  easeInOutCubic: (t: number) =>
    t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2,
} as const;

type NumericPoseKey = Exclude<keyof CardPose3D, "focusActive">;

interface TweenClock {
  elapsed: number;
  lastTick: number;
  duration: number;
}

function advanceTween(
  clock: TweenClock,
  now: number,
  clampDelta: boolean,
): number {
  const dt = Math.max(0, now - clock.lastTick);
  clock.lastTick = now;
  clock.elapsed += clampDelta ? Math.min(64, dt) : dt;
  return Math.min(1, clock.elapsed / clock.duration);
}

interface ActiveTween extends TweenClock {
  keys: NumericPoseKey[];
  from: Partial<Record<NumericPoseKey, number>>;
  to: Partial<Record<NumericPoseKey, number>>;
  easings: Record<NumericPoseKey, EasingFn>;
  resolve: () => void;
}

interface ActiveHitTween extends TweenClock {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  easing: EasingFn;
  resolve: () => void;
}

export interface CardAnimationFlags {
  presenting: boolean;
  confirming: boolean;
  confirmSpread: boolean;
  focusing: boolean;
  shuffling: boolean;
  attacking: boolean;
  overlayAnimation: CardMoveOptions["overlayAnimation"];
  hiddenByDestruction: boolean;
}

export interface DestructionVisualState {
  readonly uuid: string;
  stage: "break" | "travel" | "land";
  progress: number;
  source: CardPose3D;
  imageUrl: string;
  faceup: boolean;
  target?: { x: number; y: number };
  banished: boolean;
}

interface ActiveDestructionTween {
  state: DestructionVisualState;
  startedAt: number;
  duration: number;
  resolve: () => void;
}

interface FocusJob {
  controller: AbortController;
  started: boolean;
  leaving: boolean;
}

interface CardMotionEntry {
  uuid: string;
  pose: CardPose3D;
  flags: CardAnimationFlags;
  deckShuffling: boolean;
  entering: boolean;
  propEasings: Record<NumericPoseKey, EasingFn>;
  queue: Promise<void>;
  pendingPresentCount: number;
  activeTween: ActiveTween | null;
  activeHitTween: ActiveHitTween | null;
  activeAborts: Set<AbortController>;
  focusFlashStartedAt: number;
  focusFlashDuration: number;
  lastZone: number;
  card: CardType;
  handHover?: HandHoverMotion;
  resting?: RestingCardPose;
  projection?: CardProjectionCache;
}

interface AnchorStyle {
  transform?: string;
  zIndex?: number;
}

export interface DomAnchorParts {
  hitSurface?: HTMLElement | null;
  linkArrows?: SVGSVGElement | null;
  chainMarkers?: HTMLElement | null;
  fieldInfo?: HTMLElement | null;
}

interface DomAnchor extends DomAnchorParts {
  element: HTMLElement;
  x?: number;
  y?: number;
  hitX?: number;
  hitY?: number;
  hitScale?: number;
  height?: number;
  angle?: number;
  infoAngle?: number;
  infoHeight?: number;
  depth?: number;
  flip?: number;
  facing?: string;
  hovered?: boolean;
  // 与渲染器复用同一份投影，停留帧无需生成任何 DOM 样式字符串。
  projection?: CardProjectionCache;
  projectionVersion?: number;
  zIndex?: number;
}

interface RestingCardPose {
  pose: CardPose3D;
  zone: number;
  sequence: number;
  position: number;
  own: boolean;
  overlay: boolean;
  knownHand: boolean;
  handCount: number;
  coarsePointer: boolean;
  extraStackIndex?: number;
  deckReserved: boolean;
}

/** 卡面和热区共用一次投影，动画器与渲染器可读取同一帧的结果。 */
class CardProjectionCache {
  version = 0;
  readonly canvas = createProjectedCardQuad();
  readonly anchor = createProjectedCardQuad();
  private readonly pose = createCardPose3D();
  private viewport?: ViewportProjectionParams;
  private sequence = -1;

  update(
    pose: CardPose3D,
    viewport: ViewportProjectionParams,
    sequence: number,
  ): void {
    const previous = this.pose;
    if (
      this.viewport === viewport &&
      this.sequence === sequence &&
      previous.x === pose.x &&
      previous.y === pose.y &&
      previous.z === pose.z &&
      previous.rx === pose.rx &&
      previous.ry === pose.ry &&
      previous.rz === pose.rz &&
      previous.height === pose.height &&
      previous.subZ === pose.subZ &&
      previous.hitX === pose.hitX &&
      previous.hitY === pose.hitY &&
      previous.deckCut === pose.deckCut
    )
      return;

    this.version++;
    this.viewport = viewport;
    this.sequence = sequence;
    Object.assign(previous, pose);
    projectCardPoseInto(
      this.canvas,
      pose,
      viewport,
      sequence,
      0.96,
      0.5,
      this.anchor,
    );
  }
}

const DEFAULT_FLAGS: Readonly<CardAnimationFlags> = Object.freeze({
  presenting: false,
  confirming: false,
  confirmSpread: false,
  focusing: false,
  shuffling: false,
  attacking: false,
  overlayAnimation: undefined,
  hiddenByDestruction: false,
});

function shouldSkipAnimation(): boolean {
  return (
    (typeof document !== "undefined" && document.hidden) ||
    isRebuilding() ||
    isSettlingReplayPresentation() ||
    !settingStore.animation.enabled
  );
}

function getCardBackUrl(card: CardType): string {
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
 * 决斗盘 60/120fps 纯数值动画引擎：
 * - 完全取代 @react-spring/web 的 React 状态与每卡 DOM 样式监听；
 * - 向 duelPresentationBus 注册全套 7 个决斗演出回调，并接入 Wave 3 弹性时间缩放与 45ms 栅栏收尾；
 * - 直接按同源透视投影更新顶层活跃 DOM 交互锚点的 `style.transform`，零 React 重渲染驱动动画。
 */
export class PixiDuelAnimator {
  private readonly entries = new Map<string, CardMotionEntry>();
  private readonly domAnchors = new Map<string, DomAnchor>();
  private readonly appliedAnchorStyles = new WeakMap<
    HTMLElement | SVGSVGElement,
    AnchorStyle
  >();
  private scratchProjection?: CardProjectionCache;
  private readonly anchorPose = createCardPose3D();
  private readonly hitCompensation = { hitTx: 0, hitTy: 0, hitScale: 1 };
  private readonly cardFlagListeners = new Map<
    string,
    Set<(flags: CardAnimationFlags) => void>
  >();
  private readonly activeSetListeners = new Set<() => void>();
  private readonly destructionListeners = new Set<() => void>();
  private readonly destructions = new Map<string, ActiveDestructionTween>();
  private readonly activeAnimationUuids = new Set<string>();
  private readonly preloadedHighCodes = new Set<number>();
  private readonly preloadedLowCodes = new Set<number>();

  private viewport: ViewportProjectionParams = {
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 720,
    scale: 1,
  };
  private attached = false;
  private renderingAvailable = true;
  private readonly coarsePointerQuery =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(any-pointer: coarse)")
      : undefined;
  private coarsePointer = this.coarsePointerQuery?.matches ?? false;
  private readonly onCoarsePointerChange = () => {
    const coarse = this.coarsePointerQuery?.matches ?? false;
    if (this.coarsePointer === coarse) return;
    this.coarsePointer = coarse;
    if (!this.isRestoringReplay() && this.entries.size > 0) {
      this.syncCardStore(cardStore.inner, {
        placeImmediately: false,
        deckReserved: matStore.deckReserved,
      });
    }
  };

  private structureDirty = true;
  private readonly movingEntries = new Set<CardMotionEntry>();
  private readonly movedUuids = new Set<string>();
  private readonly pendingMoves = new Set<string>();
  private readonly completedMotions: Array<() => void> = [];
  private readonly focusJobs = new Map<string, Set<FocusJob>>();
  private snappedReplayRevision?: number;
  private lastDeckReserved?: boolean;
  private hoveredUuid: string | null = null;
  private menuOpenUuid: string | null = null;
  private wakeListener?: () => void;
  private preloadListener?: (code: number) => void;
  private unsubscribeAnimationSetting?: () => void;
  private unsubscribeDialogReset?: () => void;
  private unsubscribeSettlement?: () => void;
  private onVisibilityChange?: () => void;

  constructor(
    private readonly isRestoringReplay: () => boolean = () => false,
  ) {}

  setRenderingAvailable(available: boolean): void {
    this.renderingAvailable = available;
    if (!available) this.flushAllActiveTweensToEnd();
  }

  private isCurrent(entry: CardMotionEntry): boolean {
    return this.attached && this.entries.get(entry.uuid) === entry;
  }

  isDeckShuffling(uuid: string): boolean {
    return this.entries.get(uuid)?.deckShuffling ?? false;
  }

  isEntering(uuid: string): boolean {
    return this.entries.get(uuid)?.entering ?? false;
  }

  /** 注册舞台渲染唤醒回调（任何位姿/标志/特效变脏时立即唤醒休眠的 Pixi ticker）。 */
  setWakeListener(listener?: () => void): void {
    this.wakeListener = listener;
  }

  /** 注册正面卡图积极预热回调（一旦发现已知卡号的手牌/场上卡/确认卡立即预加载纹理）。 */
  setPreloadListener(listener?: (code: number) => void): void {
    this.preloadListener = listener;
  }

  private markVisualDirty(uuid?: string): void {
    const needsWake = !this.structureDirty && this.pendingMoves.size === 0;
    if (uuid === undefined) this.structureDirty = true;
    else this.pendingMoves.add(uuid);
    if (needsWake) this.wakeListener?.();
  }

  private trackMotion(entry: CardMotionEntry): void {
    if (
      entry.activeTween ||
      entry.activeHitTween ||
      entry.handHover?.moving ||
      (entry.flags.focusing &&
        !isSettlingReplayPresentation() &&
        settingStore.animation.enabled)
    ) {
      this.movingEntries.add(entry);
    } else {
      this.movingEntries.delete(entry);
    }
  }

  private maybePreloadCard(card: CardType, force = false): void {
    if (!force && isRebuilding()) return;
    const frontCode = card.code === 0 ? card.meta.id : card.code;
    if (frontCode <= 0) return;
    const { zone, position, is_overlay } = card.location;
    const preloadHigh = () => {
      if (!force && this.preloadedHighCodes.has(frontCode)) return;
      this.preloadedHighCodes.add(frontCode);
      this.preloadedLowCodes.add(frontCode);
      preloadDuelCardCodes([frontCode], "high");
      this.preloadListener?.(frontCode);
    };
    if (force) {
      preloadHigh();
      return;
    }
    if (zone === TZONE) return;
    if (!is_overlay && (zone === HAND || zone === MZONE || zone === SZONE)) {
      preloadHigh();
      return;
    }
    if (
      !is_overlay &&
      (zone === EXTRA ||
        zone === GRAVE ||
        zone === REMOVED ||
        (zone === DECK && matStore.deckReserved)) &&
      position !== ygopro.CardPosition.FACEDOWN &&
      position !== ygopro.CardPosition.FACEDOWN_ATTACK &&
      position !== ygopro.CardPosition.FACEDOWN_DEFENSE
    ) {
      preloadHigh();
      return;
    }
    // 超量素材或牌堆内已知卡号统一进入全局低优保活池，去重避免每次状态同步重复遍历调度
    if (!this.preloadedLowCodes.has(frontCode)) {
      this.preloadedLowCodes.add(frontCode);
      preloadDuelCardCodes([frontCode], "low");
    }
  }

  /** 挂载到决斗盘生命周期：绑定演出总线、交互栅栏与跳过监听（帧步进统一由 Pixi ticker 驱动）。 */
  attach(): void {
    if (this.attached) return;
    this.attached = true;
    this.coarsePointerQuery?.addEventListener(
      "change",
      this.onCoarsePointerChange,
    );
    this.onCoarsePointerChange();

    registerDuelPresentation({
      callCardMove: (uuid, options) => this.callCardMove(uuid, options),
      callCardFocus: (uuid, options) => this.callCardFocus(uuid, options),
      callCardConfirm: (uuid, options) => this.callCardConfirm(uuid, options),
      callCardShuffle: (uuid, options) => this.callCardShuffle(uuid, options),
      callSetCardShuffle: (hosts, signal) =>
        this.callSetCardShuffle(hosts, signal),
      callCardAttack: (uuid, options) => this.callCardAttack(uuid, options),
      callCardHit: (uuid, options) => this.callCardHit(uuid, options),
      settleCardFocus: (uuids) => this.settleCardFocus(uuids),
    });

    const handleSkip = () => {
      if (shouldSkipAnimation()) {
        this.flushAllActiveTweensToEnd();
      }
    };
    this.onVisibilityChange = handleSkip;
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleSkip);
    }
    this.unsubscribeAnimationSetting = subscribe(
      settingStore.animation,
      handleSkip,
      true,
    );
    this.unsubscribeSettlement = registerPresentationSettlement(() =>
      this.flushAllActiveTweensToEnd(),
    );
    this.unsubscribeDialogReset = registerDuelDialogReset(() => {
      this.settleCardFocus();
      this.setHoveredCard(null);
      this.setMenuOpenCard(null);
      this.preloadedHighCodes.clear();
      this.preloadedLowCodes.clear();
      this.abortTransientPresentations();
      this.flushAllActiveTweensToEnd();
    }, "presentation");
  }

  /** 卸载舞台时清理全部挂起动画、事件订阅与 mountedCards 标记。 */
  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    this.coarsePointerQuery?.removeEventListener(
      "change",
      this.onCoarsePointerChange,
    );
    this.unsubscribeAnimationSetting?.();
    this.unsubscribeAnimationSetting = undefined;
    this.unsubscribeDialogReset?.();
    this.unsubscribeDialogReset = undefined;
    this.unsubscribeSettlement?.();
    this.unsubscribeSettlement = undefined;
    this.settleCardFocus();
    if (this.onVisibilityChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.onVisibilityChange = undefined;
    this.hoveredUuid = null;
    this.menuOpenUuid = null;
    this.lastDeckReserved = undefined;

    for (const entry of this.entries.values()) {
      mountedCards.delete(entry.uuid);
      entry.activeAborts.forEach((c) => c.abort());
      entry.activeAborts.clear();
      this.finishTweenImmediately(entry);
      this.finishHitTweenImmediately(entry);
    }
    for (const tween of this.destructions.values()) {
      tween.resolve();
    }
    this.destructions.clear();
    this.entries.clear();
    this.domAnchors.clear();
    this.activeAnimationUuids.clear();
    this.movingEntries.clear();
    this.movedUuids.clear();
    this.pendingMoves.clear();
    this.focusJobs.clear();
    this.preloadedHighCodes.clear();
    this.preloadedLowCodes.clear();
  }

  /** 更新舞台视口尺寸与自适应缩放，并立即重投影全部已注册交互锚点。 */
  setViewport(viewport: ViewportProjectionParams): void {
    if (
      this.viewport.width === viewport.width &&
      this.viewport.height === viewport.height &&
      this.viewport.scale === viewport.scale &&
      this.viewport.planeRotateX === viewport.planeRotateX &&
      this.viewport.perspective === viewport.perspective
    ) {
      return;
    }
    this.viewport = { ...viewport };
    this.markVisualDirty();
    this.syncAllDomAnchors();
  }

  /** 同步检查目标；指针扫卡时按帧逼近，直接定位时可立即更新位姿。 */
  setHoveredCard(uuid: string | null, immediate = true): void {
    if (this.hoveredUuid === uuid) return;
    const prev = this.hoveredUuid;
    this.hoveredUuid = uuid;
    this.refreshHandLiftAnchor(prev, immediate);
    this.refreshHandLiftAnchor(uuid, immediate);
  }

  /** 仅当当前悬停卡仍为指定 UUID 时清理悬停态，避免跨卡快速移入时误清。 */
  clearHoveredCard(uuid: string, immediate = true): void {
    if (this.hoveredUuid === uuid) {
      this.setHoveredCard(null, immediate);
    }
  }

  /** 同步当前打开动作菜单的卡片 UUID，菜单展示期间保持手牌稳定上浮不抖动。 */
  setMenuOpenCard(uuid: string | null): void {
    if (this.menuOpenUuid === uuid) return;
    const prev = this.menuOpenUuid;
    this.menuOpenUuid = uuid;
    this.refreshHandLiftAnchor(prev);
    this.refreshHandLiftAnchor(uuid);
  }

  /** 仅当当前菜单卡仍为指定 UUID 时释放菜单上浮锁，防止点击另一张手牌切换菜单时发生竞争误清。 */
  clearMenuOpenCard(uuid: string): void {
    if (this.menuOpenUuid === uuid) {
      this.setMenuOpenCard(null);
    }
  }

  /** 判断指定卡片是否为当前处于悬停/菜单打开微上浮态的己方静止手牌。 */
  isHandCardLifted(uuid: string): boolean {
    if (this.hoveredUuid !== uuid && this.menuOpenUuid !== uuid) {
      return false;
    }
    const entry = this.entries.get(uuid);
    const card = entry?.card ?? cardStore.byUuid(uuid);
    return !!card && this.canLiftHandCard(card, entry);
  }

  private canLiftHandCard(card: CardType, entry?: CardMotionEntry): boolean {
    if (
      entry?.entering ||
      card.location.is_overlay ||
      (entry?.lastZone ?? card.location.zone) !== HAND
    ) {
      return false;
    }
    if (!isMe(card.location.controller)) return false;
    const flags = entry?.flags ?? DEFAULT_FLAGS;
    return (
      !flags.presenting &&
      !flags.confirming &&
      !flags.focusing &&
      !flags.shuffling &&
      !flags.hiddenByDestruction
    );
  }

  /** 抽牌和回手时卡面跟随公开状态，保留真实转角供下一段演出使用。 */
  getVisualPose(card: CardType, pose: CardPose3D): CardPose3D {
    return this.writeVisualPose(
      createCardPose3D(),
      card,
      pose,
      this.entries.get(card.uuid),
    );
  }

  /** 读取 step 已推进的位姿，写入调用方复用的对象。 */
  getVisualPoseInto(
    uuid: string,
    out: CardPose3D,
    card?: CardType,
  ): CardPose3D | undefined {
    const entry = this.entries.get(uuid);
    if (entry)
      return this.writeVisualPose(out, card ?? entry.card, entry.pose, entry);
    return undefined;
  }

  private writeVisualPose(
    out: CardPose3D,
    card: CardType,
    pose: CardPose3D,
    entry?: CardMotionEntry,
  ): CardPose3D {
    const flags = entry?.flags ?? DEFAULT_FLAGS;
    const lift = entry?.handHover?.offset ?? 0;
    if (lift) computeHoveredHandVisualPoseInto(out, pose, lift);
    else Object.assign(out, pose);
    if (
      card.location.zone === HAND &&
      !flags.confirming &&
      !flags.focusing &&
      !flags.shuffling
    ) {
      out.ry = card.code > 0 ? 0 : 180;
    }
    return out;
  }

  /** 返回当前卡面的投影；结果由动画器复用，调用方只在本次绘制中读取。 */
  getVisualProjection(
    card: CardType,
    visualPose: CardPose3D,
  ): ProjectedCardQuad {
    return this.projectVisualPose(
      visualPose,
      card.location.sequence,
      this.entries.get(card.uuid),
    ).canvas;
  }

  private projectVisualPose(
    pose: CardPose3D,
    sequence: number,
    entry?: CardMotionEntry,
  ): CardProjectionCache {
    const projection = entry
      ? (entry.projection ??= new CardProjectionCache())
      : (this.scratchProjection ??= new CardProjectionCache());
    projection.update(pose, this.viewport, sequence);
    return projection;
  }

  private refreshHandLiftAnchor(uuid: string | null, immediate = false): void {
    if (!uuid) return;
    const entry = this.entries.get(uuid);
    if (
      !entry ||
      (!entry.handHover && !this.canLiftHandCard(entry.card, entry))
    )
      return;

    const before = entry.handHover?.offset ?? 0;
    this.syncHandLift(entry, immediate);
    this.markVisualDirty(uuid);
    if (this.isRestoringReplay()) return;
    if ((entry.handHover?.offset ?? 0) !== before) {
      this.applyDomAnchorTransform(uuid, entry, true);
      return;
    }
    const element = this.domAnchors.get(uuid)?.element;
    if (element) {
      const hovered = this.isHandCardLifted(uuid) ? "true" : "false";
      if (element.dataset.cardHovered !== hovered)
        element.dataset.cardHovered = hovered;
    }
  }

  private syncHandLift(entry: CardMotionEntry, immediate = false): void {
    const attention =
      this.hoveredUuid === entry.uuid || this.menuOpenUuid === entry.uuid;
    if (!attention && !entry.handHover) return;

    const eligible = this.canLiftHandCard(entry.card, entry);
    const lifted = eligible && attention;
    if (!lifted && !entry.handHover) return;
    const motion = (entry.handHover ??= new HandHoverMotion());
    if (
      !eligible ||
      immediate ||
      this.menuOpenUuid === entry.uuid ||
      !this.renderingAvailable ||
      shouldSkipAnimation()
    )
      motion.snap(lifted);
    else motion.setLifted(lifted, defaultNow());
    if (!motion.moving && motion.offset === 0) entry.handHover = undefined;
    this.trackMotion(entry);
  }

  getViewport(): ViewportProjectionParams {
    return this.viewport;
  }

  /** 将 `cardStore.inner` 与内部姿态表同步（支持新建、移除、堆叠层级同步及 `seek-snap` 立即落位）。 */
  syncCardStore(
    cards: readonly CardType[],
    options: {
      placeImmediately: boolean;
      deckReserved: boolean;
      stackSizes?: ReadonlyMap<string, number>;
      extraStackIndices?: ReadonlyMap<string, number>;
    },
  ): void {
    const metrics =
      options.stackSizes && options.extraStackIndices
        ? {
            stackSizes: options.stackSizes,
            extraStackIndices: options.extraStackIndices,
          }
        : computeBoardStackMetrics(cards);
    const placeImmediately = options.placeImmediately || isRebuilding();
    const presentUuids = new Set<string>();
    const handCounts = [0, 0];
    for (let i = 0; i < cards.length; i++) {
      const c = cards[i];
      if (!c.location.is_overlay && c.location.zone === HAND) {
        if (c.location.controller === 0 || c.location.controller === 1) {
          handCounts[c.location.controller] += 1;
        }
      }
    }

    let activeSetChanged = false;
    const deckReservedChanged =
      this.lastDeckReserved !== undefined &&
      this.lastDeckReserved !== options.deckReserved;
    this.lastDeckReserved = options.deckReserved;

    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      presentUuids.add(card.uuid);
      mountedCards.add(card.uuid);
      this.maybePreloadCard(card);
      const { zone, controller, sequence, is_overlay } = card.location;
      const existing = this.entries.get(card.uuid);
      const stackIndex =
        zone === EXTRA
          ? metrics.extraStackIndices.get(card.uuid) ?? sequence
          : sequence;
      if (!existing) {
        const resting = this.getRestingCardPose(
          card,
          undefined,
          handCounts[controller] ?? 1,
          stackIndex,
          options.deckReserved,
        );
        const entry = this.ensureEntry(
          card,
          options.placeImmediately,
          resting.pose,
        );
        entry.resting = resting;
        this.applyDomAnchorTransform(card.uuid, entry);
      } else {
        existing.card = card;
        if (placeImmediately) {
          // seek-snap 或重连补发：原地同步瞬移落位
          existing.entering = false;
          this.finishTweenImmediately(existing);
          this.finishHitTweenImmediately(existing);
          const resting = (existing.resting = this.getRestingCardPose(
            card,
            existing.resting,
            handCounts[controller] ?? 1,
            stackIndex,
            options.deckReserved,
          ));
          Object.assign(existing.pose, resting.pose);
          existing.lastZone = zone;
          this.syncHandLift(existing, true);
          this.applyDomAnchorTransform(card.uuid, existing);
        } else {
          this.syncHandLift(existing);
          const isIdle =
            !existing.entering &&
            !existing.activeTween &&
            !existing.flags.presenting &&
            !existing.flags.focusing &&
            !existing.flags.confirming &&
            !existing.flags.shuffling &&
            !existing.flags.attacking;
          // 参照原版 Card/index.tsx:160-170：常规态仅同步牌堆层级与静止手牌公开朝向/层级，
          // 绝不直接瞬移覆写 MZONE / SZONE 的 ry / rz / height，保证反转召唤与攻守表示变更完整播放 3D 翻面旋转动画。
          if (
            isIdle &&
            existing.lastZone === zone &&
            !is_overlay &&
            (zone === HAND ||
              zone === DECK ||
              zone === EXTRA ||
              zone === GRAVE ||
              zone === REMOVED)
          ) {
            const resting = (existing.resting = this.getRestingCardPose(
              card,
              existing.resting,
              handCounts[controller] ?? 1,
              stackIndex,
              options.deckReserved,
            ));
            if (
              syncIdleRestingPoseInPlace(existing.pose, resting.pose, {
                zone,
                sequence,
                isOverlay: Boolean(is_overlay),
                stackIndex,
                deckReservedChanged,
              })
            ) {
              this.applyDomAnchorTransform(card.uuid, existing);
            }
          }
        }
      }
    }

    // 清理已移出 cardStore 的卡片记录
    for (const [uuid, entry] of this.entries) {
      if (presentUuids.has(uuid)) continue;
      mountedCards.delete(uuid);
      entry.activeAborts.forEach((c) => c.abort());
      entry.activeAborts.clear();
      this.finishTweenImmediately(entry);
      this.finishHitTweenImmediately(entry);
      this.entries.delete(uuid);
      this.movingEntries.delete(entry);
      this.domAnchors.delete(uuid);
      if (this.activeAnimationUuids.delete(uuid)) {
        activeSetChanged = true;
      }
    }

    this.markVisualDirty();
    if (activeSetChanged) {
      this.emitActiveSetChange();
    }
  }

  /** 上下文恢复或外部需要立即对齐静止位姿时，同步将全场卡片一步落位。 */
  snapAllToResting(replayRevision?: number): void {
    this.snappedReplayRevision = replayRevision;
    const cards = cardStore.inner;
    this.syncCardStore(cards, {
      placeImmediately: true,
      deckReserved: matStore.deckReserved,
    });
    this.markVisualDirty();
  }

  consumeReplaySnap(revision: number): boolean {
    if (this.snappedReplayRevision !== revision) return false;
    this.snappedReplayRevision = undefined;
    return true;
  }

  /** 注册或注销顶层透明 DOM 交互锚点元素引用，供 rAF 零重渲染直写 transform。 */
  registerDomAnchor(
    uuid: string,
    element: HTMLElement | null,
    placeNewImmediately = true,
    parts?: DomAnchorParts,
  ): void {
    if (!element) {
      this.domAnchors.delete(uuid);
      return;
    }
    const anchor = { element, ...parts };
    this.domAnchors.set(uuid, anchor);
    const entry = this.entries.get(uuid);
    if (entry) {
      this.applyDomAnchorTransform(uuid, entry);
    } else if (placeNewImmediately) {
      const card = cardStore.byUuid(uuid);
      if (card) {
        const pose = this.computeRestingPose(card);
        this.applyPoseToDomAnchor(
          anchor,
          card,
          pose,
          this.isHandCardLifted(uuid),
        );
      }
    }
  }

  /** Replace the optional badge anchor without unregistering the card's hit surface. */
  setDomAnchorChainMarkers(uuid: string, markers: HTMLElement | null): void {
    const anchor = this.domAnchors.get(uuid);
    if (!anchor || anchor.chainMarkers === markers) return;
    anchor.chainMarkers = markers;
    anchor.infoHeight = undefined;
    if (!markers) return;
    const entry = this.entries.get(uuid);
    if (entry) this.applyDomAnchorTransform(uuid, entry);
  }

  /** 读取单张卡当前帧的实时 3D 姿态（供 PixiJS 渲染与测试观测）。 */
  getPose(uuid: string): CardPose3D | undefined {
    return this.entries.get(uuid)?.pose;
  }

  /** 读取单张卡当前动画状态标志。 */
  getFlags(uuid: string): CardAnimationFlags {
    return this.entries.get(uuid)?.flags ?? DEFAULT_FLAGS;
  }

  /** 获取当前正在播放演出的卡片 UUID 只读集合（用于动态提权锚点）。 */
  getActiveAnimationUuids(): ReadonlySet<string> {
    return this.activeAnimationUuids;
  }

  /** 获取当前全部活跃破坏特效视觉状态（供 PixiJS 粒子批渲染与语义锚点同步）。 */
  getDestructions(
    list: DestructionVisualState[] = [],
  ): DestructionVisualState[] {
    list.length = 0;
    for (const tween of this.destructions.values()) {
      list.push(tween.state);
    }
    return list;
  }

  /** 订阅单张卡的动画状态标志变更（只唤醒对应卡片，其他卡 0 重渲染）。 */
  subscribeCardFlags(
    uuid: string,
    listener: (flags: CardAnimationFlags) => void,
  ): () => void {
    let set = this.cardFlagListeners.get(uuid);
    if (!set) {
      set = new Set();
      this.cardFlagListeners.set(uuid, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.cardFlagListeners.delete(uuid);
    };
  }

  /** 订阅“正在动画的卡片集合”变化，供 HitAnchorLayer 动态提权。 */
  subscribeActiveAnimationSet(listener: () => void): () => void {
    this.activeSetListeners.add(listener);
    return () => {
      this.activeSetListeners.delete(listener);
    };
  }

  /** 订阅破坏特效阶段变更。 */
  subscribeDestructions(listener: () => void): () => void {
    this.destructionListeners.add(listener);
    return () => {
      this.destructionListeners.delete(listener);
    };
  }

  isVisualDirty(): boolean {
    return (
      this.structureDirty ||
      this.pendingMoves.size > 0 ||
      this.movedUuids.size > 0
    );
  }

  hasStructuralChanges(): boolean {
    return this.structureDirty;
  }

  getMovedUuids(): ReadonlySet<string> {
    return this.movedUuids;
  }

  hasDestructions(): boolean {
    return this.destructions.size > 0;
  }

  clearDirtyFlag(): void {
    this.structureDirty = false;
    this.movedUuids.clear();
  }

  /** 步进只访问当前运动的卡片，复用位移集合供画布增量更新。 */
  step(now = defaultNow(), clampDelta = false, maxHoverDeltaMs = 50): boolean {
    this.movedUuids.clear();
    for (const uuid of this.pendingMoves) this.movedUuids.add(uuid);
    this.pendingMoves.clear();
    const animationEnabled =
      settingStore.animation.enabled && !isSettlingReplayPresentation();
    const completedResolvers = this.completedMotions;

    for (const entry of this.movingEntries) {
      let entryMoved = false;
      const tween = entry.activeTween;
      if (tween) {
        const rawT = advanceTween(tween, now, clampDelta);
        for (let i = 0; i < tween.keys.length; i++) {
          const key = tween.keys[i];
          const fromVal = tween.from[key] ?? 0;
          const toVal = tween.to[key] ?? fromVal;
          entry.pose[key] =
            rawT >= 1
              ? toVal
              : fromVal + (toVal - fromVal) * tween.easings[key](rawT);
        }
        entryMoved = true;
        if (rawT >= 1) {
          entry.activeTween = null;
          completedResolvers.push(tween.resolve);
        }
      }

      const hitTween = entry.activeHitTween;
      if (hitTween) {
        const rawT = advanceTween(hitTween, now, clampDelta);
        const easedT = rawT >= 1 ? 1 : hitTween.easing(rawT);
        entry.pose.hitX =
          rawT >= 1
            ? hitTween.toX
            : hitTween.fromX + (hitTween.toX - hitTween.fromX) * easedT;
        entry.pose.hitY =
          rawT >= 1
            ? hitTween.toY
            : hitTween.fromY + (hitTween.toY - hitTween.fromY) * easedT;
        entryMoved = true;
        if (rawT >= 1) {
          entry.activeHitTween = null;
          completedResolvers.push(hitTween.resolve);
        }
      }

      const focusing =
        animationEnabled &&
        entry.flags.focusing &&
        entry.focusFlashDuration > 0;
      if (focusing) {
        entry.pose.focusFlash = computeFocusFlashPulse(
          now - entry.focusFlashStartedAt,
          entry.focusFlashDuration,
        );
      }

      const hover = entry.handHover;
      const handMoved = hover?.step(now, maxHoverDeltaMs);
      if (handMoved && hover) {
        if (!hover.moving && hover.offset === 0) entry.handHover = undefined;
      }
      if (entryMoved || handMoved)
        this.applyDomAnchorTransform(entry.uuid, entry, !entryMoved);
      if (entryMoved || handMoved || focusing) {
        this.movedUuids.add(entry.uuid);
        if (
          entry.entering ||
          entry.deckShuffling ||
          entry.flags.shuffling ||
          entry.flags.overlayAnimation
        )
          this.structureDirty = true;
      }
      this.trackMotion(entry);
    }

    let destructionsDeleted = false;
    for (const [uuid, dt] of this.destructions) {
      const elapsed = Math.max(0, now - dt.startedAt);
      const rawT = dt.duration <= 0 ? 1 : Math.min(1, elapsed / dt.duration);
      dt.state.progress = rawT;
      this.structureDirty = true;
      if (rawT >= 1) {
        this.destructions.delete(uuid);
        destructionsDeleted = true;
        completedResolvers.push(dt.resolve);
      }
    }

    if (destructionsDeleted) {
      this.emitDestructionsChange();
    }

    for (let i = 0; i < completedResolvers.length; i++) completedResolvers[i]();
    completedResolvers.length = 0;
    return this.movingEntries.size > 0 || this.destructions.size > 0;
  }

  private ensureEntry(
    card: CardType,
    placeImmediately = false,
    staticPose?: CardPose3D,
  ): CardMotionEntry {
    const existing = this.entries.get(card.uuid);
    if (existing) {
      existing.card = card;
      return existing;
    }
    const entering =
      !placeImmediately && !shouldSkipAnimation() && this.renderingAvailable;
    const pose = entering
      ? createCardPose3D({ height: 0 })
      : { ...(staticPose ?? this.computeRestingPose(card)) };
    const entry: CardMotionEntry = {
      uuid: card.uuid,
      pose,
      flags: { ...DEFAULT_FLAGS },
      deckShuffling: false,
      entering,
      propEasings: Object.fromEntries(
        Object.keys(pose)
          .filter((key) => key !== "focusActive")
          .map((key) => [key, EASINGS.linear]),
      ) as Record<NumericPoseKey, EasingFn>,
      queue: Promise.resolve(),
      pendingPresentCount: 0,
      activeTween: null,
      activeHitTween: null,
      activeAborts: new Set(),
      focusFlashStartedAt: 0,
      focusFlashDuration: 0,
      lastZone: card.location.zone,
      card,
    };
    this.entries.set(card.uuid, entry);
    this.syncHandLift(entry, placeImmediately);
    mountedCards.add(card.uuid);
    if (entering) {
      // 首次布局与后续移动共用队列，不提权牌堆底层的交互锚点。
      void this.enqueue(
        entry,
        async () => {
          if (!entry.entering) return;
          try {
            await this.runMove(card, entry, undefined, staticPose);
          } finally {
            entry.entering = false;
            if (this.isCurrent(entry)) {
              this.syncHandLift(entry);
              this.markVisualDirty();
            }
          }
        },
        false,
      );
    }
    return entry;
  }

  private computeRestingPose(card: CardType): CardPose3D {
    const { controller, zone, sequence } = card.location;
    const handCount = zone === HAND ? cardStore.at(HAND, controller).length : 0;
    const stackIndex =
      zone === EXTRA
        ? computeBoardStackMetrics(cardStore.inner).extraStackIndices.get(
            card.uuid,
          ) ?? sequence
        : sequence;
    const entry = this.entries.get(card.uuid);
    const resting = this.getRestingCardPose(
      card,
      entry?.resting,
      handCount,
      stackIndex,
      matStore.deckReserved,
    );
    if (entry) entry.resting = resting;
    return resting.pose;
  }

  private getRestingCardPose(
    card: CardType,
    previous: RestingCardPose | undefined,
    handCount: number,
    stackIndex: number,
    deckReserved: boolean,
  ): RestingCardPose {
    const { controller, zone, sequence, position, is_overlay } = card.location;
    const own = isMe(controller);
    const overlay = Boolean(is_overlay);
    const knownHand = zone === HAND && card.code > 0;
    const coarsePointer = zone === HAND && this.coarsePointer;
    const extraStackIndex = zone === EXTRA ? stackIndex : undefined;
    handCount = zone === HAND ? handCount : 0;
    deckReserved = zone === DECK && deckReserved;
    if (
      previous &&
      previous.zone === zone &&
      previous.sequence === sequence &&
      previous.position === position &&
      previous.own === own &&
      previous.overlay === overlay &&
      previous.knownHand === knownHand &&
      previous.handCount === handCount &&
      previous.coarsePointer === coarsePointer &&
      previous.extraStackIndex === extraStackIndex &&
      previous.deckReserved === deckReserved
    )
      return previous;

    const pose = computeStaticCardPose(card, {
      isMe,
      handCount,
      isCoarsePointer: coarsePointer,
      extraStackIndex,
      deckReserved,
    });
    return {
      pose,
      zone,
      sequence,
      position,
      own,
      overlay,
      knownHand,
      handCount,
      coarsePointer,
      extraStackIndex,
      deckReserved,
    };
  }

  private enqueue(
    entry: CardMotionEntry,
    task: (beforeLift?: CardPose3D) => Promise<void>,
    present = true,
  ): Promise<void> {
    let beforeLift: CardPose3D | undefined;
    if (present) {
      entry.pendingPresentCount += 1;
      if (entry.pendingPresentCount === 1) {
        // 先把悬停偏移写入真实起点，再关闭视觉上浮；返回时仍用未上浮的静止姿态。
        const lift = entry.handHover?.offset ?? 0;
        if (lift > 0) {
          beforeLift = { ...entry.pose };
          computeHoveredHandVisualPoseInto(entry.pose, entry.pose, lift);
        }
        entry.handHover = undefined;
        this.updateFlags(entry, { presenting: true });
      }
    }
    const next = entry.queue.then(async () => {
      try {
        if (this.isCurrent(entry)) await task(beforeLift);
      } finally {
        if (present) {
          entry.pendingPresentCount = Math.max(
            0,
            entry.pendingPresentCount - 1,
          );
          if (entry.pendingPresentCount === 0) {
            this.updateFlags(entry, { presenting: false });
          }
        }
      }
    });
    entry.queue = next;
    return next;
  }

  // 临时演出在出队时保存每个属性的缓动，退出时恢复，避免影响下一次移动。
  private enqueueEffect(
    entry: CardMotionEntry,
    signal: AbortSignal | undefined,
    task: (controller: AbortController, current: CardPose3D) => Promise<void>,
    present = true,
  ): Promise<void> {
    return this.enqueue(
      entry,
      async (beforeLift) => {
        if (signal?.aborted) {
          if (beforeLift) this.setPoseImmediate(entry, beforeLift);
          return;
        }
        const savedEasings = { ...entry.propEasings };
        const controller = new AbortController();
        entry.activeAborts.add(controller);
        const cancel = () => controller.abort();
        const finish = () => this.finishTweenImmediately(entry);
        controller.signal.addEventListener("abort", finish, { once: true });
        signal?.addEventListener("abort", cancel, { once: true });
        try {
          await task(controller, beforeLift ?? { ...entry.pose });
        } finally {
          entry.propEasings = savedEasings;
          signal?.removeEventListener("abort", cancel);
          controller.signal.removeEventListener("abort", finish);
          entry.activeAborts.delete(controller);
        }
      },
      present,
    );
  }

  private updateFlags(
    entry: CardMotionEntry,
    patch: Partial<CardAnimationFlags>,
  ): void {
    if (!this.isCurrent(entry)) return;
    let changed = false;
    const nextFlags = { ...entry.flags };
    for (const key of Object.keys(patch) as (keyof CardAnimationFlags)[]) {
      if (nextFlags[key] !== patch[key]) {
        (nextFlags as Record<string, unknown>)[key] = patch[key];
        changed = true;
      }
    }
    if (!changed) return;
    const previousFlags = entry.flags;
    entry.flags = nextFlags;

    // 主卡组纯洗切已常驻保留栈顶 3 张锚点，无需将底层 37+ 张隐藏卡提权为重型交互锚点引发挂载卸载风暴。
    const isActive =
      nextFlags.presenting ||
      nextFlags.confirming ||
      nextFlags.focusing ||
      (nextFlags.shuffling && !entry.deckShuffling) ||
      nextFlags.attacking ||
      Boolean(nextFlags.overlayAnimation) ||
      nextFlags.hiddenByDestruction;
    const hadActive = this.activeAnimationUuids.has(entry.uuid);
    if (isActive && !hadActive) {
      this.activeAnimationUuids.add(entry.uuid);
      this.emitActiveSetChange();
    } else if (!isActive && hadActive) {
      this.activeAnimationUuids.delete(entry.uuid);
      this.emitActiveSetChange();
    }

    const listeners = this.cardFlagListeners.get(entry.uuid);
    if (listeners) {
      for (const listener of listeners) {
        listener(nextFlags);
      }
    }
    this.syncHandLift(entry);
    this.trackMotion(entry);
    this.applyDomAnchorTransform(entry.uuid, entry);
    const zone = entry.card.location.zone;
    const pile =
      zone === DECK || zone === EXTRA || zone === GRAVE || zone === REMOVED;
    const structureChanged =
      (pile && hadActive !== isActive) ||
      previousFlags.shuffling !== nextFlags.shuffling ||
      previousFlags.overlayAnimation !== nextFlags.overlayAnimation ||
      previousFlags.hiddenByDestruction !== nextFlags.hiddenByDestruction ||
      (zone === TZONE && previousFlags.presenting !== nextFlags.presenting);
    this.markVisualDirty(structureChanged ? undefined : entry.uuid);
  }

  private setPoseImmediate(
    entry: CardMotionEntry,
    patch: Partial<CardPose3D>,
  ): void {
    if (!this.isCurrent(entry)) return;
    Object.assign(entry.pose, patch);
    this.markVisualDirty(entry.uuid);
    this.applyDomAnchorTransform(entry.uuid, entry);
  }

  private tweenPose(
    entry: CardMotionEntry,
    target: Partial<Record<NumericPoseKey, number>>,
    durationMs: number,
    easing?: EasingFn,
    immediate = false,
  ): Promise<void> {
    if (!this.isCurrent(entry)) return Promise.resolve();
    this.finishTweenImmediately(entry);
    const keys: NumericPoseKey[] = [];
    const from: ActiveTween["from"] = {};
    for (const key of Object.keys(target) as NumericPoseKey[]) {
      const value = target[key];
      if (value === undefined) continue;
      if (Math.abs(entry.pose[key] - value) <= 1e-6) {
        entry.pose[key] = value;
        continue;
      }
      keys.push(key);
      from[key] = entry.pose[key];
      if (easing) entry.propEasings[key] = easing;
    }
    const duration =
      immediate || !this.renderingAvailable || shouldSkipAnimation()
        ? 0
        : replayDuration(durationMs);
    if (duration <= 0 || keys.length === 0) {
      for (const key of keys) entry.pose[key] = target[key]!;
      this.markVisualDirty(entry.uuid);
      this.applyDomAnchorTransform(entry.uuid, entry);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      entry.activeTween = {
        keys,
        from,
        to: target,
        lastTick: defaultNow(),
        elapsed: 0,
        duration,
        easings: entry.propEasings,
        resolve,
      };
      this.trackMotion(entry);
      this.markVisualDirty(entry.uuid);
    });
  }

  private tweenHit(
    entry: CardMotionEntry,
    toX: number,
    toY: number,
    durationMs: number,
  ): Promise<void> {
    if (!this.isCurrent(entry)) return Promise.resolve();
    this.finishHitTweenImmediately(entry);
    const scaledDuration =
      !this.renderingAvailable || shouldSkipAnimation()
        ? 0
        : Math.max(0, replayDuration(durationMs));
    if (scaledDuration <= 0) {
      entry.pose.hitX = toX;
      entry.pose.hitY = toY;
      this.markVisualDirty(entry.uuid);
      this.applyDomAnchorTransform(entry.uuid, entry);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      entry.activeHitTween = {
        fromX: entry.pose.hitX,
        fromY: entry.pose.hitY,
        toX,
        toY,
        lastTick: defaultNow(),
        elapsed: 0,
        duration: scaledDuration,
        easing: EASINGS.easeOutSine,
        resolve,
      };
      this.trackMotion(entry);
      this.markVisualDirty(entry.uuid);
    });
  }

  private finishTweenImmediately(entry: CardMotionEntry): void {
    const tween = entry.activeTween;
    if (!tween) return;
    entry.activeTween = null;
    for (let i = 0; i < tween.keys.length; i++) {
      const key = tween.keys[i];
      const value = tween.to[key];
      if (value !== undefined) entry.pose[key] = value;
    }
    this.trackMotion(entry);
    this.markVisualDirty(entry.uuid);
    this.applyDomAnchorTransform(entry.uuid, entry);
    tween.resolve();
  }

  private finishHitTweenImmediately(entry: CardMotionEntry): void {
    const hitTween = entry.activeHitTween;
    if (!hitTween) return;
    entry.activeHitTween = null;
    entry.pose.hitX = hitTween.toX;
    entry.pose.hitY = hitTween.toY;
    this.trackMotion(entry);
    this.markVisualDirty(entry.uuid);
    this.applyDomAnchorTransform(entry.uuid, entry);
    hitTween.resolve();
  }

  private flushAllActiveTweensToEnd(): void {
    for (const entry of this.entries.values()) {
      if (entry.handHover) {
        this.syncHandLift(entry, true);
        this.applyDomAnchorTransform(entry.uuid, entry);
        this.markVisualDirty(entry.uuid);
      }
      this.finishTweenImmediately(entry);
      this.finishHitTweenImmediately(entry);
    }
    const hadDestructions = this.destructions.size > 0;
    for (const [uuid, dt] of this.destructions) {
      dt.state.progress = 1;
      this.destructions.delete(uuid);
      dt.resolve();
    }
    if (hadDestructions) this.emitDestructionsChange();
  }

  private abortTransientPresentations(): void {
    for (const entry of this.entries.values()) {
      entry.activeAborts.forEach((c) => c.abort());
      entry.activeAborts.clear();
    }
  }

  // >>> 决斗演出动作实现 >>>

  private async callCardMove(
    uuid: string,
    options?: CardMoveOptions,
  ): Promise<void> {
    if (!this.attached || this.isRestoringReplay()) return;
    const card = cardStore.byUuid(uuid);
    if (!card) return;
    this.maybePreloadCard(card);
    const entry = this.ensureEntry(card, options?.immediate);
    eventbus.emit(Task.Move, { taskId: "", args: [uuid, options] });

    if (options?.immediate) {
      entry.entering = false;
      this.finishTweenImmediately(entry);
      this.finishHitTweenImmediately(entry);
      entry.lastZone = card.location.zone;
      this.setPoseImmediate(entry, this.computeRestingPose(card));
      return;
    }

    await this.enqueue(entry, async () => {
      const liveCard = cardStore.byUuid(uuid);
      if (!liveCard) return;
      this.maybePreloadCard(liveCard);
      entry.lastZone = liveCard.location.zone;
      entry.card = liveCard;
      this.updateFlags(entry, { overlayAnimation: options?.overlayAnimation });
      try {
        if (options?.destruction && !shouldSkipAnimation()) {
          await this.playDestructionAndMove(liveCard, entry, options);
        } else {
          await this.runMove(liveCard, entry, options);
        }
      } finally {
        this.updateFlags(entry, {
          overlayAnimation: undefined,
          hiddenByDestruction: false,
        });
      }
    });
  }

  private async runMove(
    card: CardType,
    entry: CardMotionEntry,
    options?: CardMoveOptions,
    initialPose?: CardPose3D,
  ): Promise<void> {
    const immediate = Boolean(options?.immediate);
    if (!card.location.is_overlay) {
      this.setPoseImmediate(entry, { opacity: 1 });
    }
    if (options?.overlayAnimation === "prepare") {
      await this.tweenPose(
        entry,
        { opacity: 0 },
        duelDuration(duelAnimation.move),
        undefined,
        immediate,
      );
      return;
    }
    if (
      card.location.is_overlay &&
      card.location.zone !== MZONE &&
      card.location.zone !== SZONE
    ) {
      return;
    }

    const resting = initialPose ?? this.computeRestingPose(card);
    const { zone, controller, is_overlay } = card.location;

    if (zone === MZONE || zone === SZONE) {
      if (is_overlay) {
        if (
          options?.overlayAnimation === "attach" ||
          options?.overlayAnimation === "summon"
        ) {
          const idx = Math.min(card.location.overlay_sequence, 5);
          const dir = isMe(controller) ? 1 : -1;
          if (options.overlayAnimation === "summon") {
            this.setPoseImmediate(entry, {
              x: resting.x + dir * (resting.height * 0.45 + idx * 7),
              y: resting.y + dir * (resting.height * 0.45 + idx * 5),
              height: resting.height,
              rz: resting.rz - dir * (12 + idx * 4),
              ry: 0,
            });
          }
          this.setPoseImmediate(entry, {
            opacity: 1,
            z: -0.1,
            subZ: 0,
            zIndex: 2,
          });
          await this.tweenPose(
            entry,
            {
              x: resting.x,
              y: resting.y,
              height: resting.height,
              ry: resting.ry,
              rz: resting.rz,
            },
            duelDuration(
              duelAnimation.overlay.absorb +
                idx * duelAnimation.overlay.stagger,
            ),
            EASINGS.easeInOutCubic,
            immediate,
          );
          await this.tweenPose(
            entry,
            { opacity: 0 },
            duelDuration(duelAnimation.overlay.fade),
            undefined,
            immediate,
          );
        }
        this.setPoseImmediate(entry, {
          ...resting,
          z: 0,
          subZ: 0,
          zIndex: 1,
          opacity: 0,
        });
        return;
      }

      const isToken = options?.fromZone === TZONE;
      if (isToken) {
        this.setPoseImmediate(entry, {
          x: resting.x,
          y: resting.y,
          ry: resting.ry,
          rz: resting.rz,
          height: 0,
        });
      } else {
        await this.tweenPose(
          entry,
          {
            x: resting.x,
            y: resting.y,
            height: resting.height,
            z: 200,
            ry: resting.ry,
            rz: resting.rz,
          },
          duelDuration(duelAnimation.move),
          EASINGS.easeOutSine,
          immediate,
        );
      }

      await this.tweenPose(
        entry,
        {
          height: resting.height,
          z: 0,
          subZ: isToken ? 100 : 0,
          zIndex: 3,
        },
        duelDuration(isToken ? duelAnimation.summon.token : duelAnimation.land),
        EASINGS.easeInQuad,
        immediate,
      );
      if (isToken) this.setPoseImmediate(entry, { subZ: 0 });
      return;
    }

    if (zone === HAND) {
      await this.tweenPose(
        entry,
        {
          x: resting.x,
          y: resting.y,
          z: resting.z,
          rz: resting.rz,
          ry: resting.ry,
          height: resting.height,
          zIndex: resting.zIndex,
        },
        duelDuration(duelAnimation.move),
        undefined,
        immediate,
      );
      return;
    }

    if (zone === DECK || zone === EXTRA) {
      await this.tweenPose(
        entry,
        {
          x: resting.x,
          y: resting.y,
          z: resting.z,
          rz: resting.rz,
          ry: resting.ry,
          zIndex: resting.zIndex,
          height: resting.height,
        },
        duelDuration(duelAnimation.move),
        undefined,
        immediate,
      );
      return;
    }

    if (zone === GRAVE || zone === REMOVED) {
      await this.tweenPose(
        entry,
        {
          x: resting.x,
          y: resting.y,
          z: 0,
          height: resting.height,
          rz: resting.rz,
          ry: resting.ry,
          subZ: 100,
          zIndex: resting.zIndex,
        },
        duelDuration(duelAnimation.move),
        undefined,
        immediate,
      );
      this.setPoseImmediate(entry, { subZ: 0 });
      return;
    }

    if (zone === TZONE) {
      await this.tweenPose(
        entry,
        { height: 0, opacity: 0 },
        duelDuration(duelAnimation.tokenDisappear),
        undefined,
        immediate,
      );
      this.setPoseImmediate(entry, { opacity: 1 });
    }
  }

  private async playDestructionAndMove(
    card: CardType,
    entry: CardMotionEntry,
    options: CardMoveOptions,
  ): Promise<void> {
    const controller = new AbortController();
    entry.activeAborts.add(controller);
    const source = { ...entry.pose };
    const faceup = [
      ygopro.CardPosition.FACEUP,
      ygopro.CardPosition.FACEUP_ATTACK,
      ygopro.CardPosition.FACEUP_DEFENSE,
    ].includes(options.destruction!.position);
    const imageUrl = faceup
      ? card.code
        ? getCardImgUrl(card.code)
        : ""
      : getCardBackUrl(card);
    const target =
      card.location.zone === GRAVE || card.location.zone === REMOVED
        ? outsidePoint(card.location)
        : undefined;
    const banished = card.location.zone === REMOVED;

    const runPhase = (
      stage: DestructionVisualState["stage"],
      baseDuration: number,
    ): Promise<void> => {
      if (
        !this.isCurrent(entry) ||
        !this.renderingAvailable ||
        controller.signal.aborted ||
        shouldSkipAnimation()
      ) {
        return Promise.resolve();
      }
      const duration = Math.max(0, replayDuration(duelDuration(baseDuration)));
      if (duration <= 0) return Promise.resolve();
      this.updateFlags(entry, { hiddenByDestruction: stage !== "land" });
      return new Promise<void>((resolve) => {
        const state: DestructionVisualState = {
          uuid: card.uuid,
          stage,
          progress: 0,
          source,
          imageUrl,
          faceup,
          target,
          banished,
        };
        this.destructions.set(card.uuid, {
          state,
          startedAt: defaultNow(),
          duration,
          resolve,
        });
        this.emitDestructionsChange();
      });
    };

    const onAbort = () => {
      const active = this.destructions.get(card.uuid);
      if (active) {
        this.destructions.delete(card.uuid);
        active.resolve();
        this.emitDestructionsChange();
      }
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });

    try {
      await runPhase("break", duelAnimation.destroy.break);
      if (!this.isCurrent(entry)) return;
      if (target && !controller.signal.aborted && !shouldSkipAnimation()) {
        await Promise.all([
          this.runMove(card, entry, { ...options, destruction: undefined }),
          runPhase("travel", duelAnimation.destroy.travel),
        ]);
        await runPhase("land", duelAnimation.destroy.land);
      } else {
        this.destructions.delete(card.uuid);
        this.emitDestructionsChange();
        this.updateFlags(entry, { hiddenByDestruction: false });
        await this.runMove(card, entry, { ...options, destruction: undefined });
      }
    } finally {
      controller.signal.removeEventListener("abort", onAbort);
      entry.activeAborts.delete(controller);
      if (this.isCurrent(entry) && this.destructions.delete(card.uuid)) {
        this.emitDestructionsChange();
      }
      this.updateFlags(entry, { hiddenByDestruction: false });
    }
  }

  private async callCardConfirm(
    uuid: string,
    options?: CardConfirmOptions,
    forActivation = false,
    focusJob?: FocusJob,
  ): Promise<void> {
    if (!this.attached) return;
    const card = this.entries.get(uuid)?.card ?? cardStore.byUuid(uuid);
    if (!card) return;
    this.maybePreloadCard(card, true);
    const entry = this.ensureEntry(card);
    if (!forActivation) {
      eventbus.emit(Task.Confirm, { taskId: "", args: [uuid, options] });
    }

    await this.enqueueEffect(
      entry,
      options?.signal,
      async (controller, current) => {
        if (focusJob) focusJob.started = true;
        if (!this.isCurrent(entry)) return;
        const liveCard = entry.card;
        if (liveCard !== card) this.maybePreloadCard(liveCard, true);
        const resting = {
          ...current,
          ry: this.computeRestingPose(liveCard).ry,
        };
        if (shouldSkipAnimation() || !this.renderingAvailable) {
          this.setPoseImmediate(entry, resting);
          return;
        }

        const spread = options?.spread;
        const timing = spread
          ? duelAnimation.confirmSpread
          : forActivation
          ? duelAnimation.reveal
          : duelAnimation.confirm;
        if (forActivation) {
          entry.focusFlashStartedAt = defaultNow();
          entry.focusFlashDuration = Math.max(
            1,
            replayDuration(
              duelDuration(timing.enter) +
                duelDuration(timing.hold) +
                duelDuration(timing.leave),
            ),
          );
          entry.pose.focusFlash = 0;
        }
        this.updateFlags(
          entry,
          forActivation
            ? { focusing: true }
            : { confirming: true, confirmSpread: Boolean(spread) },
        );
        const distance =
          liveCard.location.zone === HAND ||
          liveCard.location.zone === DECK ||
          liveCard.location.zone === EXTRA
            ? current.height * 0.45
            : current.height * 0.12;
        const mine = matStore.isMe(liveCard.location.controller);
        const raised = spread
          ? confirmStackPose(spread, mine)
          : { y: current.y + (mine ? -1 : 1) * distance, z: current.z + 18 };

        try {
          // 公开和提层共用一次位姿提交，表侧卡先完整翻转。
          this.setPoseImmediate(
            entry,
            spread && current.ry === 0
              ? { zIndex: 100, ry: 360 }
              : { zIndex: 100 },
          );
          await this.tweenPose(
            entry,
            { ...raised, ry: 0 },
            duelDuration(timing.enter),
            spread ? EASINGS.easeInOutSine : EASINGS.easeOutCubic,
          );
          if (controller.signal.aborted) return;
          if (this.renderingAvailable)
            await presentationDelay(
              timing.hold,
              controller.signal,
              forActivation || spread ? "animation" : "reading",
            );
          if (controller.signal.aborted) return;
          options?.onReturnStart?.();
          await this.tweenPose(
            entry,
            {
              x: resting.x,
              y: resting.y,
              z: resting.z,
              ry: resting.ry,
              rz: resting.rz,
              height: resting.height,
              zIndex: 100,
            },
            duelDuration(timing.leave),
            EASINGS.easeInOutCubic,
          );
        } finally {
          entry.focusFlashDuration = 0;
          entry.pose.focusFlash = 0;
          this.setPoseImmediate(entry, resting);
          this.updateFlags(
            entry,
            forActivation
              ? { focusing: false }
              : { confirming: false, confirmSpread: false },
          );
        }
      },
    );
  }

  settleCardFocus(uuids?: Iterable<string>): void {
    if (uuids) {
      for (const uuid of uuids)
        this.focusJobs.get(uuid)?.forEach((job) => job.controller.abort());
    } else {
      for (const jobs of this.focusJobs.values())
        jobs.forEach((job) => job.controller.abort());
    }
  }

  private async callCardFocus(
    uuid: string,
    options?: CardFocusOptions,
  ): Promise<void> {
    if (!this.attached || options?.signal?.aborted) return;
    const card = cardStore.byUuid(uuid);
    if (!card) return;
    let jobs = this.focusJobs.get(uuid);
    if (!jobs) this.focusJobs.set(uuid, (jobs = new Set()));
    for (const previous of jobs) {
      if (!previous.started || previous.leaving) previous.controller.abort();
    }
    const controller = new AbortController();
    const job = { controller, started: false, leaving: false };
    jobs.add(job);
    const cancel = () => controller.abort();
    options?.signal?.addEventListener("abort", cancel, { once: true });
    let finishQueued!: () => void;
    const queued = new Promise<void>((resolve) => {
      finishQueued = resolve;
    });
    const cancelQueued = () => {
      if (!job.started) finishQueued();
    };
    controller.signal.addEventListener("abort", cancelQueued, { once: true });
    try {
      await Promise.race([
        queued,
        this.playCardFocus(
          uuid,
          card,
          {
            signal: controller.signal,
            onReturnStart: () => {
              job.leaving = true;
              options?.onReturnStart?.();
            },
          },
          job,
        ),
      ]);
    } finally {
      controller.signal.removeEventListener("abort", cancelQueued);
      options?.signal?.removeEventListener("abort", cancel);
      jobs.delete(job);
      if (!jobs.size) this.focusJobs.delete(uuid);
    }
  }

  private async playCardFocus(
    uuid: string,
    card: CardType,
    options: CardFocusOptions,
    job: FocusJob,
  ): Promise<void> {
    const entry = this.ensureEntry(card);
    eventbus.emit(Task.Focus, { taskId: "", args: [uuid, options] });
    this.maybePreloadCard(card, true);
    if (
      card.location.zone === HAND ||
      card.location.zone === DECK ||
      card.location.zone === EXTRA
    ) {
      await this.callCardConfirm(uuid, options, true, job);
      return;
    }

    await this.enqueueEffect(
      entry,
      options?.signal,
      async (controller, current) => {
        job.started = true;
        const liveCard = cardStore.byUuid(uuid);
        if (
          !liveCard ||
          controller.signal.aborted ||
          shouldSkipAnimation() ||
          !this.renderingAvailable
        ) {
          return;
        }

        const outside =
          liveCard.location.zone === GRAVE ||
          liveCard.location.zone === REMOVED;
        const isGrave = liveCard.location.zone === GRAVE;
        const extraHeight = isGrave ? 0 : current.height * 0.5;
        const direction = matStore.isMe(liveCard.location.controller) ? -1 : 1;
        const raisedY =
          current.y - extraHeight / 2 + direction * current.height * 0.3;
        const timing = duelAnimation.reveal;
        entry.focusFlashStartedAt = defaultNow();
        entry.focusFlashDuration = Math.max(
          1,
          replayDuration(
            duelDuration(timing.enter) +
              duelDuration(timing.hold) +
              duelDuration(timing.leave),
          ),
        );
        entry.pose.focusFlash = 0;

        this.updateFlags(entry, { focusing: true });
        try {
          if (outside) {
            this.setPoseImmediate(entry, { zIndex: 1000 });
          } else {
            this.setPoseImmediate(entry, {
              focusActive: true,
              focusScale: 1,
              focusOpacity: 1,
            });
          }

          await this.tweenPose(
            entry,
            outside
              ? {
                  x: current.x - (extraHeight * MAT_METRICS.CARD_RATIO) / 2,
                  y: raisedY,
                  z: current.z + (isGrave ? 0 : 50),
                  height: current.height + extraHeight,
                  ry: 0,
                }
              : {
                  focusScale: 1.15,
                  focusOpacity: 0.7,
                },
            duelDuration(timing.enter),
            EASINGS.easeOutCubic,
          );
          if (controller.signal.aborted) return;

          if (outside) {
            await this.tweenPose(
              entry,
              {
                y: isGrave
                  ? raisedY + direction * current.height * 0.03
                  : raisedY,
                z: current.z + (isGrave ? 0 : 55),
              },
              duelDuration(timing.hold),
              EASINGS.linear,
            );
          } else {
            if (this.renderingAvailable)
              await presentationDelay(timing.hold, controller.signal);
          }
          if (controller.signal.aborted) return;

          options?.onReturnStart?.();
          await this.tweenPose(
            entry,
            outside
              ? {
                  x: current.x,
                  y: current.y,
                  z: current.z,
                  height: current.height,
                  ry: current.ry,
                  zIndex: 1000,
                }
              : {
                  focusScale: 1.5,
                  focusOpacity: 0,
                },
            duelDuration(timing.leave),
            EASINGS.easeInOutCubic,
          );
        } finally {
          entry.focusFlashDuration = 0;
          entry.pose.focusFlash = 0;
          this.setPoseImmediate(entry, {
            ...current,
            focusActive: false,
            focusScale: 1,
            focusOpacity: 0,
            focusFlash: 0,
            ...(outside ? { zIndex: liveCard.location.sequence } : {}),
          });
          this.updateFlags(entry, { focusing: false });
        }
      },
    );
  }

  private async callCardShuffle(
    uuid: string,
    options: CardShuffleOptions = {},
  ): Promise<void> {
    if (options.signal?.aborted) return;
    const card = cardStore.byUuid(uuid);
    if (isRebuilding() || !this.attached || !card) {
      options.onCovered?.();
      return;
    }
    const entry = this.ensureEntry(card);
    const isDeckShuffle = Boolean(
      options.deckSize && !options.setCard && !options.onCovered,
    );
    eventbus.emit(Task.Shuffle, { taskId: "", args: [uuid, options] });

    let covered = false;
    const coverOnce = () => {
      if (covered || options.signal?.aborted || !options.onCovered) return;
      covered = true;
      options.onCovered();
    };
    try {
      await this.enqueueEffect(
        entry,
        options.signal,
        async (controller, current) => {
          const liveCard = cardStore.byUuid(uuid);
          if (!liveCard) return;
          const setCard = options.setCard;
          const target = setCard?.slots[setCard.index];

          if (shouldSkipAnimation() || !this.renderingAvailable) {
            if (target) this.setPoseImmediate(entry, target);
            if (options.onCovered) {
              coverOnce();
              this.setPoseImmediate(entry, this.computeRestingPose(liveCard));
            }
            return;
          }

          let resting = target ? { ...current, ...target } : current;
          entry.deckShuffling = isDeckShuffle;
          this.updateFlags(entry, { shuffling: true });

          try {
            if (setCard) {
              const path = setShufflePath(setCard, current);
              const timing = duelAnimation.setShuffle;
              this.setPoseImmediate(entry, {
                ry: 180,
                zIndex: 50 + setCard.index,
              });
              for (const leg of [
                "gather",
                "split",
                "cross",
                "square",
              ] as const) {
                if (controller.signal.aborted) return;
                await this.tweenPose(
                  entry,
                  path[leg],
                  duelDuration(timing[leg]),
                  EASINGS.easeInOutSine,
                );
              }
              if (!controller.signal.aborted) {
                await this.tweenPose(
                  entry,
                  {
                    x: resting.x,
                    y: resting.y,
                    z: resting.z,
                    rz: resting.rz,
                    ry: resting.ry,
                    zIndex: resting.zIndex,
                  },
                  duelDuration(timing.spread),
                  EASINGS.easeInOutSine,
                );
              }
              return;
            }

            if (options.onCovered) {
              const path = handShufflePath(current, liveCard.location.sequence);
              const timing = duelAnimation.handShuffle;
              current.ry = liveCard.code > 0 ? 0 : 180;
              this.setPoseImmediate(entry, { ry: current.ry });
              await this.tweenPose(
                entry,
                { ...path.gather, z: current.z },
                duelDuration(timing.gather),
                EASINGS.easeInOutSine,
              );
              if (controller.signal.aborted) return;
              coverOnce();
              if (controller.signal.aborted) return;
              resting = { ...current, ...this.computeRestingPose(liveCard) };
              await this.tweenPose(
                entry,
                path.split,
                duelDuration(timing.split),
                EASINGS.easeInOutSine,
              );
              if (controller.signal.aborted) return;
              await this.tweenPose(
                entry,
                path.cross,
                duelDuration(timing.cross),
                EASINGS.easeInOutSine,
              );
              if (controller.signal.aborted) return;
              await this.tweenPose(
                entry,
                {
                  x: resting.x,
                  y: resting.y,
                  z: resting.z,
                  rz: resting.rz,
                  ry: resting.ry,
                  height: resting.height,
                  zIndex: resting.zIndex,
                },
                duelDuration(timing.spread),
                EASINGS.easeInOutSine,
              );
              return;
            }

            const size = options.deckSize;
            if (!size) return;
            const sequence = liveCard.location.sequence;
            this.setPoseImmediate(entry, { ry: 180, deckCut: 0 });
            await this.tweenPose(
              entry,
              { deckCut: 1 },
              duelDuration(duelAnimation.deckShuffle),
              (t) => deckShuffleProgress(t, sequence, size),
            );
          } finally {
            entry.deckShuffling = false;
            if (options.onCovered) {
              // 断线中止或跳帧提前退出时先完成手牌暗面归位，再按最新手牌张数与槽位计算落点以闭合空隙。
              coverOnce();
              const latestCard = cardStore.byUuid(uuid);
              if (latestCard) {
                resting = {
                  ...resting,
                  ...this.computeRestingPose(latestCard),
                };
              }
            }
            this.setPoseImmediate(entry, { ...resting, deckCut: 0 });
            this.updateFlags(entry, { shuffling: false });
          }
        },
        !isDeckShuffle,
      );
    } finally {
      // 舞台关闭或条目被替换也要让未取消的连接完成换码。
      coverOnce();
    }
  }

  private callSetCardShuffle(
    hosts: CardType[],
    signal: AbortSignal,
  ): Promise<unknown> {
    const slots = hosts.map(({ location }) => fieldPoint(location));
    return Promise.all(
      hosts.map(({ uuid }, index) =>
        hosts.length < 2
          ? this.callCardMove(uuid)
          : this.callCardShuffle(uuid, { signal, setCard: { slots, index } }),
      ),
    );
  }

  private async callCardAttack(
    uuid: string,
    options: CardAttackOptions,
  ): Promise<void> {
    if (!this.attached || options.signal?.aborted) return;
    const card = cardStore.byUuid(uuid);
    if (!card) return;
    const entry = this.ensureEntry(card);
    eventbus.emit(Task.Attack, { taskId: "", args: [uuid, options] });
    if (shouldSkipAnimation() || !this.renderingAvailable) {
      options.onImpact?.();
      return;
    }

    await this.enqueueEffect(
      entry,
      options?.signal,
      async (controller, current) => {
        const liveCard = cardStore.byUuid(uuid);
        if (!liveCard || controller.signal.aborted) return;
        if (shouldSkipAnimation() || !this.renderingAvailable) {
          options.onImpact?.();
          return;
        }

        const target = options.directAttack
          ? directAttackPoint(liveCard.location.controller)
          : fieldPoint(options.target);
        const dx = target.x - current.x;
        const dy = target.y - current.y;
        const distance = Math.hypot(dx, dy);
        const angle = distance
          ? (Math.atan2(dx, -dy) * 180) / Math.PI
          : current.rz;
        const rz =
          current.rz + ((((angle - current.rz) % 360) + 540) % 360) - 180;
        const powerful =
          (options.attack ?? liveCard.meta.data.atk ?? 0) >= 2000;
        const timing = duelAnimation.attack;
        const prepare = duelDuration(
          powerful ? timing.powerfulPrepare : timing.prepare,
        );
        const rush = duelDuration(powerful ? timing.powerfulRush : timing.rush);

        this.updateFlags(entry, { attacking: true });
        try {
          this.setPoseImmediate(entry, { zIndex: 100 });
          await this.tweenPose(
            entry,
            { z: 200 },
            prepare / 2,
            EASINGS.easeOutQuad,
          );
          if (controller.signal.aborted) return;

          await this.tweenPose(
            entry,
            {
              x: current.x - (distance ? dx / distance : 0) * 40,
              y: current.y - (distance ? dy / distance : 0) * 40,
              rz,
            },
            prepare / 2,
            EASINGS.easeInOutSine,
          );
          if (controller.signal.aborted) return;

          await this.tweenPose(
            entry,
            { x: target.x, y: target.y },
            rush,
            EASINGS.easeInCubic,
          );
          if (controller.signal.aborted) return;

          // 撞击瞬间释放战斗伤害等待，与原版完全同步。
          options.onImpact?.();
          if (this.renderingAvailable)
            await presentationDelay(timing.hold, controller.signal);
          if (controller.signal.aborted) return;

          await this.tweenPose(
            entry,
            {
              x: current.x,
              y: current.y,
              z: current.z,
              rz: current.rz,
              zIndex: 100,
            },
            duelDuration(timing.leave),
            EASINGS.easeOutCubic,
          );
        } finally {
          this.setPoseImmediate(entry, current);
          this.updateFlags(entry, { attacking: false });
        }
      },
    );
  }

  private async callCardHit(
    uuid: string,
    options: CardHitOptions,
  ): Promise<void> {
    if (!this.attached || options.signal?.aborted) return;
    const card = cardStore.byUuid(uuid);
    if (!card || shouldSkipAnimation()) return;

    const entry = this.ensureEntry(card);
    eventbus.emit(Task.Hit, { taskId: "", args: [uuid, options] });
    const controller = new AbortController();
    entry.activeAborts.add(controller);
    const cancel = () => controller.abort();
    const resetHit = () => {
      this.finishHitTweenImmediately(entry);
      this.setPoseImmediate(entry, { hitX: 0, hitY: 0 });
    };
    controller.signal.addEventListener("abort", resetHit, { once: true });
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();

    try {
      await this.enqueue(
        entry,
        async () => {
          const liveCard = cardStore.byUuid(uuid);
          if (!liveCard || controller.signal.aborted || shouldSkipAnimation()) {
            return;
          }
          const origin = fieldPoint(options.origin);
          const target = fieldPoint(liveCard.location);
          const dx = target.x - origin.x;
          const dy = target.y - origin.y;
          const distance = Math.hypot(dx, dy);
          if (!distance) return;

          const offsets = [12, -8, 5, -3, 0];
          const stepDur =
            duelDuration(duelAnimation.attack.hit) / offsets.length;
          try {
            for (const offset of offsets) {
              if (controller.signal.aborted || shouldSkipAnimation()) break;
              await this.tweenHit(
                entry,
                (dx / distance) * offset,
                (dy / distance) * offset,
                stepDur,
              );
            }
          } finally {
            this.finishHitTweenImmediately(entry);
            this.setPoseImmediate(entry, { hitX: 0, hitY: 0 });
          }
        },
        false,
      );
    } finally {
      controller.signal.removeEventListener("abort", resetHit);
      options.signal?.removeEventListener("abort", cancel);
      entry.activeAborts.delete(controller);
    }
  }

  // >>> DOM 锚点零重渲染直写 >>>

  private hostFrame?: { left: number; top: number; sx: number; sy: number };

  cacheStageFrame(
    frame: Pick<DOMRect, "left" | "top" | "width" | "height">,
    width: number,
    height: number,
  ) {
    this.hostFrame =
      frame.width && frame.height
        ? {
            left: frame.left,
            top: frame.top,
            sx: frame.width / width,
            sy: frame.height / height,
          }
        : undefined;
  }

  /** 与 .cardOrigin、.cardAnchor 和内缩 2% 的 .hitSurface 使用同一个变换。 */
  cardMenuBounds(uuid: string, element: HTMLElement) {
    const anchor = this.domAnchors.get(uuid);
    const frame = this.hostFrame;
    if (
      !anchor ||
      !frame ||
      anchor.hitSurface !== element ||
      anchor.height === undefined ||
      anchor.hitScale === undefined
    )
      return;
    const angle = ((anchor.angle ?? 0) * Math.PI) / 180;
    const sin = Math.sin(angle),
      cos = Math.cos(angle);
    const { scale, width, height } = this.viewport;
    const h = anchor.height * scale;
    const hitX = ((anchor.hitX ?? 0) * h) / MAT_METRICS.DECK_CARD_HEIGHT;
    const hitY = ((anchor.hitY ?? 0) * h) / MAT_METRICS.DECK_CARD_HEIGHT;
    const centerX =
      width / 2 + (anchor.x ?? 0) * scale + hitX * cos - hitY * sin;
    const centerY =
      height / 2 + (anchor.y ?? 0) * scale + hitX * sin + hitY * cos;
    const cardHeight = h * 0.96 * anchor.hitScale;
    const cardWidth = cardHeight * MAT_METRICS.CARD_RATIO;
    const w = Math.abs(cos) * cardWidth + Math.abs(sin) * cardHeight;
    const hBox = Math.abs(cos) * cardHeight + Math.abs(sin) * cardWidth;
    return {
      left: frame.left + (centerX - w / 2) * frame.sx,
      right: frame.left + (centerX + w / 2) * frame.sx,
      top: frame.top + (centerY - hBox / 2) * frame.sy,
      bottom: frame.top + (centerY + hBox / 2) * frame.sy,
    };
  }

  private syncAllDomAnchors(): void {
    for (const uuid of this.domAnchors.keys()) {
      const entry = this.entries.get(uuid);
      if (entry) this.applyDomAnchorTransform(uuid, entry);
    }
  }

  private applyDomAnchorTransform(
    uuid: string,
    entry: CardMotionEntry,
    hoverOnly = false,
  ): void {
    const anchor = this.domAnchors.get(uuid);
    if (!anchor || this.entries.get(uuid) !== entry) return;
    this.applyPoseToDomAnchor(
      anchor,
      entry.card,
      entry.pose,
      this.isHandCardLifted(uuid),
      entry,
      hoverOnly,
    );
  }

  private anchorStyle(element: HTMLElement | SVGSVGElement): AnchorStyle {
    let applied = this.appliedAnchorStyles.get(element);
    if (!applied) {
      applied = {};
      this.appliedAnchorStyles.set(element, applied);
    }
    return applied;
  }

  private applyTransform(
    element: HTMLElement | SVGSVGElement,
    transform: string,
    applied = this.anchorStyle(element),
  ): void {
    if (applied.transform !== transform)
      element.style.transform = applied.transform = transform;
  }

  private applyPoseToDomAnchor(
    anchor: DomAnchor,
    card: CardType,
    pose: CardPose3D,
    liftedHand: boolean,
    entry?: CardMotionEntry,
    hoverOnly = false,
  ): void {
    if (this.isRestoringReplay()) return;
    const { element, hitSurface, linkArrows, chainMarkers, fieldInfo } = anchor;
    const { sequence } = card.location;
    const visualPose = this.writeVisualPose(this.anchorPose, card, pose, entry);
    const projection = this.projectVisualPose(visualPose, sequence, entry);
    if (
      anchor.projection === projection &&
      anchor.projectionVersion === projection.version &&
      anchor.zIndex === pose.zIndex &&
      anchor.hovered === liftedHand &&
      anchor.infoHeight !== undefined
    )
      return;
    if (!hoverOnly) {
      anchor.projection = projection;
      anchor.projectionVersion = projection.version;
      anchor.zIndex = pose.zIndex;
    }
    const visualQuad = projection.anchor;
    if (!hoverOnly) {
      const scale = Math.max(0, pose.height / MAT_METRICS.DECK_CARD_HEIGHT);
      const cutX = pose.deckCut
        ? deckShuffleX(pose.deckCut, sequence, pose.y, pose.height)
        : 0;
      const tx = pose.x + pose.hitX + cutX;
      const ty = pose.y + pose.hitY;
      const applied = this.anchorStyle(element);
      if (
        anchor.x !== tx ||
        anchor.y !== ty ||
        anchor.angle !== pose.rz ||
        anchor.height !== pose.height
      ) {
        anchor.x = tx;
        anchor.y = ty;
        anchor.angle = pose.rz;
        anchor.height = pose.height;
        this.applyTransform(
          element,
          `translate(${tx}px, ${ty}px) rotateZ(${pose.rz}deg) scale(${scale})`,
          applied,
        );
      }
      const zIndex = Math.round(pose.zIndex);
      if (applied.zIndex !== zIndex)
        element.style.zIndex = String((applied.zIndex = zIndex));
    }

    if (hitSurface || linkArrows || chainMarkers || fieldInfo) {
      const hit = computeHitSurfaceCompensationInto(
        this.hitCompensation,
        pose,
        this.viewport,
        sequence,
        visualQuad,
      );
      const hitTx = Math.abs(hit.hitTx) < 0.01 ? 0 : hit.hitTx;
      const hitTy = Math.abs(hit.hitTy) < 0.01 ? 0 : hit.hitTy;
      const scale = Math.abs(hit.hitScale - 1) < 0.0005 ? 1 : hit.hitScale;
      if (
        hitTx !== anchor.hitX ||
        hitTy !== anchor.hitY ||
        scale !== anchor.hitScale ||
        anchor.infoAngle !== pose.rz ||
        anchor.infoHeight !== pose.height
      ) {
        anchor.hitX = hitTx;
        anchor.hitY = hitTy;
        anchor.hitScale = scale;
        anchor.infoAngle = pose.rz;
        anchor.infoHeight = pose.height;
        const translate = `translate(${hitTx}px, ${hitTy}px)`;
        if (hitSurface || linkArrows) {
          const transform = `${translate} scale(${scale})`;
          if (hitSurface) this.applyTransform(hitSurface, transform);
          if (linkArrows) this.applyTransform(linkArrows, transform);
        }
        if (chainMarkers || fieldInfo) {
          const transform = `${translate} translate(-50%, -50%) rotateZ(${-pose.rz}deg)`;
          if (chainMarkers) this.applyTransform(chainMarkers, transform);
          if (fieldInfo) {
            const inverseScale =
              MAT_METRICS.DECK_CARD_HEIGHT / Math.max(pose.height, 1);
            this.applyTransform(
              fieldInfo,
              `${transform} scale(${inverseScale})`,
            );
          }
        }
      }
    }
    if (anchor.hovered !== liftedHand) {
      anchor.hovered = liftedHand;
      element.dataset.cardHovered = liftedHand ? "true" : "false";
    }
    if (hoverOnly) return;
    const facing = visualQuad.facingFront ? "front" : "back";
    const depth = pose.z + Math.min(pose.subZ, 100 - pose.subZ) * 4;
    if (anchor.facing !== facing)
      element.dataset.cardFacing = anchor.facing = facing;
    if (anchor.flip !== visualPose.ry)
      element.dataset.cardRy = String((anchor.flip = visualPose.ry));
    if (anchor.depth !== depth)
      element.dataset.cardDepth = String((anchor.depth = depth));
  }

  private emitActiveSetChange(): void {
    for (const listener of this.activeSetListeners) {
      listener();
    }
  }

  private emitDestructionsChange(): void {
    this.markVisualDirty();
    for (const listener of this.destructionListeners) {
      listener();
    }
  }
}
