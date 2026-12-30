import { fetchCardReadonly, ygopro } from "@/api";
import { Container } from "@/container";
import { AudioActionType, playEffect } from "@/infra/audio";
import { currentFieldEffects } from "@/infra/duelPresentationBus";
import i18next from "@/infra/i18n";
import { isRebuilding } from "@/infra/replayPresentation";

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
  await currentFieldEffects()?.summon(
    summoning.location,
    fetchCardReadonly(summoning.code).data.type ?? 0,
    "normal",
  );
};
