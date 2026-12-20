import { useConfig } from "@/config";
import { fetchCdnResource } from "@/infra/cdnProxy";

import { fetchCard, getCardStr } from "./cards";

const strings = new Map<Region, Map<string, string>>();
export const DESCRIPTION_LIMIT = 10000;

export async function initStrings() {
  const language = localStorage.getItem("language") || "cn";

  let { stringsUrl } = useConfig();
  //It currently only supports en-US, es-ES, ja-JP, ko-KR, zh-CN
  switch (language) {
    case "en":
    case "br":
    case "pt":
    case "fr":
      stringsUrl = stringsUrl.replace("zh-CN", "en-US");
      break;
    case "ja":
      stringsUrl = stringsUrl.replace("zh-CN", "ja-JP");
      break;
    case "es":
      stringsUrl = stringsUrl.replace("zh-CN", "es-ES");
      break;
    case "ko":
      stringsUrl = stringsUrl.replace("zh-CN", "ko-KR");
      break;
    default:
      break;
  }

  const text = await (await fetchCdnResource(stringsUrl)).text();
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
  if (description < DESCRIPTION_LIMIT) {
    return fetchStrings(Region.System, description);
  } else {
    const code = description >>> 4;
    const index = description & 0xf;

    return getCardStr(fetchCard(code), index) ?? "[?]";
  }
}
