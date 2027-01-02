import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

import { build } from "esbuild";
import * as wire from "ygopro-msg-encode";
import { writeYrp3dPackets } from "ygopro-yrp3d-encode";

import { YgoProPacket } from "../../src/api/ocgcore/ocgAdapter/packet.ts";
import {
  CTOS_TIME_CONFIRM,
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
  MSG_SELECT_EFFECTYN,
  MSG_SELECT_IDLE_CMD,
  MSG_SELECT_OPTION,
  MSG_SELECT_PLACE,
  MSG_START,
  MSG_TAG_SWAP,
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

test("精准识别旁路快车道包、终局栅栏包、常规交互包（非腰斩栅栏）与演出动画包", () => {
  assert.equal(isTimeLimitPacket(stoc(STOC_TIME_LIMIT, 0, 180, 0)), true);
  assert.equal(isChatPacket(stoc(STOC_CHAT, 0, 0, 0, 0)), true);
  assert.equal(isBarrierPacket(stoc(STOC_TIME_LIMIT, 0, 180, 0)), false);
  assert.equal(isBarrierPacket(stoc(STOC_CHAT, 0, 0, 0, 0)), false);

  // 仅真正的终局/换边/错误包属于紧急栅栏
  for (const packet of [
    stoc(STOC_DUEL_END),
    stoc(STOC_CHANGE_SIDE),
    stoc(STOC_ERROR_MSG),
    game(MSG_WIN),
  ]) {
    assert.equal(
      isBarrierPacket(packet),
      true,
      `proto=${packet.proto} op=${packet.exData[0]}`,
    );
  }

  // 常规玩家交互决策包与确认包全部移出腰斩栅栏，确保正常对局动画 1:1 原速完整播放
  for (const promptPacket of [
    stoc(STOC_SELECT_HAND),
    stoc(STOC_SELECT_TP),
    game(1), // MSG_RETRY
    game(MSG_SELECT_IDLE_CMD),
    game(MSG_SELECT_BATTLE_CMD),
    game(MSG_SELECT_CHAIN),
    game(MSG_SELECT_EFFECTYN),
    game(MSG_SELECT_CARD),
    game(MSG_SELECT_OPTION),
    game(MSG_SELECT_PLACE),
    game(MSG_CONFIRM_CARDS),
    game(MSG_ANNOUNCE_CARD),
    game(13), // MSG_SELECT_YESNO
    game(25), // MSG_SORT_CARD
    game(132), // MSG_ROCK_PAPER_SCISSORS
  ]) {
    assert.equal(
      isBarrierPacket(promptPacket),
      false,
      `prompt proto=${promptPacket.proto} op=${promptPacket.exData[0]} should not be barrier`,
    );
  }

  // 动画包 vs 非动画同步包
  for (const anim of [
    game(MSG_START),
    game(MSG_DRAW),
    game(MSG_MOVE),
    game(MSG_NEW_PHASE),
    game(MSG_ATTACK),
    game(MSG_CONFIRM_CARDS),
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

test("三档时间缩放严格符合正常对局(<=5包) 1.0x 原速、超长积压(>=6包)温和提速与终局栅栏冲刺公式", () => {
  // 档位 1：正常对局（pendingAnimPackets <= 5）且无终局栅栏，严格保持 1.0x 原速
  for (const pending of [0, 1, 2, 3, 4, 5]) {
    assert.deepEqual(
      computeTimeScale({
        pendingAnimPackets: pending,
        packetsBeforeBarrier: 0,
        animPacketsBeforeBarrier: 0,
        hasPendingBarrier: false,
        barrierWaitMs: 0,
      }),
      { tier: 1, timeScale: 1.0 },
      `pending=${pending} must stay tier 1 (1.0x)`,
    );
  }

  // 档位 2：无终局栅栏且超长积压 >= 6 包 -> min(1.8, 1.0 + 0.12 * (N - 5))
  const tier2Cases: [number, number][] = [
    [6, 1.12],
    [7, 1.24],
    [10, 1.6],
    [12, 1.8],
    [20, 1.8],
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

  // 档位 3：终局/异常栅栏 -> clamp(K * 200 / max(40, 220 - barrierWaitMs), 2.5, 8.0)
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

test("前瞻队列在常规交互包紧随到达时保持 1.0x 不腰斩，仅在超长积压切入档位 2、终局栅栏抵达时广播收尾信号", () => {
  let clock = 1000;
  const queue = new PacketLookaheadQueue(() => clock);
  const signals: number[] = [];
  queue.onBarrierArrived((pressure) => signals.push(pressure.timeScale));

  // 真实联机典型合并帧：[MSG_NEW_PHASE, MSG_DRAW, MSG_MOVE, MSG_CHAINING, MSG_SELECT_IDLE_CMD]
  // 含 4 个动画包 + 1 个常规玩家交互决策包：严格保持档位 1 (1.0x) 且绝不触发腰斩栅栏！
  const phase1 = game(MSG_NEW_PHASE);
  const draw1 = game(MSG_DRAW);
  const move1 = game(MSG_MOVE);
  const chain1 = game(70); // MSG_CHAINING
  const idlePrompt = game(MSG_SELECT_IDLE_CMD);
  queue.enqueue([phase1, draw1, move1, chain1, idlePrompt], clock);
  queue.beginDispatch(phase1);
  const pNormal = queue.getPressure();
  assert.equal(pNormal.pendingAnimPackets, 3);
  assert.equal(pNormal.hasPendingBarrier, false);
  assert.equal(pNormal.tier, 1);
  assert.equal(pNormal.timeScale, 1.0);
  assert.equal(signals.length, 0);

  // 在途包不计入积压，前方恰好五包时仍为原速。
  const move2 = game(MSG_MOVE);
  const move3 = game(MSG_MOVE);
  const draw2 = game(MSG_DRAW);
  queue.enqueue([move2, move3], clock);
  assert.equal(queue.getPressure().pendingAnimPackets, 5);
  assert.equal(queue.getPressure().timeScale, 1);
  queue.enqueue([draw2], clock);
  const p2 = queue.getPressure();
  assert.equal(p2.tier, 2);
  assert.equal(p2.pendingAnimPackets, 6);
  assert.ok(Math.abs(p2.timeScale - 1.12) < 1e-9);
  assert.equal(signals.length, 0);

  // 消化前 5 个包，剩余 move2(在途), move3, draw2（共 3 个动画包）
  queue.endDispatch(phase1);
  queue.beginDispatch(draw1);
  queue.endDispatch(draw1);
  queue.beginDispatch(move1);
  queue.endDispatch(move1);
  queue.beginDispatch(chain1);
  queue.endDispatch(chain1);
  queue.beginDispatch(idlePrompt);
  queue.endDispatch(idlePrompt);
  queue.beginDispatch(move2);
  assert.equal(queue.getPressure().tier, 1);
  assert.equal(queue.getPressure().timeScale, 1.0);

  // 中途真正终局栅栏包（MSG_WIN）抵达：立刻触发 onBarrierArrived，进入档位 3
  clock = 1050;
  const winPacket = game(MSG_WIN);
  queue.enqueue([winPacket], clock);
  assert.equal(signals.length, 1);
  assert.ok(signals[0] >= 2.5);
  const p3 = queue.getPressure(1150);
  assert.equal(p3.tier, 3);
  assert.equal(p3.hasPendingBarrier, true);
  assert.equal(p3.packetsBeforeBarrier, 3);
  assert.equal(p3.animPacketsBeforeBarrier, 2);
  assert.equal(p3.barrierWaitMs, 100);
  assert.ok(Math.abs(p3.timeScale - 400 / 120) < 1e-9);

  // 逐个消化前置包后，轮到终局栅栏包自身开始执行时自动退出档位 3
  queue.endDispatch(move2);
  queue.beginDispatch(move3);
  assert.equal(queue.getPressure(1150).packetsBeforeBarrier, 2);
  queue.endDispatch(move3);
  queue.beginDispatch(draw2);
  assert.equal(queue.getPressure(1150).packetsBeforeBarrier, 1);
  queue.endDispatch(draw2);

  queue.beginDispatch(winPacket);
  const atWin = queue.getPressure(1160);
  assert.equal(atWin.hasPendingBarrier, false);
  assert.equal(atWin.tier, 1);
  assert.equal(atWin.timeScale, 1.0);
  queue.endDispatch(winPacket);
  assert.equal(queue.hasWorkAhead(), false);
});

test("在途弹簧收尾时长严格受 45ms 上限约束", () => {
  assert.equal(computeBarrierSettleMs(0), 0);
  assert.equal(computeBarrierSettleMs(30), 10);
  assert.equal(computeBarrierSettleMs(90), 30);
  assert.equal(computeBarrierSettleMs(135), 45);
  assert.equal(computeBarrierSettleMs(600), 45);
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
  qA.enqueue([m1, game(MSG_WIN)], 2000);
  assert.equal(barrierCount, 1);
  assert.equal(hasLivePendingBarrier(), true);
  assert.ok(getLiveTimeScale() >= 2.5);

  // 切换到新连接 B 后再销毁旧连接 A，不得影响 B
  const qB = attachLookahead(connB, () => 3000);
  detachLookahead(connA);
  qB.enqueue(
    [
      game(MSG_MOVE),
      game(MSG_DRAW),
      game(MSG_MOVE),
      game(MSG_DRAW),
      game(MSG_MOVE),
      game(MSG_DRAW),
    ],
    3000,
  );
  assert.equal(getLiveLookaheadPressure().tier, 2);
  assert.ok(Math.abs(getLiveTimeScale() - 1.12) < 1e-9);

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

// 打包真实的 socket.ts + handleTimeLimit + start.ts + matStore，端到端验证跨队列时序与权威席位确认。
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const { outputFiles: liveTimingBundle } = await build({
  stdin: {
    loader: "ts",
    contents: `
      export { subscribe } from "valtio";
      export { ygopro } from "@/api/ocgcore/protocol";
      export { Container } from "@/container";
      export { getUIContainer, initUIContainer, registerGuest, removeGuest } from "@/container/compat";
      export { registerDuelPresentation } from "@/infra/duelPresentationBus";
      export { mountedCards, notifyDuelStageMounted, registerReplayLayoutOwner } from "@/infra/duelPresentationBus";
      export { LocalReplayStream } from "@/infra/localReplayStream";
      export { presentationDelay } from "@/infra/presentationDelay";
      export { settingStore } from "@/stores/settingStore";
      export { resetDuelDialogs } from "@/stores/duelDialogs";
      export { replayPlayback } from "@/stores/replayStore";
      export { adaptStoc } from "@/api/ocgcore/ocgAdapter/adapter";
      export { prepareReplayTimeline } from "@/api/ocgcore/replay";
      export { default as handleGameMsg } from "@/service/duel/gameMsg";
      export { default as onMsgHint } from "@/service/duel/hint";
      export { detachLookahead, getLookahead } from "@/infra/packetLookahead";
      export {
        closeSocket,
        initSocket,
      } from "@/middleware/socket";
      export { DuelResume } from "@/service/duelResume";
      export { default as onMsgDraw } from "@/service/duel/draw";
      export { default as onMsgMove } from "@/service/duel/move";
      export { default as onMsgPosChange } from "@/service/duel/posChange";
      export { default as onMsgShuffleDeck } from "@/service/duel/shuffleDeck";
      export { default as onMsgShuffleSetCard } from "@/service/duel/shuffleSetCard";
      export { default as onMsgStart } from "@/service/duel/start";
      export { default as onMsgSwap } from "@/service/duel/swap";
      export { default as onMsgSwapGraveDeck } from "@/service/duel/swapGraveDeck";
      export { default as handleTimeLimit } from "@/service/duel/timeLimit";
      export { fetchCheckCardMeta } from "@/service/utils/fetchCheckCardMeta";
      export { QUERY_COUNTERS, QUERY_TARGET_CARD } from "@/common";
      export { default as onMsgUpdateData } from "@/service/duel/updateData";
      export {
        cardStore,
        decodeStartSelfType,
        matStore,
        placeStore,
        replayStore,
        resetDuel,
        resetUniverse,
        roomStore,
      } from "@/stores";
    `,
    resolveDir: repoRoot,
  },
  tsconfig: fileURLToPath(new URL("../../tsconfig.json", import.meta.url)),
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  define: {
    "import.meta.env.DEV": "false",
    "import.meta.env.BASE_URL": '"/"',
    "import.meta.env.MODE": '"test"',
    "import.meta.env.NEOS_DIAGNOSTICS_RELEASE": '""',
  },
  plugins: [
    {
      name: "stub-heavy-browser-deps",
      setup(b) {
        b.onResolve({ filter: /^@\/ui\/Duel\// }, ({ path }) => ({
          path,
          namespace: "presentation",
        }));
        b.onLoad({ filter: /.*/, namespace: "presentation" }, () => ({
          contents:
            "export const showCardModal = ({meta}) => window.shownCards.push(meta.id);",
        }));
        b.onResolve({ filter: /deckStore$/ }, () => ({
          path: "stub-deck-store",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-deck-store$/, namespace: "stub" }, () => ({
          contents: `
            export const emptyDeck = { deckName: "", main: [], extra: [], side: [] };
            export const deckStore = { reset() {} };
          `,
          loader: "ts",
        }));
        b.onResolve({ filter: /^@\/middleware\/sqlite/ }, () => ({
          path: "stub-sqlite",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-sqlite$/, namespace: "stub" }, () => ({
          contents: `
            export const sqliteCmd = {};
            export const emptySearchConditions = {};
            export const isCardDatabaseReady = () => false;
            export const readCardReadonly = () => undefined;
            export const searchCardAsync = async () => [];
            export default () => ({});
          `,
          loader: "ts",
        }));
        b.onResolve({ filter: /^@\/infra\/diagnostics$/ }, () => ({
          path: "stub-diag",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-diag$/, namespace: "stub" }, () => ({
          contents: `
            export const failLive = () => {};
            export const liveProgress = () => {};
            export const activeId = () => "";
          `,
          loader: "ts",
        }));
        b.onResolve({ filter: /^@\/api\/cards$/ }, () => ({
          path: "stub-api-cards",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-api-cards$/, namespace: "stub" }, () => ({
          contents: `
            export function fetchCard(id) {
              return { id, data: {}, text: { name: id ? "Card-" + id : "" } };
            }
            export const fetchCardReadonly = fetchCard;
          `,
          loader: "ts",
        }));
        b.onResolve({ filter: /^@\/infra\/audio$/ }, () => ({
          path: "stub-audio",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-audio$/, namespace: "stub" }, () => ({
          contents: `
            export const AudioActionType = {};
            export function changeScene() {}
            export function playEffect() {}
          `,
          loader: "ts",
        }));
        b.onResolve({ filter: /^@\/api$/ }, () => ({
          path: "stub-api",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-api$/, namespace: "stub" }, () => ({
          contents: `
            export { ygopro } from "@/api/ocgcore/protocol";
            import { CTOS_TIME_CONFIRM } from "@/api/ocgcore/ocgAdapter/protoDecl";
            export const Region = { System: "system", Victory: "victory" };
            export const DESCRIPTION_LIMIT = 10000;
            export function sendTimeConfirm(conn) {
              const pkt = new Uint8Array([1, 0, CTOS_TIME_CONFIRM]);
              conn.ws.send(pkt);
            }
            export function fetchCard(id) {
              return { id, data: {}, text: { name: id ? "Card-" + id : "" } };
            }
            export const fetchCardReadonly = fetchCard;
            export function getCardDisplayName(id) {
              return id ? "Card-" + id : "";
            }
            export const searchCards = () => [];
            export const searchCardAsync = async () => [];
            export const sendSelectBattleCmdResponse = () => {};
            export const sendSelectIdleCmdResponse = () => {};
            export const sendSelectMultiResponse = () => {};
            export const sendSelectSingleResponse = () => {};
            export const sendSelectPlaceResponse = () => {};
            export const sendSelectCounterResponse = () => {};
            export const sendSelectEffectYnResponse = () => {};
            export const sendSelectOptionResponse = () => {};
            export const sendSelectPositionResponse = () => {};
            export const sendSortCardResponse = () => {};
            export function fetchStrings() {
              return "";
            }
            export function getStrings() {
              return "";
            }
          `,
          resolveDir: repoRoot,
          loader: "ts",
        }));
        b.onResolve({ filter: /^@\/hook$/ }, () => ({
          path: "stub-hook",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-hook$/, namespace: "stub" }, () => ({
          contents: `export const useEnv = () => ({ DEV: false });`,
          loader: "ts",
        }));
        b.onResolve({ filter: /^@\/infra$/ }, () => ({
          path: "stub-infra",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-infra$/, namespace: "stub" }, () => ({
          contents: `
            export const sleep = () => Promise.resolve();
            export class LocalReplayStream {}
            export class WebSocketStream {
              ip;
              ws;
              cancelled = false;
              _closed = false;
              _onMessage;
              constructor(ip, _onOpen, _onState, onMessage) {
                this.ip = ip;
                this._onMessage = onMessage;
                this.ws = {
                  readyState: 1,
                  sent: [],
                  send(payload) {
                    this.sent.push(new Uint8Array(payload));
                  },
                };
              }
              isClosed() {
                return this._closed;
              }
              close() {
                this._closed = true;
                this.cancelled = true;
                this.ws.readyState = 3;
              }
              async receiveFrame(packets) {
                const chunks = packets.map((p) => p.serialize());
                const total = chunks.reduce((s, c) => s + c.byteLength, 0);
                const merged = new Uint8Array(total);
                let offset = 0;
                for (const c of chunks) {
                  merged.set(c, offset);
                  offset += c.byteLength;
                }
                const frame = this._onMessage({ data: merged.buffer });
                await Promise.resolve();
                return frame;
              }
            }
          `,
          loader: "ts",
        }));
        b.onResolve({ filter: /onSocketOpen$/ }, () => ({
          path: "stub-open",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-open$/, namespace: "stub" }, () => ({
          contents: `export default function handleSocketOpen() {}`,
          loader: "ts",
        }));
        b.onResolve({ filter: /^@\/service\/room\/chat$/ }, () => ({
          path: "stub-chat",
          namespace: "stub",
        }));
        b.onLoad({ filter: /^stub-chat$/, namespace: "stub" }, () => ({
          contents: `export default function handleChat() {}`,
          loader: "ts",
        }));
      },
    },
  ],
});

if (typeof (globalThis as Record<string, unknown>).window === "undefined") {
  Object.assign(globalThis, { window: {} });
}
if (typeof (globalThis as Record<string, unknown>).document === "undefined") {
  Object.assign(globalThis, {
    document: {
      hidden: true,
      documentElement: {
        dataset: {},
        style: { setProperty() {}, removeProperty() {} },
      },
      addEventListener() {},
      removeEventListener() {},
    },
  });
}
Object.defineProperty(globalThis, "localStorage", {
  value: {
    getItem: (key: string) => (key === "language" ? "manual:cn" : null),
    setItem() {},
    removeItem() {},
  },
  configurable: true,
});
if (typeof (globalThis as Record<string, unknown>).WebSocket === "undefined") {
  Object.assign(globalThis, { WebSocket: { OPEN: 1, CLOSED: 3 } });
}
if (
  typeof (console as unknown as Record<string, unknown>).color !== "function"
) {
  (console as unknown as Record<string, unknown>).color = () => () => {};
}

interface FakeSocketConn {
  ws: { readyState: number; sent: Uint8Array[]; send(p: Uint8Array): void };
  cancelled: boolean;
  isClosed(): boolean;
  close(): void;
  receiveFrame(
    packets: YgoProPacket[],
  ): Promise<MessageEvent<YgoProPacket[]> | undefined>;
}

const liveTimingMod = { exports: {} as Record<string, unknown> };
compileFunction(liveTimingBundle[0].text, ["module", "require"])(
  liveTimingMod,
  (id: string) => {
    if (id === "ygopro-msg-encode") return wire;
    if (id === "crypto" || id === "node:crypto") return nodeCrypto;
    throw new Error(`Unexpected external import: ${id}`);
  },
);

const {
  subscribe,
  ygopro,
  getUIContainer,
  initUIContainer,
  registerGuest,
  removeGuest,
  registerDuelPresentation,
  mountedCards,
  registerReplayLayoutOwner,
  notifyDuelStageMounted,
  LocalReplayStream,
  presentationDelay,
  settingStore,
  resetDuelDialogs,
  replayPlayback,
  replayStore,
  adaptStoc,
  prepareReplayTimeline,
  handleGameMsg,
  onMsgHint,
  getLookahead,
  closeSocket,
  initSocket,
  DuelResume,
  onMsgDraw,
  onMsgMove,
  onMsgPosChange,
  onMsgShuffleDeck,
  onMsgShuffleSetCard,
  onMsgStart,
  onMsgSwap,
  onMsgSwapGraveDeck,
  handleTimeLimit,
  onMsgUpdateData,
  fetchCheckCardMeta,
  QUERY_COUNTERS,
  QUERY_TARGET_CARD,
  cardStore,
  decodeStartSelfType,
  matStore,
  placeStore,
  resetDuel,
  resetUniverse,
  roomStore,
} = liveTimingMod.exports as {
  subscribe: typeof import("valtio").subscribe;
  ygopro: typeof import("../../src/api/ocgcore/protocol.ts").ygopro;
  getUIContainer: typeof import("../../src/container/compat.ts").getUIContainer;
  initUIContainer: (conn: unknown) => void;
  registerGuest: (
    conn: FakeSocketConn,
  ) => import("../../src/container/impl.ts").Container;
  removeGuest: typeof import("../../src/container/compat.ts").removeGuest;
  registerDuelPresentation: typeof import("../../src/infra/duelPresentationBus.ts").registerDuelPresentation;
  mountedCards: Set<string>;
  registerReplayLayoutOwner: () => () => void;
  notifyDuelStageMounted: typeof import("../../src/infra/duelPresentationBus.ts").notifyDuelStageMounted;
  LocalReplayStream: typeof import("../../src/infra/localReplayStream.ts").LocalReplayStream;
  presentationDelay: typeof import("../../src/infra/presentationDelay.ts").presentationDelay;
  settingStore: typeof import("../../src/stores/settingStore/index.ts").settingStore;
  resetDuelDialogs: typeof import("../../src/stores/duelDialogs.ts").resetDuelDialogs;
  replayPlayback: typeof import("../../src/stores/replayStore.ts").replayPlayback;
  replayStore: typeof import("../../src/stores/replayStore.ts").replayStore;
  adaptStoc: typeof import("../../src/api/ocgcore/ocgAdapter/adapter.ts").adaptStoc;
  prepareReplayTimeline: typeof import("../../src/api/ocgcore/replay.ts").prepareReplayTimeline;
  handleGameMsg: typeof import("../../src/service/duel/gameMsg.ts").default;
  onMsgHint: typeof import("../../src/service/duel/hint.ts").default;
  getLookahead: typeof import("../../src/infra/packetLookahead.ts").getLookahead;
  closeSocket: (conn: unknown) => void;
  initSocket: (info: {
    duel: import("../../src/middleware/socket.ts").LiveDuel;
    guest?: boolean;
    spectate?: boolean;
    resume?: import("../../src/service/duelResume.ts").DuelResume;
    onRestored?: () => void;
    ip: string;
    player: string;
    passWd: string;
    onState: () => void;
  }) => FakeSocketConn;
  DuelResume: typeof import("../../src/service/duelResume.ts").DuelResume;
  onMsgDraw: (
    container: unknown,
    draw: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgDraw,
  ) => Promise<void>;
  onMsgMove: (
    container: unknown,
    move: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgMove,
  ) => Promise<void>;
  onMsgPosChange: (
    container: unknown,
    posChange: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgPosChange,
  ) => Promise<void>;
  onMsgShuffleDeck: (
    container: unknown,
    shuffleDeck: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgShuffleDeck,
  ) => Promise<void>;
  onMsgShuffleSetCard: (
    container: unknown,
    shuffleSetCard: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgShuffleSetCard,
  ) => Promise<void>;
  onMsgStart: (
    container: unknown,
    start: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgStart,
  ) => Promise<void>;
  onMsgSwap: (
    container: unknown,
    swap: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgSwap,
  ) => Promise<void>;
  onMsgSwapGraveDeck: (
    container: unknown,
    swapGraveDeck: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgSwapGraveDeck,
  ) => Promise<void>;
  handleTimeLimit: typeof import("../../src/service/duel/timeLimit.ts").default;
  fetchCheckCardMeta: typeof import("../../src/service/utils/fetchCheckCardMeta.ts").fetchCheckCardMeta;
  QUERY_COUNTERS: number;
  QUERY_TARGET_CARD: number;
  onMsgUpdateData: (
    container: unknown,
    updateData: import("../../src/api/ocgcore/protocol.ts").ygopro.StocGameMessage.MsgUpdateData,
  ) => Promise<void>;
  cardStore: typeof import("../../src/stores/cardStore.ts").cardStore;
  decodeStartSelfType: typeof import("../../src/stores/matStore/store.ts").decodeStartSelfType;
  matStore: typeof import("../../src/stores/matStore/store.ts").matStore;
  placeStore: typeof import("../../src/stores/placeStore.ts").placeStore;
  resetDuel: () => void;
  resetUniverse: () => void;
  roomStore: typeof import("../../src/stores/roomStore.ts").roomStore;
};

function makeLiveDuel(): import("../../src/middleware/socket.ts").LiveDuel {
  return {
    game: "waiting",
    pendingChats: new Set(),
    turns: [],
    background: false,
  };
}

function makeStartPacket(rawPlayerType: number): YgoProPacket {
  const msg = new wire.YGOProMsgStart();
  msg.playerType = rawPlayerType;
  msg.duelRule = 5;
  msg.startLp0 = 8000;
  msg.startLp1 = 8000;
  msg.player0 = { deckCount: 40, extraCount: 15 };
  msg.player1 = { deckCount: 40, extraCount: 15 };
  const payload = msg.toPayload();
  return new YgoProPacket(payload.byteLength + 1, STOC_GAME_MSG, payload);
}

function makeTimeLimitPacket(player: number, leftTime: number): YgoProPacket {
  return new YgoProPacket(
    1 + 4,
    STOC_TIME_LIMIT,
    Uint8Array.from([player, 0, leftTime & 0xff, (leftTime >>> 8) & 0xff]),
  );
}

function countTimeConfirms(sent: Uint8Array[]): number {
  return sent.filter((pkt) => pkt[2] === CTOS_TIME_CONFIRM).length;
}

function openLive(t: TestContext) {
  resetUniverse();
  const conn = initSocket({
    duel: makeLiveDuel(),
    ip: "ws://127.0.0.1:7911",
    player: "Player",
    passWd: "",
    onState: () => {},
  });
  initUIContainer(conn);
  t.after(() => {
    closeSocket(conn);
    resetUniverse();
  });
  return conn;
}

test("Harness 客席的读秒、前瞻队列与弹窗重置不影响玩家连接", async (t) => {
  const host = openLive(t);
  const ui = getUIContainer();
  matStore.selfType = 1;
  const clock = matStore.timeLimits;
  clock.noteAuthoritativeStart(1);
  clock.set(0, 97);
  const guestConn = initSocket({
    duel: makeLiveDuel(),
    guest: true,
    ip: "ws://127.0.0.1:7911",
    player: "Player",
    passWd: "",
    onState: () => {},
  });

  const guest = registerGuest(guestConn);
  t.after(() => {
    closeSocket(guestConn);
    removeGuest(guest);
  });
  assert.equal(getUIContainer(), ui);
  assert.equal(clock.authoritativeGeneration, 1);
  assert.equal(getLookahead(guestConn), undefined);
  assert.ok(getLookahead(host));
  const mat = guest.context.matStore;
  mat.selfType = 2;
  mat.timeLimits.set(1, 51);
  assert.equal(mat.timeLimits.me, 51);
  assert.equal(matStore.timeLimits.me, 97);
  const uiScope = ui.context.scope;
  const version = uiScope.version;
  const receive = await guestConn.receiveFrame([makeTimeLimitPacket(1, 50)]);
  assert.ok(receive);
  assert.equal(countTimeConfirms(host.ws.sent), 0);
  assert.equal(countTimeConfirms(guestConn.ws.sent), 0);
  const guestScope = guest.context.scope;
  let resets = 0;
  guestScope.register(() => {
    resets++;
  });
  mat.waitingForPlayer = true;
  matStore.waitingForPlayer = true;
  await guestConn.receiveFrame([game(MSG_WIN, 0, 1)]);
  assert.equal(resets, 1);
  assert.equal(mat.waitingForPlayer, false);
  assert.equal(matStore.waitingForPlayer, true);
  assert.equal(uiScope.version, version);
  mat.reset();
  assert.equal(matStore.timeLimits.activePlayer, 0);
  assert.equal(matStore.timeLimits.me, 97);
  assert.equal(getUIContainer(), ui);
});

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function playPackets(t: TestContext, packets: Uint8Array[]) {
  resetUniverse();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const bytes = writeYrp3dPackets(
    packets.map((packet) => ({ type: packet[0], payload: packet.slice(1) })),
  );
  const timeline = prepareReplayTimeline(bytes.slice().buffer as ArrayBuffer, {
    hasCard: () => false,
    hasDescription: () => false,
    hasSystemString: () => false,
  });
  replayStore.beginReplay();
  replayStore.setTimeline(timeline.names);
  const stream = new LocalReplayStream(
    { ...timeline, resolveCode: (code) => code },
    () => {
      resetDuel();
      replayStore.game = 0;
    },
  );
  initUIContainer(stream);
  const running = stream.execute(async ({ data }) => {
    await replayPlayback.handleMessage(data.gameMsg, () =>
      handleGameMsg(getUIContainer(), {
        msg: "stoc_game_msg",
        stoc_game_msg: data,
      }),
    );
  });
  t.after(async () => {
    stream.close();
    t.mock.timers.tick(20);
    await running;
    notifyDuelStageMounted(false);
    resetUniverse();
  });
  return async (ms: number) => {
    t.mock.timers.tick(ms);
    await flush();
  };
}

test("开局停顿不受关闭动画和终局积压影响，刷新卡组按协议契约清空未知顺序并作为回放关键停点", async (t) => {
  const conn = openLive(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  settingStore.animation.enabled = false;
  t.after(() => settingStore.reset());
  getLookahead(conn)!.enqueue([game(MSG_DRAW), game(MSG_WIN)]);
  const start = adaptStoc(makeStartPacket(0));
  assert.equal(start.msg, "stoc_game_msg");
  let started = false;
  const ready = handleGameMsg(getUIContainer(), start).then(() => {
    started = true;
  });
  await flush();
  t.mock.timers.tick(999);
  await flush();
  assert.equal(started, false);
  t.mock.timers.tick(1);
  await ready;
  const top = cardStore.at(ygopro.CardZone.DECK, 0, 39)!;
  top.code = 89631139;
  const refresh = adaptStoc(game(34, 0));
  assert.equal(refresh.msg, "stoc_game_msg");
  await handleGameMsg(getUIContainer(), refresh);
  assert.equal(top.code, 0);
  replayStore.setTimeline(["start", "refresh_deck", "shuffle_deck", "draw"]);
  assert.deepEqual(replayStore.keyframes, [0, 1, 2, 3]);
});

test("本地回放舞台开局 400 毫秒后挂载，总停顿仍为 1000 毫秒", async (t) => {
  const advance = playPackets(t, [
    makeStartPacket(0).exData,
    game(MSG_WAITING).exData,
  ]);
  await advance(10);
  await advance(400);
  notifyDuelStageMounted(true);
  await advance(600);
  assert.equal(replayStore.currentIndex, 0);
  await advance(10);
  assert.equal(replayStore.currentIndex, 1);
});

test("回放倍速缩短开局停顿，等待舞台时暂停立即释放挂载等待", async (t) => {
  const advance = playPackets(t, [
    makeStartPacket(0).exData,
    game(MSG_WAITING).exData,
  ]);
  replayStore.setSpeed(2);
  await advance(10);
  await advance(500);
  replayStore.pause();
  await flush();
  await advance(5);
  assert.equal(replayStore.waiting, true);
  assert.equal(replayStore.currentIndex, 0);
});

test("卡片详情组件加载期间重置会话，不展示旧局的效果提示", async (t) => {
  openLive(t);
  const shownCards: number[] = [];
  Object.assign(window, { shownCards });
  t.after(() => {
    Reflect.deleteProperty(window, "shownCards");
  });
  const pending = onMsgHint(getUIContainer(), {
    hint_type: ygopro.StocGameMessage.MsgHint.HintType.HINT_EFFECT,
    hint_data: 89631139,
    player: 0,
  });
  resetDuelDialogs();
  await pending;
  assert.deepEqual(shownCards, []);
  assert.equal(matStore.hint.detailCardCode, undefined);
});

test("精确命中第 64 帧的卡片提示恢复详情，增量到胜负帧只结算一次整场胜利", async (t) => {
  const shownCards: number[] = [];
  Object.assign(window, { shownCards });
  t.after(() => {
    Reflect.deleteProperty(window, "shownCards");
  });
  const advance = playPackets(t, [
    makeStartPacket(0).exData,
    ...Array.from({ length: 62 }, () => game(MSG_WAITING).exData),
    new wire.YGOProMsgMatchKill().fromPartial({ code: 89631139 }).toPayload(),
    new wire.YGOProMsgHint()
      .fromPartial({ type: 10, player: 0, desc: 46986414 })
      .toPayload(),
    game(MSG_WIN, 0, 1).exData,
  ]);
  notifyDuelStageMounted(true);
  await advance(10);
  await advance(1000);
  for (let i = 1; i <= 65; ++i) await advance(10);
  assert.equal(replayStore.ended, true);
  assert.deepEqual(shownCards, [46986414]);
  assert.equal(matStore.matchKill, undefined);
  const seek = async (index: number) => {
    const done = replayStore.seek(index);
    await advance(10);
    assert.equal(replayStore.renderPending, true);
    replayStore.finishRender(replayStore.revision);
    assert.equal(await done, true);
  };
  await seek(64);
  assert.equal(matStore.matchKill, 89631139);
  assert.deepEqual(shownCards, [46986414, 46986414]);
  await seek(65);
  assert.equal(matStore.matchKill, undefined);
  assert.equal(matStore.hint.detailCardCode, undefined);
  assert.equal(shownCards.length, 2);
  const wins = getUIContainer().context.historyStore.historys.filter(
    (h) => h.text === "赢得整场比赛",
  );
  assert.deepEqual(
    wins.map((h) => h.card),
    [89631139],
  );
});

test("40 张候选同步匹配协议位置、素材序号及公开卡号，重复指令不替换数组", async (t) => {
  openLive(t);
  const { MZONE, DECK } = ygopro.CardZone;
  const container = getUIContainer();
  const location = new ygopro.CardLocation({
    controller: 0,
    zone: MZONE,
    sequence: 0,
  });
  cardStore.inner = [
    {
      uuid: "selection-host",
      code: 1000002,
      location,
      meta: {
        id: 1000002,
        data: { type: 1, atk: 1000, def: 2 },
        text: { name: "Original" },
      },
      counters: {},
      idleInteractivities: [],
      status: 0,
      isToken: false,
      targeted: false,
      selectInfo: { selectable: false, selected: false },
    },
  ];
  const host = cardStore.inner[0];
  const material = new ygopro.CardLocation({
    ...location,
    is_overlay: true,
    overlay_sequence: 0,
  });
  cardStore.inner.push({
    ...host,
    uuid: "material",
    location: material,
    code: 42,
    targeted: true,
  });
  const cards = Array.from({ length: 40 }, (_, response) => ({
    code: response === 2 ? 123 : 0,
    response,
    location:
      response === 1
        ? material
        : response < 3
        ? location
        : new ygopro.CardLocation({
            controller: 0,
            zone: DECK,
            sequence: response,
          }),
  }));
  const lookup = t.mock.method(cardStore, "find");
  const { selectables } = fetchCheckCardMeta(container.context, cards);
  assert.equal(lookup.mock.callCount(), 0);
  assert.deepEqual(
    selectables.map((option) => option.response),
    cards.map((card) => card.response),
  );
  assert.deepEqual(
    selectables.slice(0, 4).map((option) => option.meta.id),
    [host.code, 42, 123, 0],
  );
  assert.equal(selectables[1].targeted, true);
  assert.equal(
    fetchCheckCardMeta(container.context, cards, true).selecteds.length,
    40,
  );
  assert.equal(
    fetchCheckCardMeta(container.context, cards, false, true).mustSelects
      .length,
    40,
  );
  const data = {
    card_info: { controller: 0, location: MZONE, sequence: 0, code: host.code },
    response: 3,
    effect_description: 0,
  };
  const message = {
    player: 0,
    enable_bp: false,
    enable_ep: true,
    enable_shuffle: false,
    idle_cmds: [
      {
        idle_type:
          ygopro.StocGameMessage.MsgSelectIdleCmd.IdleCmd.IdleType.SUMMON,
        idle_datas: [data],
      },
    ],
  };
  matStore.selfType = 1;
  const offer = () =>
    handleGameMsg(container, {
      msg: "stoc_game_msg",
      stoc_game_msg: { gameMsg: "select_idle_cmd", select_idle_cmd: message },
    });
  const first = offer();
  const initial = host.idleInteractivities;
  assert.equal(initial.length, 1);
  await first;
  await offer();
  assert.equal(host.idleInteractivities, initial);
  data.response++;
  await offer();
  assert.equal(host.idleInteractivities[0].response, 4);
  const unchanged = host.idleInteractivities;
  const empty = cardStore.inner[1].idleInteractivities;
  await offer();
  assert.equal(host.idleInteractivities, unchanged);
  assert.equal(cardStore.inner[1].idleInteractivities, empty);
  matStore.clearPhaseCommands();
  assert.equal(host.idleInteractivities.length, 0);
});

test("sparse monster updates preserve identity and apply explicit zero values", async (t) => {
  const conn = openLive(t);
  const { MZONE } = ygopro.CardZone;
  const location = new ygopro.CardLocation({
    controller: 0,
    zone: MZONE,
    sequence: 0,
  });
  cardStore.inner = [
    {
      uuid: "sparse-monster-update",
      code: 1000002,
      location,
      meta: {
        id: 1000002,
        data: { type: 1, atk: 1000, def: 2 },
        text: { name: "Original" },
      },
      counters: {},
      idleInteractivities: [],
      status: 0,
      isToken: false,
      targeted: false,
      selectInfo: { selectable: false, selected: false },
    },
  ];
  const card = cardStore.inner[0];
  const update = (
    fields: Partial<Parameters<typeof onMsgUpdateData>[1]["actions"][number]>,
  ) =>
    onMsgUpdateData(getUIContainer(), {
      player: 0,
      zone: MZONE,
      actions: [
        new ygopro.StocGameMessage.MsgUpdateData.Action({
          location,
          ...fields,
        }),
      ],
    });
  const counters = card.counters;
  card.effectTargets = [];
  const targets = card.effectTargets;
  await update({
    queryFlags: QUERY_COUNTERS | QUERY_TARGET_CARD,
    counters: new Map(),
    target_cards: [],
  });
  assert.equal(card.counters, counters);
  assert.equal(card.effectTargets, targets);
  const flags = QUERY_COUNTERS | QUERY_TARGET_CARD;
  await update({
    queryFlags: flags,
    counters: new Map([[2, 3]]),
    target_cards: [location],
  });
  const populated = card.counters;
  const related = card.effectTargets;
  assert.deepEqual(related, [card.uuid]);
  assert.equal(populated[2], 3);
  await update({
    queryFlags: flags,
    counters: new Map([[2, 3]]),
    target_cards: [location],
  });
  assert.equal(card.counters, populated);
  assert.equal(card.effectTargets, related);
  await update({ queryFlags: flags, counters: new Map(), target_cards: [] });
  assert.deepEqual(card.counters, {});
  assert.deepEqual(card.effectTargets, []);
  await update({ attack: 2400, defense: 1900 });
  assert.equal(card.code, 1000002);
  assert.deepEqual(card.meta.data, { type: 1, atk: 2400, def: 1900 });
  await update({ alias: 1000001, attack: 0 });
  assert.deepEqual(card.meta.data, {
    type: 1,
    atk: 0,
    def: 1900,
    alias: 1000001,
  });
  await update({ code: 0 });
  assert.equal(card.code, 0);
  assert.equal(conn.cancelled, false);
});

test("稳定回放无需重放消息即可原地换边，结果与从开局定位一致", async (t) => {
  const advance = playPackets(t, [
    makeStartPacket(0).exData,
    new wire.YGOProMsgDraw()
      .fromPartial({ player: 0, count: 1, cards: [46986414] })
      .toPayload(),
    new wire.YGOProMsgDamage()
      .fromPartial({ player: 1, value: 1900 })
      .toPayload(),
    new wire.YGOProMsgHint()
      .fromPartial({ type: 11, player: 0, desc: (1 << 5) | (1 << 22) })
      .toPayload(),
  ]);
  notifyDuelStageMounted(true);
  const unregister = registerReplayLayoutOwner();
  t.after(() => {
    unregister();
    mountedCards.clear();
  });
  await advance(10);
  await advance(1000);
  for (let i = 0; i < 8 && !replayStore.ended; i++) await advance(10);
  assert.equal(replayStore.ended, true);
  const target = replayStore.currentIndex;
  const cards = cardStore.inner;
  mountedCards.add(cards[0].uuid);
  const readBoard = () =>
    JSON.parse(
      JSON.stringify({
        view: [matStore.selfType, matStore.observerSide],
        life: [matStore.initInfo.me, matStore.initInfo.op],
        players: roomStore.players,
        cards: cardStore.inner.map(
          ({ code, location, sleeveOwner, sleeveType }) => [
            code,
            location,
            sleeveOwner,
            sleeveType,
          ],
        ),
        history: getUIContainer().context.historyStore.historys,
        hint: [matStore.hint.esHint, matStore.hint.zones],
        slots: placeStore.snapshotNonDefaultSlots(),
      }),
    ) as unknown;
  const flip = replayStore.swapView();
  assert.equal(replayStore.seeking, false);
  assert.equal(replayStore.renderPending, false);
  assert.equal(cardStore.inner, cards);
  assert.equal(replayStore.currentIndex, target);
  assert.equal(await flip, true);
  const afterFlip = readBoard();
  const seek = replayPlayback.seek(target, {
    records: new Set(),
    afterRender: async () => {},
  });
  for (let i = 0; i < 20 && !replayStore.renderPending; i++) await advance(100);
  assert.equal(replayStore.renderPending, true);
  replayStore.finishRender(replayStore.revision);
  assert.equal(await seek, true);
  assert.notEqual(cardStore.inner, cards);
  assert.deepEqual(readBoard(), afterFlip);
});

test("同帧 reset_time 和旁路读秒按原包序生效，选择请求激活较晚的 95 秒", async (t) => {
  const conn = openLive(t);
  matStore.selfType = 1;
  const queue = getLookahead(conn)!;
  const reset = new wire.YGOProMsgResetTime()
    .fromPartial({ player: 0, time: 180 })
    .toPayload();
  const resetPacket = stoc(STOC_GAME_MSG, ...reset);
  const limit = makeTimeLimitPacket(0, 95);
  const frame = await conn.receiveFrame([
    resetPacket,
    limit,
    game(MSG_SELECT_OPTION, 0, 1, 1, 0, 0, 0),
  ]);
  assert.equal(frame?.data.length, 2);
  async function dispatch(packet: YgoProPacket) {
    queue.beginDispatch(packet);
    try {
      const message = adaptStoc(packet);
      assert.equal(message.msg, "stoc_game_msg");
      await handleGameMsg(getUIContainer(), message);
    } finally {
      queue.endDispatch(packet);
    }
  }
  await dispatch(frame!.data[0]);
  const clock = matStore.timeLimits;
  assert.equal(clock.me, 180);
  assert.equal(clock.activePlayer, null);
  assert.equal(clock.pendingAuthoritative?.leftTime, 95);
  const prompt = dispatch(frame!.data[1]);
  await flush();
  assert.equal(clock.activePlayer, 0);
  assert.equal(clock.me, 95);
  assert.equal(clock.pendingAuthoritative, null);
  resetDuelDialogs();
  await prompt;

  const reversed = await conn.receiveFrame([limit, resetPacket]);
  await dispatch(reversed!.data[0]);
  assert.equal(clock.pendingAuthoritative, null);
  assert.equal(clock.me, 180);
  assert.equal(clock.activePlayer, 0);
});

test("双打同帧 TIME_LIMIT 后换人：按到包时的席位确认，不代队友确认也不漏发", async (t) => {
  const conn = openLive(t);
  roomStore.mode = 2;
  roomStore.selfType = 2;
  await conn.receiveFrame([
    makeStartPacket(0),
    makeTimeLimitPacket(0, 98),
    game(MSG_TAG_SWAP, 0),
  ]);
  assert.equal(countTimeConfirms(conn.ws.sent), 0);
  await conn.receiveFrame([makeTimeLimitPacket(0, 95), game(MSG_TAG_SWAP, 0)]);
  assert.equal(countTimeConfirms(conn.ws.sent), 1);
  assert.equal(matStore.timeLimits.authoritativeTagSeats?.[0], 0);
});

test("联机收到胜负包时，自动公开的卡片保留阅读时间", async (t) => {
  const conn = openLive(t);
  const start = adaptStoc(makeStartPacket(0));
  assert.equal(start.msg, "stoc_game_msg");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const opening = handleGameMsg(getUIContainer(), start);
  await flush();
  t.mock.timers.tick(1000);
  await opening;
  Object.assign(document, { hidden: false });
  let shown = 0;
  let finished = 0;
  registerDuelPresentation({
    callCardConfirm: async (_, options) => {
      shown++;
      await presentationDelay(800, options?.signal, "reading");
      finished++;
    },
  });
  t.after(() => {
    Object.assign(document, { hidden: true });
    registerDuelPresentation({ callCardConfirm: async () => {} });
  });
  const reveal = () =>
    handleGameMsg(getUIContainer(), {
      msg: "stoc_game_msg",
      stoc_game_msg: {
        gameMsg: "confirm_cards",
        confirm_cards: {
          player: 0,
          is_decktop: true,
          cards: [
            {
              controller: 0,
              location: ygopro.CardZone.DECK,
              sequence: 39,
              code: 89631139,
            },
          ],
        },
      },
    });
  const first = reveal();
  await flush();
  assert.equal(shown, 1);
  await conn.receiveFrame([game(MSG_WIN, 0, 1)]);
  t.mock.timers.tick(799);
  await flush();
  assert.equal(finished, 0);
  t.mock.timers.tick(1);
  await first;
  const queued = reveal();
  await flush();
  assert.equal(shown, 2);
  t.mock.timers.tick(800);
  await queued;
  assert.equal(finished, 2);
});

test("终局包已排队或在阅读中抵达，公开卡片仍展示完整 800 毫秒", async (t) => {
  const conn = openLive(t);
  const queue = getLookahead(conn)!;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  Object.assign(document, { hidden: false });
  t.after(() => {
    Object.assign(document, { hidden: true });
  });
  for (const barrier of [
    game(MSG_WIN),
    stoc(STOC_DUEL_END),
    stoc(STOC_CHANGE_SIDE),
  ]) {
    const card = game(MSG_CONFIRM_CARDS);
    queue.enqueue([card]);
    queue.beginDispatch(card);
    let finished = 0;
    const read = () =>
      presentationDelay(800, undefined, "reading").then(() => finished++);
    const before = read();
    queue.enqueue([barrier]);
    const after = read();
    t.mock.timers.tick(799);
    await flush();
    assert.equal(finished, 0);
    t.mock.timers.tick(1);
    await Promise.all([before, after]);
    assert.equal(finished, 2);
    queue.clear();
  }
});

test("G1 后攻开局：MSG_START 尚未异步消费时，旁路 STOC_TIME_LIMIT 按权威席位精准确认己方并拒绝误发对手确认", async (t) => {
  resetUniverse();
  t.after(() => resetUniverse());

  const conn = initSocket({
    duel: makeLiveDuel(),
    ip: "ws://127.0.0.1:7911",
    player: "PlayerB",
    passWd: "",
    onState: () => {},
  });
  initUIContainer(conn);
  const container = getUIContainer();
  t.after(() => closeSocket(conn));

  // G1 开局尚未执行异步 start.ts，此时 matStore.selfType 仍为 UNKNOWN (0)。
  assert.equal(matStore.selfType, 0);

  // 同帧收到后攻 MSG_START(rawPlayerType=1 -> selfType=2)、抽卡演出包、对手(0)读秒与己方(1)读秒。
  await conn.receiveFrame([
    makeStartPacket(1),
    game(MSG_DRAW, 0, 1, 0, 0, 0, 0),
    makeTimeLimitPacket(0, 180),
    makeTimeLimitPacket(1, 180),
  ]);

  // 异步 start.ts 尚未执行，matStore.selfType 仍是 0，但权威席位已同步识别为后攻 2：
  // 先攻对手(player=0)绝不误发，后攻己方(player=1)立即回发唯一一次 CTOS_TIME_CONFIRM！
  assert.equal(matStore.selfType, 0);
  assert.equal(matStore.timeLimits.authoritativeSelfType, 2);
  assert.equal(countTimeConfirms(conn.ws.sent), 1);
  assert.equal(matStore.timeLimits.pendingAuthoritative?.player, 1);
  assert.equal(matStore.timeLimits.pendingAuthoritative?.leftTime, 180);
  assert.equal(matStore.timeLimits.pendingAuthoritative?.generation, 1);

  // 异步 start.ts 完成前尝试提前激活会被世代守卫拦截，避免写入错误的 me/op 侧。
  assert.equal(matStore.timeLimits.activatePendingAuthoritative(), false);

  // 异步队列消费 start.ts 后，matStore.selfType 推进为 2，跨过栅栏按真实流逝精准激活到 me 侧。
  await onMsgStart(container, {
    playerType: 2,
    duelRule: 5,
    life1: 8000,
    life2: 8000,
    deckSize1: 40,
    deckSize2: 40,
    extraSize1: 15,
    extraSize2: 15,
  });
  assert.equal(matStore.selfType, 2);
  const arrivedAt = matStore.timeLimits.pendingAuthoritative!.serverArrivedAt;
  assert.equal(
    matStore.timeLimits.activatePendingAuthoritative(arrivedAt + 1200, 200_200),
    true,
  );
  assert.equal(matStore.timeLimits.activePlayer, 1);
  assert.equal(matStore.timeLimits.me, 179);
});

test("Bo3 G2 首回合读秒保留：异步 start.ts -> resetDuel 清理 G1 场地时不会抹除已提前暂存的 G2 权威读秒", async (t) => {
  resetUniverse();
  t.after(() => resetUniverse());

  const conn = initSocket({
    duel: makeLiveDuel(),
    ip: "ws://127.0.0.1:7911",
    player: "PlayerA",
    passWd: "",
    onState: () => {},
  });
  initUIContainer(conn);
  const container = getUIContainer();
  t.after(() => closeSocket(conn));

  // G1：后攻开局并完成异步 start.ts（cardStore 已生成场上卡组/衍生物卡片）。
  await conn.receiveFrame([makeStartPacket(1), makeTimeLimitPacket(1, 180)]);
  await onMsgStart(container, {
    playerType: 2,
    duelRule: 5,
    life1: 8000,
    life2: 8000,
    deckSize1: 40,
    deckSize2: 40,
    extraSize1: 15,
    extraSize2: 15,
  });
  assert.ok(cardStore.inner.length > 0);
  assert.equal(countTimeConfirms(conn.ws.sent), 1);

  const readPending = () => matStore.timeLimits.pendingAuthoritative;
  // G1 结束收到 MSG_WIN：正常清除 G1 未决的 pendingAuthoritative。
  await conn.receiveFrame([game(MSG_WIN, 0, 1)]);
  assert.equal(readPending(), null);

  // Bo3 进入 G2：换边变为先攻（rawPlayerType=0 -> selfType=1），
  // G2 开局帧包含 MSG_START + MSG_DRAW + G2 首回合 STOC_TIME_LIMIT(player=0, left=240)。
  await conn.receiveFrame([
    makeStartPacket(0),
    game(MSG_DRAW, 0, 1, 0, 0, 0, 0),
    makeTimeLimitPacket(0, 240),
  ]);

  // 即使此时异步 start.ts 尚未跑（matStore.selfType 仍停留在 G1 的 2），
  // 旁路快车道已凭 G2 权威席位(1)为 player=0 立即回发确认，并以 generation=2 暂存 G2 首回合读秒！
  assert.equal(matStore.selfType, 2);
  assert.equal(matStore.timeLimits.authoritativeSelfType, 1);
  assert.equal(countTimeConfirms(conn.ws.sent), 2);
  assert.equal(readPending()?.player, 0);
  assert.equal(readPending()?.leftTime, 240);
  assert.equal(readPending()?.generation, 2);

  // 异步队列稍后执行 G2 的 start.ts：因为 cardStore.inner.length > 0 会触发 resetDuel()！
  await onMsgStart(container, {
    playerType: 1,
    duelRule: 5,
    life1: 8000,
    life2: 8000,
    deckSize1: 40,
    deckSize2: 40,
    extraSize1: 15,
    extraSize2: 15,
  });

  // G2 首回合已提前暂存的 pendingAuthoritative 必须完好无损，绝不被 resetDuel() 抹除！
  assert.notEqual(readPending(), null);
  assert.equal(readPending()?.player, 0);
  assert.equal(readPending()?.leftTime, 240);
  assert.equal(matStore.timeLimits.limit, 240);

  // 随后抵达 G2 首回合交互栅栏激活读秒，正确落在 G2 先攻己方 me 侧。
  const arrivedAt = readPending()!.serverArrivedAt;
  assert.equal(
    matStore.timeLimits.activatePendingAuthoritative(arrivedAt + 2100, 300_100),
    true,
  );
  assert.equal(matStore.timeLimits.activePlayer, 0);
  assert.equal(matStore.timeLimits.me, 238);

  // G2 结束收到 STOC_DUEL_END 时，正常清除本局暂存读秒。
  matStore.timeLimits.stageAuthoritative(0, 120, arrivedAt + 5000);
  await conn.receiveFrame([stoc(STOC_DUEL_END)]);
  assert.equal(matStore.timeLimits.pendingAuthoritative, null);
});

test("观战者与未知席位全程禁发 CTOS_TIME_CONFIRM，且双打模式严格校验活跃 localSeat", async (t) => {
  resetUniverse();
  t.after(() => resetUniverse());

  // 1. 精确校验 MSG_START wire playerType 位掩码映射公式
  assert.deepEqual(decodeStartSelfType(0x00), { selfType: 1, observerSide: 0 });
  assert.deepEqual(decodeStartSelfType(0x01), { selfType: 2, observerSide: 0 });
  assert.deepEqual(decodeStartSelfType(0x10), { selfType: 3, observerSide: 0 });
  assert.deepEqual(decodeStartSelfType(0x11), { selfType: 3, observerSide: 1 });

  // 2. 未知席位 (selfType=0) 收到任何一方读秒绝不发送确认
  const unknownConn = initSocket({
    duel: makeLiveDuel(),
    ip: "ws://127.0.0.1:7911",
    player: "Unknown",
    passWd: "",
    onState: () => {},
  });
  initUIContainer(unknownConn);
  const unknownContainer = getUIContainer();
  handleTimeLimit(unknownContainer as never, { player: 0, left_time: 180 });
  handleTimeLimit(unknownContainer as never, { player: 1, left_time: 180 });
  assert.equal(countTimeConfirms(unknownConn.ws.sent), 0);
  closeSocket(unknownConn);

  // 3. 观战者 (rawPlayerType=0x10 及 0x11 -> selfType=3) 全程禁发 CTOS_TIME_CONFIRM
  for (const obsRawType of [0x10, 0x11]) {
    resetUniverse();
    const specConn = initSocket({
      duel: makeLiveDuel(),
      spectate: true,
      ip: "ws://127.0.0.1:7911",
      player: "Watcher",
      passWd: "",
      onState: () => {},
    });
    initUIContainer(specConn);
    const specContainer = getUIContainer();
    await specConn.receiveFrame([
      makeStartPacket(obsRawType),
      game(MSG_DRAW, 0, 1, 0, 0, 0, 0),
      makeTimeLimitPacket(0, 180),
      makeTimeLimitPacket(1, 180),
    ]);
    assert.equal(matStore.timeLimits.authoritativeSelfType, 3);
    assert.equal(countTimeConfirms(specConn.ws.sent), 0);

    await onMsgStart(specContainer, {
      playerType: 3,
      observerSide: obsRawType & 1,
      duelRule: 5,
      life1: 8000,
      life2: 8000,
      deckSize1: 40,
      deckSize2: 40,
      extraSize1: 15,
      extraSize2: 15,
    });
    await specConn.receiveFrame([
      makeTimeLimitPacket(0, 150),
      makeTimeLimitPacket(1, 150),
    ]);
    assert.equal(countTimeConfirms(specConn.ws.sent), 0);
    closeSocket(specConn);
  }

  // 4. 双打模式 (roomStore.mode === 2) 严格按活跃搭档 localSeat 校验（含 MSG_TAG_SWAP 同步换人）
  resetUniverse();
  roomStore.mode = 2;
  roomStore.selfType = 2; // PLAYER2 -> localSeat = 1（与 seat 0 同队，先攻时首回合 seat 0 在场，自己 seat 1 不在场）
  assert.equal(roomStore.localSeat, 1);

  const tagConn = initSocket({
    duel: makeLiveDuel(),
    ip: "ws://127.0.0.1:7911",
    player: "TagPartnerB",
    passWd: "",
    onState: () => {},
  });
  initUIContainer(tagConn);
  t.after(() => closeSocket(tagConn));

  // 先攻开局帧：当前在场队友是 seat 0（非 localSeat 1），收到 side 0 读秒不得代队友发确认
  await tagConn.receiveFrame([makeStartPacket(0), makeTimeLimitPacket(0, 180)]);
  assert.equal(countTimeConfirms(tagConn.ws.sent), 0);

  // 同队触发 MSG_TAG_SWAP(side=0) 换上 seat 1（即自己 localSeat 1）后收到 side 0 读秒：立即发送确认！
  await tagConn.receiveFrame([
    game(MSG_TAG_SWAP, 0),
    makeTimeLimitPacket(0, 160),
  ]);
  assert.equal(countTimeConfirms(tagConn.ws.sent), 1);

  // 5. 异步 onMsgStart 滞后于早到 MSG_TAG_SWAP 执行时，绝不能用初始 roomStore.tagSeats 回滚覆盖已翻转的权威搭档席位！
  await onMsgStart(getUIContainer(), {
    playerType: 1,
    duelRule: 5,
    life1: 8000,
    life2: 8000,
    deckSize1: 40,
    deckSize2: 40,
    extraSize1: 15,
    extraSize2: 15,
  });
  assert.deepEqual(matStore.timeLimits.authoritativeTagSeats, [1, 3]);
  await tagConn.receiveFrame([makeTimeLimitPacket(0, 155)]);
  assert.equal(countTimeConfirms(tagConn.ws.sent), 2);
});

test("await 型交互弹窗挂起等待玩家响应期间，分帧后到的 STOC_TIME_LIMIT 立即启动读秒而不锁在 pendingAuthoritative", async (t) => {
  resetUniverse();
  t.after(() => resetUniverse());

  const conn = initSocket({
    duel: makeLiveDuel(),
    ip: "ws://127.0.0.1:7911",
    player: "PlayerA",
    passWd: "",
    onState: () => {},
  });
  initUIContainer(conn);
  t.after(() => closeSocket(conn));

  matStore.selfType = 1;
  matStore.timeLimits.noteAuthoritativeStart(1);
  matStore.beginNextDuelStart().finish();

  const lookahead = getLookahead(conn)!;
  const selectEffectYnPkt = game(MSG_SELECT_EFFECTYN, 0);

  // 第一帧仅抵达 MSG_SELECT_EFFECTYN：进入交互处理器并挂起等待玩家点击
  const firstFrame = (await conn.receiveFrame([selectEffectYnPkt])) as {
    data: YgoProPacket[];
  };
  const dispatchedPkt = firstFrame.data[0];
  lookahead.beginDispatch(dispatchedPkt);
  assert.equal(lookahead.shouldDeferClock(), true);

  // gameMsg.ts 跨过前置演出抵达交互等待点，调用 markAwaitingInput()
  lookahead.markAwaitingInput();
  assert.equal(lookahead.hasWorkAhead(), true);
  assert.equal(lookahead.shouldDeferClock(), false);

  // 第二帧紧随其后独立抵达 STOC_TIME_LIMIT(player=0, left=120)：必须立即启动界面倒计时！
  await conn.receiveFrame([makeTimeLimitPacket(0, 120)]);
  assert.equal(countTimeConfirms(conn.ws.sent), 1);
  assert.equal(matStore.timeLimits.pendingAuthoritative, null);
  assert.equal(matStore.timeLimits.activePlayer, 0);
  assert.equal(matStore.timeLimits.me, 120);

  lookahead.endDispatch(dispatchedPkt);
  assert.equal(lookahead.hasWorkAhead(), false);
});

test("双打断线重连恢复（DuelResume）在 MSG_RELOAD_FIELD 完成瞬间同步刷新 authoritativeTagSeats", async (t) => {
  resetUniverse();
  t.after(() => resetUniverse());

  roomStore.mode = 2;
  roomStore.selfType = 2; // localSeat = 1（第 1 队搭档 B：第 3 回合轮到 seat 1 在场）
  matStore.selfType = 1; // 先攻队 side 0
  // 模拟断线前停留在第 1 回合的旧搭档席位 [0, 3]
  matStore.timeLimits.authoritativeSelfType = 1;
  matStore.timeLimits.authoritativeTagSeats = [0, 3];

  const resume = new DuelResume(
    {
      mode: 2,
      selfType: 2,
      players: ["A1", "A2", "B1", "B2"],
      perspective: 1,
    },
    () => {},
    "reconnect failed",
  );

  const duel = makeLiveDuel();
  const conn = initSocket({
    duel,
    resume,
    ip: "ws://127.0.0.1:7911",
    player: "A2",
    passWd: "",
    onState: () => {},
  });
  initUIContainer(conn);
  t.after(() => closeSocket(conn));

  // 推进 DuelResume 握手直至第 3 回合（side 0 轮换为搭档 seat 1 在场）的 MSG_RELOAD_FIELD，
  // 且同帧紧随一条 STOC_TIME_LIMIT(player=0, left=95)！
  const joinPayload = new wire.YGOProStocJoinGame()
    .fromPartial({
      info: {
        lflist: 0,
        rule: 0,
        duel_rule: 0,
        no_check_deck: 0,
        no_shuffle_deck: 0,
        start_lp: 8000,
        start_hand: 5,
        draw_count: 1,
        time_limit: 180,
        mode: 2,
      },
    })
    .toPayload();
  const joinPkt = new YgoProPacket(
    joinPayload.byteLength + 1,
    wire.YGOProStocJoinGame.identifier,
    joinPayload,
  );
  const typePayload = new wire.YGOProStocTypeChange()
    .fromPartial({ type: 1 })
    .toPayload();
  const typePkt = new YgoProPacket(
    typePayload.byteLength + 1,
    wire.YGOProStocTypeChange.identifier,
    typePayload,
  );
  const makeEnterPkt = (name: string, pos: number) => {
    const enterPayload = new wire.YGOProStocHsPlayerEnter()
      .fromPartial({ name, pos })
      .toPayload();
    return new YgoProPacket(
      enterPayload.byteLength + 1,
      wire.YGOProStocHsPlayerEnter.identifier,
      enterPayload,
    );
  };
  const duelStartPkt = stoc(wire.YGOProStocDuelStart.identifier);
  const newPhasePayload = new wire.YGOProMsgNewPhase()
    .fromPartial({ phase: 4 })
    .toPayload();
  const newPhaseMain1 = new YgoProPacket(
    newPhasePayload.byteLength + 1,
    STOC_GAME_MSG,
    newPhasePayload,
  );
  const emptySide = {
    lp: 8000,
    mzone: Array.from({ length: 7 }, () => ({ occupied: 0 })),
    szone: Array.from({ length: 8 }, () => ({ occupied: 0 })),
    deckCount: 35,
    handCount: 5,
    graveCount: 0,
    removedCount: 0,
    extraCount: 15,
    extraPCount: 0,
  };
  const reloadPayload = new wire.YGOProMsgReloadField()
    .fromPartial({
      duelRule: 5,
      players: [emptySide, emptySide],
      chains: [],
    })
    .toPayload();
  const reloadFieldPkt = new YgoProPacket(
    reloadPayload.byteLength + 1,
    STOC_GAME_MSG,
    reloadPayload,
  );

  await conn.receiveFrame([
    joinPkt,
    typePkt,
    makeEnterPkt("A1", 0),
    makeEnterPkt("A2", 1),
    makeEnterPkt("B1", 2),
    makeEnterPkt("B2", 3),
    duelStartPkt,
    makeStartPacket(0),
    game(MSG_NEW_TURN, 0), // turn 1 (side 0, seat 0)
    game(MSG_NEW_TURN, 1), // turn 2 (side 1, seat 2)
    game(MSG_NEW_TURN, 0), // turn 3 (side 0, seat 1 -> localSeat 1!)
    newPhaseMain1,
    reloadFieldPkt,
    makeTimeLimitPacket(0, 95),
  ]);

  assert.equal(resume.restored, true);
  assert.deepEqual(matStore.timeLimits.authoritativeTagSeats, [1, 2]);
  // 同帧跟在 MSG_RELOAD_FIELD 后面的己方 STOC_TIME_LIMIT 立即按新权威席位 [1, 2] 回发确认！
  assert.equal(countTimeConfirms(conn.ws.sent), 1);
});

test("cardStore 零脏缓存实时精确查卡，且抽卡/移位/变表示/洗切/互换/数据更新均赋新 CardLocation 触发 Valtio 响应与移动动画", async (t) => {
  resetUniverse();
  const movedUuids: string[] = [];
  registerDuelPresentation({
    callCardMove: async (uuid: string) => {
      movedUuids.push(uuid);
    },
  });
  t.after(() => {
    registerDuelPresentation({
      callCardMove: () => Promise.resolve(),
    });
    resetUniverse();
  });

  const conn = initSocket({
    duel: makeLiveDuel(),
    ip: "ws://127.0.0.1:7911",
    player: "PlayerA",
    passWd: "",
    onState: () => {},
  });
  initUIContainer(conn);
  const container = getUIContainer();
  t.after(() => closeSocket(conn));

  await onMsgStart(container, {
    playerType: 1,
    duelRule: 5,
    life1: 8000,
    life2: 8000,
    deckSize1: 10,
    deckSize2: 10,
    extraSize1: 3,
    extraSize2: 3,
  });

  let valtioNotifyCount = 0;
  const unsubscribe = subscribe(
    cardStore,
    () => {
      valtioNotifyCount += 1;
    },
    true,
  );
  t.after(unsubscribe);

  // 1. 抽 3 张手牌（含对手抽未知卡 code=0）：每张新抽手牌必须替换全新 CardLocation、立即可查且全部触发 callCardMove！
  movedUuids.length = 0;
  const topDeckBeforeDraw = cardStore
    .at(ygopro.CardZone.DECK, 0)
    .slice()
    .sort((a, b) => b.location.sequence - a.location.sequence)
    .slice(0, 3);
  const oldLocRefs = topDeckBeforeDraw.map((c) => c.location);

  await onMsgDraw(container, {
    count: 3,
    player: 0,
    cards: [89631139, 46986414, 74677422],
  });

  const handAfterDraw = cardStore.at(ygopro.CardZone.HAND, 0);
  assert.equal(handAfterDraw.length, 3);
  for (let i = 0; i < 3; i++) {
    const drawn = cardStore.at(ygopro.CardZone.HAND, 0, i);
    assert.ok(drawn, `hand slot ${i} must be immediately queryable`);
    assert.equal(drawn.uuid, topDeckBeforeDraw[i].uuid);
    assert.notEqual(drawn.location, oldLocRefs[i]);
    assert.equal(movedUuids.includes(drawn.uuid), true);
  }

  // 对手抽未知卡（deckReserved=true 且 code=0，仅改变 handCode 与 location），依然触发 Valtio 通知与抽卡动画
  matStore.deckReserved = true;
  const opTopCard = cardStore
    .at(ygopro.CardZone.DECK, 1)
    .slice()
    .sort((a, b) => b.location.sequence - a.location.sequence)[0];
  const prevNotify = valtioNotifyCount;
  movedUuids.length = 0;
  await onMsgDraw(container, { count: 1, player: 1, cards: [0] });
  assert.ok(valtioNotifyCount > prevNotify);
  assert.equal(cardStore.at(ygopro.CardZone.HAND, 1, 0)?.uuid, opTopCard.uuid);
  assert.equal(movedUuids.includes(opTopCard.uuid), true);
  matStore.deckReserved = false;

  // 2. 打出第 0 张手牌上场（shiftSequences 移位其余手牌）：其余手牌序号实时前移且 CardLocation 引用全部刷新
  const hand0 = cardStore.at(ygopro.CardZone.HAND, 0, 0)!;
  const hand1 = cardStore.at(ygopro.CardZone.HAND, 0, 1)!;
  const hand2 = cardStore.at(ygopro.CardZone.HAND, 0, 2)!;
  const hand1PrevLoc = hand1.location;
  const hand2PrevLoc = hand2.location;

  await onMsgMove(container, {
    code: hand0.code,
    from: new ygopro.CardLocation({
      controller: 0,
      zone: ygopro.CardZone.HAND,
      sequence: 0,
      position: ygopro.CardPosition.FACEUP_ATTACK,
    }),
    to: new ygopro.CardLocation({
      controller: 0,
      zone: ygopro.CardZone.MZONE,
      sequence: 2,
      position: ygopro.CardPosition.FACEDOWN_DEFENSE,
    }),
    reason: 0,
  });

  assert.equal(cardStore.at(ygopro.CardZone.MZONE, 0, 2)?.uuid, hand0.uuid);
  assert.equal(cardStore.at(ygopro.CardZone.HAND, 0, 0)?.uuid, hand1.uuid);
  assert.equal(cardStore.at(ygopro.CardZone.HAND, 0, 1)?.uuid, hand2.uuid);
  assert.equal(cardStore.at(ygopro.CardZone.HAND, 0, 2), undefined);
  assert.notEqual(hand1.location, hand1PrevLoc);
  assert.notEqual(hand2.location, hand2PrevLoc);

  // 3. 场上改变表示形式（onMsgPosChange）与数据位置同步（onMsgUpdateData）：即使 code 不变也触发 Valtio 通知
  const notifyBeforePos = valtioNotifyCount;
  const locBeforePos = hand0.location;
  await onMsgPosChange(container, {
    card_info: {
      code: 0,
      controller: 0,
      location: ygopro.CardZone.MZONE,
      sequence: 2,
    },
    pre_position: ygopro.CardPosition.FACEDOWN_DEFENSE,
    cur_position: ygopro.CardPosition.FACEUP_ATTACK,
  });
  assert.notEqual(hand0.location, locBeforePos);
  assert.equal(hand0.location.position, ygopro.CardPosition.FACEUP_ATTACK);
  assert.ok(valtioNotifyCount > notifyBeforePos);

  const notifyBeforeUpdate = valtioNotifyCount;
  await onMsgUpdateData(container, {
    player: 0,
    zone: ygopro.CardZone.MZONE,
    actions: [
      {
        code: -1,
        alias: -1,
        type_: -1,
        level: -1,
        rank: -1,
        attribute: -1,
        race: -1,
        attack: -1,
        defense: -1,
        base_attack: -1,
        base_defense: -1,
        reason: -1,
        reason_card: -1,
        status: -1,
        lscale: -1,
        rscale: -1,
        link: -1,
        overlay_cards: [],
        counters: [],
        updatesPosition: true,
        location: new ygopro.CardLocation({
          controller: 0,
          zone: ygopro.CardZone.MZONE,
          sequence: 2,
          position: ygopro.CardPosition.FACEDOWN_DEFENSE,
        }),
      } as never,
    ],
  });
  assert.equal(hand0.location.position, ygopro.CardPosition.FACEDOWN_DEFENSE);
  assert.ok(valtioNotifyCount > notifyBeforeUpdate);

  // 4. 再盖放第 2 只怪兽到 MZONE:0，附带 1 张超量素材，验证 shuffleSetCard 与 swap 实时精确互换
  await onMsgMove(container, {
    code: hand1.code,
    from: new ygopro.CardLocation({
      controller: 0,
      zone: ygopro.CardZone.HAND,
      sequence: 0,
      position: ygopro.CardPosition.FACEUP_ATTACK,
    }),
    to: new ygopro.CardLocation({
      controller: 0,
      zone: ygopro.CardZone.MZONE,
      sequence: 0,
      position: ygopro.CardPosition.FACEDOWN_DEFENSE,
    }),
    reason: 0,
  });
  await onMsgMove(container, {
    code: hand2.code,
    from: new ygopro.CardLocation({
      controller: 0,
      zone: ygopro.CardZone.HAND,
      sequence: 0,
      position: ygopro.CardPosition.FACEUP_ATTACK,
    }),
    to: new ygopro.CardLocation({
      controller: 0,
      zone: ygopro.CardZone.MZONE,
      sequence: 0,
      position: ygopro.CardPosition.FACEDOWN_DEFENSE,
      is_overlay: true,
      overlay_sequence: 0,
    }),
    reason: 0,
  });
  assert.equal(
    cardStore.findOverlay(ygopro.CardZone.MZONE, 0, 0)[0]?.uuid,
    hand2.uuid,
  );

  // 盖卡洗切将带素材宿主从 MZONE:0 换到 MZONE:2
  await onMsgShuffleSetCard(container, {
    zone: ygopro.CardZone.MZONE,
    from_locations: [
      new ygopro.CardLocation({
        controller: 0,
        zone: ygopro.CardZone.MZONE,
        sequence: 0,
      }),
      new ygopro.CardLocation({
        controller: 0,
        zone: ygopro.CardZone.MZONE,
        sequence: 2,
      }),
    ],
    overlay_locations: [
      new ygopro.CardLocation({
        controller: 0,
        zone: ygopro.CardZone.MZONE,
        sequence: 2,
      }),
      new ygopro.CardLocation({
        controller: 0,
        zone: ygopro.CardZone.EMPTY,
        sequence: 0,
      }),
    ],
  });
  assert.equal(cardStore.at(ygopro.CardZone.MZONE, 0, 2)?.uuid, hand1.uuid);
  assert.equal(cardStore.at(ygopro.CardZone.MZONE, 0, 0)?.uuid, hand0.uuid);
  assert.equal(
    cardStore.findOverlay(ygopro.CardZone.MZONE, 0, 2)[0]?.uuid,
    hand2.uuid,
  );

  // Swap 将 MZONE:2 与 MZONE:0 再次互换，超量素材同步跟随宿主
  await onMsgSwap(container, {
    code1: 46986414,
    location1: new ygopro.CardLocation({
      controller: 0,
      zone: ygopro.CardZone.MZONE,
      sequence: 2,
      position: ygopro.CardPosition.FACEUP_ATTACK,
    }),
    code2: 89631139,
    location2: new ygopro.CardLocation({
      controller: 0,
      zone: ygopro.CardZone.MZONE,
      sequence: 0,
      position: ygopro.CardPosition.FACEUP_ATTACK,
    }),
  });
  assert.equal(cardStore.at(ygopro.CardZone.MZONE, 0, 0)?.uuid, hand1.uuid);
  assert.equal(cardStore.at(ygopro.CardZone.MZONE, 0, 2)?.uuid, hand0.uuid);
  assert.equal(
    cardStore.findOverlay(ygopro.CardZone.MZONE, 0, 0)[0]?.uuid,
    hand2.uuid,
  );

  // 洗切卡组与现世冥界逆转（swapGraveDeck）后卡组/墓地/额外卡组查询与序号 100% 一致
  await onMsgShuffleDeck(container, { player: 0 });
  const remainingDeckCount = cardStore.at(ygopro.CardZone.DECK, 0).length;
  assert.equal(remainingDeckCount, 7);
  await onMsgSwapGraveDeck(container, { player: 0 });
  assert.equal(cardStore.at(ygopro.CardZone.GRAVE, 0).length, 7);
  assert.equal(cardStore.at(ygopro.CardZone.DECK, 0).length, 0);

  // 即使测试脚本直接原地修改 card.location.sequence，零脏缓存实时扫描也立即可见
  hand0.location = { ...hand0.location, sequence: 4 };
  assert.equal(cardStore.at(ygopro.CardZone.MZONE, 0, 4)?.uuid, hand0.uuid);
  assert.equal(cardStore.at(ygopro.CardZone.MZONE, 0, 2), undefined);

  // placeStore 乱序写入槽位后，snapshotNonDefaultSlots 保持确定性排序无失步
  placeStore.reset();
  placeStore.inner[ygopro.CardZone.SZONE].op[2].disabled = true;
  placeStore.inner[ygopro.CardZone.MZONE].me[4].disabled = true;
  placeStore.inner[ygopro.CardZone.MZONE].me[1].chainIndex.push(1);
  const sparse = placeStore.snapshotNonDefaultSlots();
  assert.deepEqual(
    sparse.map((s) => `${s.zone}:${s.side}:${s.sequence}`),
    [
      `${ygopro.CardZone.MZONE}:me:1`,
      `${ygopro.CardZone.MZONE}:me:4`,
      `${ygopro.CardZone.SZONE}:op:2`,
    ],
  );
});
