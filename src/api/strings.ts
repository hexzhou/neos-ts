import { useConfig } from "@/config";
import { fetchCdnResource } from "@/infra/cdnProxy";
import { getCardResourceLocale } from "@/infra/language";

import { fetchCard, getCardStr } from "./cards";
import { DESCRIPTION_LIMIT } from "./releasedCardCodeMap";

export { DESCRIPTION_LIMIT };

const strings = new Map<Region, Map<string, string>>();
const { stringsUrl } = useConfig();

export async function initStrings() {
  const url = stringsUrl.replace("zh-CN", getCardResourceLocale());
  const text = await (await fetchCdnResource(url)).text();
  strings.clear();
  for (const line of text.split(/\r?\n/)) {
    const match = /^(!system|!victory|!counter) (\S+) (.*)$/.exec(line);
    if (!match) continue;
    const region = match[1] as Region;
    let entries = strings.get(region);
    if (!entries) strings.set(region, (entries = new Map()));
    entries.set(match[2], match[3]);
  }
}

export enum Region {
  System = "!system",
  Victory = "!victory",
  Counter = "!counter",
}

export function fetchStrings(region: Region, id: string | number): string {
  return (
    strings.get(region)?.get(String(id)) ??
    localStorage.getItem(`${region}_${id}`) ??
    "?"
  );
}

export function getStrings(description: number): string {
  if (description >>> 0 < DESCRIPTION_LIMIT) {
    return fetchStrings(Region.System, description);
  } else {
    const code = description >>> 4;
    const index = description & 0xf;

    return getCardStr(fetchCard(code), index) ?? "[?]";
  }
}
