import { useConfig } from "@/config";

import { fetchCdnResource } from "./cdnProxy";
import { CDN_ORIGIN, matchCdnResource } from "./cdnRules";
import { type CardResourceFetcher, createCardResourceFetcher } from "./pfetch";

let cachedMirrors: Readonly<Record<string, string>> | undefined;
let cachedFetcher: CardResourceFetcher | undefined;

function getDirectFetcher(): CardResourceFetcher {
  const mirrors = useConfig().resourceMirrors;
  if (cachedFetcher && cachedMirrors === mirrors) return cachedFetcher;
  cachedMirrors = mirrors;
  cachedFetcher = createCardResourceFetcher(mirrors, (source, target) => {
    if (source.origin !== CDN_ORIGIN) return source.pathname;
    if (target === "https://cdncf.moecube.com") {
      if (!matchCdnResource(source.href)) return;
      // SAPI 使用 /cdn 前缀，公共 MyCard 镜像使用根相对路径。
      return source.pathname.slice("/cdn".length);
    }
    return source.pathname;
  });
  return cachedFetcher;
}

export const fetchCardResource: CardResourceFetcher = (url, options) =>
  fetchCdnResource(url, options, getDirectFetcher());
