import { proxy } from "valtio";

import type { Container } from "@/container";
import i18next from "@/infra/i18n";

import type {
  CardSelectionOption,
  CardSelectionRequest,
} from "./cardSelectionTypes";
import type { CardType } from "./cardStore";
import { uiScope } from "./duelDialogs";
import { openCardSelection, selectionFor } from "./duelSelection";
import { bindFieldCards, resolveFieldCard } from "./fieldCards";

export type FieldSelectionOptions = CardSelectionRequest<CardSelectionOption>;
const createFieldSelection = () =>
  proxy({
    hint: "",
    fieldTapVersion: 0,
    other: [] as number[],
    mandatory: [] as number[],
    effects: [] as number[],
  });

export const fieldSelection = uiScope.use(createFieldSelection);
export function displayFieldSelection(
  container: Container,
  options: FieldSelectionOptions,
) {
  const fieldSelection = container.context.scope.use(createFieldSelection);
  const duelSelection = selectionFor(container);
  const resolve = (option: CardSelectionOption) =>
    resolveFieldCard(container, option.location, true);
  const cards = options.selectables.map(resolve);
  const mandatory = options.mustSelects.map(resolve);
  const requiredCards = new Set(mandatory);
  if (![...cards, ...mandatory].some(Boolean)) return;

  const indicesByCard = new Map<string, number[]>();
  cards.forEach((card, index) => {
    if (!card) return;
    const indices = indicesByCard.get(card.uuid) ?? [];
    indices.push(index);
    indicesByCard.set(card.uuid, indices);
  });

  const waiting = openCardSelection(container, options, {
    refresh: refreshCards,
    close() {
      fieldSelection.effects = [];
      release();
    },
  });
  const controls = duelSelection.controls(duelSelection.state.id);
  fieldSelection.hint = [
    container.context.matStore.hint.esHint,
    container.context.matStore.hint.esSelectHint ||
      (options.selectionKind === "tribute"
        ? i18next.t("Duel:Tribute")
        : i18next.t("Duel:SelectCards")),
  ]
    .filter(Boolean)
    .join(" ");
  fieldSelection.other = cards.flatMap((card, index) => (card ? [] : [index]));
  fieldSelection.mandatory = mandatory.flatMap((card, index) =>
    card ? [] : [index],
  );
  const release = bindFieldCards(
    container,
    [...cards, ...mandatory],
    (card, inspect) => {
      const indices = indicesByCard.get(card.uuid) ?? [];
      const index = indices[0];
      inspect(
        options.selectables[index] ??
          options.mustSelects[
            mandatory.findIndex((c) => c?.uuid === card.uuid)
          ] ??
          card,
      );
      if (!controls.current() || !indices.length) return;
      // Reopening the same effect menu need not change any selection.
      fieldSelection.fieldTapVersion++;
      fieldSelection.effects = indices.length > 1 ? indices : [];
      if (indices.length === 1) controls.pick(index);
      else {
        const selected = duelSelection.state.selected[0];
        if (
          options.isChain &&
          selected !== undefined &&
          !indices.includes(selected)
        )
          controls.pick(selected);
      }
    },
    () => duelSelection.reset(),
  );
  function refreshCards() {
    const picked = new Set(duelSelection.state.selected);
    for (const indices of indicesByCard.values()) {
      const card = cards[indices[0]]!;
      if (requiredCards.has(card)) continue;
      const selected = indices.some(
        (i) => options.selectables[i].selected || picked.has(i),
      );
      const selectable = indices.some(
        (i) => !options.selectables[i].selected && duelSelection.canChoose(i),
      );
      const response =
        indices.length === 1
          ? options.selectables[indices[0]].response
          : undefined;
      updateSelectInfo(card, selected, selectable, response);
    }
    for (const card of mandatory) if (card) updateSelectInfo(card, true, false);
  }
  refreshCards();
  return waiting;
}

function updateSelectInfo(
  card: CardType,
  selected: boolean,
  selectable: boolean,
  response?: number,
) {
  const previous = card.selectInfo;
  if (
    previous.selected !== selected ||
    previous.selectable !== selectable ||
    previous.response !== response
  ) {
    card.selectInfo = { selected, selectable, response };
  }
}
