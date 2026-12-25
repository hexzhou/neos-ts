import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  computeBoardStackMetrics,
  computeExtraDeckStackIndices,
  countZoneCards,
  DUEL_CARD_POSITION,
  DUEL_CARD_ZONE,
  isCardRestingFaceup,
  resolveCardFaceMode,
  type StackIndexedCard,
} from "../../src/ui/Duel/PlayMat/ZoneCounts/perfHelpers.ts";

const { DECK, HAND, MZONE, SZONE, GRAVE, REMOVED, EXTRA, TZONE } =
  DUEL_CARD_ZONE;
const {
  FACEUP_ATTACK,
  FACEDOWN_ATTACK,
  FACEUP_DEFENSE,
  FACEDOWN_DEFENSE,
  FACEUP,
  FACEDOWN,
} = DUEL_CARD_POSITION;

const makeCard = (
  uuid: string,
  controller: number,
  zone: number,
  sequence: number,
  position: number = FACEUP_ATTACK,
  is_overlay = false,
): StackIndexedCard => ({
  uuid,
  location: { controller, zone, sequence, position, is_overlay },
});

/** 原始逐卡扫描的参考实现，用于校验预计算映射与旧行为 100% 逐卡等价。 */
const referenceExtraDeckStackIndex = (
  card: StackIndexedCard,
  cards: readonly StackIndexedCard[],
) => {
  const { zone, controller, sequence, position, is_overlay } = card.location;
  if (zone !== EXTRA || is_overlay) return undefined;
  const isFaceup = (pos: number) =>
    pos === FACEUP || pos === FACEUP_ATTACK || pos === FACEUP_DEFENSE;
  const faceup = isFaceup(position);
  return cards.filter(
    ({ location }) =>
      location.zone === EXTRA &&
      location.controller === controller &&
      !location.is_overlay &&
      (isFaceup(location.position) === faceup
        ? location.sequence < sequence
        : faceup),
  ).length;
};

describe("ZoneCounts 单遍 O(N) 区域计数", () => {
  it("空牌表返回全零计数", () => {
    assert.deepEqual(countZoneCards([]), [
      { deck: 0, extra: 0, grave: 0, removed: 0 },
      { deck: 0, extra: 0, grave: 0, removed: 0 },
    ]);
  });

  it("单遍准确统计双方四个牌堆并忽略超量素材与非堆叠区", () => {
    const cards = [
      makeCard("p0-deck-0", 0, DECK, 0, FACEDOWN_DEFENSE),
      makeCard("p0-deck-1", 0, DECK, 1, FACEDOWN_DEFENSE),
      makeCard("p0-extra-0", 0, EXTRA, 0, FACEDOWN_DEFENSE),
      makeCard("p0-extra-1", 0, EXTRA, 1, FACEUP_ATTACK),
      makeCard("p0-grave-0", 0, GRAVE, 0, FACEUP_ATTACK),
      makeCard("p0-removed-0", 0, REMOVED, 0, FACEDOWN),
      // 超量素材与场上/手牌/衍生物不计入牌堆计数
      makeCard("p0-overlay-extra", 0, EXTRA, 2, FACEDOWN_DEFENSE, true),
      makeCard("p0-overlay-grave", 0, GRAVE, 1, FACEUP_ATTACK, true),
      makeCard("p0-hand", 0, HAND, 0, FACEUP_ATTACK),
      makeCard("p0-mzone", 0, MZONE, 0, FACEUP_ATTACK),
      makeCard("p0-szone", 0, SZONE, 0, FACEDOWN_ATTACK),
      makeCard("p0-tzone", 0, TZONE, 0, FACEDOWN_ATTACK),
      // 对方玩家
      makeCard("p1-deck-0", 1, DECK, 0, FACEDOWN_DEFENSE),
      makeCard("p1-grave-0", 1, GRAVE, 0, FACEUP_ATTACK),
      makeCard("p1-grave-1", 1, GRAVE, 1, FACEUP_ATTACK),
      makeCard("p1-removed-0", 1, REMOVED, 0, FACEUP_ATTACK),
      // 非法 controller 安全忽略
      makeCard("invalid-ctrl", 2, DECK, 0, FACEDOWN_DEFENSE),
    ];

    assert.deepEqual(countZoneCards(cards), [
      { deck: 2, extra: 2, grave: 1, removed: 1 },
      { deck: 1, extra: 0, grave: 2, removed: 1 },
    ]);
  });
});

describe("Mat 额外卡组预计算叠放索引", () => {
  it("表侧额外卡始终叠在里侧上方，且双方控制者独立编号", () => {
    const cards = [
      // 玩家 0：3 张里侧额外卡 + 2 张表侧灵摆额外卡（故意乱序与稀疏序号）
      makeCard("p0-fu-high", 0, EXTRA, 10, FACEUP_ATTACK),
      makeCard("p0-fd-mid", 0, EXTRA, 4, FACEDOWN_DEFENSE),
      makeCard("p0-fu-low", 0, EXTRA, 2, FACEUP),
      makeCard("p0-fd-low", 0, EXTRA, 1, FACEDOWN_ATTACK),
      makeCard("p0-fd-high", 0, EXTRA, 9, FACEDOWN),
      makeCard("p0-extra-overlay", 0, EXTRA, 0, FACEDOWN_DEFENSE, true),
      makeCard("p0-deck", 0, DECK, 0, FACEDOWN_DEFENSE),
      // 玩家 1：含重复 sequence 的边界情况
      makeCard("p1-fd-0", 1, EXTRA, 0, FACEDOWN_DEFENSE),
      makeCard("p1-fd-1a", 1, EXTRA, 1, FACEDOWN_DEFENSE),
      makeCard("p1-fd-1b", 1, EXTRA, 1, FACEDOWN_DEFENSE),
      makeCard("p1-fd-3", 1, EXTRA, 3, FACEDOWN_DEFENSE),
      makeCard("p1-fu-0", 1, EXTRA, 0, FACEUP_DEFENSE),
      makeCard("p1-fu-2", 1, EXTRA, 2, FACEUP_ATTACK),
    ];

    const indices = computeExtraDeckStackIndices(cards);
    const { stackSizes, extraStackIndices } = computeBoardStackMetrics(cards);

    // 逐卡核对与旧 O(N²) 算法 100% 一致
    for (const card of cards) {
      assert.equal(
        indices.get(card.uuid),
        referenceExtraDeckStackIndex(card, cards),
        `卡片 ${card.uuid} 的额外卡组索引与参考实现不一致`,
      );
      assert.equal(extraStackIndices.get(card.uuid), indices.get(card.uuid));
    }

    assert.equal(indices.get("p0-fd-low"), 0);
    assert.equal(indices.get("p0-fd-mid"), 1);
    assert.equal(indices.get("p0-fd-high"), 2);
    assert.equal(indices.get("p0-fu-low"), 3);
    assert.equal(indices.get("p0-fu-high"), 4);
    assert.equal(indices.get("p0-extra-overlay"), undefined);
    assert.equal(indices.get("p0-deck"), undefined);

    assert.equal(indices.get("p1-fd-0"), 0);
    assert.equal(indices.get("p1-fd-1a"), 1);
    assert.equal(indices.get("p1-fd-1b"), 1);
    assert.equal(indices.get("p1-fd-3"), 3);
    assert.equal(indices.get("p1-fu-0"), 4);
    assert.equal(indices.get("p1-fu-2"), 5);

    assert.equal(stackSizes.get(`0-${EXTRA}`), 5);
    assert.equal(stackSizes.get(`0-${DECK}`), 1);
    assert.equal(stackSizes.get(`1-${EXTRA}`), 6);
  });
});

describe("Card 静止态按需单面挂载判定", () => {
  it("任意演出动画期间强制返回 both 以挂载双面与 preserve-3d", () => {
    assert.equal(
      resolveCardFaceMode({
        zone: MZONE,
        position: FACEUP_ATTACK,
        code: 1000001,
        animating: true,
      }),
      "both",
    );
    assert.equal(
      resolveCardFaceMode({
        zone: SZONE,
        position: FACEDOWN_DEFENSE,
        code: 0,
        animating: true,
      }),
      "both",
    );
    assert.equal(
      resolveCardFaceMode({
        zone: HAND,
        position: FACEDOWN_ATTACK,
        code: 0,
        animating: true,
      }),
      "both",
    );
  });

  it("静止态手牌按卡号是否公开决定仅挂载正面或背面", () => {
    assert.equal(
      resolveCardFaceMode({
        zone: HAND,
        position: FACEDOWN_ATTACK,
        code: 1000001,
        animating: false,
      }),
      "front",
    );
    assert.equal(
      resolveCardFaceMode({
        zone: HAND,
        position: FACEUP_ATTACK,
        code: 0,
        animating: false,
      }),
      "back",
    );
  });

  it("静止态怪兽区与魔陷区按表侧/里侧表示决定单面挂载", () => {
    for (const zone of [MZONE, SZONE]) {
      for (const pos of [FACEUP, FACEUP_ATTACK, FACEUP_DEFENSE]) {
        assert.equal(
          resolveCardFaceMode({
            zone,
            position: pos,
            code: 1000001,
            animating: false,
          }),
          "front",
        );
      }
      for (const pos of [FACEDOWN, FACEDOWN_ATTACK, FACEDOWN_DEFENSE]) {
        assert.equal(
          resolveCardFaceMode({
            zone,
            position: pos,
            code: 1000001,
            animating: false,
          }),
          "back",
        );
      }
    }
  });

  it("静止态卡组、额外卡组、墓地与除外区与弹簧朝向规则严格一致", () => {
    // 主卡组正常里侧，开启卡组反转后表侧朝上
    assert.equal(
      resolveCardFaceMode({
        zone: DECK,
        position: FACEDOWN_DEFENSE,
        code: 0,
        deckReserved: false,
        animating: false,
      }),
      "back",
    );
    assert.equal(
      resolveCardFaceMode({
        zone: DECK,
        position: FACEDOWN_DEFENSE,
        code: 1000001,
        deckReserved: true,
        animating: false,
      }),
      "front",
    );
    // 额外卡组表侧灵摆仅挂载正面，里侧额外怪兽仅挂载背面
    assert.equal(
      resolveCardFaceMode({
        zone: EXTRA,
        position: FACEUP_ATTACK,
        code: 1000001,
        animating: false,
      }),
      "front",
    );
    assert.equal(
      resolveCardFaceMode({
        zone: EXTRA,
        position: FACEDOWN_DEFENSE,
        code: 0,
        animating: false,
      }),
      "back",
    );
    // 墓地/除外区：表侧为 front，里侧除外（FACEDOWN）为 back
    assert.equal(
      isCardRestingFaceup({
        zone: GRAVE,
        position: FACEUP_ATTACK,
        code: 1000002,
      }),
      true,
    );
    assert.equal(
      resolveCardFaceMode({
        zone: REMOVED,
        position: FACEDOWN,
        code: 0,
        animating: false,
      }),
      "back",
    );
    assert.equal(
      resolveCardFaceMode({
        zone: REMOVED,
        position: FACEUP_ATTACK,
        code: 1000003,
        animating: false,
      }),
      "front",
    );
  });
});
