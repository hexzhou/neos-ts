import type { ygopro } from "../../src/api/ocgcore/protocol";
import type { Container } from "../../src/container/impl";
import type { Decision, DuelAgent } from "../../src/service/duel/agent/session";
import type { CardType } from "../../src/stores/cardStore";
import type { DuelAction } from "../../src/stores/duelAction";
import type {
  CounterRequest,
  openCounters,
} from "../../src/stores/duelPrompts";

type Message = ygopro.StocGameMessage;
export type GameName = Message["gameMsg"];
type Payload<K extends GameName> = K extends keyof Extract<
  Message,
  { gameMsg: K }
>
  ? Extract<Message, { gameMsg: K }>[K]
  : Omit<Extract<Message, { gameMsg: K }>, "gameMsg">;
// These browser fixtures omit wire fields that the scenario does not exercise.
type Fixture<T> = T extends object ? { [K in keyof T]?: Fixture<T[K]> } : T;
export type GameFixture<K extends GameName> = Fixture<Payload<K>>;
type Idle = ygopro.StocGameMessage.MsgSelectIdleCmd;
type ZoneName = keyof typeof ygopro.CardZone;
type Send = (bytes: number[]) => Promise<void>;
type Move = Promise<{ zone: string; sequence: number }>;

export interface SelectionFixture {
  ids: string[];
  must?: string[];
  selected?: string[];
  values?: {
    level?: number;
    level1?: number;
    level2?: number;
    release_param?: number;
    response?: number;
  }[];
  min?: number;
  max?: number;
  cancelable?: boolean;
  finishable?: boolean;
  level_sum?: number;
  overflow?: number;
}

// Page.evaluate callbacks run in the browser. Specs install these values before
// use; keeping their types here does not add hooks to the application.
declare global {
  interface Window {
    inspectTimeline: (records: number[]) => Promise<void>;
    suspendSocket: () => void;
    __actions: DuelAction[];
    __activePrompt: () => Promise<void>;
    __agentClicks: number;
    __api: DuelAgent | null;
    __ask: (
      kind: "select_position" | "select_yes_no" | "sort_card" | "announce",
    ) => void;
    __attach: Move;
    __battleDone: boolean;
    __beats: [string | undefined, string | undefined][];
    __card: (
      zone: ygopro.CardZone,
      sequence: number,
      code: number,
      controller?: number,
    ) => CardType;
    __cardRenders: Record<string, number>;
    __chainDone: boolean;
    __chainSend: Send;
    __choiceDone: boolean;
    __choose: (kind: string, options: SelectionFixture) => Promise<void>;
    __closed: boolean;
    __cloudDeckPackets: number[][];
    __command: (
      type: Idle.IdleCmd.IdleType,
      location: ygopro.CardZone,
      data?: Partial<Idle.IdleCmd.IdleData>,
      end?: boolean,
    ) => Promise<void>;
    __confirmDone: boolean;
    __confirmElapsed: number;
    __confirmStartedAt: number;
    __connect: () => Promise<boolean | void>;
    __connectError: string;
    __decision: Promise<Decision | null>;
    __destroyStarted: number;
    __destructionObserver: MutationObserver;
    __destructionStages: string[];
    __duel: Container;
    __duelHintSend: Send;
    __effectCloseObserver: MutationObserver;
    __effectClosingTitles: string[];
    __finish: (packet: string) => void;
    __focusCovered: Promise<void>;
    __focusDone: boolean;
    __focusElapsed: number;
    __focusFrames: {
      elapsed: number;
      height: number;
      y: number;
      z: number;
      width: number;
      renderedHeight: number;
      zIndex: number;
      visible: boolean;
    }[];
    __found: string | undefined;
    __game: <K extends GameName>(
      name: K,
      data: GameFixture<K>,
    ) => Promise<void>;
    __graveMove: (
      uuid: string,
      zone: number,
      sequence: number,
    ) => Promise<void>;
    __hidden: (value: boolean) => void;
    __idle: (
      player?: number,
      commands?: Fixture<Idle.IdleCmd>[],
      end?: boolean,
    ) => Promise<void>;
    __images: { url: string; fail: ((event: Event) => void) | null }[];
    __impactPose?: { x: number; y: number; zone: string | null };
    __late: () => "submitted" | "rejected";
    __lifeCompleted: number[];
    __lifeWire: (
      message: number,
      player: number,
      value: number,
    ) => Promise<unknown>;
    __make: (
      uuid: string,
      sequence: number,
      controller?: number,
      zone?: ygopro.CardZone,
    ) => CardType;
    __makeCard: (
      uuid: string,
      second: number,
      third: number,
      fourth: number,
      code?: number,
      position?: ygopro.CardPosition,
    ) => CardType;
    __move: (
      id: string,
      zone: ZoneName,
      sequence: number,
      overlayIndex?: number | null,
      controller?: number,
    ) => Move;
    __moves: string[];
    __newPromptFinished: boolean;
    __old: BrowserSocketFixture;
    __oldBridge: NonNullable<Window["neosDuelAgent"]>;
    __oldPromptFinished: boolean;
    __openField: (response: number) => void;
    __openList: () => void;
    __operationDone: boolean;
    __original: Promise<void>;
    __overlayAnimations: ("prepare" | "attach" | "summon" | undefined)[];
    __pacingElapsed: number;
    __pacingFinished: boolean;
    __pacingOrder: (string | number)[];
    __pacingReturned: boolean;
    __packets: number[][];
    __pending: Promise<Decision | null>;
    __perspective: (player: number) => void;
    __phaseDone: boolean;
    __phaseMessage: Send;
    __phases: string[];
    __place: (
      zone: ygopro.CardZone | ZoneName,
      count: number,
    ) => Promise<
      { controller: number; zone: ygopro.CardZone; sequence: number }[]
    >;
    __play: {
      ask: <K extends GameName>(
        kind: K,
        data: GameFixture<K>,
      ) => Promise<Decision>;
      act: (
        decision: Decision,
        prefix: string,
        sends?: number,
        model?: string,
      ) => void;
      next: () => Promise<Decision>;
      api: NonNullable<Window["neosDuelAgent"]>;
      log: [Decision["prompt"], string][];
    };
    __protocol: typeof ygopro;
    __query: (
      controller: number,
      zone: number,
      sequence: number,
      flags: number,
      values: number[],
    ) => Promise<void>;
    __readClockProbe: () => {
      scheduled: number;
      callbacks: number;
      pending: number;
    };
    __replaceCounter: () => {
      request?: CounterRequest;
      payment?: ReturnType<typeof openCounters>;
      focused: number;
      onBoard: boolean;
      other: number[];
    };
    __replacePosition: () => boolean;
    __returnAngles: number[];
    __selectTarget: (cancelable: boolean, ids: string[]) => Promise<void>;
    __selected: (number | undefined)[] | null;
    __sendGame: (payload: Uint8Array) => Promise<void>;
    __sent: number[][];
    __showPhase: (
      name: keyof typeof ygopro.StocGameMessage.MsgNewPhase.PhaseType,
    ) => Promise<void>;
    __socket: BrowserSocketFixture;
    __startConfirm: (
      count: number,
      deckTop?: boolean,
      fromDeck?: boolean,
    ) => void;
    __startOutsideEffect: (uuid: string) => void;
    __startStack: () => void;
    __stores: typeof import("../../src/stores/index");
    __summon: Move;
    __unsubscribe: () => void;
    __updateStats: (
      sequence: number,
      flags: number,
      values: number[],
    ) => Promise<void>;
    __winFinished: boolean;
    __wire: Send;
  }
}

interface BrowserSocketFixture {
  readyState: number;
  close: () => void;
  onopen?: (event: Event) => void;
  onclose?: (event: Event) => void;
  onmessage?: (event: MessageEvent) => void;
  onerror?: (event: Event) => void;
}
