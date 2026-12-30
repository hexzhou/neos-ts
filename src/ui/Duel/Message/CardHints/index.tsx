import { memo, useSyncExternalStore } from "react";
import { snapshot } from "valtio";

import { fetchCardReadonly } from "@/api";
import { cardHintText, descriptionHintText } from "@/api/duelHints";
import {
  type CardType,
  hasCompleteSummon,
  hasIncompleteSummon,
  matStore,
} from "@/stores";
import i18next from "@/ui/I18N/resources";

import {
  createPublishedDuelSource,
  watchFields,
} from "../../PlayMat/publishedDuel";
import styles from "./index.module.scss";

interface ChainHint {
  index: number;
  source: boolean;
  code: number;
  negated: (typeof matStore.chainCards)[number]["negated"];
}
const EMPTY_CHAIN_HINTS: readonly ChainHint[] = [];

function indexChainHints(
  chains: ReadonlyArray<
    Readonly<
      Pick<
        (typeof matStore.chainCards)[number],
        "cardUuid" | "code" | "negated"
      >
    > & { targets?: readonly string[] }
  >,
) {
  if (!chains.length) return undefined;
  const byCard = new Map<string, ChainHint[]>();
  const add = (uuid: string, hint: ChainHint) => {
    const items = byCard.get(uuid);
    if (items) items.push(hint);
    else byCard.set(uuid, [hint]);
  };
  chains.forEach(({ cardUuid, targets, code, negated }, index) => {
    const hint = { index: index + 1, source: false, code, negated };
    if (cardUuid) add(cardUuid, { ...hint, source: true });
    if (targets?.length) {
      for (const target of new Set(targets)) {
        if (target !== cardUuid) add(target, hint);
      }
    }
  });
  return byCard;
}

interface CardHintsProps {
  card: CardType;
  showSummonStatus?: boolean;
}

export function CardHints({
  chainHints,
  ...props
}: CardHintsProps & { chainHints?: readonly ChainHint[] }) {
  return chainHints ? (
    <CardHintsContent {...props} chainHints={chainHints} />
  ) : (
    <LiveCardHints {...props} />
  );
}

let observedChains: readonly object[] | undefined;
let observedIndex: ReturnType<typeof indexChainHints>;
const chainHintsSource = createPublishedDuelSource(
  () => {
    const chainCards = snapshot(matStore.chainCards);
    if (chainCards !== observedChains) {
      observedChains = chainCards;
      observedIndex = indexChainHints(chainCards);
    }
    return observedIndex;
  },
  (notify) => watchFields(matStore, ["chainCards"], notify),
);

export function useChainHintIndex() {
  return useSyncExternalStore(
    chainHintsSource.subscribe,
    chainHintsSource.getSnapshot,
  );
}

function LiveCardHints(props: CardHintsProps) {
  const byCard = useChainHintIndex();
  return (
    <CardHintsContent
      {...props}
      chainHints={byCard?.get(props.card.uuid) ?? EMPTY_CHAIN_HINTS}
    />
  );
}

const CardHintsContent = memo(function CardHintsContent({
  card,
  showSummonStatus,
  chainHints,
}: CardHintsProps & { chainHints: readonly ChainHint[] }) {
  if (!card.code) return null;
  const complete = !!showSummonStatus && hasCompleteSummon(card);
  const incomplete =
    !!showSummonStatus && !complete && hasIncompleteSummon(card);
  return (
    <div className={styles.hints} data-testid="card-hints">
      {(complete || incomplete) && (
        <span data-testid="card-summon-status" data-complete={complete}>
          {complete ? i18next.t("Duel:Complete") : i18next.t("Duel:Incomplete")}
        </span>
      )}
      {card.hint && (
        <span data-testid="card-current-hint">{cardHintText(card.hint)}</span>
      )}
      {Object.keys(card.descriptionHints ?? {}).map((value) => (
        <span key={value} data-testid="card-description-hint">
          {descriptionHintText(Number(value))}
        </span>
      ))}
      {chainHints.map(({ index, source, code, negated }) => (
        <span
          key={index}
          data-testid="card-chain-info"
          data-chain-index={index}
        >
          {source
            ? i18next.t("Duel:ChainActive", { index })
            : i18next.t("Menu:HistoryTargetChain", { index })}
          {!source && " · " + (fetchCardReadonly(code).text.name || code)}
          {negated &&
            " · " +
              i18next.t(
                negated === "activation"
                  ? "Duel:NegatedActivation"
                  : "Duel:NegatedEffect",
              )}
        </span>
      ))}
    </div>
  );
});
