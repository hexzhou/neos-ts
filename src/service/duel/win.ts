import { fetchStrings, Region, ygopro } from "@/api";
import { Container } from "@/container";
import { AudioActionType, changeScene } from "@/infra/audio";
import { liveProgress } from "@/infra/diagnostics";
import { displayEndModal } from "@/infra/duelPresentationBus";
import i18next from "@/infra/i18n";
import { connectionStore } from "@/stores/connectionStore";
import { replayStore } from "@/stores/replayStore";

import MsgWin = ygopro.StocGameMessage.MsgWin;

export default async (container: Container, win: MsgWin) => {
  const context = container.context;
  liveProgress(container.conn, "game_ended");
  context.matStore.deckReserved = false;
  context.matStore.chainCards = [];
  context.matStore.timeLimits.clearPendingAuthoritative();
  context.matStore.stopClock();
  context.scope.reset();
  await context.presentation.run(async () => {
    const { win_player, reason } = win;

    const isWin = win_player === 2 ? null : context.matStore.isMe(win_player);
    if (isWin !== null)
      changeScene(isWin ? AudioActionType.BGM_WIN : AudioActionType.BGM_LOSE);
    if (context.trainingStore.savingReplay || connectionStore.catchingUp)
      return;
    if (replayStore.isReplay && replayStore.seeking) return;

    // Some database messages require a player name. Neos displays a standalone reason.
    const code = `0x${reason.toString(16)}`;
    const label = i18next.t(`Victory:${code}`, {
      defaultValue: fetchStrings(Region.Victory, code),
    });
    if (replayStore.isReplay) {
      displayEndModal(isWin, label).catch((error: unknown) =>
        console.warn("Unable to present replay result", error),
      );
      return;
    }
    await displayEndModal(isWin, label);
  });
};
