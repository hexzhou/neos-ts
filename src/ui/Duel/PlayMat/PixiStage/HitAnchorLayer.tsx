import React, {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useSnapshot } from "valtio";

import { ygopro } from "@/api";
import { isExtraDeckCard } from "@/common";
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
import { appearanceStore, sleeveUrl } from "@/stores/appearanceStore";
import { fieldInteraction } from "@/stores/fieldCards";
import { fieldInspection } from "@/stores/fieldInspection";
import { Dropdown, type MenuProps } from "@/ui/controls";
import { showCardModal as displayCardModal } from "@/ui/Duel/Message/CardModal";
import i18next from "@/ui/I18N/resources";

import { displayCardListModal } from "../../Message";
import { interactTypeToIcon, interactTypeToString } from "../../utils";
import { FieldCardInfo } from "../Card/FieldCardInfo";
import { LinkArrows } from "../Card/FieldSigns";
import { CardChainMarkers } from "../ChainCards";
import { matConfig } from "../css";
import {
  faceupField,
  fieldPoint,
  linkedZoneKeys,
  zoneKey,
} from "../fieldGeometry";
import {
  FieldRelationsView,
  useFieldActiveCards,
  useFieldRelationList,
  useFieldRelations,
} from "../FieldRelationsProvider";
import { describeLocation } from "../FieldSelection/location";
import {
  computeBoardStackMetrics,
  isCardRestingFaceup,
  isDefensePosition,
} from "../ZoneCounts/perfHelpers";
import {
  type AnchorBoard,
  type AnchorZones,
  type BoardView,
  createAnchorBoard,
  isRestoringReplayBoard,
} from "./anchorBoard";
import {
  type CardAnimationFlags,
  type DestructionVisualState,
  type PixiDuelAnimator,
} from "./animator";
import styles from "./index.module.scss";
import {
  computeBoardZoneGeometries,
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
 * - 零卡图 `<img>`、零 `preserve-3d`、零 3D GPU 合成层；
 * - 直接复用原版 `<FieldCardInfo>`、`<LinkArrows>` 与 `<CardChainMarkers>`，100% 还原精致 SVG 场上 UI 与全部 `field-card-*` 契约；
 * - 强制落实动态提权补丁 A：场上/手牌/8 牌堆栈顶/牌堆内可操作卡/动画及带徽章卡挂载真实透明热区；
 * - 其余 ~80 张静态无操作牌堆底卡仅输出 `display: none` 空 `<i>` 节点（0 LayoutObject）。
 */
export const HitAnchorLayer: React.FC<HitAnchorLayerProps> = React.memo(
  ({ animator, viewport, placeImmediately }) => {
    const [anchorBoard] = useState(createAnchorBoard);
    const board = useSyncExternalStore(
      anchorBoard.subscribe,
      anchorBoard.getSnapshot,
    );
    const cards = board.cards as readonly CardType[];
    return (
      <div className={styles.anchorRoot} data-testid="duel-hit-anchor-layer">
        <FieldRelationsView cards={cards} chains={board.chainCards}>
          <ZoneAnchorGrid
            viewport={viewport}
            cards={cards}
            view={board.view}
            zones={board.zones}
          />
          <CardAnchorList
            animator={animator}
            placeImmediately={placeImmediately}
            cards={cards}
            view={board.view}
            chainCards={board.chainCards}
            deckReserved={board.deckReserved}
            replayRevision={board.replayRevision}
          />
          <SemanticRelationMarkers viewport={viewport} />
          <SemanticAttackMarker
            cards={cards}
            attackDeclaration={board.attackDeclaration}
          />
          <SemanticDestructionMarkers animator={animator} viewport={viewport} />
        </FieldRelationsView>
      </div>
    );
  },
);

type ChainCards = AnchorBoard["chainCards"];
const EMPTY_CHAINS: ChainCards = [];

const CardAnchorList: React.FC<
  Omit<HitAnchorLayerProps, "viewport"> & {
    cards: readonly CardType[];
    view: BoardView;
    chainCards: ChainCards;
    deckReserved: boolean;
    replayRevision: number;
  }
> = React.memo(
  ({
    animator,
    placeImmediately,
    cards,
    view,
    chainCards,
    deckReserved,
    replayRevision,
  }) => {
    const activeCards = useFieldActiveCards();
    const relations = useFieldRelationList();

    // 订阅正在动画的卡片集合变化，确保墓地/卡组深层卡在聚焦/确认/洗切期间自动提权为可见锚点。
    const [animVersion, setAnimVersion] = useState(0);
    useEffect(() => {
      return animator.subscribeActiveAnimationSet(() => {
        setAnimVersion((v) => v + 1);
      });
    }, [animator]);

    const {
      stackSizes,
      extraStackIndices,
      cardsByUuid,
      materials,
      outsideStackTops,
    } = useMemo(() => {
      const cardsByUuid = new Map<string, CardType>();
      const materials = new Map<string, number>();
      const outsideStackTops = new Map<string, number>();
      for (const card of cards) {
        cardsByUuid.set(card.uuid, card);
        const { zone, controller, sequence, is_overlay } = card.location;
        if (is_overlay) {
          const key = materialHostKey(card.location);
          materials.set(key, (materials.get(key) ?? 0) + 1);
        } else if (zone === GRAVE || zone === REMOVED) {
          const key = controller + "-" + zone;
          outsideStackTops.set(
            key,
            Math.max(sequence, outsideStackTops.get(key) ?? -1),
          );
        }
      }
      return {
        ...computeBoardStackMetrics(cards),
        cardsByUuid,
        materials,
        outsideStackTops,
      };
    }, [cards]);

    // 只在发布后的布局提交同步落位，重建中间帧不写入锚点。
    useLayoutEffect(() => {
      if (isRestoringReplayBoard()) return;
      animator.syncCardStore(cardStore.inner, {
        placeImmediately,
        deckReserved,
        stackSizes,
        extraStackIndices,
      });
    }, [
      animator,
      cards,
      placeImmediately,
      deckReserved,
      stackSizes,
      extraStackIndices,
      view,
      replayRevision,
    ]);

    // 收集场上/手牌带可见连锁标或关系角标的卡片 UUID（牌堆底卡由栈顶聚合展示，仅在聚焦动画期临时提权）
    const badgedUuids = useMemo(() => {
      const set = new Set<string>();
      const isFieldOrHand = (uuid: string) => {
        const c = cardsByUuid.get(uuid);
        if (!c || c.location.is_overlay) return false;
        const z = c.location.zone;
        return z === MZONE || z === SZONE || z === HAND;
      };
      const currentChains = chainCards;
      for (let i = 0; i < currentChains.length; i++) {
        const entry = currentChains[i];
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
    }, [cardsByUuid, chainCards, relations]);

    const { interactive, passive } = useMemo(() => {
      void animVersion;
      return selectAnchorCardBuckets(cards, {
        stackSizes,
        extraStackIndices,
        activeAnimationUuids: animator.getActiveAnimationUuids(),
        badgedUuids,
      });
    }, [
      cards,
      stackSizes,
      extraStackIndices,
      animator,
      animVersion,
      badgedUuids,
    ]);

    return (
      <>
        <div className={styles.cardOrigin}>
          {interactive.map((card) => {
            const { uuid } = card;
            const { zone, controller, sequence } = card.location;
            const inPile =
              zone === DECK ||
              zone === EXTRA ||
              zone === GRAVE ||
              zone === REMOVED;
            const zoneStackSize = inPile
              ? stackSizes.get(`${controller}-${zone}`) ?? 0
              : 0;
            return (
              <InteractiveCardAnchor
                key={uuid}
                card={card}
                animator={animator}
                view={view}
                relationActive={activeCards.has(uuid)}
                stackSize={zoneStackSize}
                extraStackIndex={extraStackIndices.get(uuid)}
                badged={badgedUuids.has(uuid)}
                materialCount={
                  materials.get(materialHostKey(card.location)) ?? 0
                }
                chainCards={
                  chainCards.some(
                    (chain) =>
                      chain.cardUuid === uuid || chain.targets?.includes(uuid),
                  )
                    ? chainCards
                    : EMPTY_CHAINS
                }
                coveredByStack={
                  (zone === GRAVE || zone === REMOVED) &&
                  (outsideStackTops.get(controller + "-" + zone) ?? -1) >
                    sequence
                }
              />
            );
          })}
        </div>
        {passive.map((card) => {
          const { uuid } = card;
          return (
            <PassiveCardAnchor
              key={uuid}
              card={card}
              view={view}
              deckReserved={card.location.zone === DECK && deckReserved}
              extraStackIndex={extraStackIndices.get(uuid)}
              relationActive={activeCards.has(uuid)}
            />
          );
        })}
      </>
    );
  },
);

function materialHostKey(location: CardType["location"]): string {
  const { controller, zone, sequence } = location;
  return controller + ":" + zone + ":" + sequence;
}

/** 普通卡片的悬停还原为空的连接区选择，不更新格子锚点。 */
const ZoneAnchorGrid: React.FC<{
  viewport: ViewportProjectionParams;
  cards: readonly CardType[];
  view: BoardView;
  zones: AnchorZones;
}> = React.memo(({ viewport, cards, view, zones }) => {
  const { hovered, pinned } = useSnapshot(fieldInspection);
  const meController = isMe(0, view) ? 0 : 1;
  const inspected = hovered ?? pinned;
  const linkedZones = useMemo(() => {
    if (!inspected) return null;
    const card = cards.find(({ uuid }) => uuid === inspected);
    if (card?.location.zone !== MZONE) return null;
    const zones = linkedZoneKeys(card);
    return zones.size > 0 ? zones : null;
  }, [inspected, cards, meController]);

  return (
    <ZoneAnchors
      viewport={viewport}
      meController={meController}
      linkedSet={linkedZones}
      zones={zones}
    />
  );
});

const ZoneAnchors: React.FC<{
  viewport: ViewportProjectionParams;
  meController: number;
  linkedSet: ReadonlySet<string> | null;
  zones: AnchorZones;
}> = React.memo(({ viewport, meController, linkedSet, zones }) => {
  const container = getUIContainer();
  const { cancelPlacement, monsters, spells, hintedZones, zoneHintAt } = zones;
  const [expiredHint, setExpiredHint] = useState<number>();
  const showHint =
    !!zoneHintAt &&
    zoneHintAt !== expiredHint &&
    zoneHintAt + 1600 > Date.now();

  useEffect(() => {
    if (!zoneHintAt) return;
    const remaining = zoneHintAt + 1600 - Date.now();
    if (remaining <= 0) return;
    const timer = setTimeout(() => setExpiredHint(zoneHintAt), remaining);
    return () => clearTimeout(timer);
  }, [zoneHintAt]);

  const geometries = useMemo(
    () =>
      computeBoardZoneGeometries(meController).map((zone) => {
        const proj = projectPlanePoint(zone.x, zone.y, 0, viewport);
        const scale = Math.max(0.01, viewport.scale) * proj.k;
        const w = zone.width * scale;
        const h = zone.height * scale;
        return {
          zone,
          style: {
            width: w + "px",
            height: h + "px",
            transform:
              "translate(" +
              (proj.u - w / 2) +
              "px, " +
              (proj.v - h / 2) +
              "px)" +
              (zone.rotationDeg ? " rotate(" + zone.rotationDeg + "deg)" : ""),
          },
        };
      }),
    [meController, viewport],
  );

  const hintedSet = useMemo(() => {
    if (!showHint || !hintedZones?.length) return null;
    const set = new Set<string>();
    for (const hz of hintedZones) {
      set.add(
        hz.zone === MZONE
          ? `monster:${zoneKey(hz.controller, hz.sequence)}`
          : `${hz.zone}:${hz.controller}:${hz.sequence}`,
      );
    }
    return set;
  }, [showHint, hintedZones, meController]);

  return (
    <>
      {cancelPlacement && (
        <button
          type="button"
          className={styles.cancelPlacementBtn}
          onClick={() => cancelPlacement()}
        >
          {i18next.t("Duel:CancelZone")}
        </button>
      )}
      {geometries.map(({ zone: z, style }) => {
        let interactivity:
          | (typeof placeStore.inner)[typeof MZONE]["me"][number]["interactivity"]
          | undefined;
        if (z.kind === "extra-monster" && z.sequence !== undefined) {
          const idx = z.sequence - 5;
          interactivity =
            monsters.me[z.sequence]?.interactivity ??
            monsters.op[6 - idx]?.interactivity;
        } else if (z.kind === "mzone" && z.sequence !== undefined) {
          interactivity = (z.isMeSide ? monsters.me : monsters.op)[z.sequence]
            ?.interactivity;
        } else if (
          (z.kind === "szone" || z.kind === "field") &&
          z.sequence !== undefined
        ) {
          interactivity = (z.isMeSide ? spells.me : spells.op)[z.sequence]
            ?.interactivity;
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
            style={style}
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
 * - 由已发布的单卡快照和动画标志驱动，定位中间消息不触碰锚点；
 * - 直接挂载原版 `<FieldCardInfo>`、`<LinkArrows>`、`<CardChainMarkers>` 与 `<Dropdown>`；
 * - 收到打开菜单请求时才生成本次可用动作。
 */
const InteractiveCardAnchor: React.FC<{
  card: CardType;
  animator: PixiDuelAnimator;
  view: BoardView;
  relationActive: boolean;
  stackSize: number;
  extraStackIndex?: number;
  badged: boolean;
  materialCount: number;
  chainCards: ChainCards;
  coveredByStack: boolean;
}> = React.memo(
  ({
    card,
    animator,
    view,
    relationActive,
    stackSize,
    extraStackIndex,
    badged,
    materialCount,
    chainCards,
    coveredByStack,
  }) => {
    const container = getUIContainer();
    const snap = card;
    const appearance = useSnapshot(appearanceStore);
    const sleeveSide = isMe(snap.sleeveOwner ?? snap.location.controller, view)
      ? "me"
      : "op";
    const sleeveDeck =
      snap.sleeveType === "extra" || isExtraDeckCard(snap.meta.data.type ?? 0)
        ? "Extra"
        : "Main";
    const backSrc = sleeveUrl(appearance[`${sleeveSide}${sleeveDeck}`]);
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

    useLayoutEffect(() => {
      const el = rootRef.current;
      animator.registerDomAnchor(card.uuid, el, false);
      return () => {
        animator.registerDomAnchor(card.uuid, null);
      };
    }, [animator, card.uuid]);

    const [dropdownMenu, setDropdownMenu] = useState({
      items: [] as DropdownItem[],
    });
    const [menuOpen, setMenuOpen] = useState(false);

    const resolveTargetCards = (): CardType[] => {
      if (isRestoringReplayBoard()) return [];
      const card = cardStore.byUuid(snap.uuid);
      if (!card) return [];
      const zone = card.location.zone;
      if (zone === MZONE || zone === SZONE || zone === HAND) {
        return [card];
      }
      if (zone === EXTRA || zone === GRAVE || zone === REMOVED) {
        return cardStore.at(zone, card.location.controller);
      }
      return [];
    };

    const syncDropdownMenu = (): boolean => {
      if (fieldInteraction.click) return false;
      const targets = resolveTargetCards();
      const choices = targets.length
        ? container.context.matStore.activeActions.options(targets)
        : [];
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
            setMenuOpen(false);
            void choice.choose();
          },
        })),
      });
      return choices.length > 0;
    };

    const handleDropdownOpenChange = (nextOpen: boolean) => {
      if (!nextOpen || fieldInteraction.click) {
        setMenuOpen(false);
        return;
      }
      const hasChoices = syncDropdownMenu();
      setMenuOpen(hasChoices);
    };

    const onClick = () => {
      if (fieldClick !== fieldInteraction.click || isRestoringReplayBoard())
        return;
      const card = cardStore.byUuid(snap.uuid);
      if (!card) return;
      fieldInspection.pinned = card.uuid;
      const { zone, controller } = card.location;
      const inspectZone = () =>
        displayCardListModal({ isZone: true, zone, controller });
      if (fieldClick) {
        setMenuOpen(false);
        // The player's Extra Deck remains inspectable beside the desktop picker.
        if (
          zone === EXTRA &&
          matStore.isMe(controller) &&
          document.documentElement.hasAttribute("data-duel-desktop")
        )
          return inspectZone();
        return fieldClick(card, displayCardModal);
      }

      if ([MZONE, SZONE, HAND].includes(zone)) {
        displayCardModal(card);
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
      } else if ([EXTRA, GRAVE, REMOVED].includes(zone)) {
        inspectZone();
      }
    };

    const location = snap.location;
    const locationKey = `${location.controller}:${location.zone}:${
      location.sequence
    }:${location.position}:${Boolean(location.is_overlay)}`;
    const prevLocationKeyRef = useRef(locationKey);

    // 一旦卡片发生任何区域/序号/控制权/表示形式变更或进入选卡态，立即自动收起过期菜单，杜绝飞卡后菜单悬空错指。
    useEffect(() => {
      if (prevLocationKeyRef.current !== locationKey) {
        prevLocationKeyRef.current = locationKey;
        setMenuOpen(false);
      }
    }, [locationKey]);

    useEffect(() => {
      if (selecting || flags.hiddenByDestruction) {
        setMenuOpen(false);
      }
    }, [selecting, flags.hiddenByDestruction]);

    // 菜单处于展开态时，若服务端新协议包刷新导致当前卡/牌堆已无可执行动作，立即自动收起。
    useEffect(() => {
      if (!menuOpen) return;
      const targets = resolveTargetCards();
      const choices = targets.length
        ? container.context.matStore.activeActions.options(targets)
        : [];
      if (!choices.length) {
        setMenuOpen(false);
      }
    }, [menuOpen, snap.idleInteractivities, container]);

    // 联动动画器：手牌动作菜单展开期间保持手牌稳定微上浮，卸载或关闭时仅释放自身锁。
    useLayoutEffect(() => {
      if (menuOpen) {
        animator.setMenuOpenCard(card.uuid);
        return () => {
          animator.clearMenuOpenCard(card.uuid);
        };
      }
      animator.clearMenuOpenCard(card.uuid);
      return undefined;
    }, [animator, card.uuid, menuOpen]);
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

    const isStackZone =
      location.zone === DECK ||
      location.zone === EXTRA ||
      location.zone === GRAVE ||
      location.zone === REMOVED;
    const stackIndex =
      location.zone === EXTRA
        ? extraStackIndex ?? location.sequence
        : location.sequence;
    const isActionable =
      snap.idleInteractivities.length > 0 ||
      snap.selectInfo.selectable ||
      snap.selectInfo.selected;
    const isAnimating =
      flags.presenting ||
      flags.confirming ||
      flags.focusing ||
      (flags.shuffling && location.zone !== DECK) ||
      flags.attacking ||
      Boolean(flags.overlayAnimation);
    const isCoveredIdleBuffer =
      !location.is_overlay &&
      isStackZone &&
      stackIndex < stackSize - 1 &&
      !isAnimating &&
      !isActionable &&
      !badged;
    const detailsVisible = !isCoveredIdleBuffer;

    const previewSetCard =
      detailsVisible &&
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
                snap.meta.text.name || i18next.t("Duel:UnknownCard"),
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
        data-card-sleeve-src={backSrc}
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
        data-card-details-visible={detailsVisible}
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
        }}
        onClick={onClick}
        onPointerEnter={(event) => {
          if (event.pointerType !== "mouse") return;
          fieldInspection.hovered = card.uuid;
          animator.setHoveredCard(card.uuid, false);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType !== "mouse") return;
          if (fieldInspection.hovered === card.uuid) {
            fieldInspection.hovered = null;
          }
          animator.clearHoveredCard(card.uuid, false);
        }}
      >
        {detailsVisible && (
          <>
            <Dropdown
              disabled={selecting}
              open={menuOpen}
              onOpenChange={handleDropdownOpenChange}
              minOverlayWidthMatchTrigger={false}
              menu={dropdownMenu}
              placement="top"
              overlayClassName={styles.dropdown}
              arrow
              trigger={["click"]}
            >
              <div
                className={styles.hitSurface}
                style={{
                  pointerEvents:
                    location.is_overlay || flags.hiddenByDestruction
                      ? "none"
                      : undefined,
                }}
              />
            </Dropdown>
            {previewSetCard && (
              <span
                className={styles.setPreviewMarker}
                data-testid="duel-set-card-preview"
                data-card-code={snap.code}
                aria-hidden="true"
              />
            )}
            <div className={styles.chainMarkers}>
              <CardChainMarkers
                card={snap}
                focusing={flags.focusing}
                publishedChains={chainCards}
                covered={coveredByStack}
              />
            </div>
            <LinkArrows card={snap as CardType} />
            <div className={styles.fieldInfoAnchor}>
              <FieldCardInfo
                card={snap}
                opponent={!isMe(location.controller, view)}
                materialCount={materialCount}
              />
            </div>
          </>
        )}
      </div>
    );
  },
);

/**
 * 纯静态无操作牌堆底卡的零布局开销语义占位（`display: none` -> 0 LayoutObject、0 合成层），
 * 完整携带 `data-card-facing`、`data-card-depth`、`data-relation-active` 与 `data-card-disabled` 契约。
 */
const PassiveCardAnchor: React.FC<{
  card: CardType;
  view: BoardView;
  deckReserved: boolean;
  extraStackIndex?: number;
  relationActive: boolean;
}> = React.memo(
  ({ card, view, deckReserved, extraStackIndex, relationActive }) => {
    const snap = card;
    const appearance = useSnapshot(appearanceStore);
    const location = snap.location;
    const sleeveSide = isMe(snap.sleeveOwner ?? location.controller, view)
      ? "me"
      : "op";
    const sleeveDeck =
      snap.sleeveType === "extra" || isExtraDeckCard(snap.meta.data.type ?? 0)
        ? "Extra"
        : "Main";
    const backSrc = sleeveUrl(appearance[`${sleeveSide}${sleeveDeck}`]);
    const faceup = isCardRestingFaceup({
      zone: location.zone,
      position: location.position,
      code: snap.code,
      deckReserved: location.zone === DECK ? deckReserved : false,
    });
    const depth =
      !location.is_overlay && location.zone === DECK
        ? location.sequence
        : !location.is_overlay && location.zone === EXTRA
        ? extraStackIndex ?? location.sequence
        : 0;
    const disabled = isCardDisabled(snap as CardType);

    return (
      <i
        data-testid="duel-card"
        style={{ display: "none" }}
        data-card-uuid={snap.uuid}
        data-card-code={snap.code}
        data-card-sleeve-src={backSrc}
        data-card-controller={location.controller}
        data-card-zone={ygopro.CardZone[location.zone]}
        data-card-zone-value={location.zone}
        data-card-sequence={location.sequence}
        data-card-position={ygopro.CardPosition[location.position]}
        data-card-position-value={location.position}
        data-card-facing={faceup ? "front" : "back"}
        data-card-depth={depth}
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
        data-card-disabled={disabled}
        data-relation-active={relationActive}
        data-card-idle-actions=""
        data-card-idle-responses=""
        data-card-idle-response-sources=""
      />
    );
  },
);

/** 计算关系连线在卡片外缘的停靠点，与原版 FieldConnections 避让卡面几何完全一致。 */
function computeRelationCardEdge(card: CardType, dx: number, dy: number) {
  const { BLOCK_HEIGHT_M, BLOCK_HEIGHT_S, CARD_HEIGHT_O, CARD_RATIO } =
    matConfig;
  let height =
    card.location.zone === MZONE
      ? BLOCK_HEIGHT_M
      : card.location.sequence === 5
      ? CARD_HEIGHT_O
      : BLOCK_HEIGHT_S;
  let width = height * CARD_RATIO;
  if (isDefensePosition(card.location.position)) {
    [width, height] = [height, width];
  }
  const offset = Math.min(
    Math.abs(dx) > 1e-6 ? (width / 2 + 5) / Math.abs(dx) : Infinity,
    Math.abs(dy) > 1e-6 ? (height / 2 + 5) / Math.abs(dy) : Infinity,
  );
  const center = fieldPoint(card.location);
  return { x: center.x + dx * offset, y: center.y + dy * offset };
}

/** 活跃关系连线同源透视投影透明 SVG 语义路径（视觉贝塞尔虚线已由 PixiJS Canvas 绘制）。 */
const SemanticRelationMarkers: React.FC<{
  viewport: ViewportProjectionParams;
}> = React.memo(({ viewport }) => {
  const { relations, inspected } = useFieldRelations();
  if (!inspected || !relations.length) return null;
  const links = relations.filter(
    ({ source, target }) =>
      faceupField(source) &&
      faceupField(target) &&
      (source.uuid === inspected || target.uuid === inspected),
  );
  if (!links.length) return null;

  const project = (pt: { x: number; y: number }) =>
    projectPlanePoint(pt.x, pt.y, 0, viewport);

  return (
    <svg
      className={styles.semanticSvg}
      role="img"
      aria-label={i18next.t("Duel:Relations")}
      data-testid="field-connections"
    >
      {links.map(({ source, target, kind, number }) => {
        const origin = fieldPoint(source.location);
        const destination = fieldPoint(target.location);
        const distance = Math.hypot(
          destination.x - origin.x,
          destination.y - origin.y,
        );
        if (!distance) return null;
        const dx = (destination.x - origin.x) / distance;
        const dy = (destination.y - origin.y) / distance;
        const from = computeRelationCardEdge(source, dx, dy);
        const to = computeRelationCardEdge(target, -dx, -dy);
        const bend = kind === "equip" ? 14 : -14;
        const mid = {
          x: (from.x + to.x) / 2 - dy * bend,
          y: (from.y + to.y) / 2 + dx * bend,
        };
        const close =
          Math.abs(dy) > Math.abs(dx) &&
          Math.hypot(to.x - from.x, to.y - from.y) < 36;
        const side = kind === "equip" ? 1 : -1;
        const sideFrom = close
          ? computeRelationCardEdge(source, side, 0)
          : from;
        const sideTo = close ? computeRelationCardEdge(target, side, 0) : to;
        const rail =
          side > 0
            ? Math.max(sideFrom.x, sideTo.x) + 22
            : Math.min(sideFrom.x, sideTo.x) - 22;

        let path: string;
        if (close) {
          const p0 = project(sideFrom);
          const c1 = project({ x: rail, y: sideFrom.y });
          const c2 = project({ x: rail, y: sideTo.y });
          const p1 = project(sideTo);
          path = `M${p0.u},${p0.v} C${c1.u},${c1.v} ${c2.u},${c2.v} ${p1.u},${p1.v}`;
        } else {
          const p0 = project(from);
          const pm = project(mid);
          const p1 = project(to);
          path = `M${p0.u},${p0.v} Q${pm.u},${pm.v} ${p1.u},${p1.v}`;
        }

        return (
          <path
            key={`${source.uuid}-${target.uuid}-${kind}-${number}`}
            data-testid="field-relation"
            data-kind={kind}
            data-source={source.uuid}
            data-target={target.uuid}
            data-relation-number={number}
            d={path}
            fill="none"
          />
        );
      })}
    </svg>
  );
});

/** 活跃攻击宣言透明语义标记（视觉光箭已由 PixiJS Canvas 绘制）。 */
const SemanticAttackMarker: React.FC<{
  cards: readonly CardType[];
  attackDeclaration: AnchorBoard["attackDeclaration"];
}> = React.memo(({ cards: inner, attackDeclaration }) => {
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
      aria-label={i18next.t(target ? "Duel:Target" : "Duel:Direct")}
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
