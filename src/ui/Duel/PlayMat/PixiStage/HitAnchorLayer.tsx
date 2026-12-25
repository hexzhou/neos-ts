import classnames from "classnames";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useSnapshot } from "valtio";

import { fetchStrings, getCardDisplayName, Region, ygopro } from "@/api";
import { getUIContainer } from "@/container/compat";
import { choosePlace as onBlockClick } from "@/service/duel/choosePlace";
import {
  cardStore,
  type CardType,
  InteractType,
  isCardDisabled,
  isMe,
  matStore,
  placeStore,
} from "@/stores";
import { fieldInteraction } from "@/stores/fieldCards";
import { fieldInspection } from "@/stores/fieldInspection";
import { Dropdown, type MenuProps } from "@/ui/controls";
import { showCardModal as displayCardModal } from "@/ui/Duel/Message/CardModal";

import { displayCardListModal } from "../../Message";
import { interactTypeToIcon, interactTypeToString } from "../../utils";
import { faceupField, linkedZoneKeys, zoneKey } from "../fieldGeometry";
import {
  useFieldActiveCards,
  useFieldRelations,
} from "../FieldRelationsProvider";
import { describeLocation } from "../FieldSelection/location";
import {
  computeBoardStackMetrics,
  countZoneCards,
  DUEL_CARD_ZONE,
  type PlayerZoneCounts,
} from "../ZoneCounts/perfHelpers";
import {
  type CardAnimationFlags,
  type DestructionVisualState,
  type PixiDuelAnimator,
} from "./animator";
import styles from "./index.module.scss";
import {
  computeBoardZoneGeometries,
  computeZoneCountPlanePoint,
  projectCardPose,
  projectPlanePoint,
  selectAnchorCardBuckets,
  type ViewportProjectionParams,
} from "./projection";

const { DECK, EXTRA, GRAVE, HAND, MZONE, REMOVED, SZONE } = ygopro.CardZone;

type DropdownItem = NonNullable<MenuProps["items"]>[number] & {
  onClick: () => void;
  "data-testid"?: string;
  "data-action-type"?: string;
};

export interface HitAnchorLayerProps {
  animator: PixiDuelAnimator;
  viewport: ViewportProjectionParams;
  placeImmediately: boolean;
}

/**
 * 顶层同源透视投影透明 DOM 交互锚点层：
 * - 零背景、零 `<img>`、零 `preserve-3d`、零 GPU 合成层；
 * - 强制落实动态提权补丁 A：场上/手牌/8 牌堆栈顶/牌堆内可操作卡/动画及带徽章卡挂载真实透明热区；
 * - 其余 ~80 张静态无操作牌堆底卡仅输出 `display: none` 空 `<i>` 节点（0 LayoutObject）。
 */
export const HitAnchorLayer: React.FC<HitAnchorLayerProps> = ({
  animator,
  viewport,
  placeImmediately,
}) => {
  const { inner } = useSnapshot(cardStore);
  const { chainCards, deckReserved, selfType } = useSnapshot(matStore);
  selfType;
  const activeCards = useFieldActiveCards();
  const { relations } = useFieldRelations();

  // 订阅正在动画的卡片集合变化，确保墓地/卡组深层卡在聚焦/确认/洗切期间自动提权为可见锚点。
  const [animVersion, setAnimVersion] = useState(0);
  useEffect(() => {
    return animator.subscribeActiveAnimationSet(() => {
      setAnimVersion((v) => v + 1);
    });
  }, [animator]);

  // 单遍计算堆叠区统计与额外卡组叠放序号
  const { stackSizes, extraStackIndices } = useMemo(
    // eslint-disable-next-line valtio/state-snapshot-rule -- 派生堆叠索引必须与当前快照同步。
    () => computeBoardStackMetrics(inner),
    [inner],
  );

  // 同步 cardStore 与动画器姿态表（含 seek-snap 原地瞬移落位）
  useEffect(() => {
    animator.syncCardStore(cardStore.inner, {
      placeImmediately,
      deckReserved,
      stackSizes,
      extraStackIndices,
    });
  }, [
    animator,
    inner,
    placeImmediately,
    deckReserved,
    stackSizes,
    extraStackIndices,
  ]);

  // 收集场上/手牌带可见连锁标或关系角标的卡片 UUID（牌堆底卡由栈顶聚合展示，仅在聚焦动画期临时提权）
  const badgedUuids = useMemo(() => {
    const set = new Set<string>();
    const isFieldOrHand = (uuid: string) => {
      const c = cardStore.byUuid(uuid);
      if (!c || c.location.is_overlay) return false;
      const z = c.location.zone;
      return z === MZONE || z === SZONE || z === HAND;
    };
    for (let i = 0; i < chainCards.length; i++) {
      // eslint-disable-next-line valtio/state-snapshot-rule -- 派生集合与当前快照版本严格同步。
      const entry = chainCards[i];
      if (entry.cardUuid && isFieldOrHand(entry.cardUuid)) {
        set.add(entry.cardUuid);
      }
      if (entry.targets?.length) {
        for (const t of entry.targets) {
          if (isFieldOrHand(t)) set.add(t);
        }
      }
    }
    for (let i = 0; i < relations.length; i++) {
      if (isFieldOrHand(relations[i].source.uuid)) {
        set.add(relations[i].source.uuid);
      }
      if (isFieldOrHand(relations[i].target.uuid)) {
        set.add(relations[i].target.uuid);
      }
    }
    return set;
  }, [chainCards, relations]);

  const { interactive, passive } = useMemo(() => {
    void animVersion;
    const indexByUuid = new Map<string, number>();
    // eslint-disable-next-line valtio/state-snapshot-rule -- 与当前快照列表一一映射索引。
    const cardsSnap = inner;
    for (let i = 0; i < cardsSnap.length; i++) {
      indexByUuid.set(cardsSnap[i].uuid, i);
    }
    const buckets = selectAnchorCardBuckets(cardsSnap, {
      stackSizes,
      extraStackIndices,
      activeAnimationUuids: animator.getActiveAnimationUuids(),
      badgedUuids,
    });
    return {
      interactive: buckets.interactive.map((c) => ({
        uuid: c.uuid,
        index: indexByUuid.get(c.uuid) ?? -1,
      })),
      passive: buckets.passive.map((c) => ({
        uuid: c.uuid,
        index: indexByUuid.get(c.uuid) ?? -1,
      })),
    };
  }, [
    inner,
    stackSizes,
    extraStackIndices,
    animator,
    animVersion,
    badgedUuids,
  ]);

  return (
    <div className={styles.anchorRoot} data-testid="duel-hit-anchor-layer">
      <ZoneAnchorGrid viewport={viewport} />
      <div className={styles.cardOrigin}>
        {interactive.map(({ uuid, index }) => {
          const card = cardStore.inner[index];
          if (!card || card.uuid !== uuid) return null;
          const zoneStackSize =
            stackSizes.get(
              `${card.location.controller}-${card.location.zone}`,
            ) ?? 0;
          return (
            <InteractiveCardAnchor
              key={uuid}
              card={card}
              animator={animator}
              relationActive={activeCards.has(uuid)}
              stackSize={zoneStackSize}
            />
          );
        })}
      </div>
      {passive.map(({ uuid, index }) => {
        const card = cardStore.inner[index];
        if (!card || card.uuid !== uuid) return null;
        return <PassiveCardAnchor key={uuid} card={card} />;
      })}
      <TransparentZoneCounts viewport={viewport} />
      <SemanticRelationMarkers />
      <SemanticAttackMarker />
      <SemanticDestructionMarkers animator={animator} viewport={viewport} />
    </div>
  );
};

/** 透明 24+ 棋盘格子选区锚点层（与 Pixi 棋盘共享同一套几何坐标）。 */
const ZoneAnchorGrid: React.FC<{ viewport: ViewportProjectionParams }> =
  React.memo(({ viewport }) => {
    const container = getUIContainer();
    const { cancelPlacement, inner: snap } = useSnapshot(placeStore);
    const { selfType } = useSnapshot(matStore);
    selfType;
    const { zones: hintZones, zoneHintAt } = useSnapshot(matStore.hint);
    const { hovered, pinned } = useSnapshot(fieldInspection);
    const [showHint, setShowHint] = useState(false);

    useEffect(() => {
      const remaining = (zoneHintAt ?? 0) + 1600 - Date.now();
      setShowHint(remaining > 0);
      if (remaining <= 0) return;
      const timer = setTimeout(() => setShowHint(false), remaining);
      return () => clearTimeout(timer);
    }, [zoneHintAt]);

    const meController = isMe(0) ? 0 : 1;
    const geometries = useMemo(
      () => computeBoardZoneGeometries(meController),
      [meController],
    );

    const inspected = hovered ?? pinned;
    const linkedSet = useMemo(() => {
      if (!inspected) return null;
      const card = cardStore.byUuid(inspected);
      if (!card) return null;
      const set = linkedZoneKeys(card);
      return set.size > 0 ? set : null;
    }, [inspected]);

    const hintedSet = useMemo(() => {
      // eslint-disable-next-line valtio/state-snapshot-rule -- 派生提示区域集合与当前渲染快照严格一致。
      const zonesSnap = hintZones;
      if (!showHint || !zonesSnap?.length) return null;
      const set = new Set<string>();
      for (const hz of zonesSnap) {
        set.add(
          hz.zone === MZONE
            ? `monster:${zoneKey(hz.controller, hz.sequence)}`
            : `${hz.zone}:${hz.controller}:${hz.sequence}`,
        );
      }
      return set;
    }, [showHint, hintZones]);

    return (
      <>
        {cancelPlacement && (
          <button
            type="button"
            className={styles.cancelPlacementBtn}
            onClick={() => cancelPlacement()}
          >
            取消选区
          </button>
        )}
        {geometries.map((z) => {
          let interactivity:
            | (typeof placeStore.inner)[typeof MZONE]["me"][number]["interactivity"]
            | undefined;
          if (z.kind === "extra-monster" && z.sequence !== undefined) {
            const idx = z.sequence - 5;
            interactivity =
              snap[MZONE].me[z.sequence]?.interactivity ??
              snap[MZONE].op[6 - idx]?.interactivity;
          } else if (z.kind === "mzone" && z.sequence !== undefined) {
            interactivity = (z.isMeSide ? snap[MZONE].me : snap[MZONE].op)[
              z.sequence
            ]?.interactivity;
          } else if (
            (z.kind === "szone" || z.kind === "field") &&
            z.sequence !== undefined
          ) {
            interactivity = (z.isMeSide ? snap[SZONE].me : snap[SZONE].op)[
              z.sequence
            ]?.interactivity;
          }

          const selectable = Boolean(interactivity);
          const linked =
            z.zone === MZONE &&
            z.sequence !== undefined &&
            linkedSet?.has(zoneKey(z.controller, z.sequence)) === true;
          const hinted =
            hintedSet !== null &&
            z.sequence !== undefined &&
            hintedSet.has(
              z.zone === MZONE
                ? `monster:${zoneKey(z.controller, z.sequence)}`
                : `${z.zone}:${z.controller}:${z.sequence}`,
            );

          const proj = projectPlanePoint(z.x, z.y, 0, viewport);
          const scale = Math.max(0.01, viewport.scale) * proj.k;
          const w = z.width * scale;
          const h = z.height * scale;

          return (
            <div
              key={z.id}
              className={styles.zoneAnchor}
              data-testid="duel-zone"
              data-zone={z.zoneName}
              data-zone-value={z.zone === DECK ? undefined : z.zone}
              data-controller={z.controller}
              data-sequence={z.sequence}
              data-place-selectable={selectable}
              data-linked={linked}
              data-hinted={hinted}
              style={{
                width: `${w}px`,
                height: `${h}px`,
                transform: `translate(${proj.u - w / 2}px, ${
                  proj.v - h / 2
                }px)${z.rotationDeg ? ` rotate(${z.rotationDeg}deg)` : ""}`,
              }}
              onClick={
                selectable
                  ? () => onBlockClick(container, interactivity)
                  : undefined
              }
            />
          );
        })}
      </>
    );
  });

/**
 * 单个可见透明交互卡片锚点：
 * - 各自独立订阅 `useSnapshot(card)` 与单卡动画标志，杜绝无关卡片重渲染；
 * - 完整复用原版 `<Dropdown>`、点击/键盘/悬停逻辑与全部 `data-card-*` 属性。
 */
const InteractiveCardAnchor: React.FC<{
  card: CardType;
  animator: PixiDuelAnimator;
  relationActive: boolean;
  stackSize: number;
}> = React.memo(({ card, animator, relationActive, stackSize }) => {
  const container = getUIContainer();
  const snap = useSnapshot(card);
  const fieldClick = useSnapshot(fieldInteraction).click;
  const selecting = Boolean(fieldClick);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const [flags, setFlags] = useState<CardAnimationFlags>(() =>
    animator.getFlags(card.uuid),
  );

  useEffect(() => {
    setFlags(animator.getFlags(card.uuid));
    return animator.subscribeCardFlags(card.uuid, setFlags);
  }, [animator, card.uuid]);

  useEffect(() => {
    const el = rootRef.current;
    animator.registerDomAnchor(card.uuid, el);
    return () => {
      animator.registerDomAnchor(card.uuid, null);
    };
  }, [animator, card.uuid]);

  const [dropdownMenu, setDropdownMenu] = useState({
    items: [] as DropdownItem[],
  });
  const [dropdownMenuDisabled, setDropdownMenuDisabled] = useState(false);

  const handleDropdownMenu = (cards: CardType[]) => {
    const choices = container.context.matStore.activeActions.options(cards);
    setDropdownMenuDisabled(!choices.length);
    setDropdownMenu({
      items: choices.map((choice, key) => ({
        key,
        "data-testid": `duel-action-${InteractType[
          choice.interactType
        ].toLowerCase()}`,
        "data-action-type": InteractType[choice.interactType],
        "data-action-card-count": choice.cards.length,
        "data-action-response": choice.response,
        "data-action-response-source": choice.responseSource,
        label: interactTypeToString(choice.interactType),
        icon: interactTypeToIcon(choice.interactType),
        onClick: () => {
          void choice.choose();
        },
      })),
    });
  };

  const onClick = () => {
    if (fieldClick !== fieldInteraction.click) return;
    fieldInspection.pinned = card.uuid;
    if (fieldClick) return fieldClick(card, displayCardModal);

    if ([MZONE, SZONE, HAND].includes(card.location.zone)) {
      displayCardModal(card);
      handleDropdownMenu([card]);
      const overlayMaterials = cardStore.findOverlay(
        card.location.zone,
        card.location.controller,
        card.location.sequence,
      );
      if (overlayMaterials.length > 0) {
        displayCardListModal({
          isZone: false,
          monster: card,
        });
      }
    } else if ([EXTRA, GRAVE, REMOVED].includes(card.location.zone)) {
      displayCardListModal({
        isZone: true,
        zone: card.location.zone,
        controller: card.location.controller,
      });
      const cards = cardStore.at(card.location.zone, card.location.controller);
      handleDropdownMenu(cards);
    }
  };

  const location = snap.location;
  const disabled = isCardDisabled(snap as CardType);
  const idleActions = snap.idleInteractivities
    .map(({ interactType }) => InteractType[interactType])
    .join(" ");
  const idleActionResponses = snap.idleInteractivities
    .map(
      ({ interactType, response }) =>
        `${InteractType[interactType]}:${response}`,
    )
    .join(" ");
  const idleActionSources = snap.idleInteractivities
    .map(
      ({ interactType, responseSource }) =>
        `${InteractType[interactType]}:${responseSource ?? "idle"}`,
    )
    .join(" ");
  const attackInteractivity = snap.idleInteractivities.find(
    ({ interactType }) => interactType === InteractType.ATTACK,
  );
  const fieldButton =
    selecting && (snap.selectInfo.selectable || snap.selectInfo.selected);

  const previewSetCard =
    location.zone === SZONE &&
    !location.is_overlay &&
    [
      ygopro.CardPosition.FACEDOWN,
      ygopro.CardPosition.FACEDOWN_ATTACK,
      ygopro.CardPosition.FACEDOWN_DEFENSE,
    ].includes(location.position) &&
    snap.code > 0 &&
    !flags.confirming &&
    !flags.focusing &&
    !flags.shuffling;

  const isFaceupField = faceupField(snap as CardType);
  const counterEntries = isFaceupField
    ? Object.entries(snap.counters).filter(([, count]) => count > 0)
    : [];

  return (
    <div
      ref={rootRef}
      className={styles.cardAnchor}
      data-testid="duel-card"
      role={fieldButton ? "button" : undefined}
      tabIndex={fieldButton ? 0 : undefined}
      aria-label={
        fieldButton
          ? [
              describeLocation(location),
              snap.meta.text.name || "未知卡片",
            ].join(" · ")
          : undefined
      }
      aria-pressed={fieldButton ? snap.selectInfo.selected : undefined}
      onKeyDown={(event) => {
        if (fieldButton && (event.key === "Enter" || event.key === " ")) {
          event.preventDefault();
          onClick();
        }
      }}
      data-card-uuid={snap.uuid}
      data-card-code={snap.code}
      data-card-controller={location.controller}
      data-card-zone={ygopro.CardZone[location.zone]}
      data-card-zone-value={location.zone}
      data-card-sequence={location.sequence}
      data-card-position={ygopro.CardPosition[location.position]}
      data-card-position-value={location.position}
      data-card-is-overlay={location.is_overlay}
      data-card-overlay-animation={flags.overlayAnimation ?? "none"}
      data-card-confirming={flags.confirming}
      data-card-focusing={flags.focusing}
      data-card-shuffling={flags.shuffling}
      data-card-attacking={flags.attacking}
      data-card-details-visible={true}
      data-card-overlay-sequence={location.overlay_sequence}
      data-card-is-token={snap.isToken}
      data-card-status={snap.status}
      data-card-selectable={snap.selectInfo.selectable}
      data-card-selected={snap.selectInfo.selected}
      data-card-undoable={
        selecting &&
        snap.selectInfo.selected &&
        snap.selectInfo.response !== undefined
      }
      data-card-targeted={snap.targeted}
      data-card-disabled={disabled}
      data-relation-active={relationActive}
      data-card-idle-actions={idleActions}
      data-card-idle-responses={idleActionResponses}
      data-card-idle-response-sources={idleActionSources}
      data-card-attack-directable={attackInteractivity?.directAttackAble}
      style={{
        visibility:
          flags.hiddenByDestruction ||
          (location.is_overlay && !flags.overlayAnimation)
            ? "hidden"
            : "visible",
        pointerEvents: location.is_overlay ? "none" : "auto",
      }}
      onClick={onClick}
      onMouseEnter={() => {
        fieldInspection.hovered = card.uuid;
      }}
      onMouseLeave={() => {
        if (fieldInspection.hovered === card.uuid) {
          fieldInspection.hovered = null;
        }
      }}
    >
      <Dropdown
        disabled={selecting}
        menu={dropdownMenu}
        placement="top"
        overlayClassName={classnames(styles.dropdown, {
          [styles.dropdownDisabled]: dropdownMenuDisabled,
        })}
        arrow
        trigger={["click"]}
      >
        <div className={styles.hitSurface} />
      </Dropdown>
      {previewSetCard && (
        <span
          className={styles.srTransparent}
          data-testid="duel-set-card-preview"
          data-card-code={snap.code}
          aria-hidden="true"
        />
      )}
      {isFaceupField && snap.hint?.type === 1 && (
        <span
          className={styles.srTransparent}
          data-testid="field-card-turn-counter"
          title="回合计数"
        >
          {snap.hint.value}
        </span>
      )}
      {counterEntries.map(([type, count]) => (
        <span
          key={type}
          className={styles.srTransparent}
          data-testid="field-card-counter"
          data-counter-type={type}
          title={
            fetchStrings(Region.Counter, `0x${Number(type).toString(16)}`) ||
            `指示物 ${type}`
          }
        >
          {count}
        </span>
      ))}
      <AnchorChainMarkers
        card={snap as CardType}
        focusing={flags.focusing}
        stackSize={stackSize}
      />
      {isFaceupField && <AnchorRelationButtons card={snap as CardType} />}
    </div>
  );
});

/** 仅在当前卡片属于连锁发动卡或非表侧对象时输出透明连锁语义标记（零视觉重影）。 */
const AnchorChainMarkers: React.FC<{
  card: CardType;
  focusing: boolean;
  stackSize: number;
}> = React.memo(({ card, focusing, stackSize }) => {
  const { chainCards } = useSnapshot(matStore);
  if (chainCards.length === 0) return null;
  const { location } = card;
  if (
    location.is_overlay ||
    (location.zone !== HAND &&
      location.zone !== MZONE &&
      location.zone !== SZONE &&
      location.zone !== GRAVE &&
      location.zone !== REMOVED)
  ) {
    return null;
  }
  const isFaceupOnField = faceupField(card);
  const coveredOutside =
    !focusing &&
    (location.zone === GRAVE || location.zone === REMOVED) &&
    location.sequence < stackSize - 1;
  if (coveredOutside) return null;

  return (
    <>
      {chainCards.map(
        (entry, index) =>
          entry.cardUuid === card.uuid &&
          entry.code === card.code && (
            <span
              key={`chain-${index}`}
              className={styles.chainMarkerAnchor}
              data-testid="duel-chain-marker"
              data-chain-index={index + 1}
              data-card-uuid={card.uuid}
              data-card-code={entry.code}
              data-chain-controller={location.controller}
              data-chain-zone={ygopro.CardZone[location.zone]}
              data-chain-sequence={location.sequence}
              data-solved={entry.solved}
              data-building={entry.building ?? false}
              data-resolving={entry.resolving ?? false}
              data-negated={entry.negated}
              title={
                entry.negated
                  ? entry.negated === "activation"
                    ? "发动无效"
                    : "效果无效"
                  : undefined
              }
            >
              {index + 1}
            </span>
          ),
      )}
      {!isFaceupOnField &&
        chainCards.map((entry, index) =>
          entry.targets?.includes(card.uuid) ? (
            <span
              key={`target-${index}`}
              className={styles.srTransparent}
              data-testid="field-card-chain-relation"
              data-role="target"
              data-relation-number={index + 1}
              title={`连锁 ${index + 1} 对象`}
            >
              {index + 1}
            </span>
          ) : null,
        )}
    </>
  );
});

/** 表侧场上关联角标的透明交互按钮（与 FieldSigns/RelationshipSigns 100% 语义和交互等价）。 */
const AnchorRelationButtons: React.FC<{ card: CardType }> = React.memo(
  ({ card }) => {
    const { relations: allRelations, inspected, pinned } = useFieldRelations();
    const relations = allRelations.filter(
      ({ source, target }) =>
        source.uuid === card.uuid || target.uuid === card.uuid,
    );
    if (!relations.length) return null;

    return (
      <div className={styles.relationSigns}>
        {relations.map(({ source, target, kind, number }) => {
          const outgoing = source.uuid === card.uuid;
          const role =
            kind === "chain"
              ? outgoing
                ? "连锁发动卡"
                : "连锁对象"
              : kind === "equip"
              ? outgoing
                ? "装备卡"
                : "被装备卡"
              : outgoing
              ? "效果来源"
              : "持续效果对象";
          const sourceName = getCardDisplayName(
            source.meta,
            source.originalData,
          ).name;
          const targetName = getCardDisplayName(
            target.meta,
            target.originalData,
          ).name;
          const label = `${role} · ${number}：${sourceName ?? "?"} → ${
            target.code ? targetName ?? "?" : "盖卡"
          }`;
          return (
            <button
              key={`${source.uuid}-${target.uuid}-${kind}-${number}`}
              type="button"
              data-testid={`field-card-${kind}-relation`}
              data-kind={kind}
              data-role={outgoing ? "source" : "target"}
              data-relation-number={number}
              data-source={source.uuid}
              data-target={target.uuid}
              data-active={
                source.uuid === inspected || target.uuid === inspected
              }
              aria-label={label}
              title={label}
              aria-pressed={pinned === card.uuid}
              onFocus={() => {
                fieldInspection.hovered = card.uuid;
              }}
              onBlur={() => {
                if (fieldInspection.hovered === card.uuid) {
                  fieldInspection.hovered = null;
                }
              }}
              onClick={(event) => {
                event.stopPropagation();
                fieldInspection.pinned =
                  pinned === card.uuid ? null : card.uuid;
              }}
            >
              {number}
            </button>
          );
        })}
      </div>
    );
  },
);

/**
 * 纯静态无操作牌堆底卡的零布局开销语义占位（`display: none` -> 0 LayoutObject、0 合成层），
 * 100% 满足 `snapshotDuelDom` 的 `deckCounts` / `extraCounts` 统计。
 */
const PassiveCardAnchor: React.FC<{ card: CardType }> = React.memo(
  ({ card }) => {
    const snap = useSnapshot(card);
    const location = snap.location;
    return (
      <i
        data-testid="duel-card"
        style={{ display: "none" }}
        data-card-uuid={snap.uuid}
        data-card-code={snap.code}
        data-card-controller={location.controller}
        data-card-zone={ygopro.CardZone[location.zone]}
        data-card-zone-value={location.zone}
        data-card-sequence={location.sequence}
        data-card-position={ygopro.CardPosition[location.position]}
        data-card-position-value={location.position}
        data-card-is-overlay={location.is_overlay}
        data-card-overlay-animation="none"
        data-card-confirming={false}
        data-card-focusing={false}
        data-card-shuffling={false}
        data-card-attacking={false}
        data-card-details-visible={false}
        data-card-overlay-sequence={location.overlay_sequence}
        data-card-is-token={snap.isToken}
        data-card-status={snap.status}
        data-card-selectable={snap.selectInfo.selectable}
        data-card-selected={snap.selectInfo.selected}
        data-card-undoable={false}
        data-card-targeted={snap.targeted}
        data-card-disabled={false}
        data-relation-active={false}
        data-card-idle-actions=""
        data-card-idle-responses=""
        data-card-idle-response-sources=""
      />
    );
  },
);

/** 8 个透明无重影牌堆数量语义锚点（视觉数字已由 PixiJS Canvas 高清绘制）。 */
const TransparentZoneCounts: React.FC<{
  viewport: ViewportProjectionParams;
}> = React.memo(({ viewport }) => {
  const { inner } = useSnapshot(cardStore);
  const view = useSnapshot(matStore);
  const counts = countZoneCards(inner);
  const isPortrait =
    typeof document !== "undefined" &&
    document.documentElement.hasAttribute("data-duel-portrait");

  const zones: readonly {
    zone: ygopro.CardZone;
    key: keyof PlayerZoneCounts;
    name: string;
    numZone: number;
  }[] = [
    {
      zone: DECK,
      key: "deck",
      name: "主卡组",
      numZone: DUEL_CARD_ZONE.DECK,
    },
    {
      zone: EXTRA,
      key: "extra",
      name: "额外卡组",
      numZone: DUEL_CARD_ZONE.EXTRA,
    },
    {
      zone: GRAVE,
      key: "grave",
      name: "墓地",
      numZone: DUEL_CARD_ZONE.GRAVE,
    },
    {
      zone: REMOVED,
      key: "removed",
      name: "除外",
      numZone: DUEL_CARD_ZONE.REMOVED,
    },
  ];

  return (
    <>
      {([0, 1] as const).map((controller) => {
        const own = isMe(controller, view);
        const playerCounts = counts[controller];
        return zones.map(({ zone, key, name, numZone }) => {
          const count = playerCounts[key];
          const pt = computeZoneCountPlanePoint(numZone, own, isPortrait);
          const proj = projectPlanePoint(pt.x, pt.y, 1, viewport);
          return (
            <span
              key={`${controller}-${zone}`}
              className={styles.zoneCountAnchor}
              data-testid="duel-zone-count"
              data-controller={controller}
              data-zone={ygopro.CardZone[zone]}
              data-empty={count === 0}
              aria-label={`${own ? "我方" : "对方"}${name} ${count} 张`}
              style={{ left: `${proj.u}px`, top: `${proj.v}px` }}
            >
              {count}
            </span>
          );
        });
      })}
    </>
  );
});

/** 活跃关系连线透明语义标记（视觉贝塞尔虚线已由 PixiJS Canvas 绘制）。 */
const SemanticRelationMarkers: React.FC = React.memo(() => {
  const { relations, inspected } = useFieldRelations();
  if (!inspected || !relations.length) return null;
  const links = relations.filter(
    ({ source, target }) =>
      faceupField(source) &&
      faceupField(target) &&
      (source.uuid === inspected || target.uuid === inspected),
  );
  if (!links.length) return null;
  return (
    <div
      className={styles.semanticMarker}
      role="img"
      aria-label="卡片关系：箭头从来源指向对象"
      data-testid="field-connections"
    >
      {links.map(({ source, target, kind, number }) => (
        <span
          key={`${source.uuid}-${target.uuid}-${kind}-${number}`}
          data-testid="field-relation"
          data-kind={kind}
          data-source={source.uuid}
          data-target={target.uuid}
          data-relation-number={number}
        />
      ))}
    </div>
  );
});

/** 活跃攻击宣言透明语义标记（视觉光箭已由 PixiJS Canvas 绘制）。 */
const SemanticAttackMarker: React.FC = React.memo(() => {
  const { attackDeclaration } = useSnapshot(matStore);
  const { inner } = useSnapshot(cardStore);
  if (!attackDeclaration) return null;
  const { attackerUuid, targetUuid, directAttack } = attackDeclaration;
  let attacker: (typeof inner)[number] | undefined;
  let target: (typeof inner)[number] | undefined;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c.uuid === attackerUuid) attacker = c;
    if (targetUuid && c.uuid === targetUuid) target = c;
    if (attacker && (!targetUuid || target)) break;
  }
  if (
    !attacker ||
    attacker.location.zone !== MZONE ||
    (!directAttack && (!target || target.location.zone !== MZONE))
  ) {
    return null;
  }
  return (
    <div
      className={styles.semanticMarker}
      role="img"
      aria-label={target ? "攻击目标" : "直接攻击"}
      data-testid="duel-attack-declaration"
      data-attacker={attacker.uuid}
      data-target={target?.uuid ?? "direct"}
    />
  );
});

/** 活跃破坏特效透明语义标记（视觉破碎粒子已由 PixiJS Canvas 单批次绘制）。 */
const SemanticDestructionMarkers: React.FC<{
  animator: PixiDuelAnimator;
  viewport: ViewportProjectionParams;
}> = React.memo(({ animator, viewport }) => {
  const [list, setList] = useState<DestructionVisualState[]>(() =>
    animator.getDestructions(),
  );
  useEffect(() => {
    const refresh = () => setList(animator.getDestructions());
    refresh();
    return animator.subscribeDestructions(refresh);
  }, [animator]);

  if (!list.length) return null;
  return (
    <>
      {list.map((item) => {
        const quad = projectCardPose(item.source, viewport, 0, 1);
        const w = Math.max(1, quad.projectedWidth);
        const h = Math.max(1, quad.projectedHeight);
        return (
          <div
            key={item.uuid}
            className={styles.semanticMarker}
            data-testid="duel-destruction"
            data-stage={item.stage}
            data-destination={
              item.banished ? "removed" : item.target ? "grave" : "other"
            }
            data-image-src={item.imageUrl}
            aria-hidden="true"
          >
            {item.stage === "break" && (
              <div
                className={`${styles.destructionBurstAnchor} burst`}
                style={{
                  width: `${w}px`,
                  height: `${h}px`,
                  left: `${quad.center.u - w / 2}px`,
                  top: `${quad.center.v - h / 2}px`,
                  transform: `rotate(${quad.rotationDeg}deg)`,
                }}
              />
            )}
          </div>
        );
      })}
    </>
  );
});
