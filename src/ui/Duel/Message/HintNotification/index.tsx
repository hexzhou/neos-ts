import { LoadingOutlined, MessageOutlined } from "@ant-design/icons";
import React, { useEffect } from "react";
import { useSnapshot } from "valtio";
import { subscribeKey } from "valtio/utils";

import { fetchStrings, Region } from "@/api";
import { useConfig } from "@/config";
import { HandResult, matStore } from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { useNotices } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";

import { duelChatLog } from "../../duelChat";
import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import styles from "./index.module.scss";

const NeosConfig = useConfig();

export const HintNotification = () => {
  const matSnap = useSnapshot(matStore);
  const hintState = matSnap.hint;
  const toss = matSnap.tossResult;
  const handResults = matSnap.handResults;
  const error = matSnap.error;

  const [msgApi, msgContextHolder] = useNotices(NeosConfig.ui.hint.maxCount);
  const [notiApi, notiContextHolder] = useNotices(NeosConfig.ui.hint.maxCount);
  useDuelOverlayFlag(
    "data-duel-notice-open",
    !!(matSnap.waitingForPlayer || msgContextHolder || notiContextHolder),
  );
  useEffect(
    () =>
      registerDuelDialogReset(() => {
        msgApi.destroy();
        notiApi.destroy();
      }),
    [msgApi, notiApi],
  );
  useEffect(() => {
    if (hintState && hintState.msg) {
      msgApi.info(`${hintState.msg}`);
    }
  }, [hintState.msg]);

  useEffect(() => {
    if (toss) {
      msgApi.info(`${toss}`);
    }
  }, [toss]);

  useEffect(() => {
    const meHand = handResults.me;
    const opHand = handResults.op;
    if (meHand !== HandResult.UNKNOWN && opHand !== HandResult.UNKNOWN) {
      msgApi.info(
        i18next.t("Hint:Hands", {
          me: getHandResultText(meHand),
          op: getHandResultText(opHand),
        }),
      );
    }
  }, [handResults]);

  useEffect(() => {
    if (error !== "") {
      msgApi.error(error);
    }
  }, [error]);

  useEffect(() => {
    const show = (latest: typeof duelChatLog.latest) => {
      if (!latest) return;
      notiApi.open({
        className: styles.chat,
        message: (
          <span className={styles.sender}>
            <MessageOutlined aria-hidden />
            <strong title={latest.name}>{latest.name}</strong>
          </span>
        ),
        description: latest.content,
      });
    };
    show(duelChatLog.latest);
    return subscribeKey(duelChatLog, "latest", show);
  }, [notiApi]);

  return (
    <>
      <div className={`duel-notices ${styles.notices}`}>
        {matSnap.waitingForPlayer && (
          <div
            className={styles.waiting}
            role="status"
            data-testid="duel-waiting"
          >
            <LoadingOutlined aria-hidden /> {fetchStrings(Region.System, 1390)}
          </div>
        )}
        {msgContextHolder}
        {notiContextHolder}
      </div>
    </>
  );
};

function getHandResultText(res: HandResult): string {
  switch (res) {
    case HandResult.UNKNOWN:
      return "[?]";
    case HandResult.ROCK:
      return i18next.t("Duel:Rock");
    case HandResult.PAPER:
      return i18next.t("WaitRoom:Paper");
    case HandResult.SCISSOR:
      return i18next.t("WaitRoom:Scissors");
  }
}
