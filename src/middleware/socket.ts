/*
 * Socket中间件
 *
 * 所有长连接/Websocket相关的逻辑都应该收敛在这里。
 *
 * */
import { adaptStoc } from "@/api/ocgcore/ocgAdapter/adapter";
import { YgoProPacket } from "@/api/ocgcore/ocgAdapter/packet";
import {
  CTOS_RESPONSE,
  CTOS_UPDATE_DECK,
  MSG_NEW_TURN,
  MSG_START,
  MSG_WIN,
  STOC_CHAT,
  STOC_DUEL_END,
  STOC_GAME_MSG,
} from "@/api/ocgcore/ocgAdapter/protoDecl";
import type { ReplayPlaybackInput } from "@/api/ocgcore/replay";
import { currentUIContainer } from "@/container/compat";
import { LocalReplayStream, WebSocketStream } from "@/infra";
import { failLive } from "@/infra/diagnostics";
import {
  attachLookahead,
  defaultNow,
  detachLookahead,
  isChatPacket,
  isTimeLimitPacket,
  type PacketLookaheadQueue,
} from "@/infra/packetLookahead";
import type { SocketState } from "@/infra/stream";
import handleTimeLimit from "@/service/duel/timeLimit";
import { type DuelResume, LiveFrame } from "@/service/duelResume";
import handleChat from "@/service/room/chat";
import { SpectatorHistory } from "@/service/spectatorHistory";
import {
  matStore,
  replayStore,
  resetDuel,
  RoomStage,
  roomStore,
} from "@/stores";
import { connectionStore } from "@/stores/connectionStore";
import { duelPromptVersion, resetDuelDialogs } from "@/stores/duelDialogs";

import handleSocketOpen from "../service/onSocketOpen";

export interface LiveDuel {
  winner?: number;
  terminalPacket?: YgoProPacket;
  deck?: Uint8Array<ArrayBuffer>;
  game: "waiting" | "playing" | "finished";
  pendingChats: Set<YgoProPacket>;
  turns: YgoProPacket[];
  background: boolean;
  returnedAt?: number;
  interrupted: boolean;
}

// A side-deck upload or a later library change must not replace the opening deck.
const duels = new WeakMap<
  WebSocketStream,
  {
    duel: LiveDuel;
    onState: (state: SocketState, message?: string) => void;
  }
>();

// A normal close can precede presentation of a queued MSG_WIN.
export function receivedDuelEnd(conn: WebSocketStream) {
  return duels.get(conn)?.duel.game === "finished";
}

// A match may already have another result or DUEL_END queued behind this WIN.
export function resultHandled(conn: WebSocketStream, packet: YgoProPacket) {
  const duel = duels.get(conn)?.duel;
  if (duel?.terminalPacket === packet) duel.terminalPacket = undefined;
}

export function receivedWinner(conn: WebSocketStream) {
  return duels.get(conn)?.duel.winner;
}

export function initSocket(initInfo: {
  duel: LiveDuel;
  spectate?: boolean;
  resume?: DuelResume;
  onRestored?: () => void;
  ip: string;
  player: string;
  passWd: string;
  customOnConnected?: (conn: WebSocketStream) => void;
  onState: (
    state: SocketState,
    message?: string,
    kind?: "ws_timeout" | "dispatch_error",
  ) => void;
}): WebSocketStream {
  const { ip, player, passWd, customOnConnected } = initInfo;
  const { duel, resume } = initInfo;
  const history = initInfo.spectate ? new SpectatorHistory() : undefined;
  let lookahead: PacketLookaheadQueue | undefined;
  const conn = new WebSocketStream(
    ip,
    (conn, _event) => {
      handleSocketOpen(conn, ip, player, passWd);
      customOnConnected && customOnConnected(conn);
    },
    (state, message, kind) => {
      if ((state === "closed" || state === "error") && conn.cancelled) {
        detachLookahead(conn);
      }
      initInfo.onState(state, message, kind);
    },
    (event) => {
      const arrivedAt = defaultNow();
      const restoring = resume && !resume.restored;
      const raw = YgoProPacket.deserialize(event.data);
      const packets = restoring
        ? raw.flatMap((packet) =>
            resume.restored
              ? [packet]
              : resume.accept(packet, adaptStoc(packet)),
          )
        : raw;
      if (!packets.length) return;
      const frame = restoring
        ? resume.reconcileTurns(packets, duel.turns, matStore.turnCount)
        : undefined;
      const rawDisplay = frame
        ? [...duel.pendingChats, ...frame.display]
        : packets;
      const container = currentUIContainer();
      const canBypass =
        !restoring && !replayStore.isReplay && container?.conn === conn;

      const display: YgoProPacket[] = [];
      const bypassChats: YgoProPacket[] = [];
      const bypassTimeLimits: YgoProPacket[] = [];
      for (const packet of rawDisplay) {
        if (canBypass && isChatPacket(packet)) {
          bypassChats.push(packet);
          continue;
        }
        if (canBypass && isTimeLimitPacket(packet)) {
          bypassTimeLimits.push(packet);
          continue;
        }
        if (packet.proto === STOC_CHAT) duel.pendingChats.add(packet);
        display.push(packet);
      }

      for (const [index, packet] of (frame?.recording ?? packets).entries()) {
        const partners = frame?.partners[index];
        if (partners && !replayStore.isReplay)
          replayStore.restoreTagPartners(partners);
        if (packet.proto === STOC_GAME_MSG) {
          if (packet.exData[0] === MSG_START) {
            duel.game = "playing";
            duel.terminalPacket = undefined;
            duel.winner = undefined;
            // A match reuses its socket and opening deck across games.
            duel.turns = [];
            duel.background = false;
            duel.returnedAt = undefined;
            duel.interrupted = false;
          }
          if (packet.exData[0] === MSG_NEW_TURN) duel.turns.push(packet);
          // A surrender request may be declined. Only a server result ends play.
        }
        const hasWinner =
          packet.proto === STOC_GAME_MSG && packet.exData[0] === MSG_WIN;
        if (hasWinner || packet.proto === STOC_DUEL_END) {
          duel.game = "finished";
          duel.terminalPacket = packet;
          if (hasWinner) duel.winner = packet.exData[1];
          // A result can arrive while the consumer awaits a player response.
          // Cancel that dialog without sending, then drain the queue in order.
          if (
            currentUIContainer()?.conn === conn &&
            [1, 2].includes(matStore.selfType) &&
            !replayStore.isReplay
          ) {
            matStore.timeLimits.clearPendingAuthoritative();
            resetDuelDialogs("result");
          }
        }
        if (!replayStore.isReplay) replayStore.record(packet);
        history?.received(packet);
      }

      // 先将本帧主队列包压入前瞻追踪器（必要时立刻广播栅栏信号），再执行旁路快车道。
      if (display.length && !replayStore.isReplay) {
        lookahead?.enqueue(display, arrivedAt);
      }

      if (canBypass && container) {
        for (const packet of bypassChats) {
          const message = adaptStoc(packet);
          if (message.msg === "stoc_chat") handleChat(container, message);
        }
        for (const packet of bypassTimeLimits) {
          const message = adaptStoc(packet);
          if (message.msg === "stoc_time_limit") {
            handleTimeLimit(container, message.stoc_time_limit, {
              deferClock: lookahead?.hasWorkAhead() ?? false,
              serverArrivedAt: arrivedAt,
            });
          }
        }
      }

      if (!display.length && !frame) return;
      return new LiveFrame(
        display,
        duel.pendingChats,
        frame ? initInfo.onRestored : undefined,
        history,
      );
    },
  );
  lookahead = attachLookahead(conn);
  duels.set(conn, { duel, onState: initInfo.onState });
  return conn;
}

export function initReplaySocket(input: ReplayPlaybackInput): WebSocketStream {
  // 录像模式严禁启用联机弹性时间缩放，解绑旧联机前瞻队列。
  detachLookahead();
  replayStore.setTimeline(input.names);
  return new LocalReplayStream(input, () => {
    resetDuel();
    replayStore.game = 0;
  }) as unknown as WebSocketStream;
}

export function sendSocketData(
  conn: WebSocketStream,
  payload: Uint8Array<ArrayBuffer>,
) {
  if (conn.cancelled) return false;
  if (!navigator.onLine) {
    connectionStore.offline = true;
    return false;
  }
  const live = duels.get(conn);
  const fail = (state: "closed" | "error", message: string) => {
    // Only the live session knows whether a queued result still needs dispatch.
    if (live) live.onState(state, message);
    else {
      conn.close();
      detachLookahead(conn);
      failLive(state === "closed" ? "ws_closed" : "ws_error", conn);
      replayStore.archive();
      resetDuelDialogs(true);
      matStore.timeLimits.clearPendingAuthoritative();
      matStore.stopClock();
      connectionStore.set(
        state === "closed" ? "disconnected" : "error",
        message,
      );
    }
    return false;
  };
  if (conn.ws.readyState !== WebSocket.OPEN)
    return fail("closed", "连接已断开，操作尚未发送");
  const owner = duelPromptVersion;
  try {
    conn.ws.send(payload);
  } catch {
    return fail("error", "发送失败，请检查连接状态");
  }
  try {
    if (
      live &&
      payload[2] === CTOS_UPDATE_DECK &&
      roomStore.stage === RoomStage.WAITING
    )
      live.duel.deck = payload.slice();
    if (payload[2] === CTOS_RESPONSE && owner === duelPromptVersion) {
      matStore.timeLimits.clearPendingAuthoritative();
      matStore.stopClock();
      if (owner === duelPromptVersion) matStore.clearPhaseCommands();
    }
  } catch {
    // WebSocket.send 已成功，后续清理失败不能让调用方再次提交同一响应。
    if (owner === duelPromptVersion) {
      try {
        fail("error", "已发送，但本地状态更新失败，请核对局面");
      } catch (error) {
        console.warn("Could not report post-send cleanup failure", error);
      }
    }
  }
  return true;
}

export function closeSocket(conn: WebSocketStream) {
  detachLookahead(conn);
  conn.close();
}
