import {
  CloseCircleFilled,
  FastForwardOutlined,
  FileSearchOutlined,
  MessageFilled,
  PauseCircleFilled,
  PlayCircleFilled,
  QuestionCircleOutlined,
  ReloadOutlined,
  StepBackwardFilled,
  StepForwardFilled,
  SwapOutlined,
} from "@ant-design/icons";
import { memo, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { useSnapshot } from "valtio";

import { sendSurrender, ygopro } from "@/api";
import { getUIContainer } from "@/container/compat";
import { allowsAgent } from "@/container/sessionSource";
import { agentStatus, stopAgent } from "@/service/duel/agent/bridge";
import {
  ChainSetting,
  DEFAULT_REPLAY_ADVANCE_MASK,
  matStore,
  replayStore,
  roomStore,
  trainingStore,
} from "@/stores";
import {
  Button,
  Dropdown,
  type DropdownProps,
  type MenuProps,
  Select,
  Tooltip,
  useFeedback,
} from "@/ui/controls";
import { disconnectSession } from "@/ui/Match/util";
import { IconFont } from "@/ui/Shared";
import { LiveCaseButton } from "@/ui/Shared/Diagnostics";
import { openReplayDecks, ReplayDecks } from "@/ui/Shared/ReplayDecks";
import { TrainingExitButton } from "@/ui/Training/ExitButton";
import { startTraining } from "@/ui/Training/util";

import { displayActionHistory } from "../../Message";
import { AgentMascot } from "../AgentMascot";
import { openChatBox } from "../ChatBox";
import { allChain, availableChain, ignoreChain, smartChain } from "../labels";
import { PhaseControl } from "../PhaseControl";
import styles from "./index.module.scss";

const REPLAY_ADVANCE_EVENT = "neos:replay-advance";

interface ReplayAdvanceEventDetail {
  advanceMask?: number;
}

export const FieldControls = () => {
  const { chainSetting } = useSnapshot(matStore);
  const chainSettingTexts = [
    [ChainSetting.CHAIN_ALL, allChain],
    [ChainSetting.CHAIN_IGNORE, ignoreChain],
    [ChainSetting.CHAIN_SMART, smartChain],
    [ChainSetting.CHAIN_AVAILABLE, availableChain],
  ] as const;
  const chainSettingTestIds = {
    [ChainSetting.CHAIN_ALL]: "all",
    [ChainSetting.CHAIN_IGNORE]: "ignore",
    [ChainSetting.CHAIN_SMART]: "smart",
    [ChainSetting.CHAIN_AVAILABLE]: "available",
  };
  const chainSettingItems: MenuProps["items"] = chainSettingTexts.map(
    ([key, text]) => ({
      label: text,
      icon: <ChainIcon chainSetting={key} />,
      key,
      "data-testid": `duel-chain-setting-${chainSettingTestIds[key]}`,
      "data-chain-setting": chainSettingTestIds[key],
      onClick: () => {
        matStore.chainSetting = key;
      },
    }),
  );
  return (
    <>
      <PhaseControl />
      <div className={styles["chain-control"]}>
        <DropdownWithTitle
          menu={{
            items: chainSettingItems,
          }}
        >
          <Button
            className={styles["chain-button"]}
            aria-label={
              chainSettingTexts.find(([key]) => key === chainSetting)?.[1]
            }
            title={chainSettingTexts.find(([key]) => key === chainSetting)?.[1]}
            data-testid="duel-chain-setting"
            data-chain-setting={chainSettingTestIds[chainSetting]}
            icon={<ChainIcon chainSetting={chainSetting} />}
            type="text"
          ></Button>
        </DropdownWithTitle>
      </div>
    </>
  );
};

export const Menu = () => {
  const toolbarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let frame: number | undefined;
    const rail = toolbarRef.current?.parentElement;
    const update = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const top = toolbarRef.current?.getBoundingClientRect().top;
        if (top === undefined) return;
        // 先读完工具栏和侧栏的几何，再更新浮层共用的根样式。
        const bounds = rail?.getBoundingClientRect();
        const toolbarTop = top + "px";
        const controlsTop = (bounds?.height ? bounds.top : top) + "px";
        const style = document.documentElement.style;
        if (style.getPropertyValue("--duel-toolbar-top") !== toolbarTop)
          style.setProperty("--duel-toolbar-top", toolbarTop);
        if (style.getPropertyValue("--duel-controls-top") !== controlsTop)
          style.setProperty("--duel-controls-top", controlsTop);
      });
    };
    const observer = new ResizeObserver(update);
    if (toolbarRef.current) observer.observe(toolbarRef.current);
    if (rail) observer.observe(rail);
    const root = document.getElementById("root");
    if (root) observer.observe(root);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    update();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      document.documentElement.style.removeProperty("--duel-toolbar-top");
      document.documentElement.style.removeProperty("--duel-controls-top");
    };
  }, []);
  const container = getUIContainer();
  const { t: i18n } = useTranslation("Menu");
  const { t: trainingText } = useTranslation("BuildDeck");
  const { message } = useFeedback();
  const navigate = useNavigate();
  const { selfType } = useSnapshot(matStore);
  const room = useSnapshot(roomStore);
  const { isReplay } = useSnapshot(replayStore);
  const { permission } = useSnapshot(agentStatus);
  const { session: training } = useSnapshot(trainingStore);
  const watching =
    selfType === ygopro.StocGameMessage.MsgStart.PlayerType.Observer ||
    room.selfType === ygopro.StocTypeChange.SelfType.OBSERVER;
  const leave = () => {
    disconnectSession();
    navigate("/match");
  };
  const surrenderMenuItems: MenuProps["items"] = [
    {
      label: i18n("Cancel"),
    },
    {
      label: i18n("Confirm"),
      danger: true,
      "data-testid": "duel-surrender-confirm",
      onClick: () => {
        sendSurrender(container.conn);
      },
    },
  ].map((item, i) => ({ key: i, ...item }));

  return (
    <div
      ref={toolbarRef}
      data-testid="duel-toolbar"
      data-live-menu={
        (!training && !watching && !isReplay && !permission) || undefined
      }
      className={styles["menu-container"]}
    >
      <ReplayControl />
      {!isReplay && !watching && allowsAgent(container.source) && (
        <AgentControl />
      )}
      <LiveCaseButton className={styles.caseButton} />
      {isReplay && <ReplayDecks rightClickCancelable />}
      {training && (
        <>
          <Button
            data-testid="training-restart"
            icon={<ReloadOutlined />}
            type="text"
            onClick={() => {
              const session = trainingStore.session;
              if (!session) return;
              // 重开使用保存的训练快照，连接入口负责结束旧局并重新自动准备。
              void startTraining(session).catch((error) => {
                message.error(
                  error instanceof Error
                    ? error.message
                    : trainingText("TrainingFailed"),
                );
              });
              navigate("/waitroom", { replace: true });
            }}
          >
            {trainingText("TrainingRestart")}
          </Button>
          <TrainingExitButton />
        </>
      )}
      <Tooltip
        destroyOnHide
        title={i18n("History")}
        rootClassName={styles.readerTip}
      >
        <Button
          aria-label={i18n("History")}
          icon={<FileSearchOutlined />}
          onClick={displayActionHistory}
          type="text"
        />
      </Tooltip>
      <Tooltip
        destroyOnHide
        title={i18n("ChatRoom")}
        rootClassName={styles.readerTip}
      >
        <Button
          aria-label={i18n("ChatRoom")}
          icon={<MessageFilled />}
          onClick={openChatBox}
          type="text"
        ></Button>
      </Tooltip>
      {/* 训练使用上方专属退出入口，普通观战和对局保留原退出方式。 */}
      {training ? null : watching || isReplay ? (
        <Button
          data-testid="duel-leave"
          onClick={leave}
          icon={<CloseCircleFilled />}
          type="text"
        >
          {isReplay ? i18n("LeaveReplay") : i18n("LeaveSpectating")}
        </Button>
      ) : (
        <DropdownWithTitle
          placement="topRight"
          align={{ offset: [0, -8] }}
          overlayClassName={styles.surrenderMenu}
          title={i18n("DoYouSurrunder")}
          menu={{ items: surrenderMenuItems }}
        >
          <Button
            aria-label={i18n("DoYouSurrunder")}
            className={styles.surrender}
            data-testid="duel-surrender"
            icon={<CloseCircleFilled />}
            type="text"
          ></Button>
        </DropdownWithTitle>
      )}
    </div>
  );
};

const AgentControl = () => {
  const { grantId, permission } = useSnapshot(agentStatus);
  const { t } = useTranslation("Menu");
  useEffect(() => () => stopAgent(), []);
  if (!permission) return null;
  return (
    <>
      <AgentMascot key={grantId} />
      <Button
        type="primary"
        data-testid="agent-stop"
        onClick={() => stopAgent()}
      >
        {t(permission === "play" ? "AgentPlaying" : "AgentReading")} ·{" "}
        {t("AgentStop")}
      </Button>
    </>
  );
};

const replaySpeedOptions = [0.5, 1, 1.5, 2, 4].map((value) => ({
  value,
  label: String(value) + "×",
}));
const replaySpeedStyle = { width: 76 };

const ReplaySpeedSelect = memo(() => {
  const { t } = useTranslation("ReplayModal");
  const { speed } = useSnapshot(replayStore);
  return (
    <Select
      aria-label={t("Speed")}
      data-testid="replay-speed"
      value={speed}
      onChange={(value) => replayStore.setSpeed(value)}
      options={replaySpeedOptions}
      style={replaySpeedStyle}
    />
  );
});

const ReplayControl: React.FC = memo(() => {
  const { t } = useTranslation("ReplayModal");
  const { isReplay, paused, waiting, currentIndex, seeking, ended, keyframes } =
    useSnapshot(replayStore);

  useEffect(() => {
    const advanceReplay = (event: Event) => {
      const { advanceMask } =
        (event as CustomEvent<ReplayAdvanceEventDetail>).detail ?? {};

      if (typeof advanceMask === "number") {
        replayStore.advance(advanceMask);
      } else {
        replayStore.advance();
      }
    };

    window.addEventListener(REPLAY_ADVANCE_EVENT, advanceReplay);

    return () => {
      window.removeEventListener(REPLAY_ADVANCE_EVENT, advanceReplay);
    };
  }, []);

  if (!isReplay) return <></>;

  const togglePaused = () => {
    if (replayStore.paused) replayStore.resume();
    else replayStore.pause();
  };

  return (
    <>
      <Button
        aria-label={t("Restart")}
        title={t("Restart")}
        data-testid="replay-restart"
        icon={<ReloadOutlined />}
        disabled={seeking}
        onClick={() => replayStore.restart()}
        type="text"
      />
      <Button
        aria-label={t("Previous")}
        title={t("Previous")}
        data-testid="replay-previous"
        icon={<StepBackwardFilled />}
        disabled={seeking || currentIndex <= (keyframes[0] ?? 0)}
        onClick={() => replayStore.previous()}
        type="text"
      />
      <Tooltip destroyOnHide title={paused ? t("Resume") : t("Pause")}>
        <Button
          aria-label={paused ? t("Resume") : t("Pause")}
          data-testid="replay-toggle"
          data-replay-index={currentIndex}
          data-replay-paused={paused}
          data-replay-waiting={waiting}
          data-replay-seeking={seeking}
          data-replay-ended={ended}
          disabled={seeking || ended}
          icon={paused ? <PlayCircleFilled /> : <PauseCircleFilled />}
          onClick={togglePaused}
          type="text"
        />
      </Tooltip>
      <Tooltip destroyOnHide title={t("Advance")}>
        <Button
          aria-label={t("Advance")}
          data-testid="replay-advance"
          data-replay-default-advance-mask={DEFAULT_REPLAY_ADVANCE_MASK}
          data-replay-index={currentIndex}
          data-replay-waiting={waiting}
          disabled={!paused || !waiting || seeking || ended}
          icon={<StepForwardFilled />}
          onClick={() => replayStore.advance()}
          type="text"
        />
      </Tooltip>
      <Button
        aria-label={t("NextTurn")}
        title={t("NextTurn")}
        data-testid="replay-next-turn"
        icon={<FastForwardOutlined />}
        disabled={seeking || ended}
        onClick={() => replayStore.nextTurn()}
        type="text"
      />
      <Button
        aria-label={t("Swap")}
        title={t("Swap")}
        data-testid="replay-swap"
        icon={<SwapOutlined />}
        disabled={seeking}
        onClick={() => replayStore.swapView()}
        type="text"
      />
      <ReplaySpeedSelect />
      {(seeking || ended) && (
        <span className={styles.replayStatus} role="status">
          {seeking ? t("Seeking") : t("Ended")}
        </span>
      )}
      <Button
        data-testid="replay-extract-decks"
        onClick={openReplayDecks}
        type="text"
      >
        {t("ExtractDecks")}
      </Button>
    </>
  );
});

const DropdownWithTitle: React.FC<DropdownProps & { title?: string }> = (
  props,
) => {
  return <Dropdown {...props} trigger={["click"]} autoDestroy />;
};

const ChainIcon: React.FC<{ chainSetting: ChainSetting }> = ({
  chainSetting,
}) => {
  switch (chainSetting) {
    case ChainSetting.CHAIN_ALL:
      return <IconFont type="icon-chain-all" />;
    case ChainSetting.CHAIN_AVAILABLE:
      return (
        <QuestionCircleOutlined aria-hidden style={{ fontSize: "inherit" }} />
      );
    case ChainSetting.CHAIN_SMART:
      return <IconFont type="icon-chain" />;
    case ChainSetting.CHAIN_IGNORE:
    default:
      return <IconFont type="icon-chain-broken" />;
  }
};
