import { fetchCard, ygopro } from "@/api";
import { Container } from "@/container";
import { AudioActionType, playEffect } from "@/infra/audio";
import i18next from "@/infra/i18n";
import { isRebuilding } from "@/infra/replayPresentation";

import { captureRequest } from "./request";
import { fetchEsHintMeta } from "./util";

export default async (
  container: Container,
  flipSummoning: ygopro.StocGameMessage.MsgFlipSummoning,
) => {
  if (container.conn.cancelled) return;
  playEffect(AudioActionType.SOUND_FILP);

  const context = container.context;
  fetchEsHintMeta({
    context: context,
    originMsg: i18next.t("Hint:Flip"),
    cardID: flipSummoning.code,
  });

  context.historyStore.putFlipSummon(
    context,
    flipSummoning.code,
    flipSummoning.location,
  );
  if (isRebuilding()) return;
  const current = captureRequest(container);
  const { displaySummonEffect } = await import(
    "@/ui/Duel/PlayMat/SummonEffect"
  );
  if (!current() || container.conn.cancelled || isRebuilding()) return;
  await displaySummonEffect(
    flipSummoning.location,
    fetchCard(flipSummoning.code).data.type ?? 0,
    "flip",
  );
};
