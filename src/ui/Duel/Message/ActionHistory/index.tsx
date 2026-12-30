import { RightOutlined } from "@ant-design/icons";
import React, {
  memo,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { proxy, snapshot, useSnapshot } from "valtio";

import { fetchStrings, Region, ygopro } from "@/api";
import { useConfig } from "@/config";
import { HistoryOp, historyStore, isMe, matStore } from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { NativeDuelDrawer } from "@/ui/controls/NativeDuelDrawer";
import i18next from "@/ui/I18N/resources";
import { YgoCard } from "@/ui/Shared";
import scrollStyles from "@/ui/Shared/Scrollbar/index.module.scss";
import { NativeScrollRail } from "@/ui/Shared/Scrollbar/NativeScrollRail";

import { watchFields } from "../../PlayMat/publishedDuel";
import { focusReader } from "../../useDecisionPriority";
import { createHistoryLayout } from "./historyLayout";
import styles from "./index.module.scss";

const { assetsPath } = useConfig();

const SLOT_INDICES = {
  2: [0, 1],
  5: [0, 1, 2, 3, 4],
} as const;

const defaultStore = {
  isOpen: false,
};

const store = proxy({ ...defaultStore });
registerDuelDialogReset(() => Object.assign(store, defaultStore));

export const ActionHistory: React.FC = () => {
  const { isOpen } = useSnapshot(store);
  return isOpen ? <HistoryDrawer /> : null;
};

function HistoryDrawer() {
  const { t, i18n } = useTranslation("Menu");

  return (
    <NativeDuelDrawer
      open
      placement="right"
      width="min(340px, calc(100vw - 24px))"
      rootClassName={`${styles.root} duel-side-drawer duel-translucent-drawer duel-history`}
      data-testid="duel-history-drawer"
      className={styles.drawer}
      closeIcon={<RightOutlined />}
      onClose={() => (store.isOpen = false)}
      title={t("History")}
    >
      <ActionHistoryContent language={i18n.language} />
    </NativeDuelDrawer>
  );
}

const watchHistory = (notify: () => void) =>
  watchFields(historyStore, ["historys"], notify);
const readHistory = () => snapshot(historyStore.historys);
const watchViewer = (notify: () => void) =>
  watchFields(matStore, ["selfType", "observerSide"], notify);
const getViewer = () => (isMe(0, matStore) ? 0 : 1);

function ActionHistoryContent({ language }: { language: string }) {
  const historys = useSyncExternalStore(watchHistory, readHistory);
  const viewingPlayer = useSyncExternalStore(watchViewer, getViewer);
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 320, height: 560 });
  const [scroll, setScroll] = useState<{
    source: ReturnType<typeof createHistoryLayout>;
    top: number;
  }>();
  const layout = useMemo(
    () => createHistoryLayout(historys, HistoryOp.HINT, size.width),
    [historys, size.width],
  );
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => {
      const box = entry.contentBoxSize?.[0];
      if (!box?.blockSize || !box.inlineSize) return;
      const width = Math.floor(box.inlineSize);
      const height = Math.ceil(box.blockSize);
      setSize((previous) =>
        previous.height === height && previous.width === width
          ? previous
          : { width, height },
      );
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    el.scrollTop = layout.virtual ? layout.total : Number.MAX_SAFE_INTEGER;
  }, [layout]);
  const labels = historyLabels(language);
  const { start, end } = layout.window(
    scroll?.source === layout ? scroll.top : undefined,
    size.height,
  );
  return (
    <div
      data-overlayscrollbars="native"
      data-native-rail="y"
      className={styles.container}
    >
      <div
        className={scrollStyles.native}
        data-overlayscrollbars-viewport="native"
        data-native-overflow-x="hidden"
        data-native-overflow-y="auto"
        ref={viewport}
        onScroll={(event) => {
          if (!layout.virtual) return;
          const next = event.currentTarget.scrollTop;
          const range = layout.window(next, size.height);
          if (range.start !== start || range.end !== end)
            setScroll({ source: layout, top: next });
        }}
      >
        <div
          ref={content}
          className={styles.timeline}
          data-virtual-history={layout.virtual || undefined}
          style={layout.virtual ? { height: layout.total } : undefined}
        >
          {historys.slice(start, end).map((entry, i) => {
            const index = start + i;
            return (
              <HistoryItem
                key={index}
                {...entry}
                labels={labels}
                viewingPlayer={viewingPlayer}
                index={index}
                start={layout.offsets[index]}
                height={layout.heights[index]}
              />
            );
          })}
        </div>
      </div>
      <NativeScrollRail axis="y" viewportRef={viewport} contentRef={content} />
    </div>
  );
}

const HistoryItem: React.FC<
  (typeof historyStore.historys)[number] & {
    viewingPlayer: number;
    labels: ReturnType<typeof historyLabels>;
    index?: number;
    start?: number;
    height?: number;
  }
> = memo(
  ({
    card,
    currentLocation,
    operation,
    target,
    viewingPlayer,
    text,
    player,
    chainIndex,
    labels,
    index,
    start,
    height,
  }) => {
    const placement =
      start === undefined
        ? undefined
        : {
            transform: "translateY(" + start + "px)",
            height,
            boxSizing: "border-box" as const,
          };
    return operation === HistoryOp.HINT ? (
      <div
        className={styles.note}
        data-testid="duel-history-hint"
        data-index={index}
        style={placement}
      >
        <small>{player === viewingPlayer ? labels.own : labels.other}</small>
        {card > 0 && <YgoCard width={30} code={card} thumbnail />}
        <span>{text}</span>
      </div>
    ) : (
      <div
        className={styles.history}
        data-testid="duel-history-item"
        style={placement}
      >
        <div className={styles["card-container"]}>
          <YgoCard className={styles.card} code={card} thumbnail />
          {currentLocation && (
            <HistoryLocation
              location={currentLocation}
              viewingPlayer={viewingPlayer}
              labels={labels}
            />
          )}
        </div>
        <div className={styles["op-container"]}>
          <div className={styles["op-text"]}>
            {operation === HistoryOp.TARGETED && chainIndex
              ? i18next.t("Menu:HistoryTargetChain", { index: chainIndex })
              : labels.operation[operation]}
          </div>
          <img
            alt=""
            src={operationIcons[operation]}
            className={styles["op-icon"]}
          />
        </div>
        {target && (
          <div className={styles.target}>
            <HistoryLocation
              location={target}
              viewingPlayer={viewingPlayer}
              labels={labels}
            />
          </div>
        )}
      </div>
    );
  },
);

const HistoryLocation: React.FC<{
  location: ygopro.CardLocation;
  viewingPlayer: number;
  labels: ReturnType<typeof historyLabels>;
}> = memo(({ location, viewingPlayer, labels }) => {
  const { zone, sequence, controller, is_overlay } = location;
  const { MZONE, SZONE } = ygopro.CardZone;
  const opponent = controller !== viewingPlayer;
  const side = opponent ? labels.other : labels.own;
  const onField = !is_overlay && [MZONE, SZONE].includes(zone);
  const mainRow = onField && sequence < 5;
  const extraRow = onField && zone === MZONE && sequence >= 5 && sequence <= 6;
  const pendulumRow =
    onField && zone === SZONE && sequence >= 6 && sequence <= 7;
  const slots = mainRow ? 5 : extraRow || pendulumRow ? 2 : 0;
  const index = mainRow ? sequence : sequence - (extraRow ? 5 : 6);
  // 与当前场地视角一致：对方区域从右向左编号。
  const visualIndex = opponent ? slots - 1 - index : index;
  const name = is_overlay
    ? labels.material
    : zone === SZONE && sequence === 5
    ? labels.field
    : extraRow
    ? labels.extra
    : pendulumRow
    ? labels.pendulum
    : labels.zone(zone);
  const label = slots
    ? i18next.t("Menu:HistorySlot", {
        side,
        zone: name,
        index: visualIndex + 1,
      })
    : i18next.t("Menu:HistoryZone", { side, zone: name });

  return (
    <div
      className={styles.location}
      data-testid="duel-history-location"
      data-location-controller={controller}
      data-location-zone={ygopro.CardZone[zone]}
      data-location-sequence={sequence}
      aria-label={label}
      title={label}
    >
      <span className={styles.side}>{side}</span>
      <span>{name}</span>
      {slots !== 0 && (
        <span className={styles["zone-map"]} aria-hidden="true">
          {SLOT_INDICES[slots].map((slot) => (
            <i key={slot} data-active={slot === visualIndex} />
          ))}
        </span>
      )}
    </div>
  );
});

const operationIcons: Partial<Record<HistoryOp, string>> = {
  [HistoryOp.MOVE]: assetsPath + "/arrow.svg",
  [HistoryOp.EFFECT]: assetsPath + "/effect.png",
  [HistoryOp.TARGETED]: assetsPath + "/targeted.png",
  [HistoryOp.CONFIRMED]: assetsPath + "/confirmed.png",
  [HistoryOp.ATTACK]: assetsPath + "/attack.png",
  [HistoryOp.SUMMON]: assetsPath + "/summon.png",
  [HistoryOp.SP_SUMMON]: assetsPath + "/summon.png",
  [HistoryOp.FLIP_SUMMON]: assetsPath + "/summon.png",
  [HistoryOp.SET]: assetsPath + "/set.png",
};

function createHistoryLabels() {
  const zones = new Map<number, string>();
  return {
    own: i18next.t("Menu:HistoryOwn"),
    other: i18next.t("Menu:HistoryOther"),
    material: i18next.t("Menu:HistoryMaterial"),
    field: i18next.t("Menu:HistoryFieldZone"),
    extra: i18next.t("Menu:HistoryExtraZone"),
    pendulum: i18next.t("Menu:HistoryPendulumZone"),
    zone(zone: number) {
      let text = zones.get(zone);
      if (text === undefined) {
        text = fetchStrings(Region.System, zone + 1000);
        if (text !== "?") zones.set(zone, text);
      }
      return text;
    },
    operation: {
      [HistoryOp.MOVE]: i18next.t("Menu:HistoryMove"),
      [HistoryOp.EFFECT]: fetchStrings(Region.System, 1150),
      [HistoryOp.TARGETED]: i18next.t("Menu:HistoryTargeted"),
      [HistoryOp.CONFIRMED]: i18next.t("Menu:HistoryReveal"),
      [HistoryOp.ATTACK]: fetchStrings(Region.System, 1157),
      [HistoryOp.SUMMON]: fetchStrings(Region.System, 1151),
      [HistoryOp.SP_SUMMON]: fetchStrings(Region.System, 1152),
      [HistoryOp.FLIP_SUMMON]: fetchStrings(Region.System, 1154),
      [HistoryOp.SET]: fetchStrings(Region.System, 1153),
      [HistoryOp.HINT]: i18next.t("Menu:HistoryHint"),
    },
  };
}

const labelsByLanguage = new Map<
  string,
  ReturnType<typeof createHistoryLabels>
>();
function historyLabels(language: string) {
  let labels = labelsByLanguage.get(language);
  if (!labels) {
    labels = createHistoryLabels();
    labelsByLanguage.set(language, labels);
  }
  return labels;
}

export const displayActionHistory = () => {
  focusReader("history");
  store.isOpen = true;
};
