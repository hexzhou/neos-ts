import { proxy, subscribe } from "valtio";

import { fetchCard } from "@/api/cards";
import { hintZones } from "@/api/duelHints";
import { ygopro } from "@/api/ocgcore/protocol";
import {
  cloneGameMessage,
  type ReplayPlaybackInput,
} from "@/api/ocgcore/replay";
import { resolveGameMessageCardCodes } from "@/api/ocgcore/replayReleasedCards";
import { useConfig } from "@/config";
import {
  callCardMove,
  hasReplayLayoutOwner,
  mountedCards,
  snapReplayLayout,
  waitForDuelStageMounted,
} from "@/infra/duelPresentationBus";
import { replayDuration } from "@/infra/replayPresentation";
import { genCard, wrapCardMeta } from "@/service/utils/genCard";
import { cardStore } from "@/stores/cardStore";
import { resetDuelDialogs } from "@/stores/duelDialogs";
import { historyStore } from "@/stores/historyStore";
import { isMe, matStore } from "@/stores/matStore";
import { placeStore } from "@/stores/placeStore";
import {
  type BoardLayoutSnapshot,
  captureBoardLayoutSnapshot,
  captureDuelCheckpoint,
  computeCardsNeedingSpringSync,
  DuelCheckpointCache,
  type DuelStoreAdapter,
  flipReplayViewInPlace,
  type HintHistory,
  mirrorReplayHistoryItem,
  reconcileDuelCheckpoint,
  ReplayHistoryLog,
  shouldCaptureCheckpoint,
} from "@/stores/plainDuelState";
import type {
  ReplayCheckpointHooks,
  ReplayInputSession,
} from "@/stores/replayPlayback";
import { replayPlayback, replayStore } from "@/stores/replayStore";
import { roomStore } from "@/stores/roomStore";

// 复用协议处理函数所需的 Socket 接口，录像中的选卡等响应无需发送到服务器。
class LocalReplaySocket {
  binaryType: BinaryType = "arraybuffer";
  readyState: number = WebSocket.OPEN;
  send(_data: Parameters<WebSocket["send"]>[0]) {
    return undefined;
  }
  close() {
    this.readyState = WebSocket.CLOSED;
  }
}

export class ReplayGameEvent extends MessageEvent<ygopro.StocGameMessage> {
  constructor(
    data: ygopro.StocGameMessage,
    readonly chainSources?: ygopro.CardLocation[],
    readonly shuffleUpdates?: ygopro.StocGameMessage[],
  ) {
    super("message", { data });
  }
}

interface ResolvedReplayFrameCache {
  message: ygopro.StocGameMessage;
  shuffleUpdates?: ygopro.StocGameMessage[];
}

function buildGameByIndex(names: readonly (string | undefined)[]): number[] {
  const games = new Array<number>(names.length);
  let game = 0;
  for (let i = 0; i < names.length; i++) {
    if (names[i] === "start") game += 1;
    games[i] = game;
  }
  return games;
}

/** 将文件消息包装为 MessageEvent，接入 64 帧纯数据 Checkpoint 与原地 Diff 调和跳帧。 */
export class LocalReplayStream {
  public ws = new LocalReplaySocket() as unknown as WebSocket;
  stream = new ReadableStream();
  private session: ReplayInputSession;
  private readonly firstStart: number;
  private readonly resolvedCache: (ResolvedReplayFrameCache | undefined)[];

  constructor(
    private readonly input: ReplayPlaybackInput,
    reset: () => void,
  ) {
    this.firstStart = input.names.indexOf("start");
    this.resolvedCache = new Array(input.frames.length);
    const checkpoints = this.createCheckpointHooks(input.names);
    this.session = replayPlayback.open(input.frames.length, reset, checkpoints);
  }

  get cancelled() {
    return this.session.isClosed();
  }

  execute(onMessage: (event: MessageEvent) => Promise<void>) {
    const resolve = (message: ygopro.StocGameMessage) =>
      resolveGameMessageCardCodes(message, this.input.resolveCode);
    return this.session.execute(async (index) => {
      const frame = this.input.frames[index];
      let cached = this.resolvedCache[index];
      if (!cached) {
        cached = {
          message: resolve(frame.peek()),
          shuffleUpdates: frame.peekShuffleUpdates()?.map(resolve),
        };
        this.resolvedCache[index] = cached;
      }
      const opening = index === this.firstStart && !replayStore.seeking;
      const startedAt = opening ? Date.now() : 0;
      const delay = opening ? replayDuration(useConfig().startDelay) : 0;
      await onMessage(
        new ReplayGameEvent(
          cloneGameMessage(cached.message),
          frame.chainSources,
          cached.shuffleUpdates?.map(cloneGameMessage),
        ),
      );
      if (opening && typeof document !== "undefined") {
        await this.waitForOpening(startedAt, delay);
      }
    });
  }

  private async waitForOpening(startedAt: number, delay: number) {
    const interrupted = () =>
      this.cancelled ||
      replayStore.paused ||
      replayStore.seeking ||
      replayStore.rebuilding;
    if (interrupted()) return;
    const controller = new AbortController();
    const { signal } = controller;
    const unsubscribe = subscribe(
      replayStore,
      () => {
        if (interrupted()) controller.abort();
      },
      true,
    );
    try {
      // 开局消息处理和挂载等待共用截止时间，舞台较晚挂载时不再追加完整停顿。
      await waitForDuelStageMounted(signal, startedAt + 5000 - Date.now());
      const remaining = startedAt + delay - Date.now();
      if (signal.aborted || remaining <= 0) return;
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        signal.addEventListener("abort", finish, { once: true });
      });
    } finally {
      unsubscribe();
    }
  }

  close() {
    this.ws.close();
    this.session.close();
  }

  isClosed() {
    return this.cancelled;
  }

  private createCheckpointHooks(
    names: readonly (string | undefined)[],
  ): ReplayCheckpointHooks {
    const cache = new DuelCheckpointCache();
    const historyLog = new ReplayHistoryLog();
    const gameByIndex = buildGameByIndex(names);
    const adapter: DuelStoreAdapter = {
      cardStore,
      matStore,
      placeStore,
      historyStore,
      roomStore,
      getGame: () => replayStore.game,
      setGame: (game: number) => {
        replayStore.game = game;
      },
      getSwapped: () => replayStore.swapped,
      hintZones,
      fetchCard,
      wrapMeta: wrapCardMeta,
      createCard: genCard,
      createLocation: (loc) => new ygopro.CardLocation(loc),
    };

    let appliedSwapped = replayStore.swapped;
    let beforeLayout: BoardLayoutSnapshot | undefined;
    let swappedChanged = false;
    let historySource: typeof historyStore.historys | undefined;
    let mirroredHistory = proxy<HintHistory[]>([]);

    const prepareMirroredHistory = () => {
      const current = historyStore.historys;
      if (
        historySource !== current ||
        mirroredHistory.length > current.length
      ) {
        historySource = current;
        mirroredHistory = proxy<HintHistory[]>([]);
      }
      if (mirroredHistory.length === current.length) return;
      const { FirstStrike, SecondStrike } =
        ygopro.StocGameMessage.MsgStart.PlayerType;
      const { selfType, observerSide } = matStore;
      const reverse = {
        selfType:
          selfType === FirstStrike
            ? SecondStrike
            : selfType === SecondStrike
            ? FirstStrike
            : selfType,
        observerSide: observerSide ^ 1,
      };
      const isMine = (controller: number) => isMe(controller, reverse);
      for (let i = mirroredHistory.length; i < current.length; i++) {
        mirroredHistory.push(
          mirrorReplayHistoryItem(current[i], hintZones, isMine),
        );
      }
    };

    return {
      afterDispatch: (index, gameMsg) => {
        appliedSwapped = replayStore.swapped;
        prepareMirroredHistory();
        if (!shouldCaptureCheckpoint(index, gameMsg)) return;
        const checkpoint = captureDuelCheckpoint(
          adapter,
          index,
          gameMsg,
          historyLog,
        );
        cache.set(checkpoint);
      },
      flipView: (swapped, revision) => {
        if (
          !hasReplayLayoutOwner() ||
          mountedCards.size === 0 ||
          !replayStore.game ||
          swapped === appliedSwapped ||
          matStore.hint.detailCardCode !== undefined ||
          placeStore.cancelPlacement ||
          historySource !== historyStore.historys ||
          mirroredHistory.length !== historySource.length
        )
          return false;
        const previousHistory = historySource;
        if (!flipReplayViewInPlace(adapter, mirroredHistory)) return false;
        resetDuelDialogs("replay-view");
        historySource = historyStore.historys;
        mirroredHistory = previousHistory;
        appliedSwapped = swapped;
        snapReplayLayout(revision);
        return true;
      },
      prepareSeek: (target) => {
        const checkpoint = cache.findNearest(target);
        if (!checkpoint) {
          beforeLayout = undefined;
          swappedChanged = false;
          return {
            checkpointIndex: -1,
            inPlace: false,
            restore: () => undefined,
          };
        }
        const targetGame = gameByIndex[target] ?? checkpoint.mat.game;
        const inPlace =
          mountedCards.size > 0 &&
          cardStore.inner.length > 0 &&
          checkpoint.mat.game === replayStore.game &&
          targetGame === replayStore.game;

        return {
          checkpointIndex: checkpoint.index,
          inPlace,
          restore: () => {
            swappedChanged = replayStore.swapped !== appliedSwapped;
            beforeLayout = inPlace
              ? captureBoardLayoutSnapshot(
                  cardStore.inner,
                  matStore.deckReserved,
                )
              : undefined;
            // 清理跳帧前残留的临时弹窗和攻击表现，再原地还原快照完整状态。
            resetDuelDialogs();
            reconcileDuelCheckpoint(
              adapter,
              checkpoint,
              replayStore.swapped,
              historyLog,
            );
            appliedSwapped = replayStore.swapped;
          },
        };
      },
      afterSeekReconcile: async (inPlace) => {
        prepareMirroredHistory();
        // 精确命中快照时不会再次分发提示，增量重建也只展示目标帧的详情。
        const hint = matStore.hint;
        const code = hint.detailCardCode;
        if (code !== undefined) {
          const revision = replayStore.revision;
          const { showCardModal } = await import("@/ui/Duel/Message/CardModal");
          if (
            this.cancelled ||
            replayStore.revision !== revision ||
            matStore.hint !== hint ||
            hint.detailCardCode !== code
          )
            return;
          showCardModal({ meta: fetchCard(code) });
        }
        appliedSwapped = replayStore.swapped;
        const previousLayout = beforeLayout;
        const viewChanged = swappedChanged;
        beforeLayout = undefined;
        swappedChanged = false;
        if (!inPlace || !previousLayout || mountedCards.size === 0) return;
        if (hasReplayLayoutOwner()) return;

        const afterLayout = captureBoardLayoutSnapshot(
          cardStore.inner,
          matStore.deckReserved,
        );
        const uuids = computeCardsNeedingSpringSync(
          previousLayout,
          afterLayout,
          cardStore.inner,
          viewChanged,
        ).filter((uuid) => mountedCards.has(uuid));
        if (uuids.length > 0) {
          await Promise.all(
            uuids.map((uuid) => callCardMove(uuid, { immediate: true })),
          );
        }
      },
      clear: () => {
        cache.clear();
        historyLog.clear();
        beforeLayout = undefined;
        swappedChanged = false;
        historySource = undefined;
        mirroredHistory = proxy<HintHistory[]>([]);
      },
    };
  }
}
