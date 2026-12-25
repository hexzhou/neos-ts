import assert from "node:assert/strict";
import { test } from "node:test";

import { YgoProPacket } from "../../src/api/ocgcore/ocgAdapter/packet.ts";
import {
  MSG_ANNOUNCE_CARD,
  MSG_ATTACK,
  MSG_CONFIRM_CARDS,
  MSG_DRAW,
  MSG_HINT,
  MSG_MOVE,
  MSG_NEW_PHASE,
  MSG_NEW_TURN,
  MSG_SELECT_BATTLE_CMD,
  MSG_SELECT_CARD,
  MSG_SELECT_CHAIN,
  MSG_SELECT_IDLE_CMD,
  MSG_SELECT_OPTION,
  MSG_SELECT_PLACE,
  MSG_START,
  MSG_UPDATE_DATA,
  MSG_WAITING,
  MSG_WIN,
  STOC_CHANGE_SIDE,
  STOC_CHAT,
  STOC_DUEL_END,
  STOC_ERROR_MSG,
  STOC_GAME_MSG,
  STOC_REPLAY,
  STOC_SELECT_HAND,
  STOC_SELECT_TP,
  STOC_TIME_LIMIT,
} from "../../src/api/ocgcore/ocgAdapter/protoDecl.ts";
import {
  attachLookahead,
  computeBarrierFoldedDelayMs,
  computeBarrierSettleMs,
  computeTimeScale,
  detachLookahead,
  getLiveLookaheadPressure,
  getLiveTimeScale,
  hasLivePendingBarrier,
  isAnimPacket,
  isBarrierPacket,
  isChatPacket,
  isTimeLimitPacket,
  MAX_BARRIER_LAG_MS,
  PacketLookaheadQueue,
  subscribeBarrierArrived,
} from "../../src/infra/packetLookahead.ts";
import { remainingTime } from "../../src/stores/matStore/clock.ts";

const stoc = (proto: number, ...payload: number[]) =>
  new YgoProPacket(payload.length + 1, proto, Uint8Array.from(payload));

const game = (opcode: number, ...rest: number[]) =>
  stoc(STOC_GAME_MSG, opcode, ...rest);

test("精准识别旁路快车道包、交互栅栏包与演出动画包", () => {
  assert.equal(isTimeLimitPacket(stoc(STOC_TIME_LIMIT, 0, 180, 0)), true);
  assert.equal(isChatPacket(stoc(STOC_CHAT, 0, 0, 0, 0)), true);
  assert.equal(isBarrierPacket(stoc(STOC_TIME_LIMIT, 0, 180, 0)), false);
  assert.equal(isBarrierPacket(stoc(STOC_CHAT, 0, 0, 0, 0)), false);

  // 顶层 STOC 栅栏与 GAME_MSG 交互/确认/胜负栅栏
  for (const packet of [
    stoc(STOC_DUEL_END),
    stoc(STOC_CHANGE_SIDE),
    stoc(STOC_ERROR_MSG),
    stoc(STOC_SELECT_HAND),
    stoc(STOC_SELECT_TP),
    game(MSG_WIN),
    game(MSG_SELECT_IDLE_CMD),
    game(MSG_SELECT_BATTLE_CMD),
    game(MSG_SELECT_CHAIN),
    game(MSG_SELECT_CARD),
    game(MSG_SELECT_OPTION),
    game(MSG_SELECT_PLACE),
    game(MSG_CONFIRM_CARDS),
    game(MSG_ANNOUNCE_CARD),
    game(13), // MSG_SELECT_YESNO
    game(132), // MSG_ROCK_PAPER_SCISSORS
  ]) {
    assert.equal(
      isBarrierPacket(packet),
      true,
      `proto=${packet.proto} op=${packet.exData[0]}`,
    );
  }

  // 动画包 vs 非动画同步包
  for (const anim of [
    game(MSG_START),
    game(MSG_DRAW),
    game(MSG_MOVE),
    game(MSG_NEW_PHASE),
    game(MSG_ATTACK),
    game(70), // MSG_CHAINING
    game(111), // MSG_BATTLE
  ]) {
    assert.equal(isAnimPacket(anim), true);
  }
  for (const nonAnim of [
    game(MSG_UPDATE_DATA),
    game(MSG_HINT),
    game(MSG_WAITING),
    game(MSG_NEW_TURN),
    stoc(STOC_REPLAY, 1, 2, 3),
  ]) {
    assert.equal(isAnimPacket(nonAnim), false);
    assert.equal(isBarrierPacket(nonAnim), false);
  }
});

test("三档时间缩放严格符合无积压 1.0、积压平滑提速与 Prompt Barrier 冲刺公式", () => {
  // 档位 1：无积压、无栅栏
  assert.deepEqual(
    computeTimeScale({
      pendingAnimPackets: 0,
      packetsBeforeBarrier: 0,
      animPacketsBeforeBarrier: 0,
      hasPendingBarrier: false,
      barrierWaitMs: 0,
    }),
    { tier: 1, timeScale: 1.0 },
  );
  assert.deepEqual(
    computeTimeScale({
      pendingAnimPackets: 1,
      packetsBeforeBarrier: 0,
      animPacketsBeforeBarrier: 0,
      hasPendingBarrier: false,
      barrierWaitMs: 0,
    }),
    { tier: 1, timeScale: 1.0 },
  );

  // 档位 2：无栅栏且积压 >= 2 包 -> min(3.0, 1.0 + 0.35 * (N - 1))
  const tier2Cases: [number, number][] = [
    [2, 1.35],
    [3, 1.7],
    [5, 2.4],
    [7, 3.0],
    [20, 3.0],
  ];
  for (const [pending, expected] of tier2Cases) {
    const res = computeTimeScale({
      pendingAnimPackets: pending,
      packetsBeforeBarrier: 0,
      animPacketsBeforeBarrier: 0,
      hasPendingBarrier: false,
      barrierWaitMs: 0,
    });
    assert.equal(res.tier, 2);
    assert.ok(
      Math.abs(res.timeScale - expected) < 1e-9,
      `pending=${pending} got=${res.timeScale}`,
    );
  }

  // 档位 3：交互栅栏 -> clamp(K * 200 / max(40, 220 - barrierWaitMs), 2.5, 8.0)
  assert.equal(MAX_BARRIER_LAG_MS, 220);
  const b1 = computeTimeScale({
    pendingAnimPackets: 1,
    packetsBeforeBarrier: 1,
    animPacketsBeforeBarrier: 1,
    hasPendingBarrier: true,
    barrierWaitMs: 0,
  });
  assert.deepEqual(b1, { tier: 3, timeScale: 2.5 });

  const b2 = computeTimeScale({
    pendingAnimPackets: 3,
    packetsBeforeBarrier: 3,
    animPacketsBeforeBarrier: 3,
    hasPendingBarrier: true,
    barrierWaitMs: 20,
  });
  assert.equal(b2.tier, 3);
  assert.ok(Math.abs(b2.timeScale - 600 / 200) < 1e-9);

  const b3 = computeTimeScale({
    pendingAnimPackets: 2,
    packetsBeforeBarrier: 2,
    animPacketsBeforeBarrier: 2,
    hasPendingBarrier: true,
    barrierWaitMs: 180, // max(40, 220 - 180) = 40 => 400 / 40 = 10 => clamp 8.0
  });
  assert.deepEqual(b3, { tier: 3, timeScale: 8.0 });

  const b4 = computeTimeScale({
    pendingAnimPackets: 1,
    packetsBeforeBarrier: 1,
    animPacketsBeforeBarrier: 1,
    hasPendingBarrier: true,
    barrierWaitMs: 500, // 远超 220ms，budget 保底 40ms => 200 / 40 = 5.0
  });
  assert.deepEqual(b4, { tier: 3, timeScale: 5.0 });
});

test("前瞻队列精确追踪积压与栅栏生命周期，并在中途栅栏抵达时广播收尾信号", () => {
  let clock = 1000;
  const queue = new PacketLookaheadQueue(() => clock);
  const signals: number[] = [];
  queue.onBarrierArrived((pressure) => signals.push(pressure.timeScale));

  // 单包进入并开始执行：档位 1，无栅栏信号
  const move1 = game(MSG_MOVE);
  queue.enqueue([move1], clock);
  queue.beginDispatch(move1);
  assert.equal(queue.getPressure().tier, 1);
  assert.equal(queue.getPressure().timeScale, 1.0);
  assert.equal(signals.length, 0);

  // 追加两个动画包：切入档位 2（pendingAnimPackets = 3 => 1.7x）
  const move2 = game(MSG_MOVE);
  const draw1 = game(MSG_DRAW);
  queue.enqueue([move2, draw1], clock);
  const p2 = queue.getPressure();
  assert.equal(p2.tier, 2);
  assert.equal(p2.pendingAnimPackets, 3);
  assert.ok(Math.abs(p2.timeScale - 1.7) < 1e-9);
  assert.equal(signals.length, 0);

  // 中途交互栅栏包抵达：立刻触发 onBarrierArrived，进入档位 3
  clock = 1050;
  const prompt = game(MSG_SELECT_IDLE_CMD);
  queue.enqueue([prompt], clock);
  assert.equal(signals.length, 1);
  assert.ok(signals[0] >= 2.5);
  const p3 = queue.getPressure(1150);
  assert.equal(p3.tier, 3);
  assert.equal(p3.hasPendingBarrier, true);
  assert.equal(p3.packetsBeforeBarrier, 3);
  assert.equal(p3.animPacketsBeforeBarrier, 3);
  assert.equal(p3.barrierWaitMs, 100);
  assert.ok(Math.abs(p3.timeScale - 600 / 120) < 1e-9);

  // 逐个消化前置包后，轮到交互栅栏包自身开始执行时自动退出档位 3
  queue.endDispatch(move1);
  queue.beginDispatch(move2);
  assert.equal(queue.getPressure(1150).packetsBeforeBarrier, 2);
  queue.endDispatch(move2);
  queue.beginDispatch(draw1);
  assert.equal(queue.getPressure(1150).packetsBeforeBarrier, 1);
  queue.endDispatch(draw1);

  queue.beginDispatch(prompt);
  const atPrompt = queue.getPressure(1160);
  assert.equal(atPrompt.hasPendingBarrier, false);
  assert.equal(atPrompt.tier, 1);
  assert.equal(atPrompt.timeScale, 1.0);
  queue.endDispatch(prompt);
  assert.equal(queue.hasWorkAhead(), false);
});

test("在途弹簧收尾时长与空等折叠严格受 45ms / 30ms 上限约束", () => {
  assert.equal(computeBarrierSettleMs(0), 0);
  assert.equal(computeBarrierSettleMs(30), 10);
  assert.equal(computeBarrierSettleMs(90), 30);
  assert.equal(computeBarrierSettleMs(135), 45);
  assert.equal(computeBarrierSettleMs(600), 45);

  assert.equal(computeBarrierFoldedDelayMs(1000), 30);
  assert.equal(computeBarrierFoldedDelayMs(18), 18);
  assert.equal(computeBarrierFoldedDelayMs(-5), 0);
});

test("全局活跃联机队列支持解绑隔离（回放态恒 1.0）且旧连接断开不误伤新连接", (t) => {
  t.after(() => detachLookahead());
  const connA = { id: "A" };
  const connB = { id: "B" };
  let barrierCount = 0;
  const unsub = subscribeBarrierArrived(() => {
    barrierCount++;
  });
  t.after(unsub);

  const qA = attachLookahead(connA, () => 2000);
  const m1 = game(MSG_MOVE);
  qA.enqueue([m1, game(MSG_SELECT_CHAIN)], 2000);
  assert.equal(barrierCount, 1);
  assert.equal(hasLivePendingBarrier(), true);
  assert.ok(getLiveTimeScale() >= 2.5);

  // 切换到新连接 B 后再销毁旧连接 A，不得影响 B
  const qB = attachLookahead(connB, () => 3000);
  detachLookahead(connA);
  qB.enqueue([game(MSG_MOVE), game(MSG_DRAW)], 3000);
  assert.equal(getLiveLookaheadPressure().tier, 2);

  // 进入回放调用 detachLookahead() 后，全局缩放立即回归 1.0
  detachLookahead();
  assert.equal(getLiveTimeScale(), 1.0);
  assert.equal(hasLivePendingBarrier(), false);
});

test("权威读秒 pendingAuthoritative 在中间非交互包 stopClock 后仍保留，跨过栅栏按真实流逝扣减激活", () => {
  // 模拟 matStore.timeLimits 的权威读秒状态机与 clock.ts 的协作语义
  let activePlayer: number | null = null;
  let receivedAt = 0;
  let limit = 0;
  const sides = { me: -1, op: -1 };
  let pendingAuthoritative: {
    player: number;
    leftTime: number;
    serverArrivedAt: number;
  } | null = null;

  const stopClock = (nowWall: number) => {
    if (activePlayer === null) return;
    const who = activePlayer === 0 ? "me" : "op";
    sides[who] = remainingTime(sides[who], receivedAt, nowWall);
    activePlayer = null;
  };
  const stageAuthoritative = (
    player: number,
    leftTime: number,
    serverArrivedAt: number,
  ) => {
    pendingAuthoritative = { player, leftTime, serverArrivedAt };
    limit = Math.max(limit, leftTime);
  };
  const activatePending = (nowPerf: number, nowWall: number) => {
    if (!pendingAuthoritative) return false;
    const pending = pendingAuthoritative;
    pendingAuthoritative = null;
    const elapsedMs = Math.max(0, nowPerf - pending.serverArrivedAt);
    const elapsedSec = Math.floor(elapsedMs / 1000);
    const effectiveLeft = Math.max(0, pending.leftTime - elapsedSec);
    const remainderMs = elapsedMs % 1000;
    stopClock(nowWall);
    sides[pending.player === 0 ? "me" : "op"] = effectiveLeft;
    limit = Math.max(limit, pending.leftTime);
    activePlayer = pending.player;
    receivedAt = nowWall - remainderMs;
    return true;
  };

  // t=5000ms 时旁路收到 STOC_TIME_LIMIT(player=0, leftTime=180)，前方有动画包因此暂挂
  stageAuthoritative(0, 180, 5000);
  assert.equal(activePlayer, null);
  assert.equal(limit, 180);

  // 中间连续 3 个非交互包（MSG_MOVE / MSG_DRAW / MSG_CHAINING）触发 stopClock，绝不误杀 pendingAuthoritative
  stopClock(100_500);
  stopClock(101_000);
  stopClock(101_500);
  assert.notEqual(pendingAuthoritative, null);

  // 经过 2350ms 动画收尾抵达交互询问包，激活权威读秒
  assert.equal(activatePending(7350, 102_350), true);
  assert.equal(activePlayer, 0);
  assert.equal(sides.me, 178); // 180 - floor(2350/1000) = 178
  // 再过 649ms 尚未满整秒仍显示 178；再过 650ms 刚好满 3000ms 跳到 177
  assert.equal(remainingTime(sides.me, receivedAt, 102_350 + 649), 178);
  assert.equal(remainingTime(sides.me, receivedAt, 102_350 + 650), 177);
});
