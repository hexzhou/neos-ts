import { RightOutlined } from "@ant-design/icons";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { OverlayScrollbarsComponentRef } from "overlayscrollbars-react";
import React, { memo, useCallback, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { proxy, useSnapshot } from "valtio";

import { fetchStrings, Region, ygopro } from "@/api";
import { useConfig } from "@/config";
import { HistoryOp, historyStore, isMe, matStore } from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { Drawer } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";
import { ScrollableArea, YgoCard } from "@/ui/Shared";

import { cancelOnRightClick } from "../../cancelOnRightClick";
import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { focusReader } from "../../useDecisionPriority";
import styles from "./index.module.scss";

const { assetsPath } = useConfig();

const MAX_INLINE_HISTORY = 25;
const HISTORY_VIEWPORT = { width: 320, height: 560 };
const HISTORY_GAP = 8;
const HISTORY_ACTION_HEIGHT = 84;
const HISTORY_HINT_ESTIMATE = 44;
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
  useDuelOverlayFlag("data-duel-history-open", isOpen);
  return isOpen ? <HistoryDrawer /> : null;
};

function HistoryDrawer() {
  const { t, i18n } = useTranslation("Menu");

  return (
    <Drawer
      open
      deferFocus
      destroyOnClose
      placement="right"
      width="min(340px, calc(100vw - 24px))"
      rootClassName={`${styles.root} duel-side-drawer duel-translucent-drawer duel-history`}
      data-testid="duel-history-drawer"
      className={styles.drawer}
      mask={false}
      closeIcon={<RightOutlined />}
      onClose={() => (store.isOpen = false)}
      drawerRender={(node) => (
        <div
          style={{ display: "contents" }}
          onContextMenu={cancelOnRightClick(() => (store.isOpen = false))}
        >
          {node}
        </div>
      )}
      title={t("History")}
    >
      <ActionHistoryContent language={i18n.language} />
    </Drawer>
  );
}

function ActionHistoryContent({ language }: { language: string }) {
  const { historys } = useSnapshot(historyStore);
  const view = useSnapshot(matStore);
  const viewingPlayer = isMe(0, view) ? 0 : 1;
  const scrollRef = useRef<OverlayScrollbarsComponentRef<"div">>(null);
  const getScrollElement = useCallback(
    () => scrollRef.current?.osInstance()?.elements().viewport ?? null,
    [],
  );
  const length = historys.length;
  const useVirtualRows = length > MAX_INLINE_HISTORY;
  const virtual = useVirtualizer({
    count: length,
    enabled: useVirtualRows,
    getScrollElement,
    initialRect: HISTORY_VIEWPORT,
    initialOffset: () =>
      Math.max(
        0,
        historys.reduce(
          (size, entry) =>
            size +
            (entry.operation === HistoryOp.HINT
              ? HISTORY_HINT_ESTIMATE
              : HISTORY_ACTION_HEIGHT) +
            HISTORY_GAP,
          -HISTORY_GAP,
        ) - HISTORY_VIEWPORT.height,
      ),
    useAnimationFrameWithResizeObserver: true,
    estimateSize: (index) =>
      historys[index].operation === HistoryOp.HINT
        ? HISTORY_HINT_ESTIMATE
        : HISTORY_ACTION_HEIGHT,
    overscan: 6,
    gap: HISTORY_GAP,
  });
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      const viewport = getScrollElement();
      if (!viewport) return;
      if (useVirtualRows) virtual.scrollToIndex(length - 1, { align: "end" });
      viewport.scrollTop = viewport.scrollHeight;
    });
    return () => cancelAnimationFrame(frame);
  }, [length, useVirtualRows, virtual, getScrollElement]);

  const labels = historyLabels(language);
  return (
    <ScrollableArea
      mode="native"
      nativeRail="y"
      ref={scrollRef}
      className={styles.container}
    >
      {useVirtualRows ? (
        <div
          className={styles.timeline}
          data-virtual-history
          style={{ height: virtual.getTotalSize() }}
        >
          {virtual.getVirtualItems().map(({ index, start }) => {
            // Measure and render the row from the same history snapshot.
            // eslint-disable-next-line valtio/state-snapshot-rule
            const entry = historys[index];
            return (
              <HistoryItem
                key={index}
                {...entry}
                labels={labels}
                viewingPlayer={viewingPlayer}
                index={index}
                start={start}
                measure={
                  entry.operation === HistoryOp.HINT
                    ? virtual.measureElement
                    : undefined
                }
              />
            );
          })}
        </div>
      ) : (
        <div className={styles.timeline}>
          {historys.map((history, index) => (
            <HistoryItem
              key={index}
              {...history}
              labels={labels}
              viewingPlayer={viewingPlayer}
            />
          ))}
        </div>
      )}
    </ScrollableArea>
  );
}

const HistoryItem: React.FC<
  (typeof historyStore.historys)[number] & {
    viewingPlayer: number;
    labels: ReturnType<typeof historyLabels>;
    index?: number;
    start?: number;
    measure?: (element: HTMLElement | null) => void;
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
    measure,
  }) => {
    const placement =
      start === undefined
        ? undefined
        : {
            transform: "translateY(" + start + "px)",
            ...(operation !== HistoryOp.HINT && {
              height: HISTORY_ACTION_HEIGHT,
              boxSizing: "border-box" as const,
            }),
          };
    return operation === HistoryOp.HINT ? (
      <div
        className={styles.note}
        data-testid="duel-history-hint"
        ref={measure}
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
