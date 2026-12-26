import { flatten } from "lodash-es";
import { v4 as v4uuid } from "uuid";

import { ygopro } from "@/api";
import { useConfig } from "@/config";
import { Container } from "@/container";
import { sleep } from "@/infra";
import { liveProgress } from "@/infra/diagnostics";
import {
  computeBarrierFoldedDelayMs,
  defaultNow,
  getLiveTimeScale,
  hasLivePendingBarrier,
  MAX_BARRIER_FOLD_DELAY_MS,
  subscribeBarrierArrived,
} from "@/infra/packetLookahead";
import { isRebuilding } from "@/infra/replayPresentation";
import { replayStore, resetDuel, RoomStage, SideStage } from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { settingStore } from "@/stores/settingStore";

import { genCard } from "../utils";
const TOKEN_SIZE = 13; // 每人场上最多就只可能有13个token

function waitStartDelay(
  delayMs: number,
  conn: Container["conn"],
): Promise<void> {
  if (delayMs <= 0 || conn.cancelled) return Promise.resolve();
  if (replayStore.isReplay) return sleep(delayMs).then(() => undefined);
  if (
    typeof document !== "undefined" &&
    (document.hidden || !settingStore.animation.enabled)
  )
    return Promise.resolve();

  const initialDelay = hasLivePendingBarrier()
    ? computeBarrierFoldedDelayMs(delayMs / getLiveTimeScale())
    : delayMs / getLiveTimeScale();
  if (initialDelay <= 0) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let settled = false;
    const startedAt = defaultNow();
    let scheduledEndAt = startedAt + initialDelay;
    let timer = setTimeout(() => finish(), initialDelay);

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof document !== "undefined")
        document.removeEventListener("visibilitychange", onVisibility);
      unsubscribeBarrier();
      unregisterReset();
      resolve();
    };
    const onVisibility = () => {
      if (document.hidden) finish();
    };
    const onBarrier = () => {
      if (settled) return;
      const now = defaultNow();
      const elapsed = Math.max(0, now - startedAt);
      const remaining = Math.max(0, scheduledEndAt - now);
      // 交互栅栏已到达时立即将开局空等折叠至 <= 30ms。
      const nextRemaining = Math.max(
        0,
        Math.min(remaining, MAX_BARRIER_FOLD_DELAY_MS - elapsed),
      );
      if (nextRemaining >= remaining) return;
      clearTimeout(timer);
      if (nextRemaining <= 4) {
        finish();
        return;
      }
      scheduledEndAt = now + nextRemaining;
      timer = setTimeout(finish, nextRemaining);
    };

    if (typeof document !== "undefined")
      document.addEventListener("visibilitychange", onVisibility);
    const unsubscribeBarrier = subscribeBarrierArrived(onBarrier);
    const unregisterReset = registerDuelDialogReset(finish, "presentation");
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
    if (context.cardStore.inner.length) resetDuel();
  } finally {
    finishStartReset();
  }
  if (replayStore.isReplay) {
    replayStore.game += 1;
  }
  context.matStore.chainSetting = settingStore.duel.initialChain;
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
      const error =
        "服务器没有按训练设置选择先后攻，训练已停止，请更换服务器后重试";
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
  context.matStore.hint.zones = [];
  // 先初始化`matStore`
  context.matStore.observerSide =
    (start.observerSide ?? 0) ^
    Number(replayStore.isReplay && replayStore.swapped);
  context.matStore.selfType =
    replayStore.isReplay &&
    replayStore.swapped &&
    start.observerSide === undefined
      ? start.playerType ===
        ygopro.StocGameMessage.MsgStart.PlayerType.SecondStrike
        ? ygopro.StocGameMessage.MsgStart.PlayerType.FirstStrike
        : ygopro.StocGameMessage.MsgStart.PlayerType.SecondStrike
      : start.playerType;
  if (context.roomStore.mode === 2 && !replayStore.isReplay) {
    context.roomStore.startTagDuel(context.matStore.isMe(0) ? 0 : 1);
  }
  // 仅当未经过收包层登记本局权威席位时才兜底赋值，绝不覆盖收包层已同步推进的早到 MSG_TAG_SWAP。
  if (!replayStore.isReplay && !hadAuthoritative) {
    context.matStore.timeLimits.authoritativeSelfType =
      context.matStore.selfType;
    context.matStore.timeLimits.authoritativeTagSeats =
      context.roomStore.mode === 2 && context.roomStore.tagSeats
        ? [context.roomStore.tagSeats[0], context.roomStore.tagSeats[1]]
        : undefined;
  }
  if (replayStore.isReplay) {
    const decks = replayStore.decks.filter(
      (deck) => deck.game === replayStore.game,
    );
    context.roomStore.players = [0, 1].map((player) => ({
      name:
        decks[decks.length === 4 && player === 1 ? 3 : player]?.player ??
        `玩家 ${player + 1}`,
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

  if (replayStore.isReplay && !replayStore.seeking) {
    replayStore.playbackReady = true;
  }

  // 开局停顿只控制节奏，不能保证懒加载的决斗页面已经挂载。
  if (!isRebuilding())
    await waitStartDelay(useConfig().startDelay, container.conn);
};
