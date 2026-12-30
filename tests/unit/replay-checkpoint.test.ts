import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { proxy, ref, snapshot, subscribe } from "valtio";
import { subscribeKey } from "valtio/utils";

import type { CardMeta } from "../../src/api/cards.ts";
import type { ygopro } from "../../src/api/ocgcore/protocol.ts";
import type { CardType } from "../../src/stores/cardStore.ts";
import type { History } from "../../src/stores/historyStore.ts";
import type { HandResult } from "../../src/stores/matStore/types.ts";
import {
  captureBoardLayoutSnapshot,
  captureDuelCheckpoint,
  CHECKPOINT_STRIDE,
  computeCardsNeedingSpringSync,
  DuelCheckpointCache,
  type DuelStoreAdapter,
  flipReplayViewInPlace,
  formatPlayerHint,
  formatZoneHint,
  MAX_CHECKPOINT_CACHE_BYTES,
  mirrorReplayHistoryItem,
  reconcileDuelCheckpoint,
  ReplayHistoryLog,
  shouldCaptureCheckpoint,
} from "../../src/stores/plainDuelState.ts";
import {
  type ReplayCheckpointHooks,
  ReplayPlayback,
  type ReplayPlaybackState,
} from "../../src/stores/replayPlayback.ts";

const DECK = 0 as ygopro.CardZone;
const HAND = 1 as ygopro.CardZone;
const MZONE = 2 as ygopro.CardZone;
const SZONE = 3 as ygopro.CardZone;
const GRAVE = 4 as ygopro.CardZone;
const EXTRA = 6 as ygopro.CardZone;
const TZONE = 10 as ygopro.CardZone;
const FACEUP_ATTACK = 0 as ygopro.CardPosition;
const FACEDOWN_DEFENSE = 3 as ygopro.CardPosition;
const PLAYER_FIRST = 1;
const PLAYER_SECOND = 2;
const PHASE_MAIN1 = 3 as ygopro.StocGameMessage.MsgNewPhase.PhaseType;
const STATE_READY = 3 as ygopro.StocHsPlayerChange.State;
const HAND_ROCK = 1 as HandResult;
const HAND_SCISSOR = 2 as HandResult;
const HAND_PAPER = 3 as HandResult;
const OP_MOVE = 1 as History["operation"];
const OP_SUMMON = 6 as History["operation"];

function makeLoc(partial: Partial<ygopro.CardLocation>): ygopro.CardLocation {
  return {
    controller: partial.controller ?? 0,
    zone: partial.zone ?? DECK,
    sequence: partial.sequence ?? 0,
    position: partial.position ?? FACEUP_ATTACK,
    is_overlay: partial.is_overlay ?? false,
    overlay_sequence: partial.overlay_sequence ?? 0,
    ...(partial.revealed ? { revealed: true } : {}),
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
async function until(condition: () => boolean) {
  for (let attempt = 0; attempt < 2000; attempt++) {
    if (condition()) return;
    await tick();
  }
  assert.fail("回放状态未按预期收敛");
}

function fakeCardDb(code: number): CardMeta {
  if (code === 0) return { id: 0, data: {}, text: {} };
  return {
    id: code,
    data: {
      alias: 0,
      type: 0x11,
      atk: code === 89631139 ? 3000 : 1500,
      def: code === 89631139 ? 2500 : 1200,
      level: 8,
    },
    text: {
      name: code === 89631139 ? "青眼白龙" : `测试卡-${code}`,
      desc: "测试效果描述",
    },
  };
}

function createMockDuelWorld() {
  let game = 1;
  let swapped = false;

  const wrapMeta = (meta: CardMeta): CardMeta => ({
    id: meta.id,
    data: { ...meta.data },
    text: ref(meta.text),
  });

  const createCard = (card: CardType): CardType => {
    const t = proxy({
      ...card,
      meta: wrapMeta(card.meta),
      originalData: card.originalData ? { ...card.originalData } : undefined,
    });
    // 复现真实 genCard.ts 的同步 code 订阅行为，验证调和顺序不会被覆盖。
    subscribeKey(
      t,
      "code",
      (code) => {
        const next = fakeCardDb(code);
        t.meta = wrapMeta(next);
        t.originalData = { ...next.data };
      },
      true,
    );
    return t;
  };

  const cardStore = proxy({
    inner: [] as CardType[],
    invalidateIndex() {},
  });

  const matStore = proxy({
    selfType: PLAYER_FIRST,
    observerSide: 0,
    initInfo: {
      me: { life: 8000, deckSize: 40, extraSize: 15 },
      op: { life: 8000, deckSize: 40, extraSize: 15 },
      of(controller: number) {
        return matStore.isMe(controller)
          ? matStore.initInfo.me
          : matStore.initInfo.op;
      },
      set(controller: number, obj: Partial<{ life: number }>) {
        Object.assign(matStore.initInfo.of(controller), obj);
      },
    },
    chains: [] as ygopro.CardLocation[],
    attackMessage: null as ygopro.StocGameMessage.MsgAttack | null,
    attackDeclaration: null as {
      attackerUuid: string;
      targetUuid?: string;
      directAttack: boolean;
    } | null,
    chainCards: [] as DuelStoreAdapter["matStore"]["chainCards"],
    playerHints: {} as Record<number, Record<number, number>>,
    deckReserved: false,
    matchKill: undefined as number | undefined,
    waitingForPlayer: false,
    hint: { code: -1 } as DuelStoreAdapter["matStore"]["hint"],
    currentPlayer: 0,
    phase: {
      currentPhase: PHASE_MAIN1,
      command: null,
      enableBp: false,
      enableM2: false,
      enableEp: false,
    },
    unimplemented: 0,
    tossResult: undefined as string | undefined,
    handResults: {
      me: HAND_ROCK,
      op: HAND_SCISSOR,
      of(controller: number) {
        return matStore.isMe(controller)
          ? matStore.handResults.me
          : matStore.handResults.op;
      },
      set(controller: number, result: HandResult) {
        if (matStore.isMe(controller)) matStore.handResults.me = result;
        else matStore.handResults.op = result;
      },
    },
    duelEnd: false,
    turnCount: 1,
    isMe(controller: number): boolean {
      if (matStore.selfType === 1) return controller === 0;
      if (matStore.selfType === 2) return controller === 1;
      return controller % 2 === matStore.observerSide;
    },
  });

  const makeBlocks = (n: number) =>
    Array.from({ length: n }, () => ({
      interactivity: undefined as unknown,
      disabled: false,
      chainIndex: [] as number[],
    }));
  const dirtySlots = new Set<string>();
  const placeStore = proxy({
    inner: {
      [MZONE]: { me: makeBlocks(7), op: makeBlocks(7) },
      [SZONE]: { me: makeBlocks(8), op: makeBlocks(8) },
      [HAND]: { me: makeBlocks(100), op: makeBlocks(100) },
      [GRAVE]: { me: makeBlocks(100), op: makeBlocks(100) },
      [EXTRA]: { me: makeBlocks(100), op: makeBlocks(100) },
    } as DuelStoreAdapter["placeStore"]["inner"],
    reset() {
      for (const key of dirtySlots) {
        const [z, s, seq] = key.split(":");
        const block =
          placeStore.inner[Number(z)]?.[s as "me" | "op"]?.[Number(seq)];
        if (!block) continue;
        block.interactivity = undefined;
        block.disabled = false;
        block.chainIndex.length = 0;
      }
      dirtySlots.clear();
    },
    snapshotNonDefaultSlots() {
      const out = [];
      for (const key of dirtySlots) {
        const [z, s, seq] = key.split(":");
        const block =
          placeStore.inner[Number(z)]?.[s as "me" | "op"]?.[Number(seq)];
        if (!block || (!block.disabled && block.chainIndex.length === 0))
          continue;
        out.push({
          zone: Number(z),
          side: s as "me" | "op",
          sequence: Number(seq),
          disabled: block.disabled,
          chainIndex: [...block.chainIndex],
        });
      }
      return out;
    },
  });
  subscribe(
    placeStore.inner,
    (ops) => {
      for (const [, path] of ops) {
        if (path.length >= 3) {
          dirtySlots.add(
            `${String(path[0])}:${String(path[1])}:${String(path[2])}`,
          );
        }
      }
    },
    true,
  );

  const historyStore = proxy({
    historys: [] as DuelStoreAdapter["historyStore"]["historys"],
  });
  const roomStore = proxy({
    players: [
      {
        name: "先攻玩家",
        isMe: true,
        state: STATE_READY,
      },
      {
        name: "后攻玩家",
        isMe: false,
        state: STATE_READY,
      },
    ],
  });

  const adapter: DuelStoreAdapter = {
    cardStore,
    matStore,
    placeStore,
    historyStore,
    roomStore,
    getGame: () => game,
    setGame: (next) => {
      game = next;
    },
    getSwapped: () => swapped,
    hintZones: () => [],
    fetchCard: fakeCardDb,
    wrapMeta,
    createCard,
  };

  // 初始化 136 张标准卡组（双方 40 主 + 15 额外 + 13 Token）
  let seqId = 0;
  for (const controller of [0, 1]) {
    for (const [zone, count, isToken] of [
      [DECK, 40, false],
      [EXTRA, 15, false],
      [TZONE, 13, true],
    ] as const) {
      for (let seq = 0; seq < count; seq++) {
        cardStore.inner.push(
          createCard({
            uuid: `card-${++seqId}`,
            code: 0,
            meta: { id: 0, data: {}, text: {} },
            location: makeLoc({
              controller,
              zone,
              sequence: seq,
              position: FACEDOWN_DEFENSE,
            }),
            counters: {},
            idleInteractivities: [],
            isToken,
            targeted: false,
            selectInfo: { selectable: false, selected: false },
            status: 0,
          }),
        );
      }
    }
  }

  return {
    adapter,
    cardStore,
    matStore,
    placeStore,
    historyStore,
    roomStore,
    setSwapped: (v: boolean) => {
      swapped = v;
    },
    getGame: () => game,
  };
}

test("64 帧周期与回合节点快照策略及 < 600 KiB 硬预算淘汰", () => {
  assert.equal(CHECKPOINT_STRIDE, 64);
  assert.equal(shouldCaptureCheckpoint(0, "start"), true);
  assert.equal(shouldCaptureCheckpoint(12, "new_turn"), true);
  assert.equal(shouldCaptureCheckpoint(64, "move"), true);
  assert.equal(shouldCaptureCheckpoint(65, "move"), false);

  const world = createMockDuelWorld();
  const historyLog = new ReplayHistoryLog();
  const cache = new DuelCheckpointCache(MAX_CHECKPOINT_CACHE_BYTES);

  // 模拟超长 4096 帧对局录制 65 份全盘 136 张卡快照，硬性校验总内存 < 600 KiB
  for (let i = 0; i <= 4096; i += 64) {
    const msg = i === 0 ? "start" : i % 128 === 0 ? "new_turn" : "move";
    const cp = captureDuelCheckpoint(world.adapter, i, msg, historyLog);
    cache.set(cp);
    assert.ok(
      cache.bytes <= MAX_CHECKPOINT_CACHE_BYTES,
      `第 ${i} 帧后缓存字节 ${cache.bytes} 超出 600 KiB 预算`,
    );
  }
  // 第 0 帧（start pinned）与最新帧 4096 必须保留，且二分查找精准命中
  assert.equal(cache.get(0)?.index, 0);
  assert.equal(cache.get(4096)?.index, 4096);
  const nearest = cache.findNearest(2050);
  assert.ok(nearest && nearest.index <= 2050);
});

test("原地 UUID 稳定复用 Diff 调和保留改名、加攻、指示物、关联关系且零卸载", () => {
  const world = createMockDuelWorld();
  const historyLog = new ReplayHistoryLog();
  const { cardStore, matStore, placeStore, historyStore } = world;

  // 在第 64 帧构造复杂场上状态：青眼白龙加攻 + 改名 + 指示物 + 回合提示 + 装备对象 + 连锁 + 禁用格
  const dragon = cardStore.inner[0];
  const equip = cardStore.inner[1];
  const enemy = cardStore.inner[68];
  dragon.code = 89631139;
  dragon.location = makeLoc({
    controller: 0,
    zone: MZONE,
    sequence: 2,
    position: FACEUP_ATTACK,
  });
  dragon.meta.data.atk = 3800; // 临时加攻 800（originalData.atk 仍为 3000）
  dragon.meta.data.alias = 1000001; // 效果改名
  dragon.counters = { 0x1: 3 };
  dragon.hint = { type: 1, value: 4 };
  dragon.descriptionHints = { 16000016: 2 };
  dragon.targeted = true;

  equip.code = 1000002;
  equip.location = makeLoc({
    controller: 0,
    zone: SZONE,
    sequence: 2,
    position: FACEUP_ATTACK,
  });
  equip.equipTarget = dragon.uuid;
  equip.effectTargets = [enemy.uuid];

  matStore.initInfo.me.life = 6200;
  matStore.initInfo.op.life = 4500;
  matStore.turnCount = 3;
  matStore.chains.push(makeLoc(dragon.location));
  matStore.chainCards.push({
    code: 89631139,
    controller: 0,
    solved: false,
    cardUuid: dragon.uuid,
    targets: [enemy.uuid],
    negated: "effect",
  });
  matStore.playerHints[1] = { 16000016: 1 };
  placeStore.inner[MZONE].me[2].chainIndex.push(1);
  placeStore.inner[SZONE].op[0].disabled = true;
  historyStore.historys.push({
    card: 89631139,
    opponent: false,
    operation: OP_SUMMON,
  });

  const cp64 = captureDuelCheckpoint(world.adapter, 64, "move", historyLog);
  const originalRefs = cardStore.inner.slice();

  // 继续演进：把青眼白龙送墓、改血量、清连锁、换禁用格、追加新历史
  dragon.code = 0;
  dragon.location = makeLoc({
    controller: 0,
    zone: GRAVE,
    sequence: 0,
    position: FACEUP_ATTACK,
  });
  dragon.counters = {};
  dragon.hint = undefined;
  dragon.descriptionHints = undefined;
  equip.equipTarget = undefined;
  equip.effectTargets = [];
  matStore.initInfo.me.life = 1200;
  matStore.chainCards = [];
  matStore.chains = [];
  matStore.playerHints = {};
  placeStore.reset();
  placeStore.inner[MZONE].me[4].disabled = true;
  historyStore.historys.push({
    card: 1000002,
    opponent: true,
    operation: OP_MOVE,
  });

  // 回退原地 Diff 调和回第 64 帧！
  const beforeLayout = captureBoardLayoutSnapshot(
    cardStore.inner,
    matStore.deckReserved,
  );
  const stats = reconcileDuelCheckpoint(world.adapter, cp64, false, historyLog);
  const afterLayout = captureBoardLayoutSnapshot(
    cardStore.inner,
    matStore.deckReserved,
  );

  // 全部 136 张卡 UUID 100% 原地复用，数组内代理实例完全保持不变（不卸载任何 React <Card>）
  assert.equal(stats.reusedUuids, 136);
  assert.equal(stats.createdCards, 0);
  assert.equal(stats.removedCards, 0);
  for (let i = 0; i < 136; i++) {
    assert.equal(cardStore.inner[i], originalRefs[i]);
  }

  // 验证 subscribeKey("code") 绝未覆盖加攻与改名，所有状态 100% 精准还原
  assert.equal(dragon.code, 89631139);
  assert.equal(dragon.meta.text.name, "青眼白龙");
  assert.equal(dragon.meta.data.atk, 3800);
  assert.equal(dragon.originalData?.atk, 3000);
  assert.equal(dragon.meta.data.alias, 1000001);
  assert.deepEqual({ ...dragon.counters }, { 1: 3 });
  assert.deepEqual(dragon.hint, { type: 1, value: 4 });
  assert.deepEqual(dragon.descriptionHints, { 16000016: 2 });
  assert.equal(dragon.location.zone, MZONE);
  assert.equal(equip.equipTarget, dragon.uuid);
  assert.deepEqual([...(equip.effectTargets ?? [])], [enemy.uuid]);
  assert.equal(matStore.initInfo.me.life, 6200);
  assert.equal(matStore.chainCards.length, 1);
  assert.equal(matStore.chainCards[0].negated, "effect");
  assert.deepEqual([...placeStore.inner[MZONE].me[2].chainIndex], [1]);
  assert.equal(placeStore.inner[SZONE].op[0].disabled, true);
  assert.equal(placeStore.inner[MZONE].me[4].disabled, false);
  assert.equal(historyStore.historys.length, 1);

  // 只有变动卡片进入弹簧同步队列，其余 135 张静止牌无需无效同步
  const changedUuids = computeCardsNeedingSpringSync(
    beforeLayout,
    afterLayout,
    cardStore.inner,
    false,
  );
  assert.deepEqual(changedUuids, [dragon.uuid]);
});

test("第 64 帧恢复时重新计时，换视角后区域文字、历史和额外怪兽区代表格一致", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  const { adapter, matStore, historyStore } = createMockDuelWorld();
  const history = new ReplayHistoryLog();
  const rawHint = {
    rawHintType: 11,
    rawHintData: 1 | (1 << 5) | (1 << 22),
    rawHintPlayer: 0,
  };
  const first = { controller: 0, zone: MZONE, sequence: 0 };
  const left = { controller: 0, zone: MZONE, sequence: 5 };
  const right = { controller: 1, zone: MZONE, sequence: 6 };
  adapter.hintZones = (data, player) => {
    assert.equal(data, rawHint.rawHintData);
    assert.equal(player, 0);
    return [first, left, right];
  };
  const text = "选择区域：我方怪兽区 1、我方额外怪兽区 1";
  matStore.hint = {
    code: -1,
    rawHint,
    rawHintText: text,
    esHint: "我方" + text,
    zones: [first, left],
    zoneHint: rawHint,
    zoneHintAt: Date.now(),
  };
  historyStore.historys.push({
    card: 0,
    player: 0,
    opponent: false,
    operation: 10,
    text,
    rawHint,
  });
  const cp = captureDuelCheckpoint(adapter, 64, "hint", history);
  t.mock.timers.tick(8000);
  matStore.hint.zones = [];
  reconcileDuelCheckpoint(adapter, cp, true, history);
  const flipped = "选择区域：对方怪兽区 1、我方额外怪兽区 2";
  assert.equal(matStore.hint.zoneHintAt, 9000);
  assert.deepEqual(matStore.hint.zones, [first, right]);
  assert.equal(matStore.hint.esHint, "对方" + flipped);
  assert.equal(historyStore.historys[0].text, flipped);
  assert.equal(historyStore.historys[0].opponent, true);
  reconcileDuelCheckpoint(adapter, cp, false, history);
  assert.equal(matStore.hint.esHint, "我方" + text);
  assert.equal(historyStore.historys[0].text, text);
  assert.equal(cp.mat.hint.zoneHintAt, 1000);
  t.mock.timers.tick(1600);
  const expired = captureDuelCheckpoint(adapter, 128, "move", history);
  reconcileDuelCheckpoint(adapter, expired, false, history);
  assert.equal(matStore.hint.zoneHintAt, undefined);
  matStore.hint.zoneHintAt = Date.now();
  matStore.hint.zones = [];
  const cleared = captureDuelCheckpoint(adapter, 192, "move", history);
  reconcileDuelCheckpoint(adapter, cleared, true, history);
  assert.deepEqual(matStore.hint.zones, []);
  assert.equal(matStore.hint.zoneHintAt, undefined);
});

test("跨过快照还原待结算的 match_kill 卡号和当前帧协议详情，空快照清除残留", () => {
  const { adapter, matStore } = createMockDuelWorld();
  const history = new ReplayHistoryLog();
  const start = captureDuelCheckpoint(adapter, 0, "start", history);
  matStore.matchKill = 89631139;
  matStore.hint.detailCardCode = 46986414;
  const cp = captureDuelCheckpoint(adapter, 64, "hint", history);
  reconcileDuelCheckpoint(adapter, start, false, history);
  assert.equal(matStore.matchKill, undefined);
  assert.equal(matStore.hint.detailCardCode, undefined);
  reconcileDuelCheckpoint(adapter, cp, true, history);
  assert.equal(matStore.matchKill, 89631139);
  assert.equal(matStore.hint.detailCardCode, 46986414);
});

test("swapView 跨视角原地调和正确镜像翻转血量、格子、历史归属与视角，且双向可逆", () => {
  const world = createMockDuelWorld();
  const historyLog = new ReplayHistoryLog();
  const { matStore, placeStore, historyStore, roomStore } = world;

  matStore.initInfo.me.life = 7500;
  matStore.initInfo.op.life = 3200;
  matStore.handResults.me = HAND_PAPER;
  matStore.handResults.op = HAND_ROCK;
  placeStore.inner[MZONE].me[1].disabled = true;
  placeStore.inner[SZONE].op[3].chainIndex.push(2);
  historyStore.historys.push({
    card: 89631139,
    opponent: false,
    operation: OP_SUMMON,
  });

  const cp = captureDuelCheckpoint(world.adapter, 64, "new_turn", historyLog);

  // 切换到 swapped = true
  world.setSwapped(true);
  reconcileDuelCheckpoint(world.adapter, cp, true, historyLog);
  assert.equal(matStore.selfType, PLAYER_SECOND);
  assert.equal(matStore.initInfo.me.life, 3200);
  assert.equal(matStore.initInfo.op.life, 7500);
  assert.equal(matStore.handResults.me, HAND_ROCK);
  assert.equal(matStore.handResults.op, HAND_PAPER);
  assert.equal(placeStore.inner[MZONE].me[1].disabled, false);
  assert.equal(placeStore.inner[MZONE].op[1].disabled, true);
  assert.deepEqual([...placeStore.inner[SZONE].me[3].chainIndex], [2]);
  assert.deepEqual([...placeStore.inner[SZONE].op[3].chainIndex], []);
  assert.equal(historyStore.historys[0].opponent, true);
  assert.equal(roomStore.players[0]?.isMe, false);
  assert.equal(roomStore.players[1]?.isMe, true);

  // 切回 swapped = false，完全复原
  world.setSwapped(false);
  reconcileDuelCheckpoint(world.adapter, cp, false, historyLog);
  assert.equal(matStore.selfType, PLAYER_FIRST);
  assert.equal(matStore.initInfo.me.life, 7500);
  assert.equal(matStore.initInfo.op.life, 3200);
  assert.equal(placeStore.inner[MZONE].me[1].disabled, true);
  assert.deepEqual([...placeStore.inner[SZONE].op[3].chainIndex], [2]);
  assert.equal(historyStore.historys[0].opponent, false);
});

test("暂停牌面原地换边与同一消息的快照恢复一致，卡片和协议位置保持原引用", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  for (const selfType of [PLAYER_FIRST, 3]) {
    const world = createMockDuelWorld();
    const {
      adapter,
      cardStore,
      matStore,
      placeStore,
      historyStore,
      roomStore,
    } = world;
    const mate = createMockDuelWorld();
    const log = new ReplayHistoryLog();
    matStore.selfType = selfType;
    matStore.initInfo.me.life = 7600;
    matStore.initInfo.op.life = 2900;
    matStore.handResults.op = HAND_PAPER;
    placeStore.inner[MZONE].me[0].disabled = true;
    placeStore.inner[SZONE].op[2].chainIndex.push(1);
    const rawHint = { rawHintType: 11, rawHintData: 1, rawHintPlayer: 0 };
    const zones = [
      { controller: 0, zone: MZONE, sequence: 5 },
      { controller: 1, zone: MZONE, sequence: 6 },
    ];
    adapter.hintZones = mate.adapter.hintZones = () => zones;
    const { text } = formatZoneHint(zones, matStore.isMe);
    matStore.hint = {
      code: -1,
      zones: zones.slice(0, 1),
      rawHint,
      zoneHint: rawHint,
      zoneHintAt: Date.now(),
      rawHintText: text,
      esHint: formatPlayerHint(true, text),
    };
    historyStore.historys.push({
      card: 0,
      player: 0,
      opponent: false,
      operation: 10,
      text,
      rawHint,
    });
    const card = cardStore.inner[0];
    const original = cardStore.inner;
    const location = card.location;
    matStore.chainCards = [
      { code: card.code, controller: 0, solved: false, cardUuid: card.uuid },
    ];
    matStore.attackDeclaration = {
      attackerUuid: card.uuid,
      targetUuid: cardStore.inner[1].uuid,
      directAttack: false,
    };
    const cp = captureDuelCheckpoint(adapter, 64, "hint", log);
    const reverseHistory = historyStore.historys.map((item) =>
      mirrorReplayHistoryItem(
        item,
        adapter.hintZones,
        (controller) => controller === 1,
      ),
    );
    world.setSwapped(true);
    mate.setSwapped(true);
    assert.equal(flipReplayViewInPlace(adapter, reverseHistory), true);
    reconcileDuelCheckpoint(mate.adapter, cp, true, log);
    const ours = captureDuelCheckpoint(adapter, 64, "hint", log);
    const expected = captureDuelCheckpoint(mate.adapter, 64, "hint", log);
    assert.deepEqual(ours.mat, expected.mat);
    assert.deepEqual(ours.cards, expected.cards);
    assert.deepEqual(
      snapshot(placeStore.inner),
      snapshot(mate.placeStore.inner),
    );
    assert.deepEqual(
      snapshot(historyStore.historys),
      snapshot(mate.historyStore.historys),
    );
    assert.deepEqual(
      snapshot(roomStore.players),
      snapshot(mate.roomStore.players),
    );
    assert.equal(cardStore.inner, original);
    assert.equal(cardStore.inner[0].location, location);
    matStore.tossResult = "旧录像中的相对席位掷骰文字";
    assert.equal(flipReplayViewInPlace(adapter, reverseHistory), false);
    assert.equal(matStore.isMe(1), true);
    matStore.tossResult = undefined;
    t.mock.timers.tick(1600);
    assert.equal(flipReplayViewInPlace(adapter, reverseHistory), false);
  }
});

test("ReplayPlayback 命中 64 帧快照后仅增量执行 0~63 帧且同局不卸载决斗盘", async (t: TestContext) => {
  const total = 200;
  const messages = Array.from({ length: total }, (_, i) =>
    i === 0 ? "start" : i === 50 || i === 150 ? "new_turn" : "move",
  );

  const state = proxy<ReplayPlaybackState>({
    isReplay: false,
    paused: false,
    waiting: false,
    currentIndex: -1,
    total: 0,
    seeking: false,
    rebuilding: false,
    renderPending: false,
    ended: false,
    speed: 1,
    swapped: false,
    revision: 0,
    keyframes: [],
    turns: [],
  });
  const presentation = { seeking: false, speed: 1 };
  const playback = new ReplayPlayback(state, presentation, tick);
  playback.begin();
  playback.setTimeline(messages);

  // 模拟轻量状态与 Checkpoint 录制/恢复钩子
  let boardState: number[] = [];
  const snapshots = new Map<number, number[]>();
  const dispatchedDuringSeek: number[] = [];
  const rebuildingObserved: boolean[] = [];
  let reconcileCalls = 0;

  const hooks: ReplayCheckpointHooks = {
    afterDispatch: (index, msg) => {
      if (shouldCaptureCheckpoint(index, msg)) {
        snapshots.set(index, boardState.slice());
      }
    },
    prepareSeek: (target) => {
      let best = -1;
      for (const idx of snapshots.keys()) {
        if (idx <= target && idx > best) best = idx;
      }
      if (best < 0) {
        return { checkpointIndex: -1, inPlace: false, restore: () => {} };
      }
      return {
        checkpointIndex: best,
        inPlace: true,
        restore: () => {
          boardState = snapshots.get(best)!.slice();
        },
      };
    },
    afterSeekReconcile: async (inPlace) => {
      if (inPlace) reconcileCalls++;
    },
    clear: () => snapshots.clear(),
  };

  let resetCount = 0;
  const session = playback.open(
    total,
    () => {
      resetCount++;
      boardState = [];
    },
    hooks,
  );
  t.after(() => session.close());

  const unsub = subscribe(
    state,
    () => {
      if (state.seeking) rebuildingObserved.push(state.rebuilding);
    },
    true,
  );
  t.after(unsub);

  let trackingSeek = false;
  const running = session.execute(async (index) => {
    await playback.handleMessage(
      messages[index],
      async () => {
        if (trackingSeek) dispatchedDuringSeek.push(index);
        boardState.push(index);
      },
      session.isClosed,
    );
  });

  // 先自然播到结尾，沿途自动建立 0 / 50 / 64 / 128 / 150 / 192 等快照
  await until(() => state.ended);
  assert.equal(boardState.length, total);
  assert.ok(snapshots.has(0));
  assert.ok(snapshots.has(64));
  assert.ok(snapshots.has(128));
  assert.ok(snapshots.has(150));
  assert.ok(snapshots.has(192));

  // 1) 回退到 195：应命中 Checkpoint@192，仅增量重放 193, 194, 195 共 3 帧，且 rebuilding 全程 false！
  trackingSeek = true;
  dispatchedDuringSeek.length = 0;
  rebuildingObserved.length = 0;
  const s1 = playback.seek(195);
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await s1, true);
  assert.deepEqual(dispatchedDuringSeek, [193, 194, 195]);
  assert.equal(boardState.length, 196);
  assert.equal(boardState.at(-1), 195);
  assert.equal(resetCount, 0);
  assert.equal(reconcileCalls, 1);
  assert.equal(rebuildingObserved.includes(true), false);

  // 2) 精准命中 Checkpoint@128：0 帧增量重放，依然经过原地调和与渲染确认
  dispatchedDuringSeek.length = 0;
  const s2 = playback.seek(128);
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await s2, true);
  assert.deepEqual(dispatchedDuringSeek, []);
  assert.equal(boardState.length, 129);
  assert.equal(state.currentIndex, 128);
  assert.equal(reconcileCalls, 2);

  // 3) nextTurn 从 128 跳到 150（精准命中 new_turn 快照）：0 帧重放，瞬时抵达
  dispatchedDuringSeek.length = 0;
  const s3 = playback.nextTurn();
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await s3, true);
  assert.equal(state.currentIndex, 150);
  assert.deepEqual(dispatchedDuringSeek, []);

  // 4) swapView 保持在 150 帧且翻转视角，命中快照瞬时完成
  dispatchedDuringSeek.length = 0;
  const s4 = playback.swapView();
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await s4, true);
  assert.equal(state.swapped, true);
  assert.equal(state.currentIndex, 150);
  assert.deepEqual(dispatchedDuringSeek, []);

  // 5) previous() 从 150 回退到 149：命中 Checkpoint@128，仅增量重放 129..149（21 帧）
  dispatchedDuringSeek.length = 0;
  const s5 = playback.previous();
  await until(() => state.renderPending);
  playback.finishRender(state.revision);
  assert.equal(await s5, true);
  assert.equal(state.currentIndex, 149);
  assert.equal(dispatchedDuringSeek.length, 21);
  assert.equal(dispatchedDuringSeek[0], 129);
  assert.equal(dispatchedDuringSeek.at(-1), 149);

  session.close();
  await running;
});

test("槽位复用导致的 UUID 重映射同步修正装备、持续对象、连锁与攻击宣言引用", () => {
  const world = createMockDuelWorld();
  const historyLog = new ReplayHistoryLog();
  const { cardStore, matStore } = world;

  const host = cardStore.inner[0];
  const spell = cardStore.inner[1];
  const target = cardStore.inner[68];
  host.code = 89631139;
  host.location = makeLoc({
    controller: 0,
    zone: MZONE,
    sequence: 0,
    position: FACEUP_ATTACK,
  });
  spell.code = 1000002;
  spell.location = makeLoc({
    controller: 0,
    zone: SZONE,
    sequence: 0,
    position: FACEUP_ATTACK,
  });
  spell.equipTarget = host.uuid;
  spell.effectTargets = [target.uuid];
  matStore.chainCards.push({
    code: 89631139,
    controller: 0,
    solved: false,
    cardUuid: host.uuid,
    targets: [target.uuid],
  });
  matStore.attackDeclaration = {
    attackerUuid: host.uuid,
    targetUuid: target.uuid,
    directAttack: false,
  };

  const cp = captureDuelCheckpoint(world.adapter, 64, "move", historyLog);

  // 模拟一次重置后场上有同数量但全新 UUID 的已挂载卡片
  for (let i = 0; i < cardStore.inner.length; i++) {
    cardStore.inner[i].uuid = `mounted-new-${i}`;
  }

  const stats = reconcileDuelCheckpoint(world.adapter, cp, false, historyLog);
  // 全部通过槽位/池原地复用，不新建也不卸载任何卡片，并完成 UUID 关系重映射
  assert.equal(stats.remappedUuids, 136);
  assert.equal(stats.createdCards, 0);
  assert.equal(stats.removedCards, 0);

  const restoredHost = cardStore.inner.find(
    (c) => c.location.zone === MZONE && c.location.sequence === 0,
  )!;
  const restoredSpell = cardStore.inner.find(
    (c) => c.location.zone === SZONE && c.location.sequence === 0,
  )!;
  const restoredTarget = cardStore.inner[68];
  assert.equal(restoredSpell.equipTarget, restoredHost.uuid);
  assert.deepEqual(
    [...(restoredSpell.effectTargets ?? [])],
    [restoredTarget.uuid],
  );
  assert.equal(matStore.chainCards[0].cardUuid, restoredHost.uuid);
  assert.deepEqual(
    [...(matStore.chainCards[0].targets ?? [])],
    [restoredTarget.uuid],
  );
  assert.equal(matStore.attackDeclaration?.attackerUuid, restoredHost.uuid);
  assert.equal(matStore.attackDeclaration?.targetUuid, restoredTarget.uuid);
});
