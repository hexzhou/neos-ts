import { fetchCard } from "@/api/cards";
import { ygopro } from "@/api/ocgcore/protocol";
import {
  cloneGameMessage,
  type ReplayPlaybackInput,
} from "@/api/ocgcore/replay";
import { resolveGameMessageCardCodes } from "@/api/ocgcore/replayReleasedCards";
import { callCardMove, mountedCards } from "@/infra/duelPresentationBus";
import { genCard, wrapCardMeta } from "@/service/utils/genCard";
import { cardStore } from "@/stores/cardStore";
import { resetDuelDialogs } from "@/stores/duelDialogs";
import { historyStore } from "@/stores/historyStore";
import { matStore } from "@/stores/matStore";
import { placeStore } from "@/stores/placeStore";
import {
  type BoardLayoutSnapshot,
  captureBoardLayoutSnapshot,
  captureDuelCheckpoint,
  computeCardsNeedingSpringSync,
  DuelCheckpointCache,
  type DuelStoreAdapter,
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
  private readonly resolvedCache: (ResolvedReplayFrameCache | undefined)[];

  constructor(
    private readonly input: ReplayPlaybackInput,
    reset: () => void,
  ) {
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
    return this.session.execute((index) => {
      const frame = this.input.frames[index];
      let cached = this.resolvedCache[index];
      if (!cached) {
        cached = {
          message: resolve(frame.peek()),
          shuffleUpdates: frame.peekShuffleUpdates()?.map(resolve),
        };
        this.resolvedCache[index] = cached;
      }
      return onMessage(
        new ReplayGameEvent(
          cloneGameMessage(cached.message),
          frame.chainSources,
          cached.shuffleUpdates?.map(cloneGameMessage),
        ),
      );
    });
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
      fetchCard,
      wrapMeta: wrapCardMeta,
      createCard: genCard,
      createLocation: (loc) => new ygopro.CardLocation(loc),
    };

    let appliedSwapped = replayStore.swapped;
    let beforeLayout: BoardLayoutSnapshot | undefined;
    let swappedChanged = false;

    return {
      afterDispatch: (index, gameMsg) => {
        appliedSwapped = replayStore.swapped;
        if (!shouldCaptureCheckpoint(index, gameMsg)) return;
        const checkpoint = captureDuelCheckpoint(
          adapter,
          index,
          gameMsg,
          historyLog,
        );
        cache.set(checkpoint);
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
        appliedSwapped = replayStore.swapped;
        if (!inPlace || !beforeLayout || mountedCards.size === 0) {
          beforeLayout = undefined;
          swappedChanged = false;
          return;
        }
        const afterLayout = captureBoardLayoutSnapshot(
          cardStore.inner,
          matStore.deckReserved,
        );
        const uuids = computeCardsNeedingSpringSync(
          beforeLayout,
          afterLayout,
          cardStore.inner,
          swappedChanged,
        ).filter((uuid) => mountedCards.has(uuid));
        beforeLayout = undefined;
        swappedChanged = false;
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
      },
    };
  }
}
