import { ygopro } from "@/api";
import { Container } from "@/container";
import { AudioActionType, playEffect } from "@/infra/audio";
import { duelAnimation } from "@/infra/duelAnimation";
import { callCardMove } from "@/infra/duelPresentationBus";
import i18next from "@/infra/i18n";
import { presentationDelay } from "@/infra/presentationDelay";
import { registerDuelDialogReset } from "@/stores/duelDialogs";

import { setKnownCardIdentity } from "../utils/genCard";
import { fetchEsHintMeta } from "./util";

export default async (
  container: Container,
  draw: ygopro.StocGameMessage.MsgDraw,
) => {
  const context = container.context;
  fetchEsHintMeta({ context, originMsg: i18next.t("Hint:Draw") });

  const drawLength = draw.cards.length;

  // 将卡从卡组移到手牌：设置zone、occupant、sequence
  const hand = context.cardStore.at(ygopro.CardZone.HAND, draw.player);
  const newHands = context.cardStore
    .at(ygopro.CardZone.DECK, draw.player)
    .sort((a, b) => b.location.sequence - a.location.sequence)
    .slice(0, drawLength);

  for (const [idx, card] of newHands.entries()) {
    const code = draw.cards[idx];
    if (!context.matStore.deckReserved || code) {
      setKnownCardIdentity(card, code & 0x7fffffff);
    }
    card.handCode = code & 0x7fffffff;
    card.location = new ygopro.CardLocation({
      ...card.location,
      zone: ygopro.CardZone.HAND,
      sequence: idx + hand.length,
    });
  }

  playEffect(AudioActionType.SOUND_DRAW);
  if (!newHands.length) return;

  // 抽卡动画
  const controller = new AbortController();
  const unregister = registerDuelDialogReset(() => controller.abort());
  try {
    const move = (uuid: string) =>
      !controller.signal.aborted && !container.conn.isClosed()
        ? callCardMove(uuid)
        : undefined;
    await Promise.all([
      ...hand.map((card) => move(card.uuid)),
      ...newHands.map(async (card, index) => {
        if (index)
          await presentationDelay(
            index * duelAnimation.drawStagger,
            controller.signal,
          );
        return move(card.uuid);
      }),
    ]);
  } finally {
    unregister();
  }
};
