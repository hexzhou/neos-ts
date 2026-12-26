import { fetchCard, ygopro } from "@/api";
import { Container } from "@/container";
import { AudioActionType, playEffect } from "@/infra/audio";
import i18next from "@/infra/i18n";
import { isRebuilding } from "@/infra/replayPresentation";

import { captureRequest } from "./request";
import { fetchEsHintMeta } from "./util";

export default async (
  container: Container,
  summoning: ygopro.StocGameMessage.MsgSummoning,
) => {
  if (container.conn.cancelled) return;
  playEffect(AudioActionType.SOUND_SUMMON);

  const context = container.context;
  fetchEsHintMeta({
    context: context,
    originMsg: i18next.t("Hint:Summon"),
    cardID: summoning.code,
  });

  context.historyStore.putSummon(context, summoning.code, summoning.location);
  if (isRebuilding()) return;
  const current = captureRequest(container);
  const { displaySummonEffect } = await import(
    "@/ui/Duel/PlayMat/SummonEffect"
  );
  if (!current() || container.conn.cancelled || isRebuilding()) return;
  await displaySummonEffect(
    summoning.location,
    fetchCard(summoning.code).data.type ?? 0,
    "normal",
  );
};
