import type { ygopro } from "@/api";
import type { CardType } from "@/stores";

export interface CardMoveOptions {
  immediate?: boolean;
  fromZone?: ygopro.CardZone;
  destruction?: { position: ygopro.CardPosition };
  overlayAnimation?: "prepare" | "attach" | "summon";
}

export interface CardConfirmOptions {
  signal?: AbortSignal;
  onReturnStart?: () => void;
}

export type CardFocusOptions = CardConfirmOptions;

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
  advanceSpectatorResult: () => void;
  displayEndModal: (isWin: boolean | null, reason?: string) => Promise<void>;
}

export interface DuelAgentBridgeHandlers {
  getDuelResult: () => "win" | "loss" | "draw" | null;
  stopAgent: () => void;
}

/** 当前已挂载到牌面的卡片 UUID 集合，供协议层与卡片演出层共享。 */
export const mountedCards = new Set<string>();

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
  advanceSpectatorResult: () => undefined,
  displayEndModal: () => Promise.resolve(),
};

const handlers: DuelPresentationHandlers = { ...defaultHandlers };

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
