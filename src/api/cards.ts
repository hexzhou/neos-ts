import { useConfig } from "@/config";
import { getCardImageLocale } from "@/infra/language";
import sqliteMiddleWare, {
  readCardReadonly,
  searchCardAsync as searchCardAsyncMiddleware,
  sqliteCmd,
} from "@/middleware/sqlite";
import { FtsParams } from "@/middleware/sqlite/fts";

import { formatCardName } from "./cardText";
import { isSuperReleaseCard } from "./superPreRelease";

const { assetsPath, releaseResource, preReleaseResource } = useConfig();
const assetsBase =
  import.meta.env.BASE_URL === "/"
    ? assetsPath
    : `${import.meta.env.BASE_URL}${assetsPath}`;
const cardBackUrl = `${assetsBase}/card_back.webp`;
const prereleaseImageUrls = new Map<number, string>();
const imageUrlsByLocale = new Map<
  string,
  {
    base: string;
    urls: Map<number, string>;
  }
>();

export interface CardMeta {
  id: number;
  data: CardData;
  text: CardText;
}

export interface ReadonlyCardMeta {
  readonly id: number;
  readonly data: Readonly<CardData>;
  readonly text: Readonly<CardText>;
}

export interface CardData {
  alias?: number;
  ot?: number;
  setcode?: number;
  setcodeExact?: string;
  artworkBaseAlias?: number;
  type?: number;
  atk?: number;
  def?: number;
  level?: number;
  rank?: number;
  link?: number;
  linkMarkers?: number;
  race?: number;
  attribute?: number;
  lscale?: number;
  rscale?: number;
}

export type CardStrRange = `str${IntRange<1, 17>}`;

export type CardText = {
  id?: number;
  name?: string;
  types?: string;
  desc?: string;
} & {
  [str in CardStrRange]?: string;
};

/*
 * 返回卡片元数据
 *
 * @param id - 卡片id
 * @returns 卡片数据
 *
 * */
export function fetchCard(id: number): CardMeta {
  const res = sqliteMiddleWare({
    cmd: sqliteCmd.SELECT,
    payload: { id },
  });
  return res.selectResult ? res.selectResult : { id, data: {}, text: {} };
}

const emptyCardFields = Object.freeze({});
const unknownCard = Object.freeze({
  id: 0,
  data: emptyCardFields,
  text: emptyCardFields,
});

/** 展示组件可共享冻结的卡片资料。对局需要修改资料时仍使用 fetchCard。 */
export function fetchCardReadonly(id: number): ReadonlyCardMeta {
  if (id === 0) return unknownCard;
  return (
    readCardReadonly(id) ??
    Object.freeze({ id, data: emptyCardFields, text: emptyCardFields })
  );
}

/** 按实时 alias 显示卡名，数据库中的同名卡别名不视为效果改名。 */
export function getCardDisplayName(meta: CardMeta, originalData?: CardData) {
  const originalName = { name: meta.text.name, renamed: false };
  const alias = meta.data.alias ?? 0;
  // 只把对局中新出现的 alias 视为效果改名，异画卡沿用原卡名。
  if (
    meta.id === 0 ||
    alias <= 0 ||
    alias === meta.id ||
    alias === (originalData ?? fetchCardReadonly(meta.id).data).alias
  )
    return originalName;

  const name = fetchCardReadonly(alias).text.name;
  return name ? { name, renamed: true } : originalName;
}

/*
 * 返回卡片元数据
 *
 * @param id - 卡片id
 * @returns 卡片数据
 *
 * */
export function searchCards(params: FtsParams): CardMeta[] {
  const res = sqliteMiddleWare({
    cmd: sqliteCmd.FTS,
    payload: { ftsParams: params },
  });
  return res.ftsResult ?? [];
}

/**
 * 异步全文检索卡片（走常驻 cardDb.worker.ts 零阻塞查询；无 Worker 环境自动回退主线程列式视图）。
 */
export function searchCardAsync(params: FtsParams): Promise<CardMeta[]> {
  return searchCardAsyncMiddleware(params);
}

declare global {
  interface Window {
    fetchCard: typeof fetchCard;
    searchCard: typeof searchCards;
  }
}
window.fetchCard = fetchCard;
window.searchCard = searchCards;

export function getCardStr(meta: CardMeta, idx: number): string | undefined {
  const str = `str${idx + 1}` as CardStrRange;
  const text = meta.text[str];
  // 效果选项沿用原数据库文本，只统一其中的卡名标记。
  return typeof text !== "string"
    ? undefined
    : formatCardName(text, meta.text.name ?? "");
}

/** 按当前语言读取正式卡图，超先行卡沿用 JPG 资源。 */
export function getCardImgUrl(code: number, back = false) {
  if (back || code === 0) return cardBackUrl;
  // 超先行资格可能在运行时刷新，先判断来源再查对应的缓存。
  if (isSuperReleaseCard(code)) {
    let url = prereleaseImageUrls.get(code);
    if (url === undefined) {
      url = `${preReleaseResource.img}/${code}.jpg`;
      prereleaseImageUrls.set(code, url);
    }
    return url;
  }
  const locale = getCardImageLocale();
  let cache = imageUrlsByLocale.get(locale);
  if (!cache) {
    cache = {
      base: releaseResource.img.replace("zh-CN", locale),
      urls: new Map(),
    };
    imageUrlsByLocale.set(locale, cache);
  }
  let url = cache.urls.get(code);
  if (url === undefined) {
    url = `${cache.base}/${code}.webp`;
    cache.urls.set(code, url);
  }
  return url;
}
