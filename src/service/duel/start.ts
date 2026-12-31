import { flatten } from "lodash-es";
import { v4 as v4uuid } from "uuid";

import { ygopro } from "@/api";
import { useConfig } from "@/config";
import { Container } from "@/container";
import { liveProgress } from "@/infra/diagnostics";
import i18next from "@/infra/i18n";
import { registerPresentationSettlement } from "@/infra/presentationSettlement";
import { isRebuilding, replayDuration } from "@/infra/replayPresentation";
import {
  ChainSetting,
  replayStore,
  resetDuel,
  RoomStage,
  SideStage,
} from "@/stores";
import { settingStore } from "@/stores/settingStore";

import { genCard } from "../utils";
const TOKEN_SIZE = 13; // 每人场上最多就只可能有13个token

function waitStartDelay(
  delayMs: number,
  conn: Container["conn"],
  scope: Container["context"]["scope"],
): Promise<void> {
  if (delayMs <= 0 || conn.cancelled || isRebuilding())
    return Promise.resolve();
  const duration = replayStore.isReplay ? replayDuration(delayMs) : delayMs;
  if (duration <= 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      unregister();
      unregisterSettlement();
      conn.ws.removeEventListener?.("close", checkCancelled);
      resolve();
    };
    const checkCancelled = () => {
      if (conn.cancelled || isRebuilding()) finish();
    };
    const timer = setTimeout(finish, duration);
    const unregisterSettlement = registerPresentationSettlement(finish);
    // 关闭录像时先重置弹窗，再标记会话关闭。
    const unregister = scope.register(
      () => queueMicrotask(checkCancelled),
      "presentation",
    );
    conn.ws.addEventListener?.("close", checkCancelled);
  });
}

export default async (
  container: Container,
  start: ygopro.StocGameMessage.MsgStart,
) => {
  const context = container.context;
  const { finish: finishStartReset, hadAuthoritative } =
    context.matStore.beginNextDuelStart();
  try {
    // 下一局开局时才清理上一局，结算后等待服务器期间保留最终场地。
    if (context.cardStore.inner.length) {
      if (context.headless) throw new Error("Unexpected restart");
      resetDuel();
    }
  } finally {
    finishStartReset();
  }
  const replay = !context.headless && replayStore.isReplay;
  if (replay) {
    replayStore.game += 1;
  }
  context.matStore.chainSetting = context.headless
    ? ChainSetting.CHAIN_AVAILABLE
    : settingStore.duel.initialChain;
  // MSG_START 是最终先后攻结果；与请求不符时终止训练，避免误以为设置生效。
  const training = context.trainingStore.session;
  if (
    training &&
    (!context.trainingStore.manualSetup || context.trainingStore.autoTurnSent)
  ) {
    const expected = training.first
      ? ygopro.StocGameMessage.MsgStart.PlayerType.FirstStrike
      : ygopro.StocGameMessage.MsgStart.PlayerType.SecondStrike;
    if (start.playerType !== expected) {
      const error = i18next.t("Errors:TurnOrder");
      context.trainingStore.error = error;
      context.roomStore.errorMsg = error;
      throw new Error(error);
    }
  }
  context.matStore.deckReserved = false;
  liveProgress(container.conn, "game_started");
  context.matStore.chainCards = [];
  context.matStore.chains = [];
  context.matStore.playerHints = {};
  context.matStore.hint = { code: -1 };
  context.matStore.matchKill = undefined;
  // 先初始化`matStore`
  context.matStore.observerSide =
    (start.observerSide ?? 0) ^ Number(replay && replayStore.swapped);
  context.matStore.selfType =
    replay && replayStore.swapped && start.observerSide === undefined
      ? start.playerType ===
        ygopro.StocGameMessage.MsgStart.PlayerType.SecondStrike
        ? ygopro.StocGameMessage.MsgStart.PlayerType.FirstStrike
        : ygopro.StocGameMessage.MsgStart.PlayerType.SecondStrike
      : start.playerType;
  if (context.roomStore.mode === 2 && !replay) {
    context.roomStore.startTagDuel(context.matStore.isMe(0) ? 0 : 1);
  }
  // 仅当未经过收包层登记本局权威席位时才兜底赋值，绝不覆盖收包层已同步推进的早到 MSG_TAG_SWAP。
  if (!replay && !hadAuthoritative) {
    context.matStore.timeLimits.authoritativeSelfType =
      context.matStore.selfType;
    context.matStore.timeLimits.authoritativeTagSeats =
      context.roomStore.mode === 2 && context.roomStore.tagSeats
        ? [context.roomStore.tagSeats[0], context.roomStore.tagSeats[1]]
        : undefined;
  }
  if (replay) {
    const decks = replayStore.decks.filter(
      (deck) => deck.game === replayStore.game,
    );
    context.roomStore.players = [0, 1].map((player) => ({
      name:
        decks[decks.length === 4 && player === 1 ? 3 : player]?.player ??
        i18next.t("ReplayModal:Player", { number: player + 1 }),
      isMe: context.matStore.isMe(player),
      state: ygopro.StocHsPlayerChange.State.READY,
    }));
  }

  if (context.sideStore.stage !== SideStage.NONE) {
    // 更新Side状态
    context.sideStore.stage = SideStage.DUEL_START;
  } else {
    // 临时添加，防止上局在`EndModal`里面通过判断`conn.isClosed`返回
    // Match页了，但是`handleDuelEnd`继续执行，这时候`matStore.duelEnd`是true
    //
    // 长期修改方案应该是将store通过容器管理起来，每一场对局都是单独的容器实例，
    // 这样对局之间就不会互相影响。
    context.matStore.duelEnd = false;

    // 通知房间页面决斗开始
    // 这行在该函数中的位置不能随便放，否则可能会block住
    context.roomStore.stage = RoomStage.DUEL_START;
  }

  context.matStore.initInfo.set(0, {
    life: start.life1,
    deckSize: start.deckSize1,
    extraSize: start.extraSize1,
  });
  context.matStore.initInfo.set(1, {
    life: start.life2,
    deckSize: start.deckSize2,
    extraSize: start.extraSize2,
  });

  // 再初始化`cardStore`

  const cards = flatten(
    [
      start.deckSize1,
      start.extraSize1,
      TOKEN_SIZE,
      start.deckSize2,
      start.extraSize2,
      TOKEN_SIZE,
    ].map((length, i) =>
      Array.from({ length }).map((_, sequence) =>
        genCard({
          uuid: v4uuid(),
          code: 0,
          location: new ygopro.CardLocation({
            controller: i < 3 ? 0 : 1,
            zone: [
              ygopro.CardZone.DECK,
              ygopro.CardZone.EXTRA,
              ygopro.CardZone.TZONE,
            ][i % 3],
            sequence,
            position:
              i % 3 === 2
                ? ygopro.CardPosition.FACEDOWN
                : ygopro.CardPosition.FACEDOWN_DEFENSE,
          }),
          counters: {},
          idleInteractivities: [],
          meta: {
            id: 0,
            data: {},
            text: {},
          },
          isToken: !((i + 1) % 3),
          targeted: false,
          selectInfo: {
            selectable: false,
            selected: false,
          },
          status: 0,
        }),
      ),
    ),
  );

  context.cardStore.inner.push(...cards);

  // note: 额外卡组的卡会在对局开始后通过`UpdateData` msg更新

  if (replay && !replayStore.seeking) {
    replayStore.playbackReady = true;
  }

  // 开局停顿只控制节奏，不能保证懒加载的决斗页面已经挂载。
  await context.presentation.run(() =>
    waitStartDelay(useConfig().startDelay, container.conn, context.scope),
  );
};
