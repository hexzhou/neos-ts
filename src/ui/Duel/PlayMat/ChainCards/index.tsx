import { type CSSProperties } from "react";
import { type INTERNAL_Snapshot as Snapshot, useSnapshot } from "valtio";

import { fetchCard, ygopro } from "@/api";
import { duelAnimation, presentationDuration } from "@/infra/duelAnimation";
import { cardStore, type CardType, matStore } from "@/stores";
import i18next from "@/ui/I18N/resources";
import { ChainIcon, YgoCard } from "@/ui/Shared";

import { showCardModal } from "../../Message/CardModal";
import { faceupField } from "../fieldGeometry";
import styles from "./index.module.scss";

export const ChainCards = () => {
  const { chainCards, selfType } = useSnapshot(matStore);
  if (!chainCards.length) return null;

  return (
    <aside
      className={`duel-chain-panel ${styles.panel}`}
      aria-label={i18next.t("Duel:Chains")}
      data-testid="duel-chain-cards"
    >
      <div className={styles.heading}>
        {i18next.t("Duel:Chains")} · {chainCards.length}
      </div>
      <ol className={styles.cards}>
        {chainCards.map((entry, index) => {
          const meta = fetchCard(entry.code);
          const firstPlayer =
            selfType !== ygopro.StocTypeChange.SelfType.PLAYER2;
          const isMe = (entry.controller % 2 === 0) === firstPlayer;
          const name =
            meta.text.name ||
            i18next.t("Match:AIPreviewCard", { code: entry.code });
          const status = entry.negated
            ? entry.negated === "activation"
              ? i18next.t("Duel:NegatedActivation")
              : i18next.t("Duel:NegatedEffect")
            : entry.solved
            ? i18next.t("Duel:Resolved")
            : entry.resolving
            ? i18next.t("Duel:Resolving")
            : i18next.t("Duel:Pending");
          return (
            <li key={index}>
              <button
                type="button"
                className={styles.card}
                data-testid="duel-chain-card"
                data-chain-index={index + 1}
                data-card-code={entry.code}
                data-solved={entry.solved}
                data-building={entry.building ?? false}
                data-resolving={entry.resolving ?? false}
                style={
                  {
                    "--chain-flash-duration": `${presentationDuration(
                      duelAnimation.chain.built,
                    )}ms`,
                  } as CSSProperties
                }
                data-negated={entry.negated}
                data-controller={isMe ? "me" : "op"}
                aria-label={`${i18next.t("Duel:Chain", {
                  index: index + 1,
                })}：${name}，${status}`}
                onClick={() => {
                  const card = cardStore.inner.find(
                    (card) =>
                      card.uuid === entry.cardUuid && card.code === entry.code,
                  );
                  showCardModal(card ?? { meta });
                }}
              >
                <span className={styles.thumbnail}>
                  <YgoCard code={entry.code} />
                  <ChainIcon className={styles.badge} index={index + 1} />
                </span>
                <span className={styles.info}>
                  <strong>
                    {i18next.t("Duel:Chain", { index: index + 1 })}
                  </strong>
                  <span>
                    {isMe
                      ? i18next.t("Menu:HistoryOwn")
                      : i18next.t("Menu:HistoryOther")}
                  </span>
                  <span className={styles.name}>{name}</span>
                  <span className={styles.status}>{status}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </aside>
  );
};

type ChainEntries = Snapshot<typeof matStore>["chainCards"];

interface CardChainProps {
  card: CardType;
  focusing: boolean;
  publishedChains?: ChainEntries;
  covered?: boolean;
}

/** 发动卡和对象各自保留编号，未知盖卡的标记只包含公开的连锁编号。 */
export const CardChainMarkers = (props: CardChainProps) =>
  props.publishedChains !== undefined ? (
    <CardChainMarkerList {...props} chainCards={props.publishedChains} />
  ) : (
    <LiveCardChainMarkers {...props} />
  );

const LiveCardChainMarkers = ({ card, focusing }: CardChainProps) => {
  const { chainCards } = useSnapshot(matStore);
  return (
    <CardChainMarkerList
      card={card}
      focusing={focusing}
      chainCards={chainCards}
    />
  );
};

const CardChainMarkerList = ({
  card,
  focusing,
  covered,
  chainCards,
}: CardChainProps & { chainCards: ChainEntries }) => {
  // 无连锁时立刻短路，绝不订阅或遍历 cardStore.inner。
  if (chainCards.length === 0) return null;
  const { location } = card;
  const { HAND, MZONE, SZONE, GRAVE, REMOVED } = ygopro.CardZone;
  if (
    location.is_overlay ||
    (location.zone !== HAND &&
      location.zone !== MZONE &&
      location.zone !== SZONE &&
      location.zone !== GRAVE &&
      location.zone !== REMOVED)
  )
    return null;
  const isFaceupOnField = faceupField(card);
  let related = false;
  for (let i = 0; i < chainCards.length; i++) {
    const entry = chainCards[i];
    if (
      (entry.cardUuid === card.uuid && entry.code === card.code) ||
      (!isFaceupOnField && entry.targets?.includes(card.uuid))
    ) {
      related = true;
      break;
    }
  }
  if (!related) return null;

  if (!focusing && (location.zone === GRAVE || location.zone === REMOVED)) {
    if (covered) return null;
    if (covered === undefined) {
      return (
        <OutsideStackChainMarkers
          card={card}
          chainCards={chainCards}
          isFaceupOnField={isFaceupOnField}
        />
      );
    }
  }
  return (
    <ActiveCardChainMarkers
      card={card}
      chainCards={chainCards}
      isFaceupOnField={isFaceupOnField}
    />
  );
};

interface ChainMarkerProps {
  card: CardType;
  isFaceupOnField: boolean;
  chainCards: ChainEntries;
}

/** DOM 决斗盘仅在需要判断外侧牌堆的遮挡时订阅卡片列表。 */
const OutsideStackChainMarkers = (props: ChainMarkerProps) => {
  const { inner } = useSnapshot(cardStore);
  const { location } = props.card;
  const covered = inner.some(
    (other) =>
      !other.location.is_overlay &&
      other.location.zone === location.zone &&
      other.location.controller === location.controller &&
      other.location.sequence > location.sequence,
  );
  return covered ? null : <ActiveCardChainMarkers {...props} />;
};

const ActiveCardChainMarkers = ({
  card,
  isFaceupOnField,
  chainCards,
}: ChainMarkerProps) => {
  const { location } = card;
  return (
    <>
      {chainCards.map(
        (entry, index) =>
          entry.cardUuid === card.uuid &&
          entry.code === card.code && (
            <ChainIcon
              key={index}
              index={index + 1}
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
              className={styles.marker}
              style={
                {
                  "--chain-flash-duration": `${presentationDuration(
                    duelAnimation.chain.built,
                  )}ms`,
                } as CSSProperties
              }
              data-negated={entry.negated}
              title={
                entry.negated
                  ? entry.negated === "activation"
                    ? i18next.t("Duel:NegatedActivation")
                    : i18next.t("Duel:NegatedEffect")
                  : undefined
              }
            />
          ),
      )}
      {!isFaceupOnField &&
        chainCards.map((entry, index) =>
          entry.targets?.includes(card.uuid) ? (
            <span
              key={`target-${index}`}
              className={styles.target}
              data-testid="field-card-chain-relation"
              data-role="target"
              data-relation-number={index + 1}
              title={i18next.t("Menu:HistoryTargetChain", { index: index + 1 })}
            >
              <span aria-hidden="true">◎</span>
              {index + 1}
            </span>
          ) : null,
        )}
    </>
  );
};
