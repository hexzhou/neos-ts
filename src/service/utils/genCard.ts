import { proxy, ref } from "valtio";
import { subscribeKey } from "valtio/utils";

import { type CardMeta, fetchCard, ygopro } from "@/api";
import { isExtraDeckCard } from "@/common";
import { CardType } from "@/stores";

/**
 * 封装卡片元数据：
 * - `meta.text`（含卡名、效果文本、str1~str16 等 20 个只读字符串）全仓从不就地修改，
 *   使用 `ref()` 避免 Valtio 递归代理与重复快照；
 * - `meta.data` 与 `originalData` 保持完整 Valtio 响应式，确保改名（alias）、攻守、星级、
 *   灵摆刻度与原本数值的实时变更 100% 通知 UI。
 */
export function wrapCardMeta(meta: CardMeta): CardMeta {
  return {
    id: meta.id,
    data: { ...meta.data },
    text: ref(meta.text),
  };
}

/** 创建可观察的卡片状态，卡号变化时同步重建资料和原始数值。 */
export const genCard = (card: CardType) => {
  const meta = wrapCardMeta(card.meta);
  const t = proxy({
    ...card,
    meta,
    // 卡套按初始归属和卡组种类保存，不随当前控制权或区域变化切换。
    sleeveOwner: card.sleeveOwner ?? card.location.controller,
    sleeveType:
      card.sleeveType ??
      (card.location.zone === ygopro.CardZone.EXTRA ||
      isExtraDeckCard(card.meta.data.type ?? 0)
        ? "extra"
        : "main"),
    originalData: card.originalData ?? { ...card.meta.data },
  });
  // 同步订阅确保本条协议消息后续读取到新卡号的资料，无需等待界面渲染。
  subscribeKey(
    t,
    "code",
    (code) => {
      const next = fetchCard(code);
      t.meta = wrapCardMeta(next);
      t.originalData = { ...next.data };
    },
    true,
  );
  return t;
};
