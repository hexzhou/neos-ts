import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DEFAULT_THUMB_REVOKE_DELAY_MS,
  LruThumbCache,
} from "../../src/infra/cardThumbCache.ts";
import { CardAtlasAllocator } from "../../src/ui/Duel/PlayMat/PixiStage/atlasAllocator.ts";
import {
  computeEffectiveCardZ,
  computeFocusFlashPulse,
  computeStaticCardPose,
  syncIdleRestingPoseInPlace,
} from "../../src/ui/Duel/PlayMat/PixiStage/projection.ts";
import {
  computeBoardStackMetrics,
  DUEL_CARD_POSITION,
  DUEL_CARD_ZONE,
  isCardRestingFaceup,
} from "../../src/ui/Duel/PlayMat/ZoneCounts/perfHelpers.ts";

describe("LruThumbCache 延迟回收与 clear 立即清理契约", () => {
  it("开启延迟回收后淘汰旧 blob URL 不立即失效，clear() 立即清理定时器并全量回收", () => {
    assert.equal(DEFAULT_THUMB_REVOKE_DELAY_MS, 30_000);

    const revoked: string[] = [];
    const cache = new LruThumbCache({
      capacity: 2,
      revokeDelayMs: 30_000,
      revokeObjectURL: (url) => revoked.push(url),
    });

    cache.set("card-1", "blob:1");
    cache.set("card-2", "blob:2");
    // 访问 card-1 刷新活跃度，插入第 3 张将淘汰最久未用的 card-2，在 30s 窗口内不立即 revoke 以保护拖拽 Drag Ghost
    assert.equal(cache.get("card-1"), "blob:1");
    cache.set("card-3", "blob:3");
    assert.equal(cache.size, 2);
    assert.equal(cache.has("card-2"), false);
    assert.equal(cache.pendingRevokeCount, 1);
    assert.deepEqual(revoked, []);

    // 若同一 blob:2 在延迟窗口内重新入驻缓存，自动取消其待回收定时器
    cache.set("card-2-reused", "blob:2");
    assert.equal(cache.pendingRevokeCount, 1); // 此时被淘汰转为待回收的是 blob:1
    assert.deepEqual(revoked, []);

    // 覆盖已有键时旧 URL 也走延迟回收
    cache.set("card-3", "blob:3-v2");
    assert.equal(cache.pendingRevokeCount, 2);
    assert.deepEqual(revoked, []);

    // clear() 立即取消所有定时器并同步回收全部待回收与活跃条目（不遗留任何挂起句柄）
    cache.clear();
    assert.equal(cache.size, 0);
    assert.equal(cache.pendingRevokeCount, 0);
    assert.deepEqual(
      new Set(revoked),
      new Set(["blob:1", "blob:3", "blob:2", "blob:3-v2"]),
    );
  });

  it("短延迟到期后自动执行回收", async () => {
    const revoked: string[] = [];
    const cache = new LruThumbCache({
      capacity: 1,
      revokeDelayMs: 15,
      revokeObjectURL: (url) => revoked.push(url),
    });

    cache.set("a", "blob:a");
    cache.set("b", "blob:b");
    assert.deepEqual(revoked, []);

    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.deepEqual(revoked, ["blob:a"]);
    cache.clear();
    assert.deepEqual(revoked, ["blob:a", "blob:b"]);
  });
});

describe("动态图集实时钉住集合回调与双模式几何深度精度契约", () => {
  it("异步解码完成瞬间通过 getPinnedKeys() 实时读取最新场上钉住集合，保护刚上场卡片不被淘汰", () => {
    const allocator = new CardAtlasAllocator();
    const livePinned = new Set<string>();
    const getPinnedKeys = () => livePinned;

    // 先填满 80 个槽位（此时 card-0 尚未上场，发起请求时不在 pinned 中）
    for (let i = 0; i < 80; i++) {
      allocator.allocate(`url-${i}`, getPinnedKeys());
    }

    // 模拟异步解码等待期间 url-0 对应的卡刚刚拍上场进入实时钉住集合
    livePinned.add("url-0");

    // 异步回调到达时实时调用 getPinnedKeys()，成功保护刚上场的 url-0，转而淘汰 url-1
    const result = allocator.allocate("url-80", getPinnedKeys());
    assert.equal(result.evictedKey, "url-1");
    assert.equal(allocator.has("url-0"), true);
    assert.equal(allocator.has("url-80"), true);
  });

  it("浮点深度与 PassiveCardAnchor 静态朝向/深度契约严格吻合", () => {
    // 验证 subZ 为非整数动画中间态时，深度不发生 Math.round 截断失真
    const z = 12.375;
    const subZ = 18.4;
    const exactDepth = z + Math.min(subZ, 100 - subZ) * 4;
    assert.ok(
      Math.abs(computeEffectiveCardZ(z, subZ) - 0.1 - exactDepth) < 1e-9,
    );
    assert.notEqual(exactDepth, Math.round(exactDepth));

    // 验证被动牌堆底卡（主卡组卡组反转、额外卡组表侧/里侧叠放序号）深度与朝向一致
    const cards = [
      {
        uuid: "deck-bottom",
        code: 1000001,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.DECK,
          sequence: 7,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
          is_overlay: false,
        },
      },
      {
        uuid: "extra-fd",
        code: 0,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.EXTRA,
          sequence: 0,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
          is_overlay: false,
        },
      },
      {
        uuid: "extra-fu",
        code: 1000002,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.EXTRA,
          sequence: 0,
          position: DUEL_CARD_POSITION.FACEUP_ATTACK,
          is_overlay: false,
        },
      },
    ];

    const { extraStackIndices } = computeBoardStackMetrics(cards);
    assert.equal(extraStackIndices.get("extra-fd"), 0);
    assert.equal(extraStackIndices.get("extra-fu"), 1);

    for (const deckReserved of [false, true]) {
      const faceup = isCardRestingFaceup({
        zone: cards[0].location.zone,
        position: cards[0].location.position,
        code: cards[0].code,
        deckReserved,
      });
      const pose = computeStaticCardPose(cards[0], {
        isMe: (c) => c === 0,
        handCount: 5,
        isCoarsePointer: false,
        deckReserved,
      });
      assert.equal(faceup, deckReserved);
      assert.equal(pose.ry === 0, faceup);
      assert.equal(pose.z, 7);
    }
  });

  it("常规态 syncIdleRestingPoseInPlace 绝不抢跑覆写 MZONE/SZONE 反转召唤 3D 翻面与攻守旋转起点", () => {
    const ctx = {
      isMe: (c: number) => c === 0,
      handCount: 5,
      isCoarsePointer: false,
      deckReserved: false,
    };

    // 1. 里侧守备怪兽（ry=180, rz=-90）反转召唤为表侧攻击（staticPose: ry=0, rz=0）：
    // React 先触发 syncCardStore 时，必须完整保留当前起点 ry=180, rz=-90，交由 callCardMove 插值驱动
    const liveMonsterPose = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.MZONE,
          sequence: 2,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
        },
      },
      ctx,
    );
    const flippedStaticPose = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.MZONE,
          sequence: 2,
          position: DUEL_CARD_POSITION.FACEUP_ATTACK,
        },
      },
      ctx,
    );
    assert.equal(liveMonsterPose.ry, 180);
    assert.equal(liveMonsterPose.rz, -90);
    assert.equal(flippedStaticPose.ry, 0);
    assert.equal(flippedStaticPose.rz, 0);

    const touchedMzone = syncIdleRestingPoseInPlace(
      liveMonsterPose,
      flippedStaticPose,
      {
        zone: DUEL_CARD_ZONE.MZONE,
        sequence: 2,
        isOverlay: false,
        stackIndex: 2,
        deckReservedChanged: false,
      },
    );
    assert.equal(touchedMzone, false);
    assert.equal(liveMonsterPose.ry, 180);
    assert.equal(liveMonsterPose.rz, -90);

    // 2. 魔陷区里侧盖卡发动翻开为表侧时，同样不得在 syncCardStore 中提前抹平 ry=180
    const liveSpellPose = computeStaticCardPose(
      {
        code: 5318639,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.SZONE,
          sequence: 2,
          position: DUEL_CARD_POSITION.FACEDOWN,
        },
      },
      ctx,
    );
    const faceupSpellPose = computeStaticCardPose(
      {
        code: 5318639,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.SZONE,
          sequence: 2,
          position: DUEL_CARD_POSITION.FACEUP,
        },
      },
      ctx,
    );
    const touchedSzone = syncIdleRestingPoseInPlace(
      liveSpellPose,
      faceupSpellPose,
      {
        zone: DUEL_CARD_ZONE.SZONE,
        sequence: 2,
        isOverlay: false,
        stackIndex: 2,
        deckReservedChanged: false,
      },
    );
    assert.equal(touchedSzone, false);
    assert.equal(liveSpellPose.ry, 180);

    // 3. 牌堆层级与天邪鬼卡组反转开关正常同步
    const gravePose = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.GRAVE,
          sequence: 1,
          position: DUEL_CARD_POSITION.FACEUP_ATTACK,
        },
      },
      ctx,
    );
    assert.equal(
      syncIdleRestingPoseInPlace(gravePose, gravePose, {
        zone: DUEL_CARD_ZONE.GRAVE,
        sequence: 4,
        isOverlay: false,
        stackIndex: 4,
        deckReservedChanged: false,
      }),
      true,
    );
    assert.equal(gravePose.zIndex, 4);

    const deckPose = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.DECK,
          sequence: 10,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
        },
      },
      ctx,
    );
    const reversedDeckStatic = computeStaticCardPose(
      {
        code: 46986414,
        location: {
          controller: 0,
          zone: DUEL_CARD_ZONE.DECK,
          sequence: 11,
          position: DUEL_CARD_POSITION.FACEDOWN_DEFENSE,
        },
      },
      { ...ctx, deckReserved: true },
    );
    assert.equal(deckPose.ry, 180);
    assert.equal(
      syncIdleRestingPoseInPlace(deckPose, reversedDeckStatic, {
        zone: DUEL_CARD_ZONE.DECK,
        sequence: 11,
        isOverlay: false,
        stackIndex: 11,
        deckReservedChanged: true,
      }),
      true,
    );
    assert.equal(deckPose.z, 11);
    assert.equal(deckPose.zIndex, 11);
    assert.equal(deckPose.ry, 0);
  });

  it("computeFocusFlashPulse 精确输出 0 -> 1 -> 0 余弦平滑强光脉冲包络", () => {
    assert.equal(computeFocusFlashPulse(0, 600), 0);
    assert.ok(Math.abs(computeFocusFlashPulse(150, 600) - 0.5) < 1e-9);
    assert.ok(Math.abs(computeFocusFlashPulse(300, 600) - 1) < 1e-9);
    assert.ok(Math.abs(computeFocusFlashPulse(450, 600) - 0.5) < 1e-9);
    assert.ok(Math.abs(computeFocusFlashPulse(600, 600) - 0) < 1e-9);
    assert.equal(computeFocusFlashPulse(100, 0), 0);
  });
});
