import type { YgoProPacket } from "../api/ocgcore/ocgAdapter/packet.ts";
import {
  MSG_ANNOUNCE_ATTRIB,
  MSG_ANNOUNCE_CARD,
  MSG_ANNOUNCE_NUMBER,
  MSG_ANNOUNCE_RACE,
  MSG_ATTACK,
  MSG_CONFIRM_CARDS,
  MSG_CONFIRM_DECKTOP,
  MSG_DAMAGE,
  MSG_DRAW,
  MSG_MOVE,
  MSG_NEW_PHASE,
  MSG_PAY_LP_COST,
  MSG_RECOVER,
  MSG_SELECT_BATTLE_CMD,
  MSG_SELECT_CARD,
  MSG_SELECT_CHAIN,
  MSG_SELECT_COUNTER,
  MSG_SELECT_DISFIELD,
  MSG_SELECT_EFFECTYN,
  MSG_SELECT_IDLE_CMD,
  MSG_SELECT_OPTION,
  MSG_SELECT_PLACE,
  MSG_SELECT_POSITION,
  MSG_SELECT_SUM,
  MSG_SELECT_TRIBUTE,
  MSG_SELECT_UNSELECT_CARD,
  MSG_SHUFFLE_EXTRA,
  MSG_SHUFFLE_HAND,
  MSG_SHUFFLE_SET_CARD,
  MSG_SORT_CARD,
  MSG_START,
  MSG_TOSS_COIN,
  MSG_TOSS_DICE,
  MSG_WIN,
  STOC_CHANGE_SIDE,
  STOC_CHAT,
  STOC_DUEL_END,
  STOC_ERROR_MSG,
  STOC_GAME_MSG,
  STOC_REPLAY,
  STOC_SELECT_HAND,
  STOC_SELECT_TP,
  STOC_TIME_LIMIT,
} from "../api/ocgcore/ocgAdapter/protoDecl.ts";

// protoDecl.ts 未声明但协议层稳定的 YGOPro GAME_MSG 操作码（与 ygopro-msg-encode 严格对齐）
const MSG_RETRY = 1;
const MSG_SELECT_YESNO = 13;
const MSG_SHUFFLE_DECK = 32;
const MSG_SWAP_GRAVE_DECK = 35;
const MSG_CONFIRM_EXTRA_TOP = 42;
const MSG_POS_CHANGE = 53;
const MSG_SWAP = 55;
const MSG_SUMMONING = 60;
const MSG_SP_SUMMONING = 62;
const MSG_FLIP_SUMMONING = 64;
const MSG_CHAINING = 70;
const MSG_CHAINED = 71;
const MSG_CHAIN_SOLVING = 72;
const MSG_CHAIN_SOLVED = 73;
const MSG_BATTLE = 111;
const MSG_ROCK_PAPER_SCISSORS = 132;

/** 交互栅栏允许的最大滞后目标时间（毫秒） */
export const MAX_BARRIER_LAG_MS = 220;

/** 交互栅栏到达后，在途弹簧平滑收尾最大时长（毫秒） */
export const MAX_BARRIER_SPRING_SETTLE_MS = 45;

/** 交互栅栏到达后，开局停顿与阅读空等折叠上限（毫秒） */
export const MAX_BARRIER_FOLD_DELAY_MS = 30;

/** 顶层 STOC 交互栅栏协议号集合 */
const BARRIER_STOC_PROTOS = new Set<number>([
  STOC_ERROR_MSG,
  STOC_SELECT_HAND,
  STOC_SELECT_TP,
  STOC_CHANGE_SIDE,
  STOC_DUEL_END,
]);

/** STOC_GAME_MSG 内部属于交互栅栏的操作码（ActiveList + 确认弹窗 + 胜负结算） */
const BARRIER_GAME_MSG_OPCODES = new Set<number>([
  MSG_RETRY,
  MSG_WIN,
  MSG_SELECT_BATTLE_CMD,
  MSG_SELECT_IDLE_CMD,
  MSG_SELECT_EFFECTYN,
  MSG_SELECT_YESNO,
  MSG_SELECT_OPTION,
  MSG_SELECT_CARD,
  MSG_SELECT_CHAIN,
  MSG_SELECT_PLACE,
  MSG_SELECT_POSITION,
  MSG_SELECT_TRIBUTE,
  MSG_SELECT_COUNTER,
  MSG_SELECT_SUM,
  MSG_SELECT_DISFIELD,
  MSG_SORT_CARD,
  MSG_SELECT_UNSELECT_CARD,
  MSG_CONFIRM_CARDS,
  MSG_ROCK_PAPER_SCISSORS,
  MSG_ANNOUNCE_RACE,
  MSG_ANNOUNCE_ATTRIB,
  MSG_ANNOUNCE_CARD,
  MSG_ANNOUNCE_NUMBER,
]);

/** 会消耗演出动画或停顿时长的 STOC_GAME_MSG 操作码 */
const ANIM_GAME_MSG_OPCODES = new Set<number>([
  MSG_START,
  MSG_CONFIRM_DECKTOP,
  MSG_CONFIRM_CARDS,
  MSG_SHUFFLE_DECK,
  MSG_SHUFFLE_HAND,
  MSG_SWAP_GRAVE_DECK,
  MSG_SHUFFLE_SET_CARD,
  MSG_SHUFFLE_EXTRA,
  MSG_NEW_PHASE,
  MSG_CONFIRM_EXTRA_TOP,
  MSG_MOVE,
  MSG_POS_CHANGE,
  MSG_SWAP,
  MSG_SUMMONING,
  MSG_SP_SUMMONING,
  MSG_FLIP_SUMMONING,
  MSG_CHAINING,
  MSG_CHAINED,
  MSG_CHAIN_SOLVING,
  MSG_CHAIN_SOLVED,
  MSG_DRAW,
  MSG_DAMAGE,
  MSG_RECOVER,
  MSG_PAY_LP_COST,
  MSG_ATTACK,
  MSG_BATTLE,
  MSG_TOSS_COIN,
  MSG_TOSS_DICE,
]);

export type PacketLike = Pick<YgoProPacket, "proto" | "exData">;

export interface LookaheadPressure {
  /** 待播演出包数（含当前正在播放的演出包与队列中待播演出包） */
  pendingAnimPackets: number;
  /** 距首个未决交互栅栏的前置包总数（含当前在途包；无栅栏时为 0） */
  packetsBeforeBarrier: number;
  /** 首个未决交互栅栏之前的前置演出包数 */
  animPacketsBeforeBarrier: number;
  /** 队列前方是否存在未决交互栅栏 */
  hasPendingBarrier: boolean;
  /** 首个未决交互栅栏已等待物理时间（毫秒） */
  barrierWaitMs: number;
  /** 当前所处档位：1=原速 / 2=积压提速 / 3=栅栏冲刺 */
  tier: 1 | 2 | 3;
  /** 当前弹性时间缩放倍率 */
  timeScale: number;
}

export type BarrierArrivedListener = (pressure: LookaheadPressure) => void;

interface QueuedPacketEntry {
  packet: PacketLike;
  anim: boolean;
  barrier: boolean;
  enqueuedAt: number;
}

export const IDLE_LOOKAHEAD_PRESSURE: Readonly<LookaheadPressure> =
  Object.freeze({
    pendingAnimPackets: 0,
    packetsBeforeBarrier: 0,
    animPacketsBeforeBarrier: 0,
    hasPendingBarrier: false,
    barrierWaitMs: 0,
    tier: 1,
    timeScale: 1.0,
  });

export function defaultNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export function isTimeLimitPacket(
  packet: Pick<YgoProPacket, "proto">,
): boolean {
  return packet.proto === STOC_TIME_LIMIT;
}

export function isChatPacket(packet: Pick<YgoProPacket, "proto">): boolean {
  return packet.proto === STOC_CHAT;
}

export function isReplayMetaPacket(
  packet: Pick<YgoProPacket, "proto">,
): boolean {
  return packet.proto === STOC_REPLAY;
}

export function isBarrierPacket(packet: PacketLike): boolean {
  if (BARRIER_STOC_PROTOS.has(packet.proto)) return true;
  if (packet.proto === STOC_GAME_MSG && packet.exData.length > 0) {
    return BARRIER_GAME_MSG_OPCODES.has(packet.exData[0]);
  }
  return false;
}

export function isAnimPacket(packet: PacketLike): boolean {
  if (packet.proto === STOC_GAME_MSG && packet.exData.length > 0) {
    return ANIM_GAME_MSG_OPCODES.has(packet.exData[0]);
  }
  return false;
}

/** 计算三档平滑弹性时间缩放倍率（仅联机非回放态启用） */
export function computeTimeScale(metrics: {
  pendingAnimPackets: number;
  packetsBeforeBarrier: number;
  animPacketsBeforeBarrier: number;
  hasPendingBarrier: boolean;
  barrierWaitMs: number;
}): { tier: 1 | 2 | 3; timeScale: number } {
  if (metrics.hasPendingBarrier) {
    const k = Math.max(
      1,
      metrics.animPacketsBeforeBarrier || metrics.packetsBeforeBarrier,
    );
    const budget = Math.max(
      40,
      MAX_BARRIER_LAG_MS - Math.max(0, metrics.barrierWaitMs),
    );
    const raw = (k * 200) / budget;
    return {
      tier: 3,
      timeScale: Math.min(8.0, Math.max(2.5, raw)),
    };
  }
  if (metrics.pendingAnimPackets >= 2) {
    return {
      tier: 2,
      timeScale: Math.min(3.0, 1.0 + 0.35 * (metrics.pendingAnimPackets - 1)),
    };
  }
  return { tier: 1, timeScale: 1.0 };
}

/** 在途弹簧收到交互栅栏信号后的丝滑落位时长（ms） */
export function computeBarrierSettleMs(remainingMs: number): number {
  return Math.min(Math.max(0, remainingMs) / 3, MAX_BARRIER_SPRING_SETTLE_MS);
}

/** 开局停顿与阅读空等在栅栏到达时的折叠时长（ms） */
export function computeBarrierFoldedDelayMs(
  remainingMs: number,
  maxMs = MAX_BARRIER_FOLD_DELAY_MS,
): number {
  return Math.min(Math.max(0, remainingMs), maxMs);
}

/**
 * 单个联机连接对应的前瞻队列追踪器。
 * 接收层在 ws.onmessage 阶段入队，消费层在每包开始与结束时更新，实时维护队列压力与栅栏信号。
 */
export class PacketLookaheadQueue {
  private active: QueuedPacketEntry | null = null;
  private queued: QueuedPacketEntry[] = [];
  private listeners = new Set<BarrierArrivedListener>();
  private readonly now: () => number;

  constructor(now: () => number = defaultNow) {
    this.now = now;
  }

  /** 将进入主串行队列的协议包加入前瞻窗口；若新到达交互栅栏且前方有待播包，立即广播信号。 */
  enqueue(packets: readonly PacketLike[], arrivedAt = this.now()): void {
    let barrierInserted = false;
    for (const packet of packets) {
      if (isReplayMetaPacket(packet)) continue;
      const barrier = isBarrierPacket(packet);
      const entry: QueuedPacketEntry = {
        packet,
        anim: isAnimPacket(packet),
        barrier,
        enqueuedAt: arrivedAt,
      };
      this.queued.push(entry);
      if (barrier) barrierInserted = true;
    }
    if (barrierInserted) {
      const pressure = this.getPressure(arrivedAt);
      if (pressure.hasPendingBarrier && pressure.packetsBeforeBarrier > 0) {
        this.emitBarrierArrived(pressure);
      }
    }
  }

  /** 消费层开始执行某一协议包时，将其从等待队列移入当前在途槽位。 */
  beginDispatch(packet: PacketLike): void {
    const index = this.queued.findIndex((entry) => entry.packet === packet);
    if (index >= 0) {
      const [entry] = this.queued.splice(index, 1);
      this.active = entry;
      return;
    }
    this.active = {
      packet,
      anim: isAnimPacket(packet),
      barrier: isBarrierPacket(packet),
      enqueuedAt: this.now(),
    };
  }

  /** 消费层完成某一协议包执行时，释放在途槽位。 */
  endDispatch(packet: PacketLike): void {
    if (this.active?.packet === packet) {
      this.active = null;
    }
  }

  /** 当前是否仍有在途执行包或排队待消费包（用于决定 STOC_TIME_LIMIT 是否暂挂权威读秒）。 */
  hasWorkAhead(): boolean {
    return this.active !== null || this.queued.length > 0;
  }

  /** 实时计算前瞻压力指标与三档时间缩放倍率。 */
  getPressure(at = this.now()): LookaheadPressure {
    let barrierIndex = -1;
    let totalQueuedAnim = 0;
    let animBeforeBarrier = 0;
    for (let i = 0; i < this.queued.length; i++) {
      const entry = this.queued[i];
      if (entry.anim) totalQueuedAnim++;
      if (barrierIndex === -1) {
        if (entry.barrier) {
          barrierIndex = i;
        } else if (entry.anim) {
          animBeforeBarrier++;
        }
      }
    }

    const activeAnim = this.active?.anim ? 1 : 0;
    const pendingAnimPackets = activeAnim + totalQueuedAnim;
    const hasPendingBarrier = barrierIndex !== -1;
    const packetsBeforeBarrier = hasPendingBarrier
      ? (this.active ? 1 : 0) + barrierIndex
      : 0;
    const animPacketsBeforeBarrier = hasPendingBarrier
      ? activeAnim + animBeforeBarrier
      : 0;
    const barrierWaitMs = hasPendingBarrier
      ? Math.max(0, at - this.queued[barrierIndex].enqueuedAt)
      : 0;

    const { tier, timeScale } = computeTimeScale({
      pendingAnimPackets,
      packetsBeforeBarrier,
      animPacketsBeforeBarrier,
      hasPendingBarrier,
      barrierWaitMs,
    });

    return {
      pendingAnimPackets,
      packetsBeforeBarrier,
      animPacketsBeforeBarrier,
      hasPendingBarrier,
      barrierWaitMs,
      tier,
      timeScale,
    };
  }

  onBarrierArrived(listener: BarrierArrivedListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    this.active = null;
    this.queued.length = 0;
  }

  private emitBarrierArrived(pressure: LookaheadPressure): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(pressure);
      } catch (error) {
        console.warn("前瞻栅栏信号回调执行异常", error);
      }
    }
  }
}

// 每个联机连接实例对应唯一的前瞻队列；回放连接不挂载前瞻队列，天然保持 1.0x 原速。
const connLookaheads = new WeakMap<object, PacketLookaheadQueue>();
const globalBarrierListeners = new Set<BarrierArrivedListener>();
let activeLiveLookahead: PacketLookaheadQueue | null = null;
let activeLiveUnsubscribe: (() => void) | null = null;

function bindActiveLookahead(queue: PacketLookaheadQueue | null): void {
  activeLiveUnsubscribe?.();
  activeLiveUnsubscribe = null;
  activeLiveLookahead = queue;
  if (!queue) return;
  activeLiveUnsubscribe = queue.onBarrierArrived((pressure) => {
    for (const listener of Array.from(globalBarrierListeners)) {
      try {
        listener(pressure);
      } catch (error) {
        console.warn("全局前瞻栅栏信号回调执行异常", error);
      }
    }
  });
}

/** 为联机连接创建并激活前瞻队列。 */
export function attachLookahead(
  conn: object,
  now?: () => number,
): PacketLookaheadQueue {
  const existing = connLookaheads.get(conn);
  if (existing) {
    bindActiveLookahead(existing);
    return existing;
  }
  const queue = new PacketLookaheadQueue(now);
  connLookaheads.set(conn, queue);
  bindActiveLookahead(queue);
  return queue;
}

/** 获取联机连接绑定的前瞻队列（回放连接返回 undefined）。 */
export function getLookahead(conn: object): PacketLookaheadQueue | undefined {
  return connLookaheads.get(conn);
}

/** 断开或销毁连接时清空并解绑其前瞻队列。 */
export function detachLookahead(conn?: object): void {
  if (!conn) {
    activeLiveLookahead?.clear();
    bindActiveLookahead(null);
    return;
  }
  const queue = connLookaheads.get(conn);
  if (!queue) return;
  queue.clear();
  connLookaheads.delete(conn);
  if (activeLiveLookahead === queue) {
    bindActiveLookahead(null);
  }
}

/** 查询当前活跃联机连接的前瞻压力；非联机/回放态恒返回空闲档位 1。 */
export function getLiveLookaheadPressure(): LookaheadPressure {
  return activeLiveLookahead
    ? activeLiveLookahead.getPressure()
    : IDLE_LOOKAHEAD_PRESSURE;
}

/** 查询当前联机弹性时间缩放倍率；非联机/回放态恒为 1.0。 */
export function getLiveTimeScale(): number {
  return activeLiveLookahead ? activeLiveLookahead.getPressure().timeScale : 1;
}

/** 当前联机队列前方是否存在未决交互栅栏。 */
export function hasLivePendingBarrier(): boolean {
  return activeLiveLookahead
    ? activeLiveLookahead.getPressure().hasPendingBarrier
    : false;
}

/** 订阅当前活跃联机连接的交互栅栏到达信号。 */
export function subscribeBarrierArrived(
  listener: BarrierArrivedListener,
): () => void {
  globalBarrierListeners.add(listener);
  return () => {
    globalBarrierListeners.delete(listener);
  };
}
