import type { ygopro } from "@/api";
import { fetchCardReadonly } from "@/api/cards";
import { getStrings } from "@/api/strings";
import type { Context } from "@/container";
import { type CardType, isCardDisabled } from "@/stores";
import type { CardSelectionOption as Option } from "@/stores/cardSelectionTypes";

interface Candidate {
  code: number;
  location: ygopro.CardLocation;
  tributeValue?: number;
  level1?: number;
  level2?: number;
  response: number;
  effect_description?: number;
}

type Address = Pick<ygopro.CardLocation, "controller" | "zone" | "sequence"> &
  Partial<Pick<ygopro.CardLocation, "is_overlay" | "overlay_sequence">>;

/** 同一位置下，宿主与第 0 张超量素材必须使用不同键。 */
export function locationKey(loc: Address) {
  const host = [loc.controller, loc.zone, loc.sequence].join(":");
  return loc.is_overlay ? host + ":" + loc.overlay_sequence : host;
}

export function indexCardLocations(cards: readonly CardType[]) {
  const byLocation = new Map<string, CardType>();
  for (const card of cards) {
    if (!card) continue;
    const key = locationKey(card.location);
    if (!byLocation.has(key)) byLocation.set(key, card);
  }
  return byLocation;
}

export function fetchCheckCardMeta(
  context: Context,
  cards: Candidate[],
  selected = false,
  mustSelect = false,
) {
  const selecteds: Option[] = [];
  const mustSelects: Option[] = [];
  const selectables: Option[] = [];
  const options = selected ? selecteds : mustSelect ? mustSelects : selectables;
  if (!cards.length) return { selecteds, mustSelects, selectables };
  const byLocation = indexCardLocations(context.cardStore.inner);
  for (const { code, location, effect_description, ...values } of cards) {
    const target = byLocation.get(locationKey(location));
    // 协议披露的卡号优先；效果描述可能来自另一张卡。
    options.push({
      ...values,
      location,
      offeredCode: code,
      meta: fetchCardReadonly(code || target?.code || target?.meta.id || 0),
      effectDesc: effect_description
        ? getStrings(effect_description)
        : undefined,
      selected,
      targeted: target?.targeted,
      disabled: target ? isCardDisabled(target) : false,
    });
  }
  return { selecteds, mustSelects, selectables };
}
