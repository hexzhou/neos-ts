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
import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { subscribe, useSnapshot } from "valtio";

import { sendSurrender, ygopro } from "@/api";
import { getUIContainer } from "@/container/compat";
import { allowsAgent } from "@/container/sessionSource";
import { subscribeAdaptiveViewport } from "@/hook/useAdaptiveViewportScale";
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
  Tooltip,
  useFeedback,
} from "@/ui/controls";
import {
  type FastMenuItem,
  FastMenuOverlay,
} from "@/ui/controls/FastMenuOverlay";
import { getPortalRoot } from "@/ui/controls/portalRoot";
import { disconnectSession } from "@/ui/Match/util";
import { IconFont } from "@/ui/Shared";
import { LiveCaseButton } from "@/ui/Shared/Diagnostics";
import { openReplayDecks, ReplayDecks } from "@/ui/Shared/ReplayDecks";
import { TrainingExitButton } from "@/ui/Training/ExitButton";
import { startTraining } from "@/ui/Training/util";

import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { displayActionHistory } from "../../Message";
import { useTouchDuelLayout } from "../../useDecisionPriority";
import { AgentMascot } from "../AgentMascot";
import { openChatBox } from "../ChatBox";
import { allChain, availableChain, ignoreChain, smartChain } from "../labels";
import { PhaseControl } from "../PhaseControl";
import { watchFields } from "../publishedDuel";
import styles from "./index.module.scss";

const REPLAY_ADVANCE_EVENT = "neos:replay-advance";

interface ReplayAdvanceEventDetail {
  advanceMask?: number;
}

const chainSettingTexts = {
  [ChainSetting.CHAIN_ALL]: allChain,
  [ChainSetting.CHAIN_IGNORE]: ignoreChain,
  [ChainSetting.CHAIN_SMART]: smartChain,
  [ChainSetting.CHAIN_AVAILABLE]: availableChain,
};
const chainSettingTestIds = {
  [ChainSetting.CHAIN_ALL]: "all",
  [ChainSetting.CHAIN_IGNORE]: "ignore",
  [ChainSetting.CHAIN_SMART]: "smart",
  [ChainSetting.CHAIN_AVAILABLE]: "available",
};
const chainSettingItems: readonly FastMenuItem[] = [
  ChainSetting.CHAIN_ALL,
  ChainSetting.CHAIN_IGNORE,
  ChainSetting.CHAIN_SMART,
  ChainSetting.CHAIN_AVAILABLE,
].map((key) => ({
  key,
  label: chainSettingTexts[key],
  icon: <ChainIcon chainSetting={key} />,
  "data-testid": "duel-chain-setting-" + chainSettingTestIds[key],
  "data-chain-setting": chainSettingTestIds[key],
  onClick: () => {
    matStore.chainSetting = key;
  },
}));

export const FieldControls = memo(function FieldControls() {
  return (
    <>
      <PhaseControl />
      <ChainSettingControl />
    </>
  );
});

const ChainSettingControl = memo(function ChainSettingControl() {
  const { chainSetting } = useSnapshot(matStore);
  const [menu, setMenu] = useState<{
    anchor: HTMLButtonElement;
    keyboard: boolean;
  } | null>(null);
  const label = chainSettingTexts[chainSetting];
  return (
    <div className={styles["chain-control"]}>
      <Button
        className={styles["chain-button"]}
        aria-label={label}
        title={label}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        data-testid="duel-chain-setting"
        data-chain-setting={chainSettingTestIds[chainSetting]}
        icon={<ChainIcon chainSetting={chainSetting} />}
        type="text"
        onClick={(event) =>
          setMenu(
            menu
              ? null
              : { anchor: event.currentTarget, keyboard: event.detail === 0 },
          )
        }
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !menu) {
            event.preventDefault();
            setMenu({ anchor: event.currentTarget, keyboard: true });
          }
        }}
      />
      {menu && (
        <FastMenuOverlay
          {...menu}
          items={chainSettingItems}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
});

export const Menu = () => {
  const toolbarRef = useRef<HTMLDivElement>(null);
  const layout = useTouchDuelLayout();
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (!toolbar) return;
    let frame: number | undefined;
    const rail = layout ? toolbar.parentElement : null;
    const measureControls = layout === "portrait";
    const { style } = getPortalRoot();
    const update = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const top = toolbar.getBoundingClientRect().top;
        // Only portrait readers follow the start of the whole rail.
        const bounds = measureControls ? rail?.getBoundingClientRect() : null;
        const toolbarTop = top + "px";
        const controlsTop = (bounds?.height ? bounds.top : top) + "px";
        if (style.getPropertyValue("--duel-toolbar-top") !== toolbarTop)
          style.setProperty("--duel-toolbar-top", toolbarTop);
        if (
          measureControls &&
          style.getPropertyValue("--duel-controls-top") !== controlsTop
        )
          style.setProperty("--duel-controls-top", controlsTop);
      });
    };
    const observer = new ResizeObserver(update);
    observer.observe(toolbar);
    if (rail) observer.observe(rail);
    const unsubscribeViewport = subscribeAdaptiveViewport(update);
    update();
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      unsubscribeViewport();
      style.removeProperty("--duel-toolbar-top");
      if (measureControls) style.removeProperty("--duel-controls-top");
    };
  }, [layout]);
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
  const canSurrender = !training && !watching && !isReplay;
  const liveMenu = canSurrender && !permission;
  useDuelOverlayFlag(
    "data-duel-rail-live-menu",
    layout === "portrait" && liveMenu,
  );
  useDuelOverlayFlag(
    "data-duel-rail-training-menu",
    layout === "portrait" && !!training,
  );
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
      data-training-menu={!!training || undefined}
      data-live-menu={liveMenu || undefined}
      data-can-surrender={canSurrender || undefined}
      className={styles["menu-container"]}
    >
      <ReplayControl />
      {!isReplay && !watching && allowsAgent(container.source) && (
        <AgentControl />
      )}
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
      <LiveCaseButton className={styles.caseButton} />
      <Tooltip
        toolbar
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
        toolbar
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

const replaySpeedStyle = { width: 76 };
const replaySpeedItems: readonly FastMenuItem[] = [0.5, 1, 1.5, 2, 4].map(
  (speed) => ({
    key: speed,
    label: speed + "×",
    "data-replay-speed-option": speed,
    onClick: () => replayStore.setSpeed(speed),
  }),
);

const ReplaySpeedSelect = memo(function ReplaySpeedSelect() {
  const { t } = useTranslation("ReplayModal");
  const { speed } = useSnapshot(replayStore);
  const [menu, setMenu] = useState<{
    anchor: HTMLButtonElement;
    keyboard: boolean;
  } | null>(null);
  return (
    <>
      <Button
        aria-label={t("Speed")}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        data-testid="replay-speed"
        data-replay-speed={speed}
        style={replaySpeedStyle}
        onClick={(event) =>
          setMenu(
            menu
              ? null
              : { anchor: event.currentTarget, keyboard: event.detail === 0 },
          )
        }
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && !menu) {
            event.preventDefault();
            setMenu({ anchor: event.currentTarget, keyboard: true });
          }
        }}
      >
        {speed}×
      </Button>
      {menu && (
        <FastMenuOverlay
          {...menu}
          items={replaySpeedItems}
          onClose={() => setMenu(null)}
        />
      )}
    </>
  );
});

const subscribeReplay = (notify: () => void) => subscribe(replayStore, notify);
const canPrevious = () =>
  !replayStore.seeking &&
  replayStore.currentIndex > (replayStore.keyframes[0] ?? 0);
const canAdvance = () =>
  replayStore.paused &&
  replayStore.waiting &&
  !replayStore.seeking &&
  !replayStore.ended;

const ReplayControl = memo(function ReplayControl() {
  const { isReplay } = useSnapshot(replayStore);
  useEffect(() => {
    if (!isReplay) return;
    const advanceReplay = (event: Event) => {
      const { advanceMask } =
        (event as CustomEvent<ReplayAdvanceEventDetail>).detail ?? {};
      replayStore.advance(
        typeof advanceMask === "number" ? advanceMask : undefined,
      );
    };
    window.addEventListener(REPLAY_ADVANCE_EVENT, advanceReplay);
    return () =>
      window.removeEventListener(REPLAY_ADVANCE_EVENT, advanceReplay);
  }, [isReplay]);
  return isReplay ? <ReplayToolbar /> : null;
});

const ReplayToolbar = memo(function ReplayToolbar() {
  const { t } = useTranslation("ReplayModal");
  const { seeking, ended } = useSnapshot(replayStore);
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
      <ReplayPreviousButton />
      <ReplayPlayButton />
      <ReplayAdvanceButton />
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
          {t(seeking ? "Seeking" : "Ended")}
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

const ReplayPreviousButton = memo(function ReplayPreviousButton() {
  const { t } = useTranslation("ReplayModal");
  const enabled = useSyncExternalStore(subscribeReplay, canPrevious);
  return (
    <Button
      aria-label={t("Previous")}
      title={t("Previous")}
      data-testid="replay-previous"
      icon={<StepBackwardFilled />}
      disabled={!enabled}
      onClick={() => replayStore.previous()}
      type="text"
    />
  );
});

const ReplayPlayButton = memo(function ReplayPlayButton() {
  const { t } = useTranslation("ReplayModal");
  const { paused, currentIndex, waiting, seeking, ended } =
    useSnapshot(replayStore);
  const label = t(paused ? "Resume" : "Pause");
  return (
    <Button
      aria-label={label}
      title={label}
      data-testid="replay-toggle"
      data-replay-index={currentIndex}
      data-replay-paused={paused}
      data-replay-waiting={waiting}
      data-replay-seeking={seeking}
      data-replay-ended={ended}
      disabled={seeking || ended}
      icon={paused ? <PlayCircleFilled /> : <PauseCircleFilled />}
      onClick={() => {
        if (replayStore.paused) replayStore.resume();
        else replayStore.pause();
      }}
      type="text"
    />
  );
});

const ReplayAdvanceButton = memo(function ReplayAdvanceButton() {
  const { t } = useTranslation("ReplayModal");
  const enabled = useSyncExternalStore(subscribeReplay, canAdvance);
  const { waiting } = useSnapshot(replayStore);
  const trigger = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const sync = () =>
      trigger.current?.setAttribute(
        "data-replay-index",
        String(replayStore.currentIndex),
      );
    sync();
    return watchFields(replayStore, ["currentIndex"], sync);
  }, []);
  return (
    <Tooltip destroyOnHide title={t("Advance")}>
      <Button
        ref={trigger}
        aria-label={t("Advance")}
        data-testid="replay-advance"
        data-replay-default-advance-mask={DEFAULT_REPLAY_ADVANCE_MASK}
        data-replay-waiting={waiting}
        disabled={!enabled}
        icon={<StepForwardFilled />}
        onClick={() => replayStore.advance()}
        type="text"
      />
    </Tooltip>
  );
});

const DropdownWithTitle: React.FC<DropdownProps & { title?: string }> = (
  props,
) => {
  return <Dropdown {...props} trigger={["click"]} autoDestroy />;
};

function ChainIcon({ chainSetting }: { chainSetting: ChainSetting }) {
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
}
