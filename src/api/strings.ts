import { useConfig } from "@/config";
import { fetchCardResource } from "@/infra/cardResource";
import i18next from "@/infra/i18n";
import { getCardResourceLocale } from "@/infra/language";

import { fetchCardReadonly, getCardStr } from "./cards";
import { DESCRIPTION_LIMIT } from "./releasedCardCodeMap";

export { DESCRIPTION_LIMIT };

const stringsByLocale = new Map<string, Map<string, string>>();
const { stringsUrl } = useConfig();

const setsByLocale = new Map<string, ReadonlyMap<number, string>>();

export function getSetNames(): ReadonlyMap<number, string> {
  return setsByLocale.get(getCardResourceLocale()) ?? new Map();
}

export async function initStrings() {
  const locale = getCardResourceLocale();
  const url = stringsUrl.replace("zh-CN", locale);
  const text = await (await fetchCardResource(url)).text();
  const strings = new Map<string, string>();
  const sets = new Map<number, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^(!system|!victory|!counter|!setname)\s+(\S+)\s+(.+)$/.exec(
      line.trim(),
    );
    if (!match) continue;
    if (match[1] === "!setname") sets.set(Number(match[2]), match[3]);
    else strings.set(match[1] + "_" + match[2], match[3]);
  }
  setsByLocale.set(locale, sets);
  stringsByLocale.set(locale, strings);
}

export enum Region {
  System = "!system",
  Victory = "!victory",
  Counter = "!counter",
}

export function fetchStrings(region: Region, id: string | number): string {
  // Interface languages can share a card database but localize its prompts.
  const translated = i18next.getResource(i18next.language, region, String(id));
  if (typeof translated === "string") return translated;
  const locale = getCardResourceLocale();
  const key = region + "_" + id;
  // Legacy entries are only consulted within the active resource locale.
  const prefix = locale === "zh-CN" ? "" : locale + ":";
  return (
    stringsByLocale.get(locale)?.get(key) ??
    localStorage.getItem(prefix + key) ??
    "?"
  );
}

export function getStrings(description: number): string {
  if (description >>> 0 < DESCRIPTION_LIMIT) {
    return fetchStrings(Region.System, description);
  } else {
    const code = description >>> 4;
    const index = description & 0xf;

    return getCardStr(fetchCardReadonly(code), index) ?? "[?]";
  }
}
