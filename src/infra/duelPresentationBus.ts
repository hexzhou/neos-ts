import type { ygopro } from "@/api";
import type { CardType } from "@/stores";
import {
  advanceSpectatorResult as defaultAdvanceSpectatorResult,
  displayEndModal as defaultDisplayEndModal,
} from "@/stores/endModalStore";

export interface CardMoveOptions {
  immediate?: boolean;
  fromZone?: ygopro.CardZone;
  destruction?: { position: ygopro.CardPosition };
  overlayAnimation?: "prepare" | "attach" | "summon";
}

export interface CardFocusOptions {
  signal?: AbortSignal;
  onReturnStart?: () => void;
}

export interface CardConfirmOptions extends CardFocusOptions {
  /** 同组牌堆卡片在协议消息中的序号和总数。 */
  spread?: { index: number; count: number };
}

export interface SetShuffleSlot {
  slots: readonly { x: number; y: number }[];
  index: number;
}

export interface CardShuffleOptions {
  signal?: AbortSignal;
  deckSize?: number;
  setCard?: SetShuffleSlot;
  /** 手牌翻到背面后换牌，跳过演出时立即执行。 */
  onCovered?: () => void;
}

export type CardAttackOptions = (
  | {
      directAttack: true;
    }
  | { directAttack: false; target: ygopro.CardLocation }
) & {
  attack?: number;
  signal?: AbortSignal;
  onImpact?: () => void;
};

export interface CardHitOptions {
  origin: ygopro.CardLocation;
  signal?: AbortSignal;
}

export interface DuelPresentationHandlers {
  callCardMove: (uuid: string, options?: CardMoveOptions) => Promise<void>;
  callCardFocus: (uuid: string, options?: CardFocusOptions) => Promise<void>;
  callCardConfirm: (
    uuid: string,
    options?: CardConfirmOptions,
  ) => Promise<void>;
  callCardShuffle: (
    uuid: string,
    options?: CardShuffleOptions,
  ) => Promise<void>;
  callSetCardShuffle: (
    hosts: CardType[],
    signal: AbortSignal,
  ) => Promise<unknown>;
  callCardAttack: (uuid: string, options: CardAttackOptions) => Promise<void>;
  callCardHit: (uuid: string, options: CardHitOptions) => Promise<void>;
  settleCardFocus: (uuids?: Iterable<string>) => void;
  advanceSpectatorResult: () => void;
  displayEndModal: (isWin: boolean | null, reason?: string) => Promise<void>;
}

export interface DuelAgentBridgeHandlers {
  getDuelResult: () => "win" | "loss" | "draw" | null;
  stopAgent: () => void;
}

/** 当前已挂载到牌面的卡片 UUID 集合，供协议层与卡片演出层共享。 */
export const mountedCards = new Set<string>();

let duelStageMounted = false;
let duelStageMountedAt = 0;
const duelStageWaiters = new Set<() => void>();

/** 由决斗盘舞台组件在挂载/卸载时同步标记就绪状态，防止路由懒加载期间本地录像提前空跑。 */
export function notifyDuelStageMounted(mounted: boolean): void {
  duelStageMounted = mounted;
  duelStageMountedAt = mounted ? Date.now() : 0;
  if (mounted && duelStageWaiters.size > 0) {
    const waiters = [...duelStageWaiters];
    duelStageWaiters.clear();
    for (const wake of waiters) wake();
  }
}

/** 读取决斗盘舞台最近一次完成挂载的时间戳（未挂载时返回 0）。 */
export function getDuelStageMountedAt(): number {
  return duelStageMounted ? duelStageMountedAt : 0;
}

/** 等待决斗盘舞台挂载就绪（无 DOM 环境或已挂载时同步直通，带超时与取消保护）。 */
export function waitForDuelStageMounted(
  signal?: AbortSignal,
  timeoutMs = 600,
): Promise<void> {
  if (
    duelStageMounted ||
    signal?.aborted ||
    typeof document === "undefined" ||
    timeoutMs <= 0
  ) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      duelStageWaiters.delete(finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    duelStageWaiters.add(finish);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

const defaultHandlers: DuelPresentationHandlers = {
  callCardMove: () => Promise.resolve(),
  callCardFocus: () => Promise.resolve(),
  callCardConfirm: () => Promise.resolve(),
  callCardShuffle: (_uuid, options = {}) => {
    // 决斗牌面未挂载时仍须同步执行翻背换牌回调，避免手牌状态停留在旧数据。
    if (!options.signal?.aborted) options.onCovered?.();
    return Promise.resolve();
  },
  callSetCardShuffle: () => Promise.resolve(),
  callCardAttack: () => Promise.resolve(),
  callCardHit: () => Promise.resolve(),
  settleCardFocus: () => undefined,
  advanceSpectatorResult: defaultAdvanceSpectatorResult,
  displayEndModal: defaultDisplayEndModal,
};

const handlers: DuelPresentationHandlers = { ...defaultHandlers };
let replayLayoutOwner: { snap?: (revision: number) => void } | undefined;

/** 支持批量落位的舞台在渲染确认时自行同步锚点。 */
export function registerReplayLayoutOwner(
  snap?: (revision: number) => void,
): () => void {
  const owner = { snap };
  replayLayoutOwner = owner;
  return () => {
    if (replayLayoutOwner === owner) replayLayoutOwner = undefined;
  };
}

export function hasReplayLayoutOwner(): boolean {
  return replayLayoutOwner !== undefined;
}

export function snapReplayLayout(revision: number): void {
  replayLayoutOwner?.snap?.(revision);
}

const defaultAgentBridge: DuelAgentBridgeHandlers = {
  getDuelResult: () => null,
  stopAgent: () => undefined,
};

const agentBridge: DuelAgentBridgeHandlers = { ...defaultAgentBridge };

/** 由决斗 UI 模块在加载或挂载时注册真实演出实现，避免 Service 反向静态导入 UI。 */
export function registerDuelPresentation(
  partial: Partial<DuelPresentationHandlers>,
) {
  Object.assign(handlers, partial);
}

/** 由 Duel Agent 桥接模块在加载时注册胜负读取与停止控制，保持同步外观壳零协议依赖。 */
export function registerDuelAgentBridge(
  partial: Partial<DuelAgentBridgeHandlers>,
) {
  Object.assign(agentBridge, partial);
}

export const callCardMove: DuelPresentationHandlers["callCardMove"] = (
  uuid,
  options,
) => handlers.callCardMove(uuid, options);

export const callCardFocus: DuelPresentationHandlers["callCardFocus"] = (
  uuid,
  options,
) => handlers.callCardFocus(uuid, options);

export const settleCardFocus: DuelPresentationHandlers["settleCardFocus"] = (
  uuids,
) => handlers.settleCardFocus(uuids);

export const callCardConfirm: DuelPresentationHandlers["callCardConfirm"] = (
  uuid,
  options,
) => handlers.callCardConfirm(uuid, options);

export const callCardShuffle: DuelPresentationHandlers["callCardShuffle"] = (
  uuid,
  options,
) => handlers.callCardShuffle(uuid, options);

export const callSetCardShuffle: DuelPresentationHandlers["callSetCardShuffle"] =
  (hosts, signal) => handlers.callSetCardShuffle(hosts, signal);

export const callCardAttack: DuelPresentationHandlers["callCardAttack"] = (
  uuid,
  options,
) => handlers.callCardAttack(uuid, options);

export const callCardHit: DuelPresentationHandlers["callCardHit"] = (
  uuid,
  options,
) => handlers.callCardHit(uuid, options);

export const advanceSpectatorResult: DuelPresentationHandlers["advanceSpectatorResult"] =
  () => handlers.advanceSpectatorResult();

export const displayEndModal: DuelPresentationHandlers["displayEndModal"] = (
  isWin,
  reason,
) => handlers.displayEndModal(isWin, reason);

export const getDuelAgentResult: DuelAgentBridgeHandlers["getDuelResult"] =
  () => agentBridge.getDuelResult();

export const stopDuelAgent: DuelAgentBridgeHandlers["stopAgent"] = () =>
  agentBridge.stopAgent();

/** 由已挂载的决斗 UI 持有展示函数。协议层不加载 React 或舞台模块。 */
interface FieldEffects {
  phase: (phase: ygopro.StocGameMessage.MsgNewPhase.PhaseType) => Promise<void>;
  summon: (
    location: ygopro.CardLocation,
    type: number,
    kind: "normal" | "special" | "flip",
  ) => Promise<void>;
}
let fieldEffects: FieldEffects | undefined;
export function registerFieldEffects(effects: FieldEffects) {
  fieldEffects = effects;
  return () => {
    if (fieldEffects === effects) fieldEffects = undefined;
  };
}
export const currentFieldEffects = () => fieldEffects;
