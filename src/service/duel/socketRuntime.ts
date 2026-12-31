/*
 * 长连接消息事件运行时分发器（由 onSocketMessage 按需懒加载）
 */
import { adaptStoc } from "@/api/ocgcore/ocgAdapter/adapter";
import { duelMessageName } from "@/api/ocgcore/ocgAdapter/duelEvent";
import { YgoProPacket } from "@/api/ocgcore/ocgAdapter/packet";
import { STOC_REPLAY } from "@/api/ocgcore/ocgAdapter/protoDecl";
import { ygopro } from "@/api/ocgcore/protocol";
import { resolveGameMessageCardCodes } from "@/api/ocgcore/replayReleasedCards";
import { resolveReleasedCardCode } from "@/api/releasedCardCode";
import { Container } from "@/container";
import { advanceSpectatorResult } from "@/infra/duelPresentationBus";
import i18next from "@/infra/i18n";
import { ReplayGameEvent } from "@/infra/localReplayStream";
import { detachLookahead, getLookahead } from "@/infra/packetLookahead";
import { resultHandled } from "@/middleware/socket";
import { connectionStore } from "@/stores/connectionStore";
import { replayPlayback, replayStore } from "@/stores/replayStore";

import { LiveFrame } from "../duelResume";
import handleDeckCount from "../mora/deckCount";
import handleSelectHand from "../mora/selectHand";
import handleSelectTp from "../mora/selectTp";
import handleChat from "../room/chat";
import handleDuelEnd from "../room/duelEnd";
import handleDuelStart from "../room/duelStart";
import handleErrorMsg from "../room/errorMsg";
import handleHandResult from "../room/handResult";
import handleHsPlayerChange from "../room/hsPlayerChange";
import handleHsPlayerEnter from "../room/hsPlayerEnter";
import handleHsWatchChange from "../room/hsWatchChange";
import handleJoinGame from "../room/joinGame";
import handleTypeChange from "../room/typeChange";
import { handleChangeSide } from "../side/changeSide";
import { handleWaitingSide } from "../side/waitingSide";
import { finishNegatedLinks } from "./chainSolved";
import handleGameMsg from "./gameMsg";
import handleTimeLimit from "./timeLimit";

export async function dispatchSocketMessage(
  container: Container,
  e: MessageEvent,
) {
  if (container.conn.cancelled) return;
  if (!container.context.headless && e instanceof ReplayGameEvent) {
    await dispatchReplayGame(container, e.data, e);
    return;
  }
  const packets =
    e instanceof LiveFrame ? e.data : YgoProPacket.deserialize(e.data);
  const lookahead = getLookahead(container.conn);

  for (const packet of packets) {
    if (container.conn.cancelled) {
      detachLookahead(container.conn);
      return;
    }
    // 原始录像已在接收时保存，不经过演出队列。
    if (packet.proto === STOC_REPLAY) continue;
    lookahead?.beginDispatch(packet);
    try {
      const message = adaptStoc(packet);
      if (e instanceof LiveFrame && message.msg === "stoc_chat")
        e.chatDelivered(packet);
      if (
        !container.context.headless &&
        replayStore.isReplay &&
        message.msg === "stoc_game_msg"
      ) {
        const game = resolveGameMessageCardCodes(
          message.stoc_game_msg,
          resolveReleasedCardCode,
        );
        if (!(await dispatchReplayGame(container, game))) return;
      } else if (
        e instanceof LiveFrame &&
        e.history &&
        message.msg === "stoc_game_msg"
      ) {
        const observing =
          container.context.roomStore.selfType ===
          ygopro.StocTypeChange.SelfType.OBSERVER;
        connectionStore.setCatchingUp(
          observing && e.history.before(packet, advanceSpectatorResult),
        );
        await handlePacket(container, packet, message);
        if (!container.conn.cancelled)
          connectionStore.setCatchingUp(observing && e.history.after(packet));
      } else await handlePacket(container, packet, message);
      if (
        e instanceof LiveFrame &&
        !container.conn.cancelled &&
        message.msg === "stoc_game_msg" &&
        message.stoc_game_msg.gameMsg === "reload_field"
      )
        e.onRestored?.();
    } finally {
      lookahead?.endDispatch(packet);
    }
    // 若前置演出队列已彻底排空且仍存在旁路暂挂的权威读秒，立即兜底激活。
    if (
      lookahead &&
      !lookahead.shouldDeferClock() &&
      !container.conn.cancelled &&
      !container.conn.isClosed() &&
      (container.context.headless || !replayStore.isReplay) &&
      !container.context.matStore.duelEnd &&
      container.context.matStore.timeLimits.pendingAuthoritative
    ) {
      container.context.matStore.timeLimits.activatePendingAuthoritative();
    }
  }
}

function dispatchReplayGame(
  container: Container,
  message: ygopro.StocGameMessage,
  frame?: ReplayGameEvent,
) {
  return replayPlayback.handleMessage(
    duelMessageName(message),
    async () => {
      await handleGameMsg(container, {
        msg: "stoc_game_msg",
        stoc_game_msg: message,
      });
      // Finish the local query before acknowledging a single step or seek.
      for (const update of frame?.shuffleUpdates ?? []) {
        if (container.conn.cancelled) return;
        await handleGameMsg(container, {
          msg: "stoc_game_msg",
          stoc_game_msg: update,
        });
      }
      const sources = frame?.chainSources;
      if (sources && !container.conn.cancelled) {
        finishNegatedLinks(container, sources.length);
        const { matStore, cardStore } = container.context;
        sources.forEach((location, index) => {
          const entry = matStore.chainCards[index];
          if (entry && !entry.cardUuid)
            entry.cardUuid = cardStore.find(location)?.uuid;
        });
      }
    },
    () => container.conn.cancelled,
  );
}

async function handlePacket(
  container: Container,
  packet: YgoProPacket,
  message: ReturnType<typeof adaptStoc>,
) {
  switch (message.msg) {
    case "stoc_teammate_surrender":
      container.context.historyStore.putHint(
        container.context,
        0,
        i18next.t("Hint:Surrender"),
      );
      break;
    case "stoc_field_finish":
    case "stoc_reserved":
      break;
    case "stoc_join_game": {
      handleJoinGame(container, message);
      break;
    }
    case "stoc_chat": {
      handleChat(container, message);
      break;
    }
    case "stoc_hs_player_change": {
      handleHsPlayerChange(container, message);
      break;
    }
    case "stoc_hs_watch_change": {
      handleHsWatchChange(container, message);
      break;
    }
    case "stoc_hs_player_enter": {
      handleHsPlayerEnter(container, message);
      break;
    }
    case "stoc_type_change": {
      handleTypeChange(container, message);
      break;
    }
    case "stoc_select_hand": {
      handleSelectHand(container, message);
      break;
    }
    case "stoc_hand_result": {
      handleHandResult(container, message);
      break;
    }
    case "stoc_select_tp": {
      handleSelectTp(container, message);
      break;
    }
    case "stoc_deck_count": {
      handleDeckCount(container, message);
      break;
    }
    case "stoc_duel_start": {
      handleDuelStart(container, message);
      break;
    }
    case "stoc_duel_end": {
      handleDuelEnd(container, message);
      break;
    }
    case "stoc_game_msg": {
      await handleGameMsg(container, message);
      if (message.stoc_game_msg.gameMsg === "win")
        resultHandled(container.conn, packet);

      break;
    }
    case "stoc_time_limit": {
      handleTimeLimit(container, message.stoc_time_limit);
      break;
    }
    case "stoc_error_msg": {
      await handleErrorMsg(container, message.stoc_error_msg);
      break;
    }
    case "stoc_change_side": {
      handleChangeSide(container, message.stoc_change_side);
      break;
    }
    case "stoc_waiting_side": {
      handleWaitingSide(container, message.stoc_waiting_side);
      break;
    }
    default: {
      console.log(packet);

      break;
    }
  }
}
