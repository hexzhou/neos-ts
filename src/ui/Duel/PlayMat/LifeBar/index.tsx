import classNames from "classnames";
import React, {
  memo,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { snapshot, useSnapshot } from "valtio";

import { descriptionHintText } from "@/api/duelHints";
import { duelAnimation, presentationDuration } from "@/infra/duelAnimation";
import { registerPresentationSettlement } from "@/infra/presentationSettlement";
import {
  isRebuilding,
  isSettlingReplayPresentation,
} from "@/infra/replayPresentation";
import { agentStatus } from "@/service/duel/agent/bridge";
import { isMe, matStore, replayStore, roomStore } from "@/stores";
import { connectionStore } from "@/stores/connectionStore";
import { remainingTime } from "@/stores/matStore/clock";
import { settingStore } from "@/stores/settingStore";
import { getPortalRoot } from "@/ui/controls/portalRoot";
import i18next from "@/ui/I18N/resources";

import { usePanelBounds } from "../../usePanelBounds";
import {
  createPublishedDuelSource,
  stableView,
  watchFields,
} from "../publishedDuel";
import { FpsCounter } from "./FpsCounter";
import styles from "./index.module.scss";
import { playerTimer } from "./playerTimer";
import { useClockNow } from "./useClockNow";

const noHints: Readonly<Record<number, number>> = {};

const lifeView = createPublishedDuelSource(
  stableView(() => ({
    init: snapshot(matStore.initInfo),
    clock: snapshot(matStore.timeLimits),
    myName: roomStore.getMePlayer()?.name ?? "?",
    otherName: roomStore.getOpPlayer()?.name ?? "?",
    timeLimit: roomStore.timeLimit,
    isReplay: replayStore.isReplay,
    hints: snapshot(matStore.playerHints),
    me: isMe(0) ? 0 : 1,
    ownTurn: isMe(matStore.currentPlayer),
    ownClock:
      matStore.timeLimits.activePlayer !== null &&
      isMe(matStore.timeLimits.activePlayer),
    opponentClock:
      matStore.timeLimits.activePlayer !== null &&
      !isMe(matStore.timeLimits.activePlayer),
  })),
  (notify) => {
    const offMat = watchFields(
      matStore,
      [
        "initInfo",
        "timeLimits",
        "playerHints",
        "selfType",
        "observerSide",
        "currentPlayer",
      ],
      notify,
    );
    const offRoom = watchFields(
      roomStore,
      ["players", "timeLimit", "tagSeats", "selfType", "mode"],
      notify,
    );
    return () => {
      offMat();
      offRoom();
    };
  },
);

export const LifeBar: React.FC = () => {
  const [players, setPlayers] = useState<HTMLDivElement | null>(null);
  usePanelBounds(players, "--duel-player-edge");
  const { showFps } = useSnapshot(settingStore.duel);
  const {
    init,
    clock,
    myName,
    otherName,
    timeLimit,
    isReplay,
    hints,
    me,
    ownTurn,
    ownClock,
    opponentClock,
  } = useSyncExternalStore(lifeView.subscribe, lifeView.getSnapshot);
  const totalTime =
    isReplay || timeLimit === 0 ? 0 : Math.max(clock.limit, timeLimit ?? 0);

  return createPortal(
    <div ref={setPlayers} className={styles.container}>
      <LifeBarItem
        active={!ownTurn}
        name={otherName}
        life={init.op.life}
        timeLimit={clock.op}
        clockReceivedAt={opponentClock ? clock.receivedAt : 0}
        clockActive={opponentClock}
        totalTime={totalTime}
        isMe={false}
        hints={hints[1 - me] ?? noHints}
      />
      <LifeBarItem
        active={ownTurn}
        name={myName}
        life={init.me.life}
        timeLimit={clock.me}
        clockReceivedAt={ownClock ? clock.receivedAt : 0}
        clockActive={ownClock}
        totalTime={totalTime}
        isMe={true}
        hints={hints[me] ?? noHints}
      />
      {showFps && <FpsCounter />}
    </div>,
    getPortalRoot(),
  );
};

interface LifeBarItemProps {
  active: boolean;
  name: string;
  life: number;
  timeLimit: number;
  clockReceivedAt: number;
  clockActive: boolean;
  totalTime: number;
  isMe: boolean;
  hints: Readonly<Record<number, number>>;
}

const LifeBarItem = memo(function LifeBarItem({
  active,
  name,
  life,
  timeLimit,
  clockReceivedAt,
  clockActive,
  totalTime,
  isMe,
  hints,
}: LifeBarItemProps) {
  const [player, setPlayer] = useState<HTMLDivElement | null>(null);
  const [lifeBar, setLifeBar] = useState<HTMLDivElement | null>(null);
  const { permission } = useSnapshot(agentStatus);
  // The Agent mascot also needs to clear our life bar on desktop.
  usePanelBounds(
    player,
    isMe ? "--duel-me-height" : "--duel-op-height",
    isMe && Boolean(permission),
  );
  const lifeValueRef = React.useRef<HTMLDivElement>(null);
  useAnimatedLifeNumber(life, lifeValueRef);
  return (
    <div
      ref={setPlayer}
      data-testid="duel-player-life"
      data-player={isMe ? "me" : "op"}
      data-life={life}
      className={styles.player}
    >
      <div
        ref={setLifeBar}
        data-has-hints={Object.keys(hints).length > 0 || undefined}
        className={classNames(styles["life-bar"], {
          "life-bar-activated": active,
        })}
      >
        <div className={styles.name} title={name}>
          {name}
        </div>
        {Object.keys(hints).length > 0 && (
          <div className={styles.hints} data-testid="duel-player-hints">
            {Object.keys(hints).map((value) => (
              <span key={value} data-testid="duel-player-hint">
                {descriptionHintText(Number(value))}
              </span>
            ))}
          </div>
        )}
        <div
          ref={lifeValueRef}
          className={styles.life}
          data-testid="duel-player-life-value"
          data-player={isMe ? "me" : "op"}
          data-target-life={life}
        />
      </div>
      {lifeBar && totalTime > 0 && timeLimit >= 0 && (
        <PlayerCountdown
          lifeBar={lifeBar}
          seconds={timeLimit}
          receivedAt={clockReceivedAt}
          active={clockActive}
          totalTime={totalTime}
          isMe={isMe}
        />
      )}
    </div>
  );
});

const PlayerCountdown = memo(function PlayerCountdown({
  lifeBar,
  seconds,
  receivedAt,
  active,
  totalTime,
  isMe,
}: {
  lifeBar: HTMLDivElement;
  seconds: number;
  receivedAt: number;
  active: boolean;
  totalTime: number;
  isMe: boolean;
}) {
  const now = useClockNow(seconds, receivedAt, active);
  const timeLimit = active ? remainingTime(seconds, receivedAt, now) : seconds;
  const timer = playerTimer(timeLimit, totalTime);
  if (!timer) return null;
  return (
    <>
      {createPortal(
        <span className={styles.clock} aria-hidden="true">
          {timer.text}
        </span>,
        lifeBar,
      )}
      <div
        className={styles["timer-container"]}
        data-testid="duel-player-timer"
        data-player={isMe ? "me" : "op"}
        data-active={active}
      >
        <div
          className={styles["timer-track"]}
          role="progressbar"
          aria-label={i18next.t("Duel:Remaining", {
            side: i18next.t(isMe ? "Menu:HistoryOwn" : "Menu:HistoryOther"),
          })}
          aria-valuemin={0}
          aria-valuemax={totalTime}
          aria-valuenow={timeLimit}
          aria-valuetext={timer.text}
        >
          <div style={{ width: timer.width }} />
        </div>
      </div>
    </>
  );
});

const useAnimatedLifeNumber = (
  life: number,
  nodeRef: React.RefObject<HTMLDivElement>,
) => {
  const { enabled, speed } = useSnapshot(settingStore.animation);
  const textRef = React.useRef<Text>();
  const displayLifeRef = React.useRef(life);

  const { layoutRevision } = useSnapshot(connectionStore);
  const appliedRevision = React.useRef(layoutRevision);
  useLayoutEffect(() => {
    const el = nodeRef.current;
    if (!el) return;
    let text = textRef.current;
    if (!text || text.parentNode !== el) {
      text = document.createTextNode(String(displayLifeRef.current));
      el.appendChild(text);
      textRef.current = text;
    }
    // strict 会忽略文字的固有宽度；只在位数变化时调整窄屏网格的保留空间。
    const reserveDigits = (digits: number) => {
      const width = digits > 4 ? digits + "ch" : "";
      if (el.style.minWidth !== width) el.style.minWidth = width;
    };
    reserveDigits(text.length);
    const syncNode = (value: number) => {
      if (displayLifeRef.current === value) return;
      displayLifeRef.current = value;
      const next = String(value);
      if (next.length !== text.length) reserveDigits(next.length);
      text.nodeValue = next;
    };

    const caughtUp = appliedRevision.current !== layoutRevision;
    appliedRevision.current = layoutRevision;
    const from = displayLifeRef.current;
    const to = life;

    if (from === to) return;
    if (
      caughtUp ||
      document.hidden ||
      !enabled ||
      isRebuilding() ||
      isSettlingReplayPresentation()
    ) {
      syncNode(to);
      return;
    }

    let frame = 0;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      unregisterSettlement();
      cancelAnimationFrame(frame);
      syncNode(to);
    };
    const finishWhenHidden = () => {
      if (document.hidden) finish();
    };
    const start = performance.now();
    const duration = presentationDuration(duelAnimation.life.roll);
    const animate = (now: number) => {
      if (finished) return;
      const progress = duration > 0 ? Math.min(1, (now - start) / duration) : 1;
      const easedProgress = 1 - Math.pow(1 - progress, 3);
      const next = Math.round(from + (to - from) * easedProgress);

      // 动画滚动帧直接写入 DOM 文本节点，避免每帧 setState 触发 React 重渲染。
      syncNode(next);

      if (progress < 1) {
        frame = requestAnimationFrame(animate);
      } else {
        finish();
      }
    };

    frame = requestAnimationFrame(animate);
    const unregisterSettlement = registerPresentationSettlement(finish);
    document.addEventListener("visibilitychange", finishWhenHidden);

    return () => {
      cancelAnimationFrame(frame);
      unregisterSettlement();
      document.removeEventListener("visibilitychange", finishWhenHidden);
    };
  }, [life, enabled, speed, layoutRevision, nodeRef]);
};
