import { fetchCard, getStrings, ygopro } from "@/api";
import { hintZones, maskHintText } from "@/api/duelHints";
import { Container } from "@/container";
import { callCardFocus } from "@/infra/duelPresentationBus";
import i18next from "@/infra/i18n";
import { isRebuilding } from "@/infra/replayPresentation";
import { fetchCommonHintMeta, fetchSelectHintMeta } from "@/stores";
import {
  formatPlayerHint,
  formatZoneHint,
  type RawHint,
} from "@/stores/plainDuelState";

import MsgHint = ygopro.StocGameMessage.MsgHint;

import { captureRequest } from "./request";
import { fetchEsHintMeta } from "./util";

export default async (container: Container, hint: MsgHint) => {
  const { context } = container;
  const { matStore: mat, historyStore } = context;
  const rawHint: RawHint = {
    rawHintType: hint.hint_type,
    rawHintData: hint.hint_data,
    rawHintPlayer: hint.player,
  };
  const record = (text: string, code = 0) => {
    mat.hint.rawHint = rawHint;
    mat.hint.rawHintText = text;
    mat.hint.esHint = formatPlayerHint(mat.isMe(hint.player), text);
    historyStore.putHint(context, hint.player, text, code);
    Object.assign(historyStore.historys[historyStore.historys.length - 1], {
      rawHint,
    });
  };
  switch (hint.hint_type) {
    case MsgHint.HintType.HINT_EVENT: {
      fetchEsHintMeta({
        context: container.context,
        originMsg: getStrings(hint.hint_data),
      });
      break;
    }
    case MsgHint.HintType.HINT_MESSAGE: {
      fetchCommonHintMeta(context.matStore, hint.hint_data);
      break;
    }
    case MsgHint.HintType.HINT_SELECTMSG: {
      fetchSelectHintMeta(context.matStore, {
        selectHintData: hint.hint_data,
        selectPlace: hint.selectPlace,
        esHint: "",
      });
      break;
    }
    case MsgHint.HintType.HINT_OPSELECTED:
      record(`${i18next.t("Hint:Chosen")}${getStrings(hint.hint_data)}`);
      break;
    case MsgHint.HintType.HINT_RACE:
      record(
        `${i18next.t("Hint:Race")}${maskHintText(hint.hint_data, "race")}`,
      );
      break;
    case MsgHint.HintType.HINT_ATTRIB:
      record(
        `${i18next.t("Hint:Attribute")}${maskHintText(
          hint.hint_data,
          "attribute",
        )}`,
      );
      break;
    case MsgHint.HintType.HINT_CODE:
      record(
        `${i18next.t("Hint:Name")}${
          fetchCard(hint.hint_data).text.name || hint.hint_data
        }`,
        hint.hint_data,
      );
      break;
    case MsgHint.HintType.HINT_NUMBER:
      record(`${i18next.t("Hint:Number")}${hint.hint_data}`);
      break;
    case MsgHint.HintType.HINT_EFFECT:
    case MsgHint.HintType.HINT_CARD: {
      const meta = fetchCard(hint.hint_data);
      record(
        i18next.t("Hint:Reveal") + (meta.text.name || hint.hint_data),
        hint.hint_data,
      );
      mat.hint.detailCardCode = hint.hint_data;
      await context.presentation.run(async () => {
        if (isRebuilding()) return;
        const current = captureRequest(container);
        const { showCardModal } = await import("@/ui/Duel/Message/CardModal");
        if (!current() || container.conn.cancelled || isRebuilding()) return;
        showCardModal({ meta });
        const card = context.cardStore.inner.find(
          (card) => card.code === hint.hint_data,
        );
        if (card) await callCardFocus(card.uuid);
      });
      break;
    }
    case MsgHint.HintType.HINT_ZONE: {
      const { zones, text } = formatZoneHint(
        hintZones(hint.hint_data, hint.player),
        mat.isMe,
      );
      mat.hint.zoneHint = rawHint;
      mat.hint.zones = zones;
      mat.hint.zoneHintAt = Date.now();
      if (zones.length) record(text);
      break;
    }
    default: {
      console.log(`Unhandled hint type ${MsgHint.HintType[hint.hint_type]}`);
    }
  }
};
