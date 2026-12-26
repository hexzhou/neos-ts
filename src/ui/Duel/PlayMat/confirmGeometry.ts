import type { CardConfirmOptions } from "@/infra/duelPresentationBus";

import { matConfig } from "./css";

/** 牌堆卡片按消息顺序在所属半场居中铺开。 */
export function confirmStackPose(
  { index, count }: NonNullable<CardConfirmOptions["spread"]>,
  mine: boolean,
) {
  const { BLOCK_WIDTH, BLOCK_HEIGHT_M, CARD_RATIO, COL_GAP } = matConfig;
  const pitch = BLOCK_WIDTH + COL_GAP;
  return {
    x: (index - (count - 1) / 2) * pitch,
    y: (mine ? 1 : -1) * BLOCK_HEIGHT_M * 1.4,
    z: 80,
    rz: mine ? 0 : 180,
    height: (pitch * 0.95) / CARD_RATIO,
  };
}
