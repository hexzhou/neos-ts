/*
 * Socket中间件
 *
 * 所有长连接/Websocket相关的逻辑都应该收敛在这里。
 *
 * */
import { roomSeatsBySide } from "@/api/ocgcore/duelSeats";
import { adaptStoc } from "@/api/ocgcore/ocgAdapter/adapter";
import { YgoProPacket } from "@/api/ocgcore/ocgAdapter/packet";
import {
  CTOS_RESPONSE,
  CTOS_UPDATE_DECK,
  MSG_NEW_TURN,
  MSG_RELOAD_FIELD,
  MSG_START,
  MSG_TAG_SWAP,
  MSG_WIN,
  STOC_CHAT,
  STOC_DUEL_END,
  STOC_GAME_MSG,
} from "@/api/ocgcore/ocgAdapter/protoDecl";
import type { ygopro } from "@/api/ocgcore/protocol";
import type { ReplayPlaybackInput } from "@/api/ocgcore/replay";
import { currentUIContainer, socketOwner } from "@/container/compat";
import { LocalReplayStream, WebSocketStream } from "@/infra";
import { failLive } from "@/infra/diagnostics";
import i18next from "@/infra/i18n";
import {
  attachLookahead,
  defaultNow,
  detachLookahead,
  isTimeLimitPacket,
  type PacketLookaheadQueue,
} from "@/infra/packetLookahead";
import type { SocketState } from "@/infra/stream";
import handleTimeLimit, {
  captureTimeLimitSeats,
  type HandleTimeLimitOptions,
} from "@/service/duel/timeLimit";
import { type DuelResume, LiveFrame } from "@/service/duelResume";
import type { RematchHandshake } from "@/service/room/rematch";
import { SpectatorHistory } from "@/service/spectatorHistory";
import {
  decodeStartSelfType,
  matStore,
  replayStore,
  resetDuel,
  RoomStage,
} from "@/stores";
import { connectionStore } from "@/stores/connectionStore";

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
}

// A side-deck upload or a later library change must not replace the opening deck.
const duels = new WeakMap<
  WebSocketStream,
  {
    duel: LiveDuel;
    reveal?: { resetPending: boolean };
    onState: (state: SocketState, message?: string) => void;
  }
>();

// A normal close can precede presentation of a queued MSG_WIN.
export function receivedDuelEnd(conn: WebSocketStream) {
  return duels.get(conn)?.duel.game === "finished";
}

/** 自动展示期间收到胜负包时，等公开卡片读完再重置弹窗。断线和主动退出仍立即取消。 */
export function beginCardReveal(conn: WebSocketStream) {
  const live = duels.get(conn);
  if (!live) return;
  const reveal = { resetPending: false };
  live.reveal = reveal;
  return () => {
    if (live.reveal !== reveal) return;
    live.reveal = undefined;
    if (reveal.resetPending && !conn.cancelled)
      socketOwner(conn)?.context.scope.reset("result");
  };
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
  guest?: boolean;
  onPacket?: (packet: YgoProPacket) => void;
  spectate?: boolean;
  resume?: DuelResume;
  handshake?: RematchHandshake;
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
  let handshake = initInfo.handshake;
  const pending: YgoProPacket[] = [];
  const history = initInfo.spectate ? new SpectatorHistory() : undefined;
  if (!initInfo.guest && !resume && !replayStore.isReplay) {
    matStore.timeLimits.resetAuthoritative();
  }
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
      const container = socketOwner(conn);
      if (!container) return;
      const restoring = resume && !resume.restored;
      let raw = YgoProPacket.deserialize(event.data);
      if (handshake) {
        for (const packet of raw) handshake.accept(adaptStoc(packet));
        pending.push(...raw);
        if (pending.length > 128) throw new Error("Incomplete room handshake");
        if (!handshake.confirmed) return;
        raw = pending.splice(0);
        handshake = undefined;
      }
      const packets = restoring
        ? raw.flatMap((packet) =>
            resume.restored
              ? [packet]
              : resume.accept(packet, adaptStoc(packet)),
          )
        : raw;
      if (!packets.length) return;
      const frame = restoring
        ? resume.reconcileTurns(
            packets,
            duel.turns,
            container.context.matStore.turnCount,
          )
        : undefined;
      const rawDisplay = frame
        ? [...duel.pendingChats, ...frame.display]
        : packets;
      const { scope, headless } = container.context;
      const isActiveLiveConn =
        !headless && !replayStore.isReplay && container.conn === conn;

      const display: YgoProPacket[] = [];
      const bypassTimeLimits: {
        timeLimit: ygopro.StocTimeLimit;
        options: HandleTimeLimitOptions;
      }[] = [];
      let passedReloadDisplay = !restoring;
      for (const packet of rawDisplay) {
        if (
          passedReloadDisplay &&
          isActiveLiveConn &&
          isTimeLimitPacket(packet)
        ) {
          continue;
        }
        if (packet.proto === STOC_CHAT) duel.pendingChats.add(packet);
        display.push(packet);
        if (
          !passedReloadDisplay &&
          packet.proto === STOC_GAME_MSG &&
          packet.exData[0] === MSG_RELOAD_FIELD
        ) {
          passedReloadDisplay = true;
        }
      }

      let passedReloadRecord = !restoring;
      for (const [index, packet] of (frame?.recording ?? packets).entries()) {
        const packetSeq = lookahead?.noteArrival(packet);
        initInfo.onPacket?.(packet);
        if (conn.cancelled) return;
        const partners = frame?.partners[index];
        if (!headless && partners && !replayStore.isReplay)
          replayStore.restoreTagPartners(partners);
        const canBypassNow = passedReloadRecord && isActiveLiveConn;
        if (canBypassNow && container && isTimeLimitPacket(packet)) {
          const message = adaptStoc(packet);
          if (message.msg === "stoc_time_limit") {
            const timeLimit = message.stoc_time_limit;
            bypassTimeLimits.push({
              timeLimit,
              options: {
                packetSeq,
                generation:
                  container.context.matStore.timeLimits.authoritativeGeneration,
                seats: captureTimeLimitSeats(container, timeLimit.player),
                serverArrivedAt: arrivedAt,
              },
            });
          }
          continue;
        }
        if (packet.proto === STOC_GAME_MSG) {
          if (!passedReloadRecord && packet.exData[0] === MSG_RELOAD_FIELD) {
            passedReloadRecord = true;
            if (isActiveLiveConn && container) {
              const room = container.context.roomStore;
              const mat = container.context.matStore;
              if (mat.selfType) {
                mat.timeLimits.authoritativeSelfType = mat.selfType;
              }
              const restoredPartners = resume?.tagPartners;
              if (
                room.mode === 2 &&
                restoredPartners &&
                room.localSeat !== undefined
              ) {
                const [first, second] = roomSeatsBySide(
                  room.localSeat,
                  mat.isMe(0) ? 0 : 1,
                  2,
                );
                mat.timeLimits.authoritativeTagSeats = [
                  first[Number(restoredPartners[0])],
                  second[Number(restoredPartners[1])],
                ];
              }
            }
          }
          if (packet.exData[0] === MSG_START) {
            duel.game = "playing";
            duel.terminalPacket = undefined;
            duel.winner = undefined;
            // A match reuses its socket and opening deck across games.
            duel.turns = [];
            duel.background = false;
            duel.returnedAt = undefined;
            // 新局开局前的同帧旧读秒包全部作废，并同步推进权威席位与开局世代。
            bypassTimeLimits.length = 0;
            if (canBypassNow && container && packet.exData.length > 1) {
              const { selfType } = decodeStartSelfType(packet.exData[1]);
              const room = container.context.roomStore;
              let tagSeats: [number, number] | undefined;
              if (
                room.mode === 2 &&
                (selfType === 1 || selfType === 2) &&
                room.localSeat !== undefined
              ) {
                const [first, second] = roomSeatsBySide(
                  room.localSeat,
                  selfType === 1 ? 0 : 1,
                  2,
                );
                tagSeats = [first[0], second[1]];
              }
              container.context.matStore.timeLimits.noteAuthoritativeStart(
                selfType,
                tagSeats,
              );
            }
          }
          if (
            packet.exData[0] === MSG_TAG_SWAP &&
            canBypassNow &&
            container &&
            packet.exData.length > 1
          ) {
            container.context.matStore.timeLimits.noteAuthoritativeTagSwap(
              packet.exData[1],
            );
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
          bypassTimeLimits.length = 0;
          // A result can arrive while the consumer awaits a player response.
          // Cancel that dialog without sending, then drain the queue in order.
          if (headless || !replayStore.isReplay) {
            const { matStore } = container.context;
            const effectiveSelfType =
              matStore.timeLimits.authoritativeSelfType || matStore.selfType;
            matStore.timeLimits.clearPendingAuthoritative(true);
            if ([1, 2].includes(effectiveSelfType)) {
              const reveal = duels.get(conn)?.reveal;
              if (reveal) reveal.resetPending = true;
              else scope.reset("result");
            }
          }
        }
        if (!headless && !replayStore.isReplay) replayStore.record(packet);
        history?.received(packet);
      }

      // 先将本帧主队列包压入前瞻追踪器（必要时立刻广播栅栏信号），再执行旁路快车道。
      if (display.length && !headless && !replayStore.isReplay) {
        lookahead?.enqueue(display, arrivedAt);
      }

      if (isActiveLiveConn && container && bypassTimeLimits.length > 0) {
        // 延迟至当前同步事件循环末尾微任务执行：既保持 0ms 绕过决斗动画队列的旁路快车道，
        // 又确保同一同步宏任务内紧随 onmessage 到达的 onclose/onerror 先落定关闭态，绝不向已关闭连接误发确认。
        queueMicrotask(() => {
          if (
            conn.isClosed() ||
            conn.cancelled ||
            replayStore.isReplay ||
            currentUIContainer()?.conn !== conn
          ) {
            return;
          }
          for (const { timeLimit, options } of bypassTimeLimits) {
            handleTimeLimit(container, timeLimit, {
              ...options,
              deferClock: lookahead?.shouldDeferClock() ?? false,
            });
          }
        });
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
  if (!initInfo.guest) lookahead = attachLookahead(conn);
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
  const container = socketOwner(conn);
  if (!container || conn.cancelled) return false;
  const { scope, matStore, roomStore, headless } = container.context;
  if (container.allowSend && !container.allowSend(payload[2])) return false;
  if (!navigator.onLine) {
    if (!headless) connectionStore.offline = true;
    return false;
  }
  const live = duels.get(conn);
  const fail = (state: "closed" | "error", message: string) => {
    // Only the live session knows whether a queued result still needs dispatch.
    if (live) live.onState(state, message);
    else if (headless) {
      conn.close();
      scope.reset();
      matStore.stopClock();
    } else {
      conn.close();
      detachLookahead(conn);
      failLive(state === "closed" ? "ws_closed" : "ws_error", conn);
      replayStore.archive();
      scope.reset(true);
      matStore.timeLimits.clearPendingAuthoritative(true);
      matStore.stopClock();
      connectionStore.set(
        state === "closed" ? "disconnected" : "error",
        message,
      );
    }
    return false;
  };
  if (conn.ws.readyState !== WebSocket.OPEN)
    return fail("closed", i18next.t("Errors:NotSent"));
  const owner = scope.version;
  try {
    conn.ws.send(payload);
  } catch {
    return fail("error", i18next.t("Errors:Send"));
  }
  try {
    if (
      live &&
      payload[2] === CTOS_UPDATE_DECK &&
      roomStore.stage === RoomStage.WAITING
    )
      live.duel.deck = payload.slice();
    if (payload[2] === CTOS_RESPONSE && owner === scope.version) {
      matStore.timeLimits.clearPendingAuthoritative(true);
      matStore.stopClock();
      if (owner === scope.version) matStore.clearPhaseCommands();
    }
  } catch {
    // WebSocket.send 已成功，后续清理失败不能让调用方再次提交同一响应。
    if (owner === scope.version) {
      try {
        fail("error", i18next.t("Errors:Sent"));
      } catch (error) {
        console.warn("Could not report post-send cleanup failure", error);
      }
    }
  }
  return true;
}

export function closeSocket(conn: WebSocketStream) {
  socketOwner(conn)?.context.matStore.timeLimits.clearPendingAuthoritative(
    true,
  );
  detachLookahead(conn);
  conn.close();
}
