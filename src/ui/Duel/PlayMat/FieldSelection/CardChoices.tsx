import { CheckOutlined, LockOutlined } from "@ant-design/icons";
import classnames from "classnames";
import { memo, type Ref, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useSnapshot } from "valtio";

import { ygopro } from "@/api";
import type {
  CardSelectionOption,
  CardSelectionRequest,
} from "@/stores/cardSelectionTypes";
import { duelSelection } from "@/stores/duelSelection";
import { fieldSelection } from "@/stores/fieldSelection";
import { Button } from "@/ui/controls";
import { YgoCard } from "@/ui/Shared";

import { CardEffectTip } from "../../Message/CardEffectTip";
import { showCardModal } from "../../Message/CardModal";
import { useDisplayedSelectionControls } from "../../useDisplayedSelectionControls";
import styles from "./index.module.scss";
import { describeLocation } from "./location";
import { usePickerScroll } from "./usePickerScroll";

function choiceLabel(...parts: (string | false | undefined)[]) {
  return parts.filter(Boolean).join(" · ");
}

// A stack can offer several effects from the same card, just like a field
// slot. Preserve the original candidate indices when displaying them together.
function groupEffects(cards: readonly Pick<CardSelectionOption, "location">[]) {
  const groups = new Map<string | number, number[]>();
  cards.forEach(({ location }, index) => {
    const key = location
      ? [
          location.controller,
          location.zone,
          location.sequence,
          location.is_overlay ? location.overlay_sequence : "-",
        ].join("/")
      : index;
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  });
  const effectNumbers: (number | undefined)[] = [];
  const order = [...groups.values()].flatMap((group) => {
    if (group.length > 1)
      group.forEach((index, i) => {
        effectNumbers[index] = i + 1;
      });
    return group;
  });
  return { order, effectNumbers };
}

interface CardChoicesProps {
  kind: "mixed" | "effects" | "dialog";
  hidden?: boolean;
}

type ChoiceCard = Omit<CardSelectionOption, "card">;

function useChoiceOrder(
  options?: Pick<CardSelectionRequest<ChoiceCard>, "isChain" | "selectables">,
) {
  return useMemo(() => {
    if (options?.isChain) return groupEffects(options.selectables);
    return {
      order: options ? [...options.selectables.keys()] : [],
      effectNumbers: [],
    };
  }, [options]);
}

export function CardChoices({ kind, hidden = false }: CardChoicesProps) {
  const field = useSnapshot(fieldSelection);
  const state = useSnapshot(duelSelection.state);
  const { request: options, id: requestId } = state;
  const controls = useDisplayedSelectionControls(
    duelSelection,
    requestId,
    options,
  );
  const { order, effectNumbers } = useChoiceOrder(options);
  const { t } = useTranslation("Duel");
  const gallery = kind !== "effects";
  const dialog = kind === "dialog";
  const singlePick =
    gallery && options?.max === 1
      ? state.selected[0] ?? (dialog ? undefined : field.effects[0])
      : undefined;
  const { choices, picked, track, trackHandlers } = usePickerScroll(
    gallery && options && !hidden ? requestId : undefined,
    // Keep a partially visible dialog option under the mouse between
    // clicks. The current pick will still be revealed on resize.
    dialog ? undefined : singlePick,
    field.fieldTapVersion,
  );
  if (!options) return null;
  const selectables = options.selectables;
  const other = new Set(field.other);
  const effects = new Map(field.effects.map((index, i) => [index, i + 1]));
  const selectedIndices = new Set(state.selected);
  // A duplicate image of a board target must not introduce a second Agent action.
  const indices = gallery ? order : field.effects;
  const mandatory = gallery ? options.mustSelects : [];
  const hideEffectCaption =
    dialog && !!options.isChain && options.selectables.length === 1;
  return (
    <>
      <div
        key={state.id}
        ref={choices}
        hidden={hidden}
        data-testid={hidden ? undefined : "field-selection-choices"}
        data-count-bucket={Math.min(indices.length + mandatory.length, 6)}
        className={styles.choices}
        aria-label={t("Choices")}
      >
        {mandatory.map((card, index) => (
          <MandatoryChoice key={index} card={card} t={t} />
        ))}
        {indices.map((index) => {
          const inSlot = !dialog && effects.has(index);
          return (
            <ChoiceOption
              key={index}
              card={selectables[index]}
              index={index}
              inSlot={inSlot}
              activeCardOption={dialog || inSlot || other.has(index)}
              dialog={dialog}
              gallery={gallery}
              picked={index === singlePick ? picked : undefined}
              effectNumber={
                effectNumbers[index] ??
                (inSlot ? effects.get(index) : undefined)
              }
              checked={selectedIndices.has(index)}
              disabled={!dialog && !duelSelection.canChoose(index)}
              hideEffectCaption={hideEffectCaption}
              controls={controls}
              t={t}
            />
          );
        })}
      </div>
      {!hidden && <CardEffectTip key={"tip-" + state.id} panel={choices} />}
      {gallery && (
        <div
          ref={track}
          data-testid={hidden ? undefined : "field-selection-scroll-track"}
          className={styles.track}
          aria-hidden
          data-picker-folded={hidden || undefined}
          hidden
          {...trackHandlers}
        >
          <div />
        </div>
      )}
    </>
  );
}

const MandatoryChoice = memo(function MandatoryChoice({
  card,
  t,
}: {
  card: ChoiceCard;
  t: ReturnType<typeof useTranslation<"Duel">>["t"];
}) {
  const caption = choiceLabel(
    t("Mandatory"),
    describeLocation(card.location, true),
  );
  const label = `${caption} · ${card.meta.text.name || t("UnknownCard")}`;
  return (
    <Button
      data-testid="duel-select-card-mandatory-option"
      data-card-code={card.meta.id}
      data-card-effect={card.effectDesc}
      data-card-response={card.response}
      aria-label={label}
      onClick={() => showCardModal(card)}
    >
      <YgoCard
        className={classnames(styles.art, "neos-choice neos-choice-checked")}
        code={card.meta.id}
        targeted={card.targeted}
        loading="lazy"
      />
      <span className={styles.badge} aria-hidden>
        <LockOutlined />
      </span>
      <span>{caption}</span>
    </Button>
  );
});

const ChoiceOption = memo(function ChoiceOption({
  card,
  index,
  inSlot,
  activeCardOption,
  dialog,
  gallery,
  picked,
  effectNumber,
  checked,
  disabled,
  hideEffectCaption,
  controls,
  t,
}: {
  card: ChoiceCard;
  index: number;
  inSlot: boolean;
  activeCardOption: boolean;
  dialog: boolean;
  gallery: boolean;
  picked?: Ref<HTMLButtonElement>;
  effectNumber?: number;
  checked: boolean;
  disabled: boolean;
  hideEffectCaption: boolean;
  controls: ReturnType<typeof duelSelection.controls>;
  t: ReturnType<typeof useTranslation<"Duel">>["t"];
}) {
  const effect = effectNumber
    ? t("Effect", { index: effectNumber })
    : undefined;
  const selected = checked || (!dialog && !!card.selected);
  const location = describeLocation(card.location, true);
  const name = card.meta.text.name || t("UnknownCard");
  const undo = card.selected && t("Undoable");
  const label = useMemo(
    () =>
      choiceLabel(
        location,
        t("Candidate", { name, index: index + 1 }),
        card.effectDesc,
        undo,
      ),
    [card, index, location, name, t, undo],
  );
  return (
    <Button
      ref={picked}
      data-testid={
        activeCardOption ? "duel-select-card-option" : "field-selection-target"
      }
      data-active-effect={inSlot || undefined}
      data-card-effect={card.effectDesc}
      data-card-response={card.response}
      data-card-code={card.meta.id}
      data-card-controller={card.location?.controller}
      data-card-sequence={card.location?.sequence}
      data-card-zone-value={card.location?.zone}
      data-card-zone={card.location && ygopro.CardZone[card.location.zone]}
      aria-label={gallery ? choiceLabel(effect, label) : undefined}
      aria-pressed={selected}
      icon={!gallery && selected && <CheckOutlined />}
      type={selected ? "primary" : "default"}
      disabled={disabled}
      onDoubleClick={dialog ? () => controls.quick(index) : undefined}
      onClick={() => {
        if (!controls.current()) return;
        showCardModal(card);
        if (dialog) controls.toggle(index);
        else {
          if (!inSlot) fieldSelection.effects = [];
          controls.pick(index);
        }
      }}
    >
      {gallery && (
        <YgoCard
          className={classnames(styles.art, "neos-choice", {
            "neos-choice-checked": checked,
            [styles.previous]: card.selected,
          })}
          code={card.meta.id}
          targeted={card.targeted}
          disabled={card.disabled}
          loading={index >= 12 ? "lazy" : undefined}
        />
      )}
      {gallery && selected && (
        <span
          className={styles.badge}
          data-testid="duel-select-card-mark"
          aria-hidden
        >
          <CheckOutlined />
        </span>
      )}
      <span>
        {gallery && (
          <span className={styles.location}>
            {effect && (
              <strong className={styles.effectNumber}>{effect}</strong>
            )}
            {location}
          </span>
        )}
        {gallery
          ? choiceLabel(hideEffectCaption ? undefined : card.effectDesc, undo)
          : choiceLabel(effect, card.effectDesc, undo)}
      </span>
    </Button>
  );
});
