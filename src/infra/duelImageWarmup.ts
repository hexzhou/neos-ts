import * as cardsApi from "@/api/cards";
import {
  type CardImagePriority,
  cardImageRegistry,
} from "@/infra/cardImageRegistry";
import { getCardResourceLocale } from "@/infra/language";
import { appearanceStore, sleeveUrl } from "@/stores/appearanceStore";
import type { IDeck } from "@/stores/deckStore";

const DECK_SESSION_TAG = "duel-deck-session";

interface CardsApiShape {
  fetchCard?: typeof cardsApi.fetchCard;
  getCardImgUrl?: typeof cardsApi.getCardImgUrl;
}

const safeCardsApi = cardsApi as CardsApiShape;

function safeGetCardImgUrl(code: number, back = false): string | undefined {
  return typeof safeCardsApi.getCardImgUrl === "function"
    ? safeCardsApi.getCardImgUrl(code, back)
    : undefined;
}

interface NavigatorWithConnection extends Navigator {
  connection?: {
    saveData?: boolean;
  };
}

let activeDeckWarmupKey = "";

function isSaveDataEnabled(): boolean {
  if (typeof navigator === "undefined") return false;
  return Boolean((navigator as NavigatorWithConnection).connection?.saveData);
}

/** 将有效卡号解析为最终卡图 URL（未在数据库注册的无效正数若已知为公开卡号仍可回退标准卡图地址）。 */
export function resolvePreloadCardImageUrl(
  code: number,
  requireKnownMeta = false,
): string | undefined {
  if (!Number.isSafeInteger(code) || code <= 0) return undefined;
  if (
    requireKnownMeta &&
    typeof safeCardsApi.fetchCard === "function" &&
    safeCardsApi.fetchCard(code).data.type === undefined
  ) {
    return undefined;
  }
  return safeGetCardImgUrl(code, false);
}

/**
 * 批量预热对局中即将展示或已公开的卡号（例如弹窗候选卡、确认卡、场上/墓地/超量素材已知卡）：
 * 全部走全局 `cardImageRegistry` 去重并常驻强引用池，保证各方位与全弹窗 0 重复请求。
 */
export function preloadDuelCardCodes(
  codes: Iterable<number>,
  priority: CardImagePriority = "high",
): void {
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const code of codes) {
    if (!Number.isSafeInteger(code) || code <= 0) continue;
    const url = safeGetCardImgUrl(code, false);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  if (urls.length > 0) {
    cardImageRegistry.preloadUrls(urls, { priority });
  }
}

/** 预热表示形式选择弹窗所需的正/背面卡图（兼容无 getCardImgUrl 的纯协议单测 stub）。 */
export function preloadDuelPositionImages(
  code: number,
  includeBack: boolean,
): void {
  const urls: string[] = [];
  if (code > 0) {
    const front = safeGetCardImgUrl(code, false);
    if (front) urls.push(front);
  }
  if (includeBack || code <= 0) {
    const back = safeGetCardImgUrl(0, true);
    if (back) urls.push(back);
  }
  if (urls.length > 0) {
    cardImageRegistry.preloadUrls(urls, { priority: "high" });
  }
}

/** 预热默认卡背与当前双方主/额外卡组配置的 4 个卡套，确保决斗盘与所有里侧弹窗共享同一缓存。 */
export function preloadActiveSleeveImages(
  priority: CardImagePriority = "low",
): void {
  const urls = new Set<string>([
    sleeveUrl(appearanceStore.meMain),
    sleeveUrl(appearanceStore.meExtra),
    sleeveUrl(appearanceStore.opMain),
    sleeveUrl(appearanceStore.opExtra),
  ]);
  const defaultBack = safeGetCardImgUrl(0, true);
  if (defaultBack) urls.add(defaultBack);
  cardImageRegistry.preloadUrls(urls, { priority });
}

/**
 * 启动跨路由不断流的会话级整副卡组后台预热（覆盖 `main + extra + side` 与当前卡套）：
 * - 支持等待室（含训练模式 `training`）、直接启动训练以及 `/side` 换副卡组；
 * - 从 `/waitroom` 或 `/side` 跳转进入 `/duel` 时绝不中断排队中的本局卡组预热；
 * - 严格遵守浏览器 `saveData` 省流开关，并在切换新卡组或切换资源语言时自动清理旧低优排队项。
 */
export function warmDuelDeckSession(
  deck:
    | (Pick<IDeck, "main" | "extra"> & Partial<Pick<IDeck, "side">>)
    | undefined,
): void {
  if (!deck || isSaveDataEnabled()) return;

  const locale = getCardResourceLocale();
  const orderedCodes = [
    ...deck.main,
    ...deck.extra,
    ...(deck.side ?? []),
  ].filter((code) => Number.isSafeInteger(code) && code > 0);
  const uniqueCodes = [...new Set(orderedCodes)];
  const signature = `${locale}:${uniqueCodes.join(",")}`;

  preloadActiveSleeveImages("low");
  if (uniqueCodes.length === 0) return;

  if (activeDeckWarmupKey && activeDeckWarmupKey !== signature) {
    cardImageRegistry.cancelLowPriorityQueue(DECK_SESSION_TAG);
  }
  activeDeckWarmupKey = signature;

  const urls: string[] = [];
  for (const code of uniqueCodes) {
    const url =
      resolvePreloadCardImageUrl(code, true) ?? safeGetCardImgUrl(code, false);
    if (url) urls.push(url);
  }

  cardImageRegistry.preloadUrls(urls, {
    priority: "low",
    sessionTag: DECK_SESSION_TAG,
  });
}

/** 退出对局断开会话时停止尚未发出的后台低优卡组预热排队（保留已入池的保活卡图）。 */
export function stopDuelDeckWarmup(): void {
  activeDeckWarmupKey = "";
  cardImageRegistry.cancelLowPriorityQueue(DECK_SESSION_TAG);
}
