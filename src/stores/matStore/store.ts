/* eslint valtio/avoid-this-in-proxy: 0 */
import { proxy, ref } from "valtio";

import { ygopro } from "@/api";

import { ActiveActionProcess } from "../activeActionProcess";
import { BattlePresentation } from "../battlePresentation";
import type { CardType } from "../cardStore";
import { type DuelScope, runDuelCleanup, uiScope } from "../duelDialogs";
import type { DuelHint } from "../plainDuelState";
import { type NeosStore } from "../shared";
import { remainingTime } from "./clock";
import {
  ChainSetting,
  InitInfo,
  MatState,
  type PendingAuthoritativeTimeLimit,
} from "./types";

/**
 * 按 decodeGame.ts 与 start.ts 规范将 MSG_START 的原始 playerType 转换为权威 selfType：
 * - 高半字节非零（含 0x10 观战者标志位）-> Observer (3)
 * - 低半字节非零（1 后攻）-> SecondStrike (2)
 * - 其余（0 先攻）-> FirstStrike (1)
 */
export function decodeStartSelfType(rawPlayerType: number): {
  selfType: number;
  observerSide: number;
} {
  if ((rawPlayerType & 0xf0) !== 0) {
    return {
      selfType: ygopro.StocGameMessage.MsgStart.PlayerType.Observer,
      observerSide: rawPlayerType & 1,
    };
  }
  return {
    selfType:
      (rawPlayerType & 0xf) !== 0
        ? ygopro.StocGameMessage.MsgStart.PlayerType.SecondStrike
        : ygopro.StocGameMessage.MsgStart.PlayerType.FirstStrike,
    observerSide: 0,
  };
}

/**
 * 根据自己的先后手判断是否是自己
 * 原本名字叫judgeSelf
 */
export const isMe = (
  controller: number,
  view: Pick<MatStore, "selfType" | "observerSide"> = matStore,
): boolean => {
  switch (view.selfType) {
    case 1:
      // 自己是先攻
      return controller === 0;
    case 2:
      // 自己是后攻
      return controller === 1;
    default:
      // 自己是观战者
      return controller % 2 === view.observerSide;
  }
};

const defaultInitInfo = {
  masterRule: "UNKNOWN",
  name: "?",
  life: -1, // 特地设置一个不可能的值
  deckSize: 0,
  extraSize: 0,
};

interface OrderedTimeLimits
  extends Omit<MatState["timeLimits"], "set" | "stageAuthoritative"> {
  pendingAuthoritative:
    | (PendingAuthoritativeTimeLimit & { packetSeq?: number })
    | null;
  set(controller: number, time: number, packetSeq?: number): void;
  stageAuthoritative(
    controller: number,
    leftTime: number,
    serverArrivedAt: number,
    generation?: number,
    packetSeq?: number,
  ): void;
}

interface InitialMatState
  extends Omit<MatState, "reset" | "clearPhaseCommands"> {
  timeLimits: OrderedTimeLimits;
  hint: DuelHint;
}

function createInitialState(owner: () => MatStore) {
  const getWhom = (controller: number) =>
    isMe(controller, owner()) ? "me" : "op";
  const initInfo: MatState["initInfo"] = proxy({
    me: { ...defaultInitInfo },
    op: { ...defaultInitInfo },
    of: (controller: number) => initInfo[getWhom(controller)],
    set: (controller: number, obj: Partial<InitInfo>) => {
      initInfo[getWhom(controller)] = {
        ...initInfo[getWhom(controller)],
        ...obj,
      };
    },
  });

  const initialState: InitialMatState = {
    chains: [],
    attackMessage: null,
    attackDeclaration: null,
    chainCards: [],
    playerHints: {},
    timeLimits: {
      activePlayer: null,
      receivedAt: 0,
      limit: 0,
      pendingAuthoritative: null,
      authoritativeSelfType: ygopro.StocTypeChange.SelfType.UNKNOWN,
      authoritativeTagSeats: undefined,
      authoritativeGeneration: 0,
      consumedGeneration: 0,
      // 时间限制
      me: -1,
      op: -1,
      of: (controller: number) => owner().timeLimits[getWhom(controller)],
      set: (controller, time, packetSeq) => {
        owner().stopClock();
        const clock = owner().timeLimits;
        clock[getWhom(controller)] = Math.max(0, time);
        clock.limit = Math.max(clock.limit, time);
        // 较早的重置只更新基准，较晚到达的读秒仍等到交互开始再激活。
        const pendingSeq = clock.pendingAuthoritative?.packetSeq;
        if (
          packetSeq !== undefined &&
          pendingSeq !== undefined &&
          pendingSeq > packetSeq
        )
          return;
        clock.pendingAuthoritative = null;
        clock.activePlayer = controller;
        clock.receivedAt = Date.now();
      },
      noteAuthoritativeStart: (
        selfType: number,
        tagSeats?: [number, number],
      ) => {
        const nextGen = owner().timeLimits.authoritativeGeneration + 1;
        owner().timeLimits.authoritativeGeneration = nextGen;
        owner().timeLimits.authoritativeSelfType = selfType;
        owner().timeLimits.authoritativeTagSeats = tagSeats
          ? [tagSeats[0], tagSeats[1]]
          : undefined;
        const pending = owner().timeLimits.pendingAuthoritative;
        if (pending && (pending.generation ?? 0) < nextGen) {
          owner().timeLimits.pendingAuthoritative = null;
        }
        return nextGen;
      },
      noteAuthoritativeTagSwap: (side: number) => {
        const seats = owner().timeLimits.authoritativeTagSeats;
        if (seats && (side === 0 || side === 1)) {
          seats[side] ^= 1;
        }
      },
      resetAuthoritative: () => {
        owner().timeLimits.authoritativeSelfType =
          ygopro.StocTypeChange.SelfType.UNKNOWN;
        owner().timeLimits.authoritativeTagSeats = undefined;
        owner().timeLimits.authoritativeGeneration = 0;
        owner().timeLimits.consumedGeneration = 0;
        owner().timeLimits.pendingAuthoritative = null;
      },
      stageAuthoritative: (
        controller: number,
        leftTime: number,
        serverArrivedAt: number,
        generation = owner().timeLimits.authoritativeGeneration,
        packetSeq,
      ) => {
        const clamped = Math.max(0, leftTime);
        owner().timeLimits.pendingAuthoritative = {
          player: controller,
          leftTime: clamped,
          serverArrivedAt,
          generation,
          packetSeq,
        };
        owner().timeLimits.limit = Math.max(owner().timeLimits.limit, clamped);
      },
      activatePendingAuthoritative: (
        nowPerf = typeof performance !== "undefined"
          ? performance.now()
          : Date.now(),
        nowWall = Date.now(),
      ) => {
        const pending = owner().timeLimits.pendingAuthoritative;
        if (!pending) return false;
        if (
          pending.generation !== undefined &&
          pending.generation > owner().timeLimits.consumedGeneration
        ) {
          // 所属新局的 MSG_START 尚未完成异步初始化，继续暂挂直至新局开局就绪。
          return false;
        }
        owner().timeLimits.pendingAuthoritative = null;
        const elapsedMs = Math.max(0, nowPerf - pending.serverArrivedAt);
        const elapsedSec = Math.floor(elapsedMs / 1000);
        const effectiveLeft = Math.max(0, pending.leftTime - elapsedSec);
        const remainderMs = elapsedMs % 1000;
        owner().stopClock();
        owner().timeLimits[getWhom(pending.player)] = effectiveLeft;
        owner().timeLimits.limit = Math.max(
          owner().timeLimits.limit,
          pending.leftTime,
        );
        owner().timeLimits.activePlayer = pending.player;
        owner().timeLimits.receivedAt = nowWall - remainderMs;
        return true;
      },
      clearPendingAuthoritative: (force = false) => {
        const pending = owner().timeLimits.pendingAuthoritative;
        if (!pending) return;
        if (
          !force &&
          pending.generation !== undefined &&
          pending.generation > owner().timeLimits.consumedGeneration
        ) {
          // 异步队列清理旧局时保留已提前抵达的下一局首回合权威读秒。
          return;
        }
        owner().timeLimits.pendingAuthoritative = null;
      },
    },
    stopClock: () => {
      const clock = owner().timeLimits;
      if (clock.activePlayer === null) return;
      const who = getWhom(clock.activePlayer);
      clock[who] = remainingTime(clock[who], clock.receivedAt, Date.now());
      clock.activePlayer = null;
    },
    initInfo,
    selfType: ygopro.StocTypeChange.SelfType.UNKNOWN,
    waitingForPlayer: false,
    hint: { code: -1 },
    currentPlayer: -1,
    phase: {
      currentPhase: ygopro.StocGameMessage.MsgNewPhase.PhaseType.UNKNOWN,
      command: null,
      enableBp: false, // 允许进入战斗阶段
      enableM2: false, // 允许进入M2阶段
      enableEp: false, // 允许回合结束
    },
    unimplemented: 0,
    handResults: {
      me: 0,
      op: 0,
      of: (controller: number) => owner().handResults[getWhom(controller)],
      set(controller, result) {
        owner().handResults[getWhom(controller)] = result;
      },
    },
    tossResult: undefined,
    chainSetting: ChainSetting.CHAIN_SMART,
    deckReserved: false,
    duelEnd: false,
    // methods
    isMe: (player) => isMe(player, owner()),
    turnCount: 0,
    error: "",
  };

  return initialState;
}

export class MatStore implements MatState, NeosStore {
  readonly activeActions = ref(new ActiveActionProcess<CardType>());
  readonly battlePresentation = ref(new BattlePresentation());
  attackMessage: MatState["attackMessage"] = null;
  attackDeclaration: MatState["attackDeclaration"] = null;
  private readonly initial = ref(createInitialState(() => proxy(this)));
  stopClock = this.initial.stopClock;
  chains = this.initial.chains;
  chainCards: MatState["chainCards"] = [];
  playerHints: MatState["playerHints"] = {};
  chainSetting = this.initial.chainSetting;
  deckReserved = this.initial.deckReserved;
  timeLimits = this.initial.timeLimits;
  initInfo = this.initial.initInfo;
  observerSide = 0;
  matchKill?: number;
  private preservingStartGeneration: number | null = null;
  selfType = this.initial.selfType;
  waitingForPlayer = this.initial.waitingForPlayer;
  hint = this.initial.hint;
  currentPlayer = this.initial.currentPlayer;
  phase = this.initial.phase;
  unimplemented = this.initial.unimplemented;
  handResults = this.initial.handResults;
  tossResult = this.initial.tossResult;
  duelEnd = this.initial.duelEnd;
  turnCount = this.initial.turnCount;
  error = this.initial.error;

  // methods
  isMe = this.initial.isMe;
  clearAttack(): void {
    this.attackMessage = null;
    this.clearAttackPresentation();
  }
  clearAttackPresentation(): void {
    this.attackDeclaration = null;
    this.battlePresentation.cancel();
  }
  /** 洗牌或身份隐藏后解除卡片绑定，保留连锁列表中的公开发动记录。 */
  clearChainBindings(uuids: readonly string[]): void {
    const hidden = new Set(uuids);
    for (const entry of this.chainCards) {
      if (entry.cardUuid && hidden.has(entry.cardUuid))
        entry.cardUuid = undefined;
      entry.targets = entry.targets?.filter((uuid) => !hidden.has(uuid));
    }
  }
  clearPhaseCommands(): void {
    this.activeActions.reset();
    this.phase.command = null;
    this.phase.enableBp = false;
    this.phase.enableM2 = false;
    this.phase.enableEp = false;
  }
  /**
   * 标记正在消费新一局 MSG_START，使局间 resetDuel 保留属于新局世代的旁路权威读秒，
   * 并返回进入前收包层是否已提前登记过本局权威席位。
   */
  beginNextDuelStart(): { finish: () => void; hadAuthoritative: boolean } {
    const nextConsumed = this.timeLimits.consumedGeneration + 1;
    const hadAuthoritative =
      this.timeLimits.authoritativeGeneration >= nextConsumed;
    if (!hadAuthoritative) {
      this.timeLimits.authoritativeGeneration = nextConsumed;
    }
    this.timeLimits.consumedGeneration = nextConsumed;
    this.preservingStartGeneration = nextConsumed;
    return {
      hadAuthoritative,
      finish: () => {
        if (this.preservingStartGeneration === nextConsumed) {
          this.preservingStartGeneration = null;
        }
      },
    };
  }
  reset(): void {
    const targetGen = this.preservingStartGeneration;
    const preservedAuthGen = this.timeLimits.authoritativeGeneration;
    const preservedConsumedGen = this.timeLimits.consumedGeneration;
    const preservedAuthSelfType = this.timeLimits.authoritativeSelfType;
    const preservedAuthTagSeats = this.timeLimits.authoritativeTagSeats;
    const currentPending = this.timeLimits.pendingAuthoritative;
    const preservedPending =
      targetGen !== null &&
      currentPending !== null &&
      (currentPending.generation ?? 0) >= targetGen
        ? currentPending
        : null;

    this.clearAttack();
    this.activeActions.reset();
    this.chains = [];
    this.chainCards = [];
    this.playerHints = {};
    this.deckReserved = false;
    this.timeLimits.me = -1;
    this.timeLimits.op = -1;
    this.timeLimits.activePlayer = null;
    this.timeLimits.receivedAt = 0;
    this.timeLimits.limit = preservedPending
      ? Math.max(0, preservedPending.leftTime)
      : 0;
    this.timeLimits.pendingAuthoritative = preservedPending;
    if (targetGen !== null) {
      this.timeLimits.authoritativeGeneration = preservedAuthGen;
      this.timeLimits.consumedGeneration = preservedConsumedGen;
      this.timeLimits.authoritativeSelfType = preservedAuthSelfType;
      this.timeLimits.authoritativeTagSeats = preservedAuthTagSeats;
    } else {
      this.timeLimits.authoritativeGeneration = 0;
      this.timeLimits.consumedGeneration = 0;
      this.timeLimits.authoritativeSelfType =
        ygopro.StocTypeChange.SelfType.UNKNOWN;
      this.timeLimits.authoritativeTagSeats = undefined;
    }
    this.initInfo.me = { ...defaultInitInfo };
    this.initInfo.op = { ...defaultInitInfo };
    this.observerSide = 0;
    this.selfType = ygopro.StocTypeChange.SelfType.UNKNOWN;
    this.waitingForPlayer = false;
    this.hint = { code: -1 };
    this.matchKill = undefined;
    this.currentPlayer = -1;
    this.phase = {
      currentPhase: ygopro.StocGameMessage.MsgNewPhase.PhaseType.UNKNOWN,
      command: null,
      enableBp: false, // 允许进入战斗阶段
      enableM2: false, // 允许进入M2阶段
      enableEp: false, // 允许回合结束
    };
    this.unimplemented = 0;
    this.handResults.me = 0;
    this.handResults.op = 0;
    this.tossResult = undefined;
    this.duelEnd = false;
    this.turnCount = 0;
    this.error = this.initial.error;
  }
}

/**
 * 💡 决斗盘状态仓库，本文件核心，
 * 具体介绍可以点进`MatState`去看
 */
export const matStore = proxy<MatStore>(new MatStore());
export function registerMatCleanup(scope: DuelScope, mat: MatStore) {
  scope.register(() => mat.clearAttack(), "presentation", true);
  scope.register(
    () => {
      if (!runDuelCleanup(() => mat.clearPhaseCommands()))
        runDuelCleanup(() => mat.activeActions.reset());

      mat.chainCards = [];
      mat.playerHints = {};
      mat.waitingForPlayer = false;
      mat.hint.zones = [];
      mat.hint.detailCardCode = undefined;
    },
    false,
    true,
  );
}
registerMatCleanup(uiScope, matStore);

declare global {
  interface Window {
    matStore: typeof matStore;
  }
}
window.matStore = matStore;
