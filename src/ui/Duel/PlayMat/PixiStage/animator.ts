import { subscribe } from "valtio";

import { getCardImgUrl, ygopro } from "@/api";
import { isExtraDeckCard } from "@/common";
import { duelAnimation, duelDuration } from "@/infra/duelAnimation";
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
import {
  computeBarrierSettleMs,
  defaultNow,
  subscribeBarrierArrived,
} from "@/infra/packetLookahead";
import { presentationDelay } from "@/infra/presentationDelay";
import {
  isRebuilding,
  replayDuration,
  replayPresentation,
} from "@/infra/replayPresentation";
import { cardStore, type CardType, isMe, matStore } from "@/stores";
import { appearanceStore, sleeveUrl } from "@/stores/appearanceStore";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { settingStore } from "@/stores/settingStore";

import { deckShuffleProgress, deckShuffleX } from "../Card/springs/deckShuffle";
import { handShufflePath } from "../Card/springs/handShuffle";
import { outsidePoint } from "../Card/springs/moveToOutside";
import { setShufflePath } from "../Card/springs/setShuffle";
import { directAttackPoint, fieldPoint } from "../fieldGeometry";
import { computeBoardStackMetrics } from "../ZoneCounts/perfHelpers";
import {
  type CardPose3D,
  computeStaticCardPose,
  createCardPose3D,
  MAT_METRICS,
  projectCardPose,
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

interface ActiveTween {
  keys: NumericPoseKey[];
  from: Partial<Record<NumericPoseKey, number>>;
  to: Partial<Record<NumericPoseKey, number>>;
  startedAt: number;
  duration: number;
  easing: EasingFn;
  barrierSettled: boolean;
  resolve: () => void;
}

interface ActiveHitTween {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  startedAt: number;
  duration: number;
  easing: EasingFn;
  barrierSettled: boolean;
  resolve: () => void;
}

export interface CardAnimationFlags {
  presenting: boolean;
  confirming: boolean;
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
  target?: { x: number; y: number };
  banished: boolean;
}

interface ActiveDestructionTween {
  state: DestructionVisualState;
  startedAt: number;
  duration: number;
  resolve: () => void;
}

interface CardMotionEntry {
  uuid: string;
  pose: CardPose3D;
  flags: CardAnimationFlags;
  queue: Promise<void>;
  pendingPresentCount: number;
  activeTween: ActiveTween | null;
  activeHitTween: ActiveHitTween | null;
  activeAborts: Set<AbortController>;
  lastZone: number;
  lastSequence: number;
}

const DEFAULT_FLAGS: Readonly<CardAnimationFlags> = Object.freeze({
  presenting: false,
  confirming: false,
  focusing: false,
  shuffling: false,
  attacking: false,
  overlayAnimation: undefined,
  hiddenByDestruction: false,
});

function shouldSkipAnimation(): boolean {
  return (
    (typeof document !== "undefined" && document.hidden) ||
    replayPresentation.seeking ||
    !settingStore.animation.enabled
  );
}

function isCoarsePointer(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(any-pointer: coarse)").matches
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
  private readonly domAnchors = new Map<string, HTMLElement>();
  private readonly cardFlagListeners = new Map<
    string,
    Set<(flags: CardAnimationFlags) => void>
  >();
  private readonly activeSetListeners = new Set<() => void>();
  private readonly destructionListeners = new Set<() => void>();
  private readonly destructions = new Map<string, ActiveDestructionTween>();
  private readonly activeAnimationUuids = new Set<string>();

  private viewport: ViewportProjectionParams = {
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 720,
    scale: 1,
  };
  private attached = false;
  private rafId = 0;
  private dirtyVisual = true;
  private unsubscribeBarrier?: () => void;
  private unsubscribeAnimationSetting?: () => void;
  private unsubscribeDialogReset?: () => void;
  private onVisibilityChange?: () => void;

  /** 挂载到决斗盘生命周期：绑定演出总线、交互栅栏与跳过监听，并启动时间步循环。 */
  attach(): void {
    if (this.attached) return;
    this.attached = true;

    registerDuelPresentation({
      callCardMove: (uuid, options) => this.callCardMove(uuid, options),
      callCardFocus: (uuid, options) => this.callCardFocus(uuid, options),
      callCardConfirm: (uuid, options) => this.callCardConfirm(uuid, options),
      callCardShuffle: (uuid, options) => this.callCardShuffle(uuid, options),
      callSetCardShuffle: (hosts, signal) =>
        this.callSetCardShuffle(hosts, signal),
      callCardAttack: (uuid, options) => this.callCardAttack(uuid, options),
      callCardHit: (uuid, options) => this.callCardHit(uuid, options),
    });

    this.unsubscribeBarrier = subscribeBarrierArrived(() => {
      this.handleBarrierArrived();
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
    this.unsubscribeDialogReset = registerDuelDialogReset(() => {
      this.abortTransientPresentations();
    });

    this.startLoop();
  }

  /** 卸载舞台时清理全部挂起动画、事件订阅与 mountedCards 标记。 */
  detach(): void {
    if (!this.attached) return;
    this.attached = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    this.unsubscribeBarrier?.();
    this.unsubscribeBarrier = undefined;
    this.unsubscribeAnimationSetting?.();
    this.unsubscribeAnimationSetting = undefined;
    this.unsubscribeDialogReset?.();
    this.unsubscribeDialogReset = undefined;
    if (this.onVisibilityChange && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.onVisibilityChange = undefined;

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
    this.dirtyVisual = true;
    this.syncAllDomAnchors();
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
    const coarse = isCoarsePointer();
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
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      presentUuids.add(card.uuid);
      mountedCards.add(card.uuid);
      const staticPose = computeStaticCardPose(card, {
        isMe,
        handCount: handCounts[card.location.controller] ?? 1,
        isCoarsePointer: coarse,
        extraStackIndex: metrics.extraStackIndices.get(card.uuid),
        deckReserved: options.deckReserved,
      });

      const existing = this.entries.get(card.uuid);
      if (!existing) {
        const entry: CardMotionEntry = {
          uuid: card.uuid,
          pose: options.placeImmediately
            ? staticPose
            : createCardPose3D(staticPose),
          flags: { ...DEFAULT_FLAGS },
          queue: Promise.resolve(),
          pendingPresentCount: 0,
          activeTween: null,
          activeHitTween: null,
          activeAborts: new Set(),
          lastZone: card.location.zone,
          lastSequence: card.location.sequence,
        };
        this.entries.set(card.uuid, entry);
        this.applyDomAnchorTransform(card.uuid, entry);
      } else {
        existing.lastSequence = card.location.sequence;
        if (options.placeImmediately || replayPresentation.seeking) {
          // seek-snap 或重连补发：原地同步瞬移落位
          this.finishTweenImmediately(existing);
          this.finishHitTweenImmediately(existing);
          Object.assign(existing.pose, staticPose);
          existing.lastZone = card.location.zone;
          this.applyDomAnchorTransform(card.uuid, existing);
        } else {
          const isIdle =
            !existing.activeTween &&
            !existing.flags.presenting &&
            !existing.flags.focusing &&
            !existing.flags.confirming &&
            !existing.flags.shuffling &&
            !existing.flags.attacking;
          // 仅对原本就位于目标区的静止卡同步层级/朝向，防止多卡错峰移卡尚未起飞前提前改动样式。
          if (isIdle && existing.lastZone === card.location.zone) {
            const { zone, sequence, is_overlay } = card.location;
            if (!is_overlay && (zone === GRAVE || zone === REMOVED)) {
              existing.pose.zIndex = sequence;
            } else if (!is_overlay && (zone === DECK || zone === EXTRA)) {
              const stackIndex =
                zone === EXTRA
                  ? metrics.extraStackIndices.get(card.uuid) ?? sequence
                  : sequence;
              existing.pose.z = stackIndex;
              existing.pose.zIndex = stackIndex;
              existing.pose.ry = staticPose.ry;
              this.applyDomAnchorTransform(card.uuid, existing);
            } else if (!is_overlay && zone === HAND) {
              // 静止手牌朝向随公开卡号同步更新。
              existing.pose.ry = staticPose.ry;
              existing.pose.zIndex = staticPose.zIndex;
              this.applyDomAnchorTransform(card.uuid, existing);
            } else if (!is_overlay && (zone === MZONE || zone === SZONE)) {
              existing.pose.ry = staticPose.ry;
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
      this.domAnchors.delete(uuid);
      if (this.activeAnimationUuids.delete(uuid)) {
        activeSetChanged = true;
      }
    }

    this.dirtyVisual = true;
    if (activeSetChanged) {
      this.emitActiveSetChange();
    }
  }

  /** 上下文恢复或外部需要立即对齐静止位姿时，同步将全场卡片一步落位。 */
  snapAllToResting(): void {
    const cards = cardStore.inner;
    this.syncCardStore(cards, {
      placeImmediately: true,
      deckReserved: matStore.deckReserved,
    });
    this.dirtyVisual = true;
  }

  /** 注册或注销顶层透明 DOM 交互锚点元素引用，供 rAF 零重渲染直写 transform。 */
  registerDomAnchor(uuid: string, element: HTMLElement | null): void {
    if (!element) {
      this.domAnchors.delete(uuid);
      return;
    }
    this.domAnchors.set(uuid, element);
    const entry = this.entries.get(uuid);
    if (entry) {
      this.applyDomAnchorTransform(uuid, entry);
    } else {
      const card = cardStore.byUuid(uuid);
      if (card) {
        const pose = this.computeRestingPose(card);
        this.applyPoseToDomElement(element, pose, card.location.sequence);
      }
    }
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
  getDestructions(): DestructionVisualState[] {
    const list: DestructionVisualState[] = [];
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

  /** 消费并查询自上一帧以来是否有姿态/特效变化（可避免静态帧多余计算）。 */
  hasActiveMotion(): boolean {
    if (this.dirtyVisual || this.destructions.size > 0) return true;
    for (const entry of this.entries.values()) {
      if (entry.activeTween || entry.activeHitTween) return true;
    }
    return false;
  }

  clearDirtyFlag(): void {
    this.dirtyVisual = false;
  }

  /** 推进一帧纯数值插值并直写发生位移卡片的透明 DOM 锚点 transform。 */
  step(now = defaultNow()): void {
    let anyChanged = false;
    const completedResolvers: Array<() => void> = [];

    for (const entry of this.entries.values()) {
      let entryMoved = false;
      const tween = entry.activeTween;
      if (tween) {
        const elapsed = Math.max(0, now - tween.startedAt);
        const rawT =
          tween.duration <= 0 ? 1 : Math.min(1, elapsed / tween.duration);
        const easedT = rawT >= 1 ? 1 : tween.easing(rawT);
        for (let i = 0; i < tween.keys.length; i++) {
          const key = tween.keys[i];
          const fromVal = tween.from[key] ?? 0;
          const toVal = tween.to[key] ?? fromVal;
          entry.pose[key] =
            rawT >= 1 ? toVal : fromVal + (toVal - fromVal) * easedT;
        }
        entryMoved = true;
        if (rawT >= 1) {
          entry.activeTween = null;
          completedResolvers.push(tween.resolve);
        }
      }

      const hitTween = entry.activeHitTween;
      if (hitTween) {
        const elapsed = Math.max(0, now - hitTween.startedAt);
        const rawT =
          hitTween.duration <= 0 ? 1 : Math.min(1, elapsed / hitTween.duration);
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

      if (entryMoved) {
        anyChanged = true;
        this.applyDomAnchorTransform(entry.uuid, entry);
      }
    }

    for (const [uuid, dt] of this.destructions) {
      const elapsed = Math.max(0, now - dt.startedAt);
      const rawT = dt.duration <= 0 ? 1 : Math.min(1, elapsed / dt.duration);
      dt.state.progress = rawT;
      anyChanged = true;
      if (rawT >= 1) {
        this.destructions.delete(uuid);
        completedResolvers.push(dt.resolve);
      }
    }

    if (anyChanged) {
      this.dirtyVisual = true;
    }

    for (let i = 0; i < completedResolvers.length; i++) {
      completedResolvers[i]();
    }
  }

  private startLoop(): void {
    const tick = () => {
      if (!this.attached) return;
      this.step(defaultNow());
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private ensureEntry(card: CardType): CardMotionEntry {
    let entry = this.entries.get(card.uuid);
    if (!entry) {
      entry = {
        uuid: card.uuid,
        pose: this.computeRestingPose(card),
        flags: { ...DEFAULT_FLAGS },
        queue: Promise.resolve(),
        pendingPresentCount: 0,
        activeTween: null,
        activeHitTween: null,
        activeAborts: new Set(),
        lastZone: card.location.zone,
        lastSequence: card.location.sequence,
      };
      this.entries.set(card.uuid, entry);
      mountedCards.add(card.uuid);
    }
    return entry;
  }

  private computeRestingPose(card: CardType): CardPose3D {
    const cards = cardStore.inner;
    const metrics = computeBoardStackMetrics(cards);
    const handCount = cardStore.at(HAND, card.location.controller).length;
    return computeStaticCardPose(card, {
      isMe,
      handCount,
      isCoarsePointer: isCoarsePointer(),
      extraStackIndex: metrics.extraStackIndices.get(card.uuid),
      deckReserved: matStore.deckReserved,
    });
  }

  private enqueue(
    entry: CardMotionEntry,
    task: () => Promise<void>,
    present = true,
  ): Promise<void> {
    if (present) {
      entry.pendingPresentCount += 1;
      if (entry.pendingPresentCount === 1) {
        this.updateFlags(entry, { presenting: true });
      }
    }
    const next = entry.queue.then(async () => {
      try {
        await task();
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

  private updateFlags(
    entry: CardMotionEntry,
    patch: Partial<CardAnimationFlags>,
  ): void {
    let changed = false;
    const nextFlags = { ...entry.flags };
    for (const key of Object.keys(patch) as (keyof CardAnimationFlags)[]) {
      if (nextFlags[key] !== patch[key]) {
        (nextFlags as Record<string, unknown>)[key] = patch[key];
        changed = true;
      }
    }
    if (!changed) return;
    entry.flags = nextFlags;

    const isActive =
      nextFlags.presenting ||
      nextFlags.confirming ||
      nextFlags.focusing ||
      nextFlags.shuffling ||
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
    this.dirtyVisual = true;
  }

  private setPoseImmediate(
    entry: CardMotionEntry,
    patch: Partial<CardPose3D>,
  ): void {
    Object.assign(entry.pose, patch);
    this.dirtyVisual = true;
    this.applyDomAnchorTransform(entry.uuid, entry);
  }

  private tweenPose(
    entry: CardMotionEntry,
    target: Partial<Record<NumericPoseKey, number>>,
    durationMs: number,
    easing: EasingFn = EASINGS.easeOutCubic,
    immediate = false,
  ): Promise<void> {
    this.finishTweenImmediately(entry);
    const scaledDuration =
      immediate || shouldSkipAnimation()
        ? 0
        : Math.max(0, replayDuration(durationMs));

    const keys = Object.keys(target) as NumericPoseKey[];
    if (scaledDuration <= 0 || keys.length === 0) {
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        const value = target[key];
        if (value !== undefined) entry.pose[key] = value;
      }
      this.dirtyVisual = true;
      this.applyDomAnchorTransform(entry.uuid, entry);
      return Promise.resolve();
    }

    const from: Partial<Record<NumericPoseKey, number>> = {};
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      from[key] = entry.pose[key];
    }

    return new Promise<void>((resolve) => {
      entry.activeTween = {
        keys,
        from,
        to: { ...target },
        startedAt: defaultNow(),
        duration: scaledDuration,
        easing,
        barrierSettled: false,
        resolve,
      };
      this.dirtyVisual = true;
    });
  }

  private tweenHit(
    entry: CardMotionEntry,
    toX: number,
    toY: number,
    durationMs: number,
  ): Promise<void> {
    this.finishHitTweenImmediately(entry);
    const scaledDuration = shouldSkipAnimation()
      ? 0
      : Math.max(0, replayDuration(durationMs));
    if (scaledDuration <= 0) {
      entry.pose.hitX = toX;
      entry.pose.hitY = toY;
      this.dirtyVisual = true;
      this.applyDomAnchorTransform(entry.uuid, entry);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      entry.activeHitTween = {
        fromX: entry.pose.hitX,
        fromY: entry.pose.hitY,
        toX,
        toY,
        startedAt: defaultNow(),
        duration: scaledDuration,
        easing: EASINGS.easeOutSine,
        barrierSettled: false,
        resolve,
      };
      this.dirtyVisual = true;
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
    this.dirtyVisual = true;
    this.applyDomAnchorTransform(entry.uuid, entry);
    tween.resolve();
  }

  private finishHitTweenImmediately(entry: CardMotionEntry): void {
    const hitTween = entry.activeHitTween;
    if (!hitTween) return;
    entry.activeHitTween = null;
    entry.pose.hitX = hitTween.toX;
    entry.pose.hitY = hitTween.toY;
    this.dirtyVisual = true;
    this.applyDomAnchorTransform(entry.uuid, entry);
    hitTween.resolve();
  }

  /** 联机交互栅栏到达：所有在途纯数值缓动在 <= 45ms 内平滑收尾，绝不先弹窗后飞卡。 */
  private handleBarrierArrived(): void {
    if (replayPresentation.seeking) return;
    const now = defaultNow();
    for (const entry of this.entries.values()) {
      const tween = entry.activeTween;
      if (tween && !tween.barrierSettled) {
        tween.barrierSettled = true;
        const elapsed = Math.max(0, now - tween.startedAt);
        const remaining = Math.max(0, tween.duration - elapsed);
        const settleMs = computeBarrierSettleMs(remaining);
        if (settleMs <= 4) {
          this.finishTweenImmediately(entry);
        } else {
          // 从当前插值位置重新开始 <= 45ms 的丝滑收尾段
          for (let i = 0; i < tween.keys.length; i++) {
            const key = tween.keys[i];
            tween.from[key] = entry.pose[key];
          }
          tween.startedAt = now;
          tween.duration = settleMs;
        }
      }
      const hitTween = entry.activeHitTween;
      if (hitTween && !hitTween.barrierSettled) {
        hitTween.barrierSettled = true;
        const elapsed = Math.max(0, now - hitTween.startedAt);
        const remaining = Math.max(0, hitTween.duration - elapsed);
        const settleMs = computeBarrierSettleMs(remaining);
        if (settleMs <= 4) {
          this.finishHitTweenImmediately(entry);
        } else {
          hitTween.fromX = entry.pose.hitX;
          hitTween.fromY = entry.pose.hitY;
          hitTween.startedAt = now;
          hitTween.duration = settleMs;
        }
      }
    }
  }

  private flushAllActiveTweensToEnd(): void {
    for (const entry of this.entries.values()) {
      this.finishTweenImmediately(entry);
      this.finishHitTweenImmediately(entry);
    }
    for (const [uuid, dt] of this.destructions) {
      dt.state.progress = 1;
      this.destructions.delete(uuid);
      dt.resolve();
    }
    this.emitDestructionsChange();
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
    if (!mountedCards.has(uuid)) return;
    const card = cardStore.byUuid(uuid);
    if (!card) return;
    const entry = this.ensureEntry(card);

    if (options?.immediate) {
      this.finishTweenImmediately(entry);
      this.finishHitTweenImmediately(entry);
      entry.lastZone = card.location.zone;
      this.setPoseImmediate(entry, this.computeRestingPose(card));
      return;
    }

    await this.enqueue(entry, async () => {
      const liveCard = cardStore.byUuid(uuid);
      if (!liveCard) return;
      entry.lastZone = liveCard.location.zone;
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
        EASINGS.linear,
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

    const resting = this.computeRestingPose(card);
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
            EASINGS.linear,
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
        EASINGS.easeOutCubic,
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
        EASINGS.easeOutCubic,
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
        EASINGS.easeOutCubic,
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
        EASINGS.linear,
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
    const backSrc = getCardBackUrl(card);
    const imageUrl = faceup && card.code ? getCardImgUrl(card.code) : backSrc;
    const target =
      card.location.zone === GRAVE || card.location.zone === REMOVED
        ? outsidePoint(card.location)
        : undefined;
    const banished = card.location.zone === REMOVED;

    const runPhase = (
      stage: DestructionVisualState["stage"],
      baseDuration: number,
    ): Promise<void> => {
      if (controller.signal.aborted || shouldSkipAnimation()) {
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
      if (this.destructions.delete(card.uuid)) {
        this.emitDestructionsChange();
      }
      this.updateFlags(entry, { hiddenByDestruction: false });
    }
  }

  private async callCardConfirm(
    uuid: string,
    options?: CardConfirmOptions,
    forActivation = false,
  ): Promise<void> {
    if (!mountedCards.has(uuid)) return;
    const card = cardStore.byUuid(uuid);
    if (!card) return;
    const entry = this.ensureEntry(card);

    await this.enqueue(entry, async () => {
      const liveCard = cardStore.byUuid(uuid);
      if (!liveCard || options?.signal?.aborted) return;
      if (shouldSkipAnimation()) {
        if (liveCard.location.zone === HAND && liveCard.code > 0) {
          this.setPoseImmediate(entry, { ry: 0 });
        }
        return;
      }

      const current = { ...entry.pose };
      const resting: CardPose3D = {
        ...current,
        ry:
          liveCard.location.zone === HAND && liveCard.code > 0 ? 0 : current.ry,
      };
      const controller = new AbortController();
      entry.activeAborts.add(controller);
      const cancel = () => {
        controller.abort();
        this.finishTweenImmediately(entry);
        this.setPoseImmediate(entry, resting);
      };
      options?.signal?.addEventListener("abort", cancel, { once: true });
      if (options?.signal?.aborted) cancel();

      this.updateFlags(
        entry,
        forActivation ? { focusing: true } : { confirming: true },
      );
      const distance =
        liveCard.location.zone === HAND ||
        liveCard.location.zone === DECK ||
        liveCard.location.zone === EXTRA
          ? current.height * 0.45
          : current.height * 0.12;
      const timing = forActivation
        ? duelAnimation.reveal
        : duelAnimation.confirm;

      try {
        this.setPoseImmediate(entry, { zIndex: 100 });
        await this.tweenPose(
          entry,
          {
            y:
              current.y +
              (matStore.isMe(liveCard.location.controller) ? -1 : 1) * distance,
            z: current.z + 18,
            ry: 0,
          },
          duelDuration(timing.enter),
          EASINGS.easeOutCubic,
        );
        if (controller.signal.aborted) return;
        await presentationDelay(
          timing.hold,
          controller.signal,
          forActivation ? "animation" : "reading",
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
        options?.signal?.removeEventListener("abort", cancel);
        entry.activeAborts.delete(controller);
        this.setPoseImmediate(entry, resting);
        this.updateFlags(
          entry,
          forActivation ? { focusing: false } : { confirming: false },
        );
      }
    });
  }

  private async callCardFocus(
    uuid: string,
    options?: CardFocusOptions,
  ): Promise<void> {
    if (!mountedCards.has(uuid)) return;
    const card = cardStore.byUuid(uuid);
    if (!card) return;
    if (
      card.location.zone === HAND ||
      card.location.zone === DECK ||
      card.location.zone === EXTRA
    ) {
      await this.callCardConfirm(uuid, options, true);
      return;
    }

    const entry = this.ensureEntry(card);
    const controller = new AbortController();
    entry.activeAborts.add(controller);
    const cancel = () => {
      controller.abort();
      this.finishTweenImmediately(entry);
    };
    options?.signal?.addEventListener("abort", cancel, { once: true });
    if (options?.signal?.aborted) cancel();

    try {
      await this.enqueue(entry, async () => {
        const liveCard = cardStore.byUuid(uuid);
        if (!liveCard || controller.signal.aborted || shouldSkipAnimation()) {
          return;
        }
        const current = { ...entry.pose };
        const outside =
          liveCard.location.zone === GRAVE ||
          liveCard.location.zone === REMOVED;
        const isGrave = liveCard.location.zone === GRAVE;
        const extraHeight = isGrave ? 0 : current.height * 0.5;
        const direction = matStore.isMe(liveCard.location.controller) ? -1 : 1;
        const raisedY =
          current.y - extraHeight / 2 + direction * current.height * 0.3;
        const timing = duelAnimation.reveal;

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
          this.setPoseImmediate(entry, {
            ...current,
            focusActive: false,
            focusScale: 1,
            focusOpacity: 0,
            ...(outside ? { zIndex: liveCard.location.sequence } : {}),
          });
          this.updateFlags(entry, { focusing: false });
        }
      });
    } finally {
      options?.signal?.removeEventListener("abort", cancel);
      entry.activeAborts.delete(controller);
    }
  }

  private async callCardShuffle(
    uuid: string,
    options: CardShuffleOptions = {},
  ): Promise<void> {
    if (options.signal?.aborted) return;
    const card = cardStore.byUuid(uuid);
    if (isRebuilding() || !mountedCards.has(uuid) || !card) {
      options.onCovered?.();
      return;
    }
    const entry = this.ensureEntry(card);

    await this.enqueue(entry, async () => {
      const liveCard = cardStore.byUuid(uuid);
      if (!liveCard || options.signal?.aborted) return;
      const setCard = options.setCard;
      const target = setCard?.slots[setCard.index];

      if (shouldSkipAnimation()) {
        if (target) this.setPoseImmediate(entry, target);
        if (options.onCovered) {
          options.onCovered();
          this.setPoseImmediate(entry, this.computeRestingPose(liveCard));
        }
        return;
      }

      const current = { ...entry.pose };
      let resting: CardPose3D = target ? { ...current, ...target } : current;
      const controller = new AbortController();
      entry.activeAborts.add(controller);
      const cancel = () => {
        controller.abort();
        this.finishTweenImmediately(entry);
        this.setPoseImmediate(entry, resting);
      };
      options.signal?.addEventListener("abort", cancel, { once: true });
      this.updateFlags(entry, { shuffling: true });

      try {
        if (setCard) {
          const path = setShufflePath(setCard, current);
          const timing = duelAnimation.setShuffle;
          this.setPoseImmediate(entry, { ry: 180, zIndex: 50 + setCard.index });
          for (const leg of ["gather", "split", "cross", "square"] as const) {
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
            path.gather,
            duelDuration(timing.gather),
            EASINGS.easeInOutSine,
          );
          if (controller.signal.aborted) return;
          options.onCovered();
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
        options.signal?.removeEventListener("abort", cancel);
        entry.activeAborts.delete(controller);
        this.setPoseImmediate(entry, { ...resting, deckCut: 0 });
        this.updateFlags(entry, { shuffling: false });
      }
    });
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
    if (!mountedCards.has(uuid) || options.signal?.aborted) return;
    const card = cardStore.byUuid(uuid);
    if (!card) return;
    if (shouldSkipAnimation()) {
      options.onImpact?.();
      return;
    }

    const entry = this.ensureEntry(card);
    const controller = new AbortController();
    entry.activeAborts.add(controller);
    const cancel = () => {
      controller.abort();
      this.finishTweenImmediately(entry);
    };
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();

    try {
      await this.enqueue(entry, async () => {
        const liveCard = cardStore.byUuid(uuid);
        if (!liveCard || controller.signal.aborted) return;
        if (shouldSkipAnimation()) {
          options.onImpact?.();
          return;
        }

        const current = { ...entry.pose };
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
      });
    } finally {
      options.signal?.removeEventListener("abort", cancel);
      entry.activeAborts.delete(controller);
    }
  }

  private async callCardHit(
    uuid: string,
    options: CardHitOptions,
  ): Promise<void> {
    if (!mountedCards.has(uuid) || options.signal?.aborted) return;
    const card = cardStore.byUuid(uuid);
    if (!card || shouldSkipAnimation()) return;

    const entry = this.ensureEntry(card);
    const controller = new AbortController();
    entry.activeAborts.add(controller);
    const resetHit = () => {
      controller.abort();
      this.finishHitTweenImmediately(entry);
      this.setPoseImmediate(entry, { hitX: 0, hitY: 0 });
    };
    options.signal?.addEventListener("abort", resetHit, { once: true });
    if (options.signal?.aborted) resetHit();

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
      options.signal?.removeEventListener("abort", resetHit);
      entry.activeAborts.delete(controller);
    }
  }

  // >>> DOM 锚点零重渲染直写 >>>

  private syncAllDomAnchors(): void {
    for (const [uuid, element] of this.domAnchors) {
      const entry = this.entries.get(uuid);
      if (entry) {
        this.applyPoseToDomElement(element, entry.pose, entry.lastSequence);
      }
    }
  }

  private applyDomAnchorTransform(uuid: string, entry: CardMotionEntry): void {
    const element = this.domAnchors.get(uuid);
    if (!element) return;
    this.applyPoseToDomElement(element, entry.pose, entry.lastSequence);
  }

  private applyPoseToDomElement(
    element: HTMLElement,
    pose: CardPose3D,
    sequence: number,
  ): void {
    const quad = projectCardPose(pose, this.viewport, sequence, 1);
    const scale = Math.max(0, pose.height / MAT_METRICS.DECK_CARD_HEIGHT);
    const cutX = pose.deckCut
      ? deckShuffleX(pose.deckCut, sequence, pose.y, pose.height)
      : 0;
    // `.cardOrigin` 已同步应用 `--neos-adaptive-scale` 缩放，此处直接写入棋盘平面坐标，
    // 兼顾热区点击精准重合与原版 `.mat-card` 平面位姿/受击/洗切偏移契约 100% 一致。
    const tx = pose.x + pose.hitX + cutX;
    const ty = pose.y + pose.hitY;
    element.style.transform = `translate(${tx}px, ${ty}px) rotateZ(${pose.rz}deg) scale(${scale})`;
    element.style.zIndex = String(Math.round(pose.zIndex));
    element.dataset.cardFacing = quad.facingFront ? "front" : "back";
    element.dataset.cardDepth = String(
      Math.round(pose.z + Math.min(pose.subZ, 100 - pose.subZ) * 4),
    );
  }

  private emitActiveSetChange(): void {
    for (const listener of this.activeSetListeners) {
      listener();
    }
  }

  private emitDestructionsChange(): void {
    for (const listener of this.destructionListeners) {
      listener();
    }
  }
}
