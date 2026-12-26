import { LeftOutlined } from "@ant-design/icons";
import classnames from "classnames";
import React, { useEffect, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { proxy, useSnapshot } from "valtio";

import { type CardMeta, fetchStrings, getCardDisplayName, Region } from "@/api";
import { quoteCardName, splitPendulumDescription } from "@/api/cardText";
import { isGraveInspectionBlocked } from "@/api/duelHints";
import {
  cardStore,
  type CardType,
  hasIncompleteSummon,
  matStore,
} from "@/stores";
import { registerDuelDialogReset } from "@/stores/duelDialogs";
import { fieldInteraction } from "@/stores/fieldCards";
import { Divider, Drawer, Space, Tag } from "@/ui/controls";
import i18next from "@/ui/I18N/resources";
import { YgoCard } from "@/ui/Shared";

import {
  Attribute2StringCodeMap,
  extraCardTypes,
  isPendulumMonster,
  Race2StringCodeMap,
  TYPE_LINK,
  Type2StringCodeMap,
} from "../../../../common";
import { cancelOnRightClick } from "../../cancelOnRightClick";
import { focusReader } from "../../useDecisionPriority";
import { CardHints } from "../CardHints";
import { Desc } from "./Desc";
import styles from "./index.module.scss";

const defaultStore = {
  isOpen: false,
  meta: {
    id: 0,
    data: {},
    text: {
      name: "",
      desc: "",
    },
  } satisfies CardMeta as CardMeta,
  interactivies: [] as {
    desc: string;
    response: number;
    effectCode?: number;
  }[],
  counters: {} as Record<number, number>,
  cardUuid: null as string | null,
};

const store = proxy({ ...defaultStore });
registerDuelDialogReset(() => Object.assign(store, defaultStore));

function findLiveCard(
  cards: readonly CardType[],
  cardUuid: string | null,
): CardType | undefined {
  if (!cardUuid) return undefined;
  for (const card of cards) {
    if (card.uuid === cardUuid) return card;
  }
  return undefined;
}

/** 即使打开动画尚未结束就关闭，也等抽屉完成离场后再卸载内容；从未打开过时跳过挂载。 */
export function useInspectionDrawer(isOpen: boolean) {
  const [everOpened, setEverOpened] = useState(isOpen);
  const [visible, setVisible] = useState(isOpen);
  useLayoutEffect(() => {
    if (isOpen) {
      setEverOpened(true);
      setVisible(true);
    }
  }, [isOpen]);
  return {
    everOpened: isOpen || everOpened,
    mountedOrVisible: isOpen || visible,
    afterOpenChange: setVisible,
  };
}

const emptyCards = proxy({ inner: [] as CardType[] });
const emptyMatState = proxy({
  hint: {} as (typeof matStore)["hint"],
  selfType: 0,
});

export const CardModal = () => {
  const { isOpen } = useSnapshot(store);
  const { everOpened, mountedOrVisible, afterOpenChange } =
    useInspectionDrawer(isOpen);
  if (!everOpened) return null;
  return (
    <CardModalShell
      isOpen={isOpen}
      mountedOrVisible={mountedOrVisible}
      afterOpenChange={afterOpenChange}
    />
  );
};

const CardModalShell: React.FC<{
  isOpen: boolean;
  mountedOrVisible: boolean;
  afterOpenChange: (open: boolean) => void;
}> = ({ isOpen, mountedOrVisible, afterOpenChange }) => {
  const { t: i18n } = useTranslation("CardDetails");
  const snap = useSnapshot(store);
  const { active: selectingOnField } = useSnapshot(fieldInteraction);
  const { cardUuid } = snap;
  // 完全关闭后取消对全场卡片与对局状态的高频订阅，避免回放跳帧与常规协议流触发后台重渲染。
  const cards = useSnapshot(mountedOrVisible ? cardStore : emptyCards);
  const liveCard = mountedOrVisible
    ? findLiveCard(cards.inner as readonly CardType[], cardUuid)
    : undefined;
  const duelState = useSnapshot(
    mountedOrVisible ? matStore : (emptyMatState as unknown as typeof matStore),
  );
  const graveBlocked = mountedOrVisible
    ? isGraveInspectionBlocked(liveCard?.location, duelState)
    : false;
  const cardLeftBoard = mountedOrVisible && cardUuid !== null && !liveCard;
  useEffect(() => {
    if (graveBlocked || cardLeftBoard) store.isOpen = false;
  }, [graveBlocked, cardLeftBoard]);
  const summonIncomplete =
    liveCard && hasIncompleteSummon(liveCard as CardType);

  // 优先读取对局中的实时数据，使已打开的详情同步显示改名、属性和指示物。
  const meta = liveCard?.meta ?? snap.meta;
  const text = meta.text;
  const counters = liveCard?.counters ?? snap.counters;

  // 实时 alias 只影响显示卡名，效果描述和悬停原名仍来自这张卡自身的文本。
  const { name, renamed } = getCardDisplayName(meta, liveCard?.originalData);
  const types = extraCardTypes(meta?.data.type ?? 0);
  const race = meta?.data.race;
  const attribute = meta?.data.attribute;
  const desc = isPendulumMonster(meta.data.type ?? 0)
    ? splitPendulumDescription(text.desc ?? "")
    : [text.desc];
  const atk = meta?.data.atk;
  const def = meta?.data.def;

  return (
    <Drawer
      // 查看卡片时保留选卡按钮的焦点，便于继续用键盘选择。
      autoFocus={false}
      open={isOpen}
      afterOpenChange={afterOpenChange}
      placement="left"
      onClose={() => (store.isOpen = false)}
      drawerRender={(node) => (
        <div
          style={{ display: "contents" }}
          onContextMenu={cancelOnRightClick(() => (store.isOpen = false))}
        >
          {node}
        </div>
      )}
      rootClassName="duel-translucent-drawer duel-inspection-detail"
      className={classnames(styles.drawer, {
        [styles["field-selection"]]: selectingOnField,
      })}
      mask={false}
      title={
        mountedOrVisible &&
        !graveBlocked && (
          <span
            className={styles.cardName}
            data-testid="duel-card-name"
            data-renamed={renamed}
            title={
              renamed
                ? i18next.t("Duel:Original", { name: text.name ?? "?" })
                : undefined
            }
          >
            {quoteCardName(text.name)}
            {renamed && <small className={styles.renamedName}>({name})</small>}
          </span>
        )
      }
      closeIcon={<LeftOutlined />}
      width="auto"
    >
      {mountedOrVisible && !graveBlocked && (
        <div
          className={styles.container}
          data-testid="duel-card-detail"
          data-card-code={meta?.id}
          data-card-alias={meta.data.alias ?? 0}
        >
          <div className={styles.summary}>
            <YgoCard code={meta?.id} width="100%" style={{ borderRadius: 4 }} />
            <div className={styles.info}>
              {!!((meta.data.type ?? 0) & 1) && (
                <AtkLine
                  atk={atk}
                  def={types.includes(TYPE_LINK) ? undefined : def}
                />
              )}
              <CounterLine counters={counters} />
              <AttLine types={types} race={race} attribute={attribute} />
              {/* TODO: 展示星级/LINK数 */}
            </div>
          </div>
          <Divider style={{ margin: "10px 0" }} />
          <div className={styles.effects}>
            {liveCard && <CardHints card={liveCard as CardType} />}
            {summonIncomplete && (
              <p
                className={styles.summonIncomplete}
                data-testid="card-summon-incomplete"
              >
                {i18next.t("Duel:Incomplete")}
              </p>
            )}
            {desc.length > 1 && (
              <p className={styles.effectHeading}>
                {i18n("PendulumScale")}：← {meta.data.lscale ?? 0} -{" "}
                {meta.data.rscale ?? 0} →
              </p>
            )}
            {desc.map((effect, index) =>
              effect ? (
                <React.Fragment key={index}>
                  {index > 0 && desc[0] && (
                    <Divider style={{ margin: "10px 0" }} />
                  )}
                  {desc.length > 1 && (
                    <p className={styles.effectHeading}>
                      {i18n(index ? "MonsterEffect" : "PendulumEffect")}
                    </p>
                  )}
                  <Desc desc={effect} />
                </React.Fragment>
              ) : null,
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
};

const AttLine = (props: {
  types: number[];
  race?: number;
  attribute?: number;
}) => {
  const race = props.race
    ? fetchStrings(Region.System, Race2StringCodeMap.get(props.race) || 0)
    : undefined;
  const attribute = props.attribute
    ? fetchStrings(
        Region.System,
        Attribute2StringCodeMap.get(props.attribute) || 0,
      )
    : undefined;
  const types = props.types
    .map((t) => fetchStrings(Region.System, Type2StringCodeMap.get(t) || 0))
    .join("/");
  return (
    <div className={styles.attline}>
      {(attribute || race) && (
        <div className={styles.attributeRow}>
          {attribute && <Tag>{attribute}</Tag>}
          {race && <Tag>{race}</Tag>}
        </div>
      )}
      {types && <Tag>{types}</Tag>}
    </div>
  );
};

const AtkLine = (props: { atk?: number; def?: number }) => (
  <Space
    size={10}
    className={styles.atkLine}
    direction="vertical"
    data-testid="duel-card-stats"
  >
    <div
      data-testid="duel-card-stat"
      data-stat="ATK"
      data-stat-value={props.atk ?? ""}
    >
      <div className={styles.title}>{i18next.t("CardDetails:ShortAttack")}</div>
      <div className={styles.number}>{props.atk ?? "?"}</div>
    </div>
    <div
      data-testid="duel-card-stat"
      data-stat="DEF"
      data-stat-value={props.def ?? ""}
    >
      <div className={styles.title}>
        {i18next.t("CardDetails:ShortDefence")}
      </div>
      <div className={styles.number}>{props.def ?? "?"}</div>
    </div>
  </Space>
);

const CounterLine = (props: { counters: { [type: number]: number } }) => {
  if (!Object.values(props.counters).some((count) => count > 0)) return null;

  return (
    <Space size={10} className={styles.counterLine} direction="vertical">
      {Object.entries(props.counters).map(
        ([counterType, count], idx) =>
          count > 0 && (
            <div
              key={idx}
              data-testid="duel-card-counter"
              data-counter-type={counterType}
              data-counter-count={count}
            >
              <div className={styles.title}>
                {fetchStrings(
                  Region.Counter,
                  `0x${Number(counterType).toString(16)}`,
                )}
              </div>
              <div className={styles.number}>{count}</div>
            </div>
          ),
      )}
    </Space>
  );
};

/** 使用候选元数据预览；通过位置查找实时卡片时，需确认卡号一致。 */
export const showCardModal = (
  card: Partial<Pick<typeof store, "meta" | "counters">> & {
    uuid?: string;
    location?: Parameters<typeof cardStore.find>[0];
  },
) => {
  if (isGraveInspectionBlocked(card.location, matStore)) return;
  // During a portrait question, the list and detail share the lower panel.
  if (
    document.documentElement.hasAttribute("data-duel-portrait") &&
    document.querySelector(".duel-docked")
  ) {
    focusReader("inspection-list");
  }
  store.isOpen = true;
  store.meta = card?.meta ?? defaultStore.meta;
  store.counters = card?.counters ?? defaultStore.counters;
  // 选卡窗口可公开牌堆卡号，场上同一位置的数据可能仍是未知卡或旧卡。
  const target = card.location ? cardStore.find(card.location) : undefined;
  store.cardUuid =
    card.uuid ??
    (target?.meta.id === card.meta?.id ? target?.uuid : undefined) ??
    null;
};

export const closeCardModal = () => {
  store.isOpen = false;
};
