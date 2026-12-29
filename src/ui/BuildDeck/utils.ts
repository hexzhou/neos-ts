import type { MouseEvent } from "react";
import YGOProDeck from "ygopro-deck-encode";

import type { CardMeta } from "@/api";
import { isExtraDeckCard } from "@/common";
import { type IDeck } from "@/stores";

export const portraitDeckQuery =
  "(max-width: 767px) and (orientation: portrait)";

export const compactDeckQuery = `${portraitDeckQuery}, (any-pointer: coarse)`;

export function primaryZone(card: CardMeta) {
  return isExtraDeckCard(card.data.type ?? 0) ? "extra" : "main";
}

/** Preserve a player's pinch scale when iOS reveals an editable field. */
export function focusAtCurrentZoom(event: MouseEvent<HTMLInputElement>) {
  if (event.button === 0 && (window.visualViewport?.scale ?? 1) > 1) {
    event.currentTarget.focus({ preventScroll: true });
  }
}

/** 生成ydk格式的卡组文本 */
export function genYdkText(deck: IDeck): string {
  return new YGOProDeck(deck).toYdkString();
}

/** 下载卡组YDK文件 **/
export function downloadDeckAsYDK(deck: IDeck) {
  const text = genYdkText(deck);

  const blob = new Blob([text], { type: "text/plain" });
  const url = URL.createObjectURL(blob);

  const a = document.createElement("a");
  a.href = url;
  a.download = deck.deckName + ".ydk";
  a.click();

  URL.revokeObjectURL(url);
}

/** 将卡组复制到剪贴板 */
export async function copyDeckToClipboard(deck: IDeck): Promise<boolean> {
  const text = genYdkText(deck);
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    return false;
  }
}

export {
  compareCards,
  type EditingDeck,
  editingDeckToIDeck,
  iDeckToEditingDeck,
} from "@/stores/editingDeck";
