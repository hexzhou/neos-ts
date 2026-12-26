import classnames from "classnames";
import React, {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { type INTERNAL_Snapshot as Snapshot, useSnapshot } from "valtio";

import { ygopro } from "@/api";
import { getUIContainer } from "@/container/compat";
import { choosePlace as onBlockClick } from "@/service/duel/choosePlace";
import type { CardType } from "@/stores";
import {
  type BlockState,
  cardStore,
  isMe,
  matStore,
  placeStore,
} from "@/stores";
import { fieldInspection } from "@/stores/fieldInspection";
import i18next from "@/ui/I18N/resources";

import { linkedZoneKeys, zoneKey } from "../fieldGeometry";
import { FieldArtwork } from "./FieldArtwork";
import styles from "./index.module.scss";

const { MZONE, SZONE, EXTRA, GRAVE, REMOVED } = ygopro.CardZone;

const getController = (opponent = false) => {
  if (opponent) return isMe(0) ? 1 : 0;

  return isMe(0) ? 0 : 1;
};

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();
const LinkedZones = createContext<ReadonlySet<string>>(EMPTY_STRING_SET);
const HintedZones = createContext<ReadonlySet<string>>(EMPTY_STRING_SET);
const isSameStringSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const key of a) {
    if (!b.has(key)) return false;
  }
  return true;
};
const hintZoneKey = (zone: number, controller: number, sequence: number) =>
  zone === MZONE
    ? `monster:${zoneKey(controller, sequence)}`
    : `${zone}:${controller}:${sequence}`;

const BgBlock: React.FC<
  React.HTMLProps<HTMLDivElement> & {
    disabled?: boolean;
    highlight?: boolean;
    glowing?: boolean;
  }
> = React.memo(
  ({
    disabled = false,
    highlight = false,
    glowing = false,
    className,
    ...rest
  }) => {
    const linkedZones = useContext(LinkedZones);
    const hintedZones = useContext(HintedZones);
    const data = rest as Record<string, unknown>;
    const hinted = hintedZones.has(
      hintZoneKey(
        Number(data["data-zone-value"]),
        Number(data["data-controller"]),
        Number(data["data-sequence"]),
      ),
    );
    const linked =
      data["data-zone"] === "MZONE" &&
      linkedZones.has(
        zoneKey(Number(data["data-controller"]), Number(data["data-sequence"])),
      );
    return (
      <div
        {...rest}
        data-linked={linked}
        data-hinted={hinted}
        className={classnames(styles.block, className, {
          [styles.highlight]: highlight,
          [styles.glowing]: glowing,
          [styles.linked]: linked,
          [styles.hinted]: hinted,
        })}
      >
        {<DisabledCross disabled={disabled} />}
      </div>
    );
  },
);

const BgExtraRow: React.FC<{
  meSnap: Snapshot<BlockState[]>;
  opSnap: Snapshot<BlockState[]>;
}> = ({ meSnap, opSnap }) => {
  const container = getUIContainer();
  const meController = getController();

  return (
    <div className={classnames(styles.row)}>
      {Array.from({ length: 2 }).map((_, i) => (
        <BgBlock
          key={i}
          data-testid="duel-zone"
          data-zone={ygopro.CardZone[MZONE]}
          data-zone-value={MZONE}
          data-controller={meController}
          data-sequence={i + 5}
          data-place-selectable={
            !!meSnap[i].interactivity || !!opSnap[1 - i].interactivity
          }
          className={styles.extra}
          onClick={() => {
            onBlockClick(
              container,
              meSnap[i].interactivity ?? opSnap[1 - i].interactivity,
            );
          }}
          disabled={meSnap[i].disabled || opSnap[1 - i].disabled}
          highlight={!!meSnap[i].interactivity || !!opSnap[1 - i].interactivity}
        />
      ))}
    </div>
  );
};

const BgRow: React.FC<{
  szone?: boolean;
  opponent?: boolean;
  snap: Snapshot<BlockState[]>;
}> = ({ szone = false, opponent = false, snap }) => {
  const container = getUIContainer();
  const controller = getController(opponent);
  const zone = szone ? SZONE : MZONE;

  return (
    <div className={classnames(styles.row, { [styles.opponent]: opponent })}>
      {Array.from({ length: 5 }).map((_, i) => (
        <BgBlock
          key={i}
          data-testid="duel-zone"
          data-zone={ygopro.CardZone[zone]}
          data-zone-value={zone}
          data-controller={controller}
          data-sequence={i}
          data-place-selectable={!!snap[i].interactivity}
          className={classnames({ [styles.szone]: szone })}
          onClick={() => onBlockClick(container, snap[i].interactivity)}
          disabled={snap[i].disabled}
          highlight={!!snap[i].interactivity}
        />
      ))}
    </div>
  );
};

const BgOtherBlocks: React.FC<{ op?: boolean }> = ({ op }) => {
  useSnapshot(cardStore);
  const container = getUIContainer();
  const controller = getController(op);
  const judgeGlowing = (zone: ygopro.CardZone) =>
    !!cardStore
      .at(zone, controller)
      .reduce((sum, c) => (sum += c.idleInteractivities.length), 0);
  const glowingExtra = judgeGlowing(EXTRA);
  const glowingGraveyard = judgeGlowing(GRAVE);
  const glowingBanish = judgeGlowing(REMOVED);
  const snap = useSnapshot(placeStore.inner);
  const field = op ? snap[SZONE].op[5] : snap[SZONE].me[5];

  return (
    <div className={classnames(styles["other-blocks"], { [styles.op]: op })}>
      <BgBlock
        data-testid="duel-zone"
        data-zone={ygopro.CardZone[REMOVED]}
        data-zone-value={REMOVED}
        data-controller={controller}
        data-place-selectable={false}
        className={styles.banish}
        glowing={!op && glowingBanish}
      />
      <BgBlock
        data-testid="duel-zone"
        data-zone={ygopro.CardZone[GRAVE]}
        data-zone-value={GRAVE}
        data-controller={controller}
        data-place-selectable={false}
        className={styles.graveyard}
        glowing={!op && glowingGraveyard}
      />
      <BgBlock
        data-testid="duel-zone"
        data-zone={ygopro.CardZone[SZONE]}
        data-zone-value={SZONE}
        data-controller={controller}
        data-sequence={5}
        data-place-selectable={!!field.interactivity}
        className={styles.field}
        onClick={() => onBlockClick(container, field.interactivity)}
        disabled={field.disabled}
        highlight={!!field.interactivity}
      />
      <BgBlock
        data-testid="duel-zone"
        data-zone="DECK"
        data-controller={controller}
        data-place-selectable={false}
        className={styles.deck}
      />
      <BgBlock
        data-testid="duel-zone"
        data-zone={ygopro.CardZone[EXTRA]}
        data-zone-value={EXTRA}
        data-controller={controller}
        data-place-selectable={false}
        className={classnames(styles.deck, styles["extra-deck"])}
        glowing={!op && glowingExtra}
      />
    </div>
  );
};

/** 独立隔离连接区悬停订阅并复用稳定 Set 引用，避免鼠标滑过普通卡时重渲染全场格子。 */
const LinkedZonesProvider = ({ children }: { children: ReactNode }) => {
  const { inner } = useSnapshot(cardStore);
  const { hovered, pinned } = useSnapshot(fieldInspection);
  const inspected = hovered ?? pinned;
  const prevLinkedRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);

  let inspectedCard: CardType | undefined;
  if (inspected !== null) {
    for (let i = 0; i < inner.length; i++) {
      if (inner[i].uuid === inspected) {
        inspectedCard = inner[i] as CardType;
        break;
      }
    }
  }
  const next = inspectedCard ? linkedZoneKeys(inspectedCard) : EMPTY_STRING_SET;
  const resolved: ReadonlySet<string> =
    next.size === 0 ? EMPTY_STRING_SET : next;
  const linked = isSameStringSet(prevLinkedRef.current, resolved)
    ? prevLinkedRef.current
    : (prevLinkedRef.current = resolved);

  return <LinkedZones.Provider value={linked}>{children}</LinkedZones.Provider>;
};

export const Bg: React.FC = () => {
  const { zones, zoneHintAt } = useSnapshot(matStore.hint);
  const [showHint, setShowHint] = useState(false);
  const prevHintedRef = useRef<ReadonlySet<string>>(EMPTY_STRING_SET);
  useEffect(() => {
    const remaining = (zoneHintAt ?? 0) + 1600 - Date.now();
    setShowHint(remaining > 0);
    if (remaining <= 0) return;
    const timer = setTimeout(() => setShowHint(false), remaining);
    return () => clearTimeout(timer);
  }, [zoneHintAt]);
  let resolvedHinted: ReadonlySet<string> = EMPTY_STRING_SET;
  if (showHint && zones?.length) {
    const nextHinted = new Set<string>();
    for (let i = 0; i < zones.length; i++) {
      const { zone, controller, sequence } = zones[i];
      nextHinted.add(hintZoneKey(zone, controller, sequence));
    }
    resolvedHinted = nextHinted;
  }
  const hinted = isSameStringSet(prevHintedRef.current, resolvedHinted)
    ? prevHintedRef.current
    : (prevHintedRef.current = resolvedHinted);
  const { cancelPlacement, inner: snap } = useSnapshot(placeStore);
  return (
    <HintedZones.Provider value={hinted}>
      <LinkedZonesProvider>
        <div className={styles["mat-bg"]}>
          <FieldArtwork />
          {cancelPlacement && (
            <button
              type="button"
              style={{ position: "absolute", zIndex: 5 }}
              onClick={() => cancelPlacement()}
            >
              {i18next.t("Duel:CancelZone")}
            </button>
          )}
          <BgRow snap={snap[SZONE].op} szone opponent />
          <BgRow snap={snap[MZONE].op} opponent />
          <BgExtraRow
            meSnap={snap[MZONE].me.slice(5, 7)}
            opSnap={snap[MZONE].op.slice(5, 7)}
          />
          <BgRow snap={snap[MZONE].me} />
          <BgRow snap={snap[SZONE].me} szone />
          <BgOtherBlocks />
          <BgOtherBlocks op />
        </div>
      </LinkedZonesProvider>
    </HintedZones.Provider>
  );
};

const DisabledCross: React.FC<{ disabled: boolean }> = ({ disabled }) => (
  <div
    className={classnames(styles["disabled-cross"], {
      [styles.show]: disabled,
    })}
  ></div>
);
