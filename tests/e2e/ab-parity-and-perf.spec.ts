import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import initSqlJs from "sql.js";
import * as wire from "ygopro-msg-encode";

import { buildReplayRecord, snapshotDuelDom } from "./helpers/replay";
import { continueLocalRoute, newOfflineContext, test } from "./offline";

type RendererMode = "dom" | "webgl";

interface PerfWindowSample {
  durationMs: number;
  rafCallbacks: number;
  webglDrawCalls: number;
  longTasks: number;
  longTaskTotalMs: number;
  frameGapP50Ms: number;
  frameGapP95Ms: number;
  frameGapP99Ms: number;
  maxFrameGapMs: number;
}

interface PerfProbeApi {
  resetCounts: () => void;
  measureIdleWindow: (durationMs: number) => Promise<{
    durationMs: number;
    rafCallbacks: number;
    webglDrawCalls: number;
  }>;
  beginActiveSampling: () => void;
  endActiveSampling: () => PerfWindowSample;
}

interface AbHarnessWindow {
  __sent: number[][];
  __abPerfProbe: PerfProbeApi;
  __abSendBatch: (payloads: number[][]) => Promise<number>;
  __abLoadReplay: (bytes: number[]) => Promise<{
    total: number;
    turns: number[];
  }>;
  __abPopulateFullBoard: () => Promise<number>;
}

interface AnimationParityReport {
  renderer: RendererMode;
  openingBatchMs: number;
  handCodesAfterOpening: number[];
  normalSummonResponse: number[];
  normalSummonBatchMs: number;
  normalSummonVisibleMs: number;
  normalSummonFrames: number;
  spSummonResponse: number[];
  spSummonBatchMs: number;
  spSummonVisibleMs: number;
  spSummonFrames: number;
  flipSetFacingBefore: "front" | "back";
  flipSummonResponse: number[];
  flipBatchMs: number;
  flipTransitionMs: number;
  flipIntermediateFrames: number;
  flipFacingAfter: "front" | "back";
  flipSummonEffectSeen: boolean;
  sixthHandFocusMs: number;
  fieldChainFocusMs: number;
  chainCancelResponse: number[];
  chainRelationBadgeTitles: string[];
  relationSourceEdgeDistPx: number;
  relationTargetEdgeDistPx: number;
  destructionStages: string[];
  destructionDestination: string;
  destructionVisibleMs: number;
}

interface SelectOptionSnapshot {
  code: number;
  controller: number;
  zone: string;
  sequence: number;
  response: number;
}

interface CardModalSnapshot {
  code: string | null;
  name: string;
  detailText: string;
}

interface DropdownAlignmentSample {
  targetLabel: string;
  inViewport: boolean;
  aboveCard: boolean;
  horizontalDeltaPx: number;
  verticalGapPx: number;
  actionTestIds: string[];
}

interface PointingParityReport {
  renderer: RendererMode;
  modalOptions: SelectOptionSnapshot[];
  modalInspections: CardModalSnapshot[];
  modalResponse: number[];
  fieldSelectableCards: Array<{
    code: number;
    zone: string;
    sequence: number;
  }>;
  shuffledCardInspection: CardModalSnapshot;
  fieldSelectionResponse: number[];
  dropdownAlignments: DropdownAlignmentSample[];
}

interface ExtremePerfReport {
  renderer: RendererMode;
  fullBoardCardCount: number;
  totalDomNodes: number;
  matDomNodes: number;
  matVisibleLayoutNodes: number;
  cardImgNodes: number;
  preserve3dNodes: number;
  idle500msRafCallbacks: number;
  idle500msWebglDrawCalls: number;
  playbackFramesDispatched: number;
  playbackSample: PerfWindowSample;
  seekTargets: number[];
  seekDurationsMs: number[];
  seekAvgMs: number;
  seekP95Ms: number;
  seekMaxMs: number;
  seekLongTasks: number;
}

// Wire 协议区域与表示形式常量（严格对应 YGOPro Core bitmask）
const LOC_DECK = 0x01;
const LOC_HAND = 0x02;
const LOC_MZONE = 0x04;
const LOC_SZONE = 0x08;
const LOC_GRAVE = 0x10;
const LOC_EXTRA = 0x40;

const POS_FACEUP_ATTACK = 0x1;
const POS_FACEUP_DEFENSE = 0x4;
const POS_FACEDOWN_DEFENSE = 0x8;

const REASON_DESTROY = 0x01;
const REASON_EFFECT = 0x40;

const VIEWPORT = { width: 1440, height: 900 } as const;

const TEST_CARDS = [
  {
    id: 1000001,
    type: 0x21,
    atk: 1800,
    def: 1200,
    level: 4,
    race: 1,
    attribute: 0x10,
    name: "新宇侠·先锋",
    desc: "①：1回合1次，以场上1只怪兽为对象才能发动。那只怪兽破坏。",
    str1: "破坏对象怪兽",
  },
  {
    id: 1000002,
    type: 0x21,
    atk: 1500,
    def: 2000,
    level: 4,
    race: 1,
    attribute: 0x01,
    name: "星尘守护者",
    desc: "①：守备表示存在时可以发动守护效果。",
    str1: "发动守护屏障",
  },
  {
    id: 1000003,
    type: 0x200021,
    atk: 900,
    def: 1400,
    level: 3,
    race: 2,
    attribute: 0x20,
    name: "反转魔术师",
    desc: "①：这张卡反转召唤成功的场合发动。从卡组抽1张卡。",
    str1: "反转抽卡",
  },
  {
    id: 1000004,
    type: 0x02,
    atk: 0,
    def: 0,
    level: 0,
    race: 0,
    attribute: 0,
    name: "强欲魔导书",
    desc: "①：从自己卡组抽2张卡。",
    str1: "抽2张卡",
  },
  {
    id: 1000005,
    type: 0x04,
    atk: 0,
    def: 0,
    level: 0,
    race: 0,
    attribute: 0,
    name: "次元幽闭",
    desc: "①：对方怪兽攻击宣言时，将那只攻击怪兽除外。",
    str1: "除外攻击怪兽",
  },
  {
    id: 1000006,
    type: 0x21,
    atk: 0,
    def: 1800,
    level: 3,
    race: 0x10,
    attribute: 0x04,
    name: "灰流春风使",
    desc: "①：把这张卡从手卡丢弃才能发动。无效从卡组抽卡的效果。",
    str1: "手牌诱发无效",
  },
  {
    id: 1000007,
    type: 0x21,
    atk: 2800,
    def: 2200,
    level: 8,
    race: 8,
    attribute: 0x20,
    name: "暗黑暴君",
    desc: "对方场上的高攻击力恶魔族怪兽。",
    str1: "暴君威压",
  },
  {
    id: 1000008,
    type: 0x21,
    atk: 2400,
    def: 1600,
    level: 6,
    race: 0x2000,
    attribute: 0x10,
    name: "墓地苏生龙",
    desc: "①：这张卡在墓地存在的场合才能发动。自身从墓地特殊召唤。",
    str1: "墓地自我苏生",
  },
  {
    id: 1000009,
    type: 0x80002,
    atk: 0,
    def: 0,
    level: 0,
    race: 0,
    attribute: 0,
    name: "远古星辰遗迹",
    desc: "①：双方场上的龙族怪兽攻击力上升300。",
    str1: "场地检索",
  },
  {
    id: 1000010,
    type: 0x61,
    atk: 2600,
    def: 2100,
    level: 8,
    race: 1,
    attribute: 0x10,
    name: "元素英雄 新星主",
    desc: "融合/效果怪兽：可以从额外卡组特殊召唤。",
    str1: "额外特殊召唤",
  },
] as const;

let releaseDatabase: Buffer;
let preReleaseDatabase: Buffer;

const summaryResults: {
  animation?: Record<RendererMode, AnimationParityReport>;
  pointing?: Record<RendererMode, PointingParityReport>;
  perf?: Record<RendererMode, ExtremePerfReport>;
} = {};

function encodeGamePayload(msg: wire.YGOProMsgBase): number[] {
  const full = new wire.YGOProStocGameMsg()
    .fromPartial({ msg })
    .toFullPayload();
  // full 格式为 [len_lo, len_hi, 1(STOC_GAME_MSG), opcode, ...payload]，返回 [opcode, ...payload]
  return [...full.subarray(3)];
}

function packTargetLocation(
  controller: number,
  location: number,
  sequence: number,
  position = POS_FACEUP_ATTACK,
): number {
  return (
    ((controller & 0xff) |
      ((location & 0xff) << 8) |
      ((sequence & 0xff) << 16) |
      ((position & 0xff) << 24)) >>>
    0
  );
}

function buildUpdateCardCodePayload(
  controller: number,
  location: number,
  sequence: number,
  code: number,
): number[] {
  const query = new Uint8Array(12);
  const view = new DataView(query.buffer);
  view.setUint32(0, 12, true);
  view.setUint32(4, 0x1, true);
  view.setInt32(8, code, true);
  return [7, controller, location, sequence, ...query];
}

function buildShuffleSetCardPayload(
  location: number,
  oldSlots: Array<{
    controller: number;
    location: number;
    sequence: number;
    position: number;
  }>,
  newSlots: Array<{
    controller: number;
    location: number;
    sequence: number;
    position: number;
  }>,
): number[] {
  const count = oldSlots.length;
  const payload: number[] = [36, location, count];
  for (const s of oldSlots) {
    payload.push(s.controller, s.location, s.sequence, s.position);
  }
  for (const s of newSlots) {
    payload.push(s.controller, s.location, s.sequence, s.position);
  }
  return payload;
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor(sorted.length * q)),
  );
  return Number(sorted[idx].toFixed(2));
}

/** 安装零污染浏览器侧性能探针：拦截 rAF、LongTask 与 WebGL drawArrays/drawElements。 */
async function installPerfProbeInitScript(
  context: BrowserContext,
  renderer: RendererMode,
): Promise<void> {
  await context.addInitScript((mode: RendererMode) => {
    localStorage.setItem("__neos_mat_renderer__", mode);
    localStorage.setItem(
      "__neo_setting_config__",
      JSON.stringify({ animation: { enabled: true, speed: 0.7 } }),
    );

    let rafCount = 0;
    let drawCallCount = 0;
    let activeSampling = false;
    let activeStartedAt = 0;
    let lastFrameTime: number | null = null;
    let frameGaps: number[] = [];
    let longTaskDurations: number[] = [];
    let observer: PerformanceObserver | null = null;
    let samplingLoopId: number | null = null;

    const rawRaf = window.requestAnimationFrame.bind(window);
    const rawCancelRaf = window.cancelAnimationFrame.bind(window);

    // 区分被测应用发起的 rAF 与采样器内部帧间隔探针，确保静止 0 空转采样绝不自污染
    window.requestAnimationFrame = (callback: FrameRequestCallback): number => {
      rafCount += 1;
      return rawRaf(callback);
    };

    const hookWebglProto = (proto: Record<string, unknown> | undefined) => {
      if (!proto) return;
      for (const method of [
        "drawElements",
        "drawArrays",
        "drawElementsInstanced",
        "drawArraysInstanced",
      ]) {
        const orig = proto[method];
        if (typeof orig !== "function") continue;
        proto[method] = function (...args: unknown[]) {
          drawCallCount += 1;
          return (orig as (...a: unknown[]) => unknown).apply(this, args);
        };
      }
    };

    if (typeof WebGLRenderingContext !== "undefined") {
      hookWebglProto(
        WebGLRenderingContext.prototype as unknown as Record<string, unknown>,
      );
    }
    if (typeof WebGL2RenderingContext !== "undefined") {
      hookWebglProto(
        WebGL2RenderingContext.prototype as unknown as Record<string, unknown>,
      );
    }

    const calcQuantile = (sorted: number[], q: number): number => {
      if (!sorted.length) return 0;
      const i = Math.min(
        sorted.length - 1,
        Math.max(0, Math.floor(sorted.length * q)),
      );
      return Number(sorted[i].toFixed(2));
    };

    const api: PerfProbeApi = {
      resetCounts() {
        rafCount = 0;
        drawCallCount = 0;
      },
      async measureIdleWindow(durationMs: number) {
        const startRaf = rafCount;
        const startDraw = drawCallCount;
        const t0 = performance.now();
        await new Promise<void>((resolve) => setTimeout(resolve, durationMs));
        return {
          durationMs: Number((performance.now() - t0).toFixed(2)),
          rafCallbacks: rafCount - startRaf,
          webglDrawCalls: drawCallCount - startDraw,
        };
      },
      beginActiveSampling() {
        if (activeSampling) return;
        activeSampling = true;
        rafCount = 0;
        drawCallCount = 0;
        frameGaps = [];
        longTaskDurations = [];
        lastFrameTime = null;
        activeStartedAt = performance.now();

        if (typeof PerformanceObserver !== "undefined") {
          try {
            observer = new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (entry.duration > 50) {
                  longTaskDurations.push(entry.duration);
                }
              }
            });
            observer.observe({ type: "longtask" });
          } catch {
            observer = null;
          }
        }

        const tick = (now: number) => {
          if (!activeSampling) return;
          if (lastFrameTime !== null) {
            frameGaps.push(now - lastFrameTime);
          }
          lastFrameTime = now;
          samplingLoopId = rawRaf(tick);
        };
        samplingLoopId = rawRaf(tick);
      },
      endActiveSampling() {
        activeSampling = false;
        if (samplingLoopId !== null) {
          rawCancelRaf(samplingLoopId);
          samplingLoopId = null;
        }
        if (observer) {
          observer.disconnect();
          observer = null;
        }
        const durationMs = Number(
          (performance.now() - activeStartedAt).toFixed(2),
        );
        const sorted = frameGaps.slice().sort((a, b) => a - b);
        const longTaskTotalMs = Number(
          longTaskDurations.reduce((acc, v) => acc + v, 0).toFixed(2),
        );
        return {
          durationMs,
          rafCallbacks: rafCount,
          webglDrawCalls: drawCallCount,
          longTasks: longTaskDurations.length,
          longTaskTotalMs,
          frameGapP50Ms: calcQuantile(sorted, 0.5),
          frameGapP95Ms: calcQuantile(sorted, 0.95),
          frameGapP99Ms: calcQuantile(sorted, 0.99),
          maxFrameGapMs: sorted.length
            ? Number(sorted[sorted.length - 1].toFixed(2))
            : 0,
        };
      },
    };

    (window as unknown as AbHarnessWindow).__abPerfProbe = api;
  }, renderer);
}

/** 创建挂载完整本地资源拦截与真实联机 PacketLookaheadQueue 管道的决斗页面。 */
async function createDuelHarnessPage(
  browser: Browser,
  renderer: RendererMode,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await newOfflineContext(browser, { viewport: VIEWPORT });
  await installPerfProbeInitScript(context, renderer);
  const page = await context.newPage();

  await page.route("**/ygopro-super-pre/data/version.txt", (route) =>
    route.fulfill({ body: "1792173550" }),
  );
  await page.route(/\.cdb(?:\?.*)?$/, (route) =>
    route.fulfill({
      body: route.request().url().includes("test-release.cdb")
        ? preReleaseDatabase
        : releaseDatabase,
    }),
  );
  await page.route("**/*.conf", (route) =>
    route.fulfill({
      body: [
        "!system 23 即将结束主要阶段",
        "!system 203 是否要进行连锁？",
        "!system 212 已选择的卡",
        "!system 501 请选择要丢弃的手卡",
        "!system 505 请选择场上要操作的卡片",
        "!system 506 请选择要加入手卡的卡",
        "!system 1001 手牌",
        "!system 1002 怪兽区",
        "!system 1003 魔法与陷阱区",
        "!system 1004 墓地",
        "!system 1005 除外",
        "!system 1006 额外卡组",
        "!system 1150 发动效果",
        "!system 1151 召唤",
        "!system 1152 特殊召唤",
        "!system 1153 盖放",
        "!system 1154 反转召唤",
        "!system 1155 改变表示形式",
        "!system 1211 确认",
        "!system 1295 取消",
        "!system 1296 完成选择",
      ].join("\n"),
    }),
  );
  await page.route(/\/test-release-v2\.json(?:\?.*)?$/, (route) =>
    route.fulfill({ json: [] }),
  );
  await page.route("**/api/v0/idChangelog.jsonp", (route) =>
    route.fulfill({
      path: path.resolve("tests/e2e/fixtures/replays/idChangelog.json"),
      contentType: "application/json",
    }),
  );
  await page.route(/\.(webp|jpg|png)(\?.*)?$/, (route) => {
    const req = route.request();
    const reqUrl = req.url();
    if (
      req.resourceType() === "script" ||
      /[?&]import(?:&|$|=)/.test(reqUrl) ||
      /\/(?:src|neos-assets|neos-filed)\//.test(reqUrl)
    ) {
      return continueLocalRoute(route);
    }
    return route.fulfill({
      contentType: "image/svg+xml",
      body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 177 258"><rect width="177" height="258" fill="#5e4b3a"/><rect x="8" y="8" width="161" height="242" fill="#233044"/></svg>',
    });
  });

  await page.goto(`/match?renderer=${renderer}`);
  await expect(page.getByTestId("match-deck-select")).toBeVisible();

  await page.evaluate(async (mode: RendererMode) => {
    const { initializeApp } = await import("/src/ui/Layout/utils.ts");
    await initializeApp();
    const { initUIContainer, getUIContainer } = await import(
      "/src/container/compat.ts"
    );
    const { cardStore, matStore, placeStore, replayStore, ChainSetting } =
      await import("/src/stores/index.ts");
    const { settingStore } = await import("/src/stores/settingStore/index.ts");
    const { attachLookahead, detachLookahead } = await import(
      "/src/infra/packetLookahead.ts"
    );
    const { YgoProPacket } = await import(
      "/src/api/ocgcore/ocgAdapter/packet.ts"
    );
    const { LiveFrame } = await import("/src/service/duelResume.ts");
    const { default: handleSocketMessage, preloadSocketRuntime } = await import(
      "/src/service/onSocketMessage.ts"
    );
    await preloadSocketRuntime();

    settingStore.saveAnimationConfig({ enabled: true, speed: 0.7 });
    replayStore.reset();
    matStore.reset();
    placeStore.reset();
    cardStore.reset();
    matStore.selfType = 1;
    matStore.currentPlayer = 0;
    matStore.chainSetting = ChainSetting.CHAIN_AVAILABLE;

    const w = window as unknown as AbHarnessWindow;
    w.__sent = [];

    const conn = {
      cancelled: false,
      isClosed: () => false,
      close: () => {},
      ws: {
        readyState: WebSocket.OPEN,
        send: (data: Uint8Array) => {
          w.__sent.push([...data]);
        },
      },
    };
    detachLookahead();
    const lookahead = attachLookahead(conn);
    initUIContainer(
      conn as unknown as Parameters<typeof initUIContainer>[0],
      "custom",
    );

    // 真实复刻联机单网络帧多包合并到达：先压入 PacketLookaheadQueue 再交由串行队列消费
    w.__abSendBatch = async (payloads: number[][]) => {
      const frames = payloads.map((payload) => {
        const frame = new Uint8Array(payload.length + 3);
        new DataView(frame.buffer).setUint16(0, payload.length + 1, true);
        frame[2] = 1;
        frame.set(payload, 3);
        return frame;
      });
      const totalBytes = frames.reduce((sum, f) => sum + f.byteLength, 0);
      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const f of frames) {
        combined.set(f, offset);
        offset += f.byteLength;
      }
      const deserialized = YgoProPacket.deserialize(combined.buffer);
      const startedAt = performance.now();
      lookahead.enqueue(deserialized, startedAt);
      await handleSocketMessage(
        getUIContainer(),
        new LiveFrame(deserialized, new Set()),
      );
      return Number((performance.now() - startedAt).toFixed(2));
    };

    w.__abPopulateFullBoard = async () => {
      const { fetchCard, ygopro } = await import("/src/api/index.ts");
      const { genCard } = await import("/src/service/utils/genCard.ts");
      const { TYPE_XYZ } = await import("/src/common.ts");
      const cards = [];
      for (const controller of [0, 1]) {
        for (let seq = 0; seq < 30; seq++) {
          cards.push(
            genCard({
              uuid: `full-${controller}-deck-${seq}`,
              code: 0,
              meta: { id: 0, data: {}, text: {} },
              location: new ygopro.CardLocation({
                controller,
                zone: ygopro.CardZone.DECK,
                sequence: seq,
                position: ygopro.CardPosition.FACEDOWN_DEFENSE,
              }),
              counters: {},
              idleInteractivities: [],
              selectInfo: { selectable: false, selected: false },
              status: 0,
              isToken: false,
              targeted: false,
            }),
          );
        }
        for (let seq = 0; seq < 15; seq++) {
          cards.push(
            genCard({
              uuid: `full-${controller}-extra-${seq}`,
              code: 0,
              meta: { id: 0, data: {}, text: {} },
              sleeveType: "extra",
              location: new ygopro.CardLocation({
                controller,
                zone: ygopro.CardZone.EXTRA,
                sequence: seq,
                position: ygopro.CardPosition.FACEDOWN_DEFENSE,
              }),
              counters: {},
              idleInteractivities: [],
              selectInfo: { selectable: false, selected: false },
              status: 0,
              isToken: false,
              targeted: false,
            }),
          );
        }
        for (let seq = 0; seq < 10; seq++) {
          cards.push(
            genCard({
              uuid: `full-${controller}-tzone-${seq}`,
              code: 0,
              meta: { id: 0, data: {}, text: {} },
              location: new ygopro.CardLocation({
                controller,
                zone: ygopro.CardZone.TZONE,
                sequence: seq,
                position: ygopro.CardPosition.FACEDOWN_ATTACK,
              }),
              counters: {},
              idleInteractivities: [],
              selectInfo: { selectable: false, selected: false },
              status: 0,
              isToken: true,
              targeted: false,
            }),
          );
        }
        for (let seq = 0; seq < 6; seq++) {
          const code = controller === 0 ? 1000001 + (seq % 6) : 0;
          cards.push(
            genCard({
              uuid: `full-${controller}-hand-${seq}`,
              code,
              meta: code ? fetchCard(code) : { id: 0, data: {}, text: {} },
              location: new ygopro.CardLocation({
                controller,
                zone: ygopro.CardZone.HAND,
                sequence: seq,
                position: code
                  ? ygopro.CardPosition.FACEUP_ATTACK
                  : ygopro.CardPosition.FACEDOWN_ATTACK,
              }),
              counters: {},
              idleInteractivities: [],
              selectInfo: { selectable: false, selected: false },
              status: 0,
              isToken: false,
              targeted: false,
            }),
          );
        }
        for (let seq = 0; seq < 6; seq++) {
          const code = 1000001 + (seq % 3);
          const meta = fetchCard(code);
          if (seq === 2) {
            meta.data = {
              ...meta.data,
              type: (meta.data.type ?? 0x21) | TYPE_XYZ,
              rank: 4,
            };
          }
          cards.push(
            genCard({
              uuid: `full-${controller}-mzone-${seq}`,
              code,
              meta,
              originalData: { ...meta.data },
              location: new ygopro.CardLocation({
                controller,
                zone: ygopro.CardZone.MZONE,
                sequence: seq,
                position:
                  seq % 2 === 0
                    ? ygopro.CardPosition.FACEUP_ATTACK
                    : ygopro.CardPosition.FACEUP_DEFENSE,
              }),
              counters: seq === 0 ? { 1: 2 } : {},
              idleInteractivities: [],
              selectInfo: { selectable: false, selected: false },
              status: 0,
              isToken: false,
              targeted: false,
            }),
          );
          if (seq === 2) {
            for (let ov = 0; ov < 2; ov++) {
              cards.push(
                genCard({
                  uuid: `full-${controller}-overlay-${ov}`,
                  code: 1000001 + ov,
                  meta: fetchCard(1000001 + ov),
                  location: new ygopro.CardLocation({
                    controller,
                    zone: ygopro.CardZone.MZONE,
                    sequence: 2,
                    position: ygopro.CardPosition.FACEUP_ATTACK,
                    is_overlay: true,
                    overlay_sequence: ov,
                  }),
                  counters: {},
                  idleInteractivities: [],
                  selectInfo: { selectable: false, selected: false },
                  status: 0,
                  isToken: false,
                  targeted: false,
                }),
              );
            }
          }
        }
        for (let seq = 0; seq < 5; seq++) {
          const code = 1000004 + (seq % 2);
          cards.push(
            genCard({
              uuid: `full-${controller}-szone-${seq}`,
              code,
              meta: fetchCard(code),
              location: new ygopro.CardLocation({
                controller,
                zone: ygopro.CardZone.SZONE,
                sequence: seq,
                position: ygopro.CardPosition.FACEUP_ATTACK,
              }),
              counters: {},
              idleInteractivities: [],
              selectInfo: { selectable: false, selected: false },
              status: 0,
              isToken: false,
              targeted: false,
            }),
          );
        }
        for (let seq = 0; seq < 8; seq++) {
          const code = 1000008;
          cards.push(
            genCard({
              uuid: `full-${controller}-grave-${seq}`,
              code,
              meta: fetchCard(code),
              location: new ygopro.CardLocation({
                controller,
                zone: ygopro.CardZone.GRAVE,
                sequence: seq,
                position: ygopro.CardPosition.FACEUP_ATTACK,
              }),
              counters: {},
              idleInteractivities: [],
              selectInfo: { selectable: false, selected: false },
              status: 0,
              isToken: false,
              targeted: false,
            }),
          );
        }
        for (let seq = 0; seq < 5; seq++) {
          const code = 1000009;
          cards.push(
            genCard({
              uuid: `full-${controller}-removed-${seq}`,
              code,
              meta: fetchCard(code),
              location: new ygopro.CardLocation({
                controller,
                zone: ygopro.CardZone.REMOVED,
                sequence: seq,
                position: ygopro.CardPosition.FACEUP_ATTACK,
              }),
              counters: {},
              idleInteractivities: [],
              selectInfo: { selectable: false, selected: false },
              status: 0,
              isToken: false,
              targeted: false,
            }),
          );
        }
      }
      matStore.hint.zones = [];
      matStore.hint.zoneHintAt = 0;
      matStore.clearAttackPresentation();
      cardStore.inner = cards;
      await new Promise(requestAnimationFrame);
      await new Promise(requestAnimationFrame);
      return cardStore.inner.length;
    };

    w.__abLoadReplay = async (bytes: number[]) => {
      const { replayImport } = await import("/src/service/replayImport.ts");
      const raw = new Uint8Array(bytes).buffer;
      await replayImport.select(raw);
      const started = await replayImport.run("play");
      if (!started) {
        throw new Error(
          `录像加载启动失败: ${replayImport.state.error || "未知原因"}`,
        );
      }
      return {
        total: replayStore.total,
        turns: [...replayStore.turns],
      };
    };

    history.pushState({}, "", `/duel?renderer=${mode}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, renderer);

  await expect(page.getByTestId("duel-toolbar")).toBeVisible();
  await expect(page.locator(".duel-mat")).toHaveAttribute(
    "data-renderer",
    renderer,
  );
  if (renderer === "webgl") {
    await expect(page.getByTestId("duel-pixi-canvas")).toBeVisible();
  } else {
    await expect(page.getByTestId("duel-pixi-canvas")).toHaveCount(0);
  }

  return { context, page };
}

/** 获取卡片真实视觉交互表面（WebGL 为 .hitSurface，DOM 为 .img-wrap）。 */
function visualCardSurface(cardLocator: Locator): Locator {
  return cardLocator
    .locator('[class*="hitSurface"], [class*="img-wrap"]')
    .first();
}

test.beforeAll(async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(
    [
      "CREATE TABLE datas (",
      "  id INTEGER PRIMARY KEY, ot INTEGER DEFAULT 3, alias INTEGER DEFAULT 0,",
      "  setcode INTEGER DEFAULT 0, type INTEGER DEFAULT 33, atk INTEGER DEFAULT 0,",
      "  def INTEGER DEFAULT 0, level INTEGER DEFAULT 4, race INTEGER DEFAULT 1,",
      "  attribute INTEGER DEFAULT 1, category INTEGER DEFAULT 0",
      ");",
      "CREATE TABLE texts (",
      "  id INTEGER PRIMARY KEY, name TEXT, desc TEXT,",
      "  str1 TEXT DEFAULT '', str2 TEXT DEFAULT ''",
      ");",
    ].join(" "),
  );
  preReleaseDatabase = Buffer.from(db.export());

  for (const c of TEST_CARDS) {
    db.run(
      "INSERT INTO datas (id, type, atk, def, level, race, attribute) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [c.id, c.type, c.atk, c.def, c.level, c.race, c.attribute],
    );
    db.run(
      "INSERT INTO texts (id, name, desc, str1, str2) VALUES (?, ?, ?, ?, ?)",
      [c.id, c.name, c.desc, c.str1, c.str1],
    );
  }

  // 从 replay 1 的 expected.json 提取全部真实出场实卡密码写入内存卡库，确保回放流 100% 命中本地卡库
  const expectedJsonRaw = await readFile(
    "tests/e2e/fixtures/replays/1/expected.json",
    "utf8",
  );
  const expectedParsed = JSON.parse(expectedJsonRaw) as {
    checkpoints?: Array<{ cards?: Array<{ code?: number }> }>;
  };
  const seenCodes = new Set<number>(TEST_CARDS.map((c) => c.id));
  for (const cp of expectedParsed.checkpoints ?? []) {
    for (const card of cp.cards ?? []) {
      if (card.code && card.code > 0) {
        seenCodes.add(card.code);
      }
    }
  }
  db.run("BEGIN TRANSACTION");
  for (const code of seenCodes) {
    if (TEST_CARDS.some((c) => c.id === code)) continue;
    db.run(
      "INSERT OR IGNORE INTO datas (id, type, atk, def, level, race, attribute) VALUES (?, 33, 1800, 1500, 4, 1, 1)",
      [code],
    );
    db.run(
      "INSERT OR IGNORE INTO texts (id, name, desc, str1, str2) VALUES (?, ?, ?, '效果1', '效果2')",
      [code, `录像卡_${code}`, `录像测试卡片 ${code} 的效果描述`],
    );
  }
  db.run("COMMIT");

  releaseDatabase = Buffer.from(db.export());
  db.close();
});

test.describe("Neos DOM vs PixiJS WebGL 4 维自动化 A/B 对拍与极致性能验证套件", () => {
  test.describe.configure({ timeout: 120_000 });

  test("1. 交互与全动画时长 1:1 对等性测试（Interaction & Animation Parity）", async ({
    browser,
  }, testInfo) => {
    const runScenario = async (
      renderer: RendererMode,
    ): Promise<AnimationParityReport> => {
      const { context, page } = await createDuelHarnessPage(browser, renderer);
      try {
        // 1.1 注入真实联机开局合并帧：[MSG_START, MSG_DRAW(5卡), MSG_DRAW(对方5卡), MSG_NEW_TURN, MSG_NEW_PHASE, MSG_DRAW(第6张手牌), MSG_SELECT_IDLE_CMD]
        const openingPayloads = [
          encodeGamePayload(
            new wire.YGOProMsgStart().fromPartial({
              playerType: 0,
              duelRule: 5,
              startLp0: 8000,
              startLp1: 8000,
              player0: { deckCount: 15, extraCount: 5 },
              player1: { deckCount: 15, extraCount: 5 },
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgDraw().fromPartial({
              player: 0,
              count: 5,
              cards: [1000001, 1000002, 1000003, 1000004, 1000005],
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgDraw().fromPartial({
              player: 1,
              count: 5,
              cards: [0, 0, 0, 0, 0],
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgNewTurn().fromPartial({ player: 0 }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgNewPhase().fromPartial({ phase: 4 }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgDraw().fromPartial({
              player: 0,
              count: 1,
              cards: [1000006],
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgSelectIdleCmd().fromPartial({
              player: 0,
              summonableCount: 1,
              summonableCards: [
                {
                  code: 1000001,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                },
              ],
              spSummonableCount: 1,
              spSummonableCards: [
                {
                  code: 1000002,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 1,
                },
              ],
              msetableCount: 1,
              msetableCards: [
                {
                  code: 1000003,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 2,
                },
              ],
              reposableCount: 0,
              reposableCards: [],
              ssetableCount: 0,
              ssetableCards: [],
              activatableCount: 0,
              activatableCards: [],
              canBp: 1,
              canEp: 1,
              canShuffle: 0,
            }),
          ),
        ];

        const openingBatchMs = await page.evaluate(
          (batch) =>
            (window as unknown as AbHarnessWindow).__abSendBatch(batch),
          openingPayloads,
        );

        const myHandLocator = page.locator(
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"]',
        );
        await expect(myHandLocator).toHaveCount(6);
        const handCodesAfterOpening = await myHandLocator.evaluateAll((nodes) =>
          nodes
            .slice()
            .sort(
              (a, b) =>
                Number(a.getAttribute("data-card-sequence")) -
                Number(b.getAttribute("data-card-sequence")),
            )
            .map((n) => Number(n.getAttribute("data-card-code"))),
        );

        // 1.2 通常召唤与特殊召唤（验证 duel-summon-effect 可见且不被瞬跳过）
        const summonCard = page.locator(
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="0"]',
        );
        await visualCardSurface(summonCard).click();
        await page.getByTestId("duel-action-summon").click();
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as AbHarnessWindow).__sent.length,
            ),
          )
          .toBe(1);
        const normalSummonResponse = await page.evaluate(
          () => (window as unknown as AbHarnessWindow).__sent[0],
        );

        const normalSummonPayloads = [
          encodeGamePayload(
            new wire.YGOProMsgMove().fromPartial({
              code: 1000001,
              previous: {
                controller: 0,
                location: LOC_HAND,
                sequence: 0,
                position: POS_FACEUP_ATTACK,
              },
              current: {
                controller: 0,
                location: LOC_MZONE,
                sequence: 2,
                position: POS_FACEUP_ATTACK,
              },
              reason: 0,
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgSummoning().fromPartial({
              code: 1000001,
              controller: 0,
              location: LOC_MZONE,
              sequence: 2,
              position: POS_FACEUP_ATTACK,
            }),
          ),
          encodeGamePayload(new wire.YGOProMsgSummoned()),
          encodeGamePayload(
            new wire.YGOProMsgSelectIdleCmd().fromPartial({
              player: 0,
              summonableCount: 0,
              summonableCards: [],
              spSummonableCount: 1,
              spSummonableCards: [
                {
                  code: 1000002,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                },
              ],
              reposableCount: 0,
              reposableCards: [],
              msetableCount: 1,
              msetableCards: [
                {
                  code: 1000003,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 1,
                },
              ],
              ssetableCount: 0,
              ssetableCards: [],
              activatableCount: 0,
              activatableCards: [],
              canBp: 1,
              canEp: 1,
              canShuffle: 0,
            }),
          ),
        ];

        const normalSummonStats = await page.evaluate(async (batch) => {
          let firstSeen: number | null = null;
          let lastSeen: number | null = null;
          let frames = 0;
          let running = true;
          const probe = (now: number) => {
            const el = document.querySelector(
              '[data-testid="duel-summon-effect"][data-kind="normal"]',
            );
            if (el) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) {
                if (firstSeen === null) firstSeen = now;
                lastSeen = now;
                frames += 1;
              }
            }
            if (running) requestAnimationFrame(probe);
          };
          requestAnimationFrame(probe);
          const batchMs = await (
            window as unknown as AbHarnessWindow
          ).__abSendBatch(batch);
          running = false;
          return {
            batchMs,
            frames,
            visibleMs:
              firstSeen !== null && lastSeen !== null
                ? Number((lastSeen - firstSeen + 16.7).toFixed(2))
                : 0,
          };
        }, normalSummonPayloads);

        // 特殊召唤（手牌经过 shiftSequences 后 1000002 位于 HAND:0）
        const spSummonCard = page.locator(
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="0"]',
        );
        await visualCardSurface(spSummonCard).click();
        await page.getByTestId("duel-action-sp_summon").click();
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as AbHarnessWindow).__sent.length,
            ),
          )
          .toBe(2);
        const spSummonResponse = await page.evaluate(
          () => (window as unknown as AbHarnessWindow).__sent[1],
        );

        const spSummonPayloads = [
          encodeGamePayload(
            new wire.YGOProMsgMove().fromPartial({
              code: 1000002,
              previous: {
                controller: 0,
                location: LOC_HAND,
                sequence: 0,
                position: POS_FACEUP_ATTACK,
              },
              current: {
                controller: 0,
                location: LOC_MZONE,
                sequence: 1,
                position: POS_FACEUP_DEFENSE,
              },
              reason: 0,
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgSpSummoning().fromPartial({
              code: 1000002,
              controller: 0,
              location: LOC_MZONE,
              sequence: 1,
              position: POS_FACEUP_DEFENSE,
            }),
          ),
          encodeGamePayload(new wire.YGOProMsgSpSummoned()),
          encodeGamePayload(
            new wire.YGOProMsgSelectIdleCmd().fromPartial({
              player: 0,
              summonableCount: 0,
              summonableCards: [],
              spSummonableCount: 0,
              spSummonableCards: [],
              reposableCount: 0,
              reposableCards: [],
              msetableCount: 1,
              msetableCards: [
                {
                  code: 1000003,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                },
              ],
              ssetableCount: 0,
              ssetableCards: [],
              activatableCount: 0,
              activatableCards: [],
              canBp: 1,
              canEp: 1,
              canShuffle: 0,
            }),
          ),
        ];

        const spSummonStats = await page.evaluate(async (batch) => {
          let firstSeen: number | null = null;
          let lastSeen: number | null = null;
          let frames = 0;
          let running = true;
          const probe = (now: number) => {
            const el = document.querySelector(
              '[data-testid="duel-summon-effect"][data-kind="special"]',
            );
            if (el) {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) {
                if (firstSeen === null) firstSeen = now;
                lastSeen = now;
                frames += 1;
              }
            }
            if (running) requestAnimationFrame(probe);
          };
          requestAnimationFrame(probe);
          const batchMs = await (
            window as unknown as AbHarnessWindow
          ).__abSendBatch(batch);
          running = false;
          return {
            batchMs,
            frames,
            visibleMs:
              firstSeen !== null && lastSeen !== null
                ? Number((lastSeen - firstSeen + 16.7).toFixed(2))
                : 0,
          };
        }, spSummonPayloads);

        // 1.3 里侧守备盖放再反转召唤（验证 ry / card-facing 翻面过渡与耗时 >= 180ms）
        const msetCard = page.locator(
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="0"]',
        );
        await visualCardSurface(msetCard).click();
        await page.getByTestId("duel-action-mset").click();
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as AbHarnessWindow).__sent.length,
            ),
          )
          .toBe(3);

        await page.evaluate(
          (batch) =>
            (window as unknown as AbHarnessWindow).__abSendBatch(batch),
          [
            encodeGamePayload(
              new wire.YGOProMsgMove().fromPartial({
                code: 1000003,
                previous: {
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                  position: POS_FACEUP_ATTACK,
                },
                current: {
                  controller: 0,
                  location: LOC_MZONE,
                  sequence: 3,
                  position: POS_FACEDOWN_DEFENSE,
                },
                reason: 0,
              }),
            ),
            encodeGamePayload(
              new wire.YGOProMsgSelectIdleCmd().fromPartial({
                player: 0,
                summonableCount: 0,
                summonableCards: [],
                spSummonableCount: 0,
                spSummonableCards: [],
                reposableCount: 1,
                reposableCards: [
                  {
                    code: 1000003,
                    controller: 0,
                    location: LOC_MZONE,
                    sequence: 3,
                  },
                ],
                msetableCount: 0,
                msetableCards: [],
                ssetableCount: 0,
                ssetableCards: [],
                activatableCount: 0,
                activatableCards: [],
                canBp: 1,
                canEp: 1,
                canShuffle: 0,
              }),
            ),
          ],
        );

        const setMonster = page.locator(
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="3"]',
        );
        const flipSetFacingBefore = await setMonster.evaluate(
          (el): "front" | "back" => {
            const imgWrap = el.querySelector('[class*="img-wrap"]');
            if (imgWrap) {
              const m33 = new DOMMatrix(getComputedStyle(imgWrap).transform)
                .m33;
              return m33 >= 0 ? "front" : "back";
            }
            return el.getAttribute("data-card-facing") === "front"
              ? "front"
              : "back";
          },
        );

        await visualCardSurface(setMonster).click();
        await page.getByTestId("duel-action-pos_change").click();
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as AbHarnessWindow).__sent.length,
            ),
          )
          .toBe(4);
        const flipSummonResponse = await page.evaluate(
          () => (window as unknown as AbHarnessWindow).__sent[3],
        );

        const flipSummonPayloads = [
          encodeGamePayload(
            new wire.YGOProMsgPosChange().fromPartial({
              code: 1000003,
              card: { controller: 0, location: LOC_MZONE, sequence: 3 },
              previousPosition: POS_FACEDOWN_DEFENSE,
              currentPosition: POS_FACEUP_ATTACK,
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgFlipSummoning().fromPartial({
              code: 1000003,
              controller: 0,
              location: LOC_MZONE,
              sequence: 3,
              position: POS_FACEUP_ATTACK,
            }),
          ),
          encodeGamePayload(new wire.YGOProMsgFlipSummoned()),
          encodeGamePayload(
            new wire.YGOProMsgSelectIdleCmd().fromPartial({
              player: 0,
              summonableCount: 0,
              summonableCards: [],
              spSummonableCount: 0,
              spSummonableCards: [],
              reposableCount: 0,
              reposableCards: [],
              msetableCount: 0,
              msetableCards: [],
              ssetableCount: 0,
              ssetableCards: [],
              activatableCount: 0,
              activatableCards: [],
              canBp: 1,
              canEp: 1,
              canShuffle: 0,
            }),
          ),
        ];

        const flipStats = await page.evaluate(async (batch) => {
          const el = document.querySelector<HTMLElement>(
            '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="3"]',
          )!;
          const samples: Array<{
            t: number;
            ryDeg: number;
            airborne: boolean;
            facing: "front" | "back";
          }> = [];
          let flipEffectSeen = false;
          let running = true;

          const readFace = () => {
            const imgWrap = el.querySelector('[class*="img-wrap"]');
            if (imgWrap) {
              const m = new DOMMatrix(getComputedStyle(imgWrap).transform);
              const clamped = Math.max(-1, Math.min(1, m.m33));
              const ryDeg = (Math.acos(clamped) * 180) / Math.PI;
              const depthZ = m.m43;
              return {
                ryDeg,
                airborne: depthZ > 0.15,
                facing: (m.m33 >= 0 ? "front" : "back") as "front" | "back",
              };
            }
            const ryDeg = Math.abs(Number(el.dataset.cardRy ?? "0"));
            const depthZ = Number(el.dataset.cardDepth ?? "0");
            const facing = (
              el.dataset.cardFacing === "back" ? "back" : "front"
            ) as "front" | "back";
            return { ryDeg, airborne: depthZ > 0.15, facing };
          };

          const tick = (now: number) => {
            samples.push({ t: now, ...readFace() });
            if (
              document.querySelector(
                '[data-testid="duel-summon-effect"][data-kind="flip"]',
              )
            ) {
              flipEffectSeen = true;
            }
            if (running) requestAnimationFrame(tick);
          };
          samples.push({ t: performance.now(), ...readFace() });
          requestAnimationFrame(tick);

          const batchMs = await (
            window as unknown as AbHarnessWindow
          ).__abSendBatch(batch);
          await new Promise(requestAnimationFrame);
          samples.push({ t: performance.now(), ...readFace() });
          running = false;

          // 计算从翻面起飞 (ryDeg < 179.5 或腾空 z > 2) 到正面落定桌面 (ryDeg <= 0.8 且 !airborne) 的完整翻面动画时长
          const firstMoveIdx = samples.findIndex(
            (s) => s.ryDeg < 179.5 || s.airborne,
          );
          let settledFrontIdx = samples.length - 1;
          for (let i = samples.length - 1; i >= 0; i--) {
            if (samples[i].ryDeg > 0.8 || samples[i].airborne) {
              settledFrontIdx = Math.min(samples.length - 1, i + 1);
              break;
            }
          }
          const intermediateFrames = samples.filter(
            (s) => s.ryDeg > 5 && s.ryDeg < 175,
          ).length;
          const startIdx = Math.max(0, firstMoveIdx - 1);
          const transitionMs =
            firstMoveIdx >= 0 && settledFrontIdx >= startIdx
              ? Number(
                  (
                    samples[settledFrontIdx].t -
                    samples[startIdx].t +
                    16.7
                  ).toFixed(2),
                )
              : 0;
          const finalFace = readFace();

          return {
            batchMs,
            transitionMs,
            intermediateFrames,
            facingAfter: finalFace.facing,
            flipEffectSeen,
          };
        }, flipSummonPayloads);

        // 1.4 新抽第 6 张手牌（经历 3 次 shiftSequences 后位于 HAND:2）发动效果 + 场上怪兽连锁 + MSG_BECOME_TARGET
        // 先放置对方边缘怪兽格 (controller=1, MZONE:0) 靶子卡 1000007，检验边缘透视 Z=0 箭头贴边精度
        await page.evaluate(
          (batch) =>
            (window as unknown as AbHarnessWindow).__abSendBatch(batch),
          [
            encodeGamePayload(
              new wire.YGOProMsgMove().fromPartial({
                code: 1000007,
                previous: {
                  controller: 1,
                  location: LOC_HAND,
                  sequence: 0,
                  position: POS_FACEDOWN_DEFENSE,
                },
                current: {
                  controller: 1,
                  location: LOC_MZONE,
                  sequence: 0,
                  position: POS_FACEUP_ATTACK,
                },
                reason: 0,
              }),
            ),
          ],
        );

        const chainPayloads = [
          // Chain 1: 新抽的第 6 张手牌 1000006（现位于 HAND:2）发动诱发效果
          encodeGamePayload(
            new wire.YGOProMsgChaining().fromPartial({
              code: 1000006,
              controller: 0,
              location: LOC_HAND,
              sequence: 2,
              subsequence: 0,
              chainCardLocation: {
                controller: 0,
                location: LOC_HAND,
                sequence: 2,
              },
              desc: 1000006 * 16,
              chainCount: 1,
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgChained().fromPartial({ chainCount: 1 }),
          ),
          // Chain 2: 己方场上怪兽 1000001 (MZONE:2) 连锁发动，并取对方边缘格 1000007 (1-MZONE:0) 为对象
          encodeGamePayload(
            new wire.YGOProMsgChaining().fromPartial({
              code: 1000001,
              controller: 0,
              location: LOC_MZONE,
              sequence: 2,
              subsequence: 0,
              chainCardLocation: {
                controller: 0,
                location: LOC_MZONE,
                sequence: 2,
              },
              desc: 1000001 * 16,
              chainCount: 2,
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgBecomeTarget().fromPartial({
              count: 1,
              targets: [packTargetLocation(1, LOC_MZONE, 0, POS_FACEUP_ATTACK)],
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgChained().fromPartial({ chainCount: 2 }),
          ),
          // 紧随联机连锁询问窗口 MSG_SELECT_CHAIN，验证前置两次 callCardFocus 绝不被栅栏秒杀截断
          encodeGamePayload(
            new wire.YGOProMsgSelectChain().fromPartial({
              player: 0,
              count: 1,
              specialCount: 1,
              hint0: 0,
              hint1: 0,
              chains: [
                {
                  edesc: 0,
                  forced: 0,
                  code: 1000004,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                  subsequence: 0,
                  desc: 1000004 * 16,
                },
              ],
            }),
          ),
        ];

        const focusStats = await page.evaluate(async (batch) => {
          const sixthHandEl = document.querySelector<HTMLElement>(
            '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="2"]',
          )!;
          const fieldSourceEl = document.querySelector<HTMLElement>(
            '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="2"]',
          )!;
          let handStart: number | null = null;
          let handEnd: number | null = null;
          let fieldStart: number | null = null;
          let fieldEnd: number | null = null;
          let active = true;

          const sample = (now: number) => {
            if (sixthHandEl.getAttribute("data-card-focusing") === "true") {
              if (handStart === null) handStart = now;
              handEnd = now;
            }
            if (fieldSourceEl.getAttribute("data-card-focusing") === "true") {
              if (fieldStart === null) fieldStart = now;
              fieldEnd = now;
            }
            if (active) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);

          // 注意 MSG_SELECT_CHAIN 会等待玩家响应，故不直接 await 整批完成，而是等待连锁选卡弹窗出现
          const batchPromise = (
            window as unknown as AbHarnessWindow
          ).__abSendBatch(batch);

          await new Promise<void>((resolve) => {
            const check = () => {
              if (
                document.querySelector(
                  '[data-testid="field-selection"], [data-testid="duel-select-cards-modal"]',
                )
              ) {
                resolve();
              } else {
                requestAnimationFrame(check);
              }
            };
            requestAnimationFrame(check);
          });
          // 等待收尾帧落定
          await new Promise((r) => setTimeout(r, 180));
          active = false;
          void batchPromise;

          return {
            sixthHandFocusMs:
              handStart !== null && handEnd !== null
                ? Number((handEnd - handStart + 16.7).toFixed(2))
                : 0,
            fieldChainFocusMs:
              fieldStart !== null && fieldEnd !== null
                ? Number((fieldEnd - fieldStart + 16.7).toFixed(2))
                : 0,
          };
        }, chainPayloads);

        const chainPrompt = page.getByTestId("field-selection");
        await expect(chainPrompt).toBeVisible();

        // 若为展开画廊态则折叠收起看场，悬停场上连锁来源卡 (0-MZONE-2)，验证连锁关系徽章与关系虚线端点对齐卡边
        const foldToggle = chainPrompt.getByTestId("field-selection-toggle");
        if (await foldToggle.isVisible().catch(() => false)) {
          await foldToggle.click();
        }
        const fieldChainSource = page.locator(
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="2"]',
        );
        await visualCardSurface(fieldChainSource).hover();

        await expect(page.getByTestId("field-card-chain-relation")).toHaveCount(
          2,
        );
        await expect(
          page.locator('[data-testid="field-relation"][data-kind="chain"]'),
        ).toHaveCount(1);

        const relationGeometry = await page.evaluate(() => {
          const badges = [
            ...document.querySelectorAll(
              '[data-testid="field-card-chain-relation"]',
            ),
          ].map((b) => b.getAttribute("title") ?? "");
          const sourceCard = document.querySelector<HTMLElement>(
            '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="2"]',
          )!;
          const targetCard = document.querySelector<HTMLElement>(
            '[data-testid="duel-card"][data-card-controller="1"][data-card-zone="MZONE"][data-card-sequence="0"]',
          )!;
          const sourceSurface =
            sourceCard.querySelector<HTMLElement>(
              '[class*="hitSurface"], [class*="img-wrap"]',
            ) ?? sourceCard;
          const targetSurface =
            targetCard.querySelector<HTMLElement>(
              '[class*="hitSurface"], [class*="img-wrap"]',
            ) ?? targetCard;
          const srcRect = sourceSurface.getBoundingClientRect();
          const tgtRect = targetSurface.getBoundingClientRect();

          const pathEl = document.querySelector<SVGPathElement>(
            '[data-testid="field-relation"][data-kind="chain"]',
          )!;
          const matEl = document.querySelector<HTMLElement>(".duel-mat")!;
          const isWebgl = matEl.getAttribute("data-renderer") === "webgl";

          const distToRectBorder = (px: number, py: number, r: DOMRect) => {
            const clampedX = Math.max(r.left, Math.min(r.right, px));
            const clampedY = Math.max(r.top, Math.min(r.bottom, py));
            const outsideDist = Math.hypot(px - clampedX, py - clampedY);
            if (outsideDist > 0) return outsideDist;
            return Math.min(
              px - r.left,
              r.right - px,
              py - r.top,
              r.bottom - py,
            );
          };

          if (isWebgl) {
            const d = pathEl.getAttribute("d") ?? "";
            const nums = (d.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
            const matRect = matEl.getBoundingClientRect();
            const startX = matRect.left + nums[0];
            const startY = matRect.top + nums[1];
            const endX = matRect.left + nums[nums.length - 2];
            const endY = matRect.top + nums[nums.length - 1];
            return {
              badges: badges.sort(),
              sourceEdgeDistPx: Number(
                distToRectBorder(startX, startY, srcRect).toFixed(2),
              ),
              targetEdgeDistPx: Number(
                distToRectBorder(endX, endY, tgtRect).toFixed(2),
              ),
            };
          }

          // DOM 模式下单调斜向二次贝塞尔路径的屏幕投影包围盒左下角即起点、右上角即终点
          const pathRect = pathEl.getBoundingClientRect();
          const startX = pathRect.left;
          const startY = pathRect.bottom;
          const endX = pathRect.right;
          const endY = pathRect.top;
          return {
            badges: badges.sort(),
            sourceEdgeDistPx: Number(
              distToRectBorder(startX, startY, srcRect).toFixed(2),
            ),
            targetEdgeDistPx: Number(
              distToRectBorder(endX, endY, tgtRect).toFixed(2),
            ),
          };
        });

        // 取消连锁询问，提交 CTOS_RESPONSE
        await chainPrompt.getByTestId("field-selection-cancel").click();
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as AbHarnessWindow).__sent.length,
            ),
          )
          .toBe(5);
        const chainCancelResponse = await page.evaluate(
          () => (window as unknown as AbHarnessWindow).__sent[4],
        );

        // 1.5 破坏送墓（验证 duel-destruction 碎裂阶段与完整耗时）
        const destructionPayloads = [
          encodeGamePayload(
            new wire.YGOProMsgChainSolving().fromPartial({ chainCount: 2 }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgMove().fromPartial({
              code: 1000007,
              previous: {
                controller: 1,
                location: LOC_MZONE,
                sequence: 0,
                position: POS_FACEUP_ATTACK,
              },
              current: {
                controller: 1,
                location: LOC_GRAVE,
                sequence: 0,
                position: POS_FACEUP_ATTACK,
              },
              reason: REASON_DESTROY | REASON_EFFECT,
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgChainSolved().fromPartial({ chainCount: 2 }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgChainSolving().fromPartial({ chainCount: 1 }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgChainSolved().fromPartial({ chainCount: 1 }),
          ),
          encodeGamePayload(new wire.YGOProMsgChainEnd()),
          encodeGamePayload(
            new wire.YGOProMsgSelectIdleCmd().fromPartial({
              player: 0,
              summonableCount: 0,
              summonableCards: [],
              spSummonableCount: 0,
              spSummonableCards: [],
              reposableCount: 0,
              reposableCards: [],
              msetableCount: 0,
              msetableCards: [],
              ssetableCount: 0,
              ssetableCards: [],
              activatableCount: 0,
              activatableCards: [],
              canBp: 1,
              canEp: 1,
              canShuffle: 0,
            }),
          ),
        ];

        const destructionStats = await page.evaluate(async (batch) => {
          const stages = new Set<string>();
          let destination = "";
          let firstSeen: number | null = null;
          let lastSeen: number | null = null;
          let active = true;

          const probe = (now: number) => {
            const el = document.querySelector(
              '[data-testid="duel-destruction"]',
            );
            if (el) {
              if (firstSeen === null) firstSeen = now;
              lastSeen = now;
              const st = el.getAttribute("data-stage");
              if (st) stages.add(st);
              destination = el.getAttribute("data-destination") ?? destination;
            }
            if (active) requestAnimationFrame(probe);
          };
          requestAnimationFrame(probe);

          await (window as unknown as AbHarnessWindow).__abSendBatch(batch);
          active = false;
          return {
            stages: [...stages],
            destination,
            visibleMs:
              firstSeen !== null && lastSeen !== null
                ? Number((lastSeen - firstSeen + 16.7).toFixed(2))
                : 0,
          };
        }, destructionPayloads);

        return {
          renderer,
          openingBatchMs,
          handCodesAfterOpening,
          normalSummonResponse,
          normalSummonBatchMs: normalSummonStats.batchMs,
          normalSummonVisibleMs: normalSummonStats.visibleMs,
          normalSummonFrames: normalSummonStats.frames,
          spSummonResponse,
          spSummonBatchMs: spSummonStats.batchMs,
          spSummonVisibleMs: spSummonStats.visibleMs,
          spSummonFrames: spSummonStats.frames,
          flipSetFacingBefore,
          flipSummonResponse,
          flipBatchMs: flipStats.batchMs,
          flipTransitionMs: flipStats.transitionMs,
          flipIntermediateFrames: flipStats.intermediateFrames,
          flipFacingAfter: flipStats.facingAfter,
          flipSummonEffectSeen: flipStats.flipEffectSeen,
          sixthHandFocusMs: focusStats.sixthHandFocusMs,
          fieldChainFocusMs: focusStats.fieldChainFocusMs,
          chainCancelResponse,
          chainRelationBadgeTitles: relationGeometry.badges,
          relationSourceEdgeDistPx: relationGeometry.sourceEdgeDistPx,
          relationTargetEdgeDistPx: relationGeometry.targetEdgeDistPx,
          destructionStages: destructionStats.stages,
          destructionDestination: destructionStats.destination,
          destructionVisibleMs: destructionStats.visibleMs,
        };
      } finally {
        await context.close();
      }
    };

    const dom = await runScenario("dom");
    const webgl = await runScenario("webgl");
    summaryResults.animation = { dom, webgl };

    await testInfo.attach("ab-animation-parity.json", {
      body: JSON.stringify({ dom, webgl }, null, 2),
      contentType: "application/json",
    });

    // 双端协议状态与 CTOS_RESPONSE 字节流 100% 恒等
    expect(webgl.handCodesAfterOpening).toEqual([
      1000001, 1000002, 1000003, 1000004, 1000005, 1000006,
    ]);
    expect(webgl.handCodesAfterOpening).toEqual(dom.handCodesAfterOpening);
    expect(webgl.normalSummonResponse).toEqual(dom.normalSummonResponse);
    expect(webgl.spSummonResponse).toEqual(dom.spSummonResponse);
    expect(webgl.flipSummonResponse).toEqual(dom.flipSummonResponse);
    expect(webgl.chainCancelResponse).toEqual(dom.chainCancelResponse);
    expect(webgl.chainRelationBadgeTitles).toEqual(
      dom.chainRelationBadgeTitles,
    );

    // 联机原速动画完整性断言（严防被栅栏秒杀截断成 <50ms 或被 syncCardStore 吞掉翻面）
    for (const report of [dom, webgl]) {
      expect(
        report.openingBatchMs,
        `${report.renderer} 开局抽卡耗时`,
      ).toBeGreaterThanOrEqual(400);
      expect(
        report.normalSummonFrames,
        `${report.renderer} 通常召唤法阵可见帧`,
      ).toBeGreaterThanOrEqual(2);
      expect(
        report.normalSummonVisibleMs,
        `${report.renderer} 通常召唤法阵时长`,
      ).toBeGreaterThanOrEqual(80);
      expect(
        report.spSummonFrames,
        `${report.renderer} 特殊召唤法阵可见帧`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        report.spSummonVisibleMs,
        `${report.renderer} 特殊召唤法阵时长`,
      ).toBeGreaterThanOrEqual(120);

      expect(
        report.flipSetFacingBefore,
        `${report.renderer} 盖放背面朝向`,
      ).toBe("back");
      expect(
        report.flipFacingAfter,
        `${report.renderer} 反转召唤后正面朝向`,
      ).toBe("front");
      expect(
        report.flipTransitionMs,
        `${report.renderer} 反转召唤翻面过渡时长 >= 180ms`,
      ).toBeGreaterThanOrEqual(180);
      expect(
        report.flipIntermediateFrames,
        `${report.renderer} 反转召唤中间过渡帧`,
      ).toBeGreaterThanOrEqual(2);
      expect(
        report.flipSummonEffectSeen,
        `${report.renderer} 反转召唤法阵可见`,
      ).toBe(true);

      expect(
        report.sixthHandFocusMs,
        `${report.renderer} 第6张手牌发动 callCardFocus 时长`,
      ).toBeGreaterThanOrEqual(350);
      expect(
        report.fieldChainFocusMs,
        `${report.renderer} 场上怪兽连锁 callCardFocus 时长`,
      ).toBeGreaterThanOrEqual(350);

      expect(
        report.relationSourceEdgeDistPx,
        `${report.renderer} 关系线起点贴合卡边`,
      ).toBeLessThanOrEqual(14);
      expect(
        report.relationTargetEdgeDistPx,
        `${report.renderer} 边缘格关系线终点贴合卡边`,
      ).toBeLessThanOrEqual(14);

      expect(
        report.destructionStages,
        `${report.renderer} 破坏包含 break 碎裂阶段`,
      ).toContain("break");
      expect(
        report.destructionDestination,
        `${report.renderer} 破坏送墓目标`,
      ).toBe("grave");
      expect(
        report.destructionVisibleMs,
        `${report.renderer} 破坏动画完整耗时`,
      ).toBeGreaterThanOrEqual(450);
    }
  });

  test("2. 弹窗与卡片指向 100% 精确性对拍（Modal & Dropdown Pointing Parity）", async ({
    browser,
  }, testInfo) => {
    const runPointingScenario = async (
      renderer: RendererMode,
    ): Promise<PointingParityReport> => {
      const { context, page } = await createDuelHarnessPage(browser, renderer);
      try {
        // 2.1 经历抽卡、手牌打出移位（shiftSequences）、墓地/额外入驻与盖卡洗切（MSG_SHUFFLE_SET_CARD）
        await page.evaluate(
          (batch) =>
            (window as unknown as AbHarnessWindow).__abSendBatch(batch),
          [
            encodeGamePayload(
              new wire.YGOProMsgStart().fromPartial({
                playerType: 0,
                duelRule: 5,
                startLp0: 8000,
                startLp1: 8000,
                player0: { deckCount: 20, extraCount: 5 },
                player1: { deckCount: 20, extraCount: 5 },
              }),
            ),
            // 更新己方额外卡组栈顶卡 (sequence=4) 为 1000010 元素英雄 新星主
            buildUpdateCardCodePayload(0, LOC_EXTRA, 4, 1000010),
            // 先抽 5 张手牌
            encodeGamePayload(
              new wire.YGOProMsgDraw().fromPartial({
                player: 0,
                count: 5,
                cards: [1000002, 1000004, 1000005, 1000008, 1000001],
              }),
            ),
            encodeGamePayload(
              new wire.YGOProMsgNewTurn().fromPartial({ player: 0 }),
            ),
            encodeGamePayload(
              new wire.YGOProMsgNewPhase().fromPartial({ phase: 4 }),
            ),
            // 打出 HAND:0 (1000002) 为己方守备表示怪兽 (-90°, MZONE:1)，触发第 1 次 shiftSequences
            encodeGamePayload(
              new wire.YGOProMsgMove().fromPartial({
                code: 1000002,
                previous: {
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                  position: POS_FACEUP_ATTACK,
                },
                current: {
                  controller: 0,
                  location: LOC_MZONE,
                  sequence: 1,
                  position: POS_FACEUP_DEFENSE,
                },
                reason: 0,
              }),
            ),
            // 盖放原 1000004 (现 HAND:0) 到 SZONE:1，触发第 2 次 shiftSequences
            encodeGamePayload(
              new wire.YGOProMsgMove().fromPartial({
                code: 1000004,
                previous: {
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                  position: POS_FACEUP_ATTACK,
                },
                current: {
                  controller: 0,
                  location: LOC_SZONE,
                  sequence: 1,
                  position: POS_FACEDOWN_DEFENSE,
                },
                reason: 0,
              }),
            ),
            // 盖放原 1000005 (现 HAND:0) 到 SZONE:3，触发第 3 次 shiftSequences
            encodeGamePayload(
              new wire.YGOProMsgMove().fromPartial({
                code: 1000005,
                previous: {
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                  position: POS_FACEUP_ATTACK,
                },
                current: {
                  controller: 0,
                  location: LOC_SZONE,
                  sequence: 3,
                  position: POS_FACEDOWN_DEFENSE,
                },
                reason: 0,
              }),
            ),
            // 将原 1000008 (现 HAND:0) 送入己方墓地 GRAVE:0，并从卡组堆墓 1000009 到 GRAVE:1，触发第 4 次 shiftSequences
            encodeGamePayload(
              new wire.YGOProMsgMove().fromPartial({
                code: 1000008,
                previous: {
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                  position: POS_FACEUP_ATTACK,
                },
                current: {
                  controller: 0,
                  location: LOC_GRAVE,
                  sequence: 0,
                  position: POS_FACEUP_ATTACK,
                },
                reason: 0,
              }),
            ),
            encodeGamePayload(
              new wire.YGOProMsgMove().fromPartial({
                code: 1000009,
                previous: {
                  controller: 0,
                  location: LOC_DECK,
                  sequence: 14,
                  position: POS_FACEDOWN_DEFENSE,
                },
                current: {
                  controller: 0,
                  location: LOC_GRAVE,
                  sequence: 1,
                  position: POS_FACEUP_ATTACK,
                },
                reason: 0,
              }),
            ),
            // 此时手牌仅剩 1000001 (HAND:0)；连续补抽 5 张卡凑齐 6 张手牌，其中第 6 张边缘手牌 (HAND:5) 为 1000006！
            encodeGamePayload(
              new wire.YGOProMsgDraw().fromPartial({
                player: 0,
                count: 5,
                cards: [1000003, 1000004, 1000005, 1000007, 1000006],
              }),
            ),
            // 执行盖卡洗切 MSG_SHUFFLE_SET_CARD：将 SZONE:1 (原 1000004) 与 SZONE:3 (原 1000005) 互换槽位，并同步新卡号
            buildShuffleSetCardPayload(
              LOC_SZONE,
              [
                {
                  controller: 0,
                  location: LOC_SZONE,
                  sequence: 1,
                  position: POS_FACEDOWN_DEFENSE,
                },
                {
                  controller: 0,
                  location: LOC_SZONE,
                  sequence: 3,
                  position: POS_FACEDOWN_DEFENSE,
                },
              ],
              [
                {
                  controller: 0,
                  location: LOC_SZONE,
                  sequence: 3,
                  position: POS_FACEDOWN_DEFENSE,
                },
                {
                  controller: 0,
                  location: LOC_SZONE,
                  sequence: 1,
                  position: POS_FACEDOWN_DEFENSE,
                },
              ],
            ),
            buildUpdateCardCodePayload(0, LOC_SZONE, 1, 1000005),
            buildUpdateCardCodePayload(0, LOC_SZONE, 3, 1000004),
          ],
        );

        // 2.2 触发跨区域 MSG_SELECT_CARD (SelectCardsModal)：候选含移位后的手牌与墓地卡
        const selectModalPayloads = [
          encodeGamePayload(
            new wire.YGOProMsgHint().fromPartial({
              type: 3,
              player: 0,
              desc: 506,
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgSelectCard().fromPartial({
              player: 0,
              cancelable: 1,
              min: 2,
              max: 2,
              count: 4,
              cards: [
                {
                  code: 1000001,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 0,
                  subsequence: 0,
                },
                {
                  code: 1000006,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 5,
                  subsequence: 0,
                },
                {
                  code: 1000008,
                  controller: 0,
                  location: LOC_GRAVE,
                  sequence: 0,
                  subsequence: 0,
                },
                {
                  code: 1000009,
                  controller: 0,
                  location: LOC_GRAVE,
                  sequence: 1,
                  subsequence: 0,
                },
              ],
            }),
          ),
        ];

        void page.evaluate(
          (batch) =>
            (window as unknown as AbHarnessWindow).__abSendBatch(batch),
          selectModalPayloads,
        );

        // 上游 PR #158 下含手牌与墓地混合候选直接走中央横向卡图画廊 FieldSelection（手牌同步亮黄框）
        const picker = page.getByTestId("field-selection");
        await expect(picker).toBeVisible();
        const choices = picker.getByTestId("field-selection-choices");
        await expect(choices).toBeVisible();
        const optionLocators = choices.locator(
          '[data-testid="field-selection-target"], [data-testid="duel-select-card-option"]',
        );
        await expect(optionLocators).toHaveCount(4);

        const modalOptions = await optionLocators.evaluateAll((nodes) =>
          nodes.map((n) => ({
            code: Number(n.getAttribute("data-card-code")),
            controller: Number(n.getAttribute("data-card-controller")),
            zone: n.getAttribute("data-card-zone") ?? "",
            sequence: Number(n.getAttribute("data-card-sequence")),
            response: Number(n.getAttribute("data-card-response")),
          })),
        );

        const readCardModalSnapshot = async (): Promise<CardModalSnapshot> => {
          const detail = page.getByTestId("duel-card-detail");
          await expect(detail).toBeVisible();
          return {
            code: await detail.getAttribute("data-card-code"),
            name: (
              (await page.getByTestId("duel-card-name").textContent()) ?? ""
            ).trim(),
            detailText: ((await detail.textContent()) ?? "").trim(),
          };
        };

        const modalInspections: CardModalSnapshot[] = [];
        // 依次点击第 6 张边缘手牌候选 (1000006) 与墓地候选 (1000008)，验证左侧 CardModal 实时联动
        await choices.locator('[data-card-code="1000006"]').click();
        modalInspections.push(await readCardModalSnapshot());

        await choices.locator('[data-card-code="1000008"]').click();
        modalInspections.push(await readCardModalSnapshot());

        await picker.getByTestId("field-selection-submit").click();
        await expect(picker).toHaveCount(0);
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as AbHarnessWindow).__sent.length,
            ),
          )
          .toBe(1);
        const modalResponse = await page.evaluate(
          () => (window as unknown as AbHarnessWindow).__sent[0],
        );

        // 2.3 触发场上选卡 MSG_SELECT_CARD (FieldSelection)：候选含盖卡洗切互换后的 SZONE:1 (1000005)、SZONE:3 (1000004) 与 MZONE:1 (1000002)
        const fieldSelectPayloads = [
          encodeGamePayload(
            new wire.YGOProMsgHint().fromPartial({
              type: 3,
              player: 0,
              desc: 505,
            }),
          ),
          encodeGamePayload(
            new wire.YGOProMsgSelectCard().fromPartial({
              player: 0,
              cancelable: 1,
              min: 1,
              max: 1,
              count: 3,
              cards: [
                {
                  code: 1000005,
                  controller: 0,
                  location: LOC_SZONE,
                  sequence: 1,
                  subsequence: 0,
                },
                {
                  code: 1000004,
                  controller: 0,
                  location: LOC_SZONE,
                  sequence: 3,
                  subsequence: 0,
                },
                {
                  code: 1000002,
                  controller: 0,
                  location: LOC_MZONE,
                  sequence: 1,
                  subsequence: 0,
                },
              ],
            }),
          ),
        ];

        void page.evaluate(
          (batch) =>
            (window as unknown as AbHarnessWindow).__abSendBatch(batch),
          fieldSelectPayloads,
        );

        await expect(page.getByTestId("field-selection")).toBeVisible();
        const selectableLocators = page.locator(
          '[data-testid="duel-card"][data-card-selectable="true"]',
        );
        await expect(selectableLocators).toHaveCount(3);
        const fieldSelectableCards = await selectableLocators.evaluateAll(
          (nodes) =>
            nodes
              .map((n) => ({
                code: Number(n.getAttribute("data-card-code")),
                zone: n.getAttribute("data-card-zone") ?? "",
                sequence: Number(n.getAttribute("data-card-sequence")),
              }))
              .sort(
                (a, b) =>
                  a.zone.localeCompare(b.zone) || a.sequence - b.sequence,
              ),
        );

        // 点击洗切后位于 SZONE:1 的盖卡，验证 CardModal 精准展示 1000005「次元幽闭」而非旧槽位 1000004
        const shuffledSzone1 = page.locator(
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="SZONE"][data-card-sequence="1"]',
        );
        await visualCardSurface(shuffledSzone1).click();
        await expect(page.getByTestId("duel-card-detail")).toHaveAttribute(
          "data-card-code",
          "1000005",
        );
        const shuffledCardInspection = await readCardModalSnapshot();

        await page.getByTestId("field-selection-submit").click();
        await expect(page.getByTestId("field-selection")).toHaveCount(0);
        await expect
          .poll(() =>
            page.evaluate(
              () => (window as unknown as AbHarnessWindow).__sent.length,
            ),
          )
          .toBe(2);
        const fieldSelectionResponse = await page.evaluate(
          () => (window as unknown as AbHarnessWindow).__sent[1],
        );

        // 2.4 点击各区域多角度卡片（普通手牌、第 6 张边缘手牌、-90° 守备怪兽、-30° 墓地、-30° 额外卡组），测量 .neos-dropdown 居中与视口几何
        const idleMenuPayloads = [
          encodeGamePayload(
            new wire.YGOProMsgSelectIdleCmd().fromPartial({
              player: 0,
              summonableCount: 1,
              summonableCards: [
                {
                  code: 1000003,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 1,
                },
              ],
              spSummonableCount: 1,
              spSummonableCards: [
                {
                  code: 1000010,
                  controller: 0,
                  location: LOC_EXTRA,
                  sequence: 4,
                },
              ],
              reposableCount: 1,
              reposableCards: [
                {
                  code: 1000002,
                  controller: 0,
                  location: LOC_MZONE,
                  sequence: 1,
                },
              ],
              msetableCount: 0,
              msetableCards: [],
              ssetableCount: 0,
              ssetableCards: [],
              activatableCount: 3,
              activatableCards: [
                {
                  code: 1000006,
                  controller: 0,
                  location: LOC_HAND,
                  sequence: 5,
                  desc: 1000006 * 16,
                },
                {
                  code: 1000002,
                  controller: 0,
                  location: LOC_MZONE,
                  sequence: 1,
                  desc: 1000002 * 16,
                },
                {
                  code: 1000008,
                  controller: 0,
                  location: LOC_GRAVE,
                  sequence: 0,
                  desc: 1000008 * 16,
                },
              ],
              canBp: 1,
              canEp: 1,
              canShuffle: 0,
            }),
          ),
        ];

        void page.evaluate(
          (batch) =>
            (window as unknown as AbHarnessWindow).__abSendBatch(batch),
          idleMenuPayloads,
        );

        await expect(
          page.locator(
            '[data-testid="duel-card"][data-card-zone="HAND"][data-card-sequence="5"][data-card-idle-actions*="ACTIVATE"]',
          ),
        ).toHaveCount(1);

        const dropdownTargets: Array<{ label: string; selector: string }> = [
          {
            label: "己方手牌 (HAND:1)",
            selector:
              '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="1"]',
          },
          {
            label: "第 6 张边缘手牌 (HAND:5)",
            selector:
              '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="5"]',
          },
          {
            label: "己方守备表示怪兽 (-90°, MZONE:1)",
            selector:
              '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="1"]',
          },
          {
            label: "己方墓地栈顶 (-30°, GRAVE:1)",
            selector:
              '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="GRAVE"][data-card-sequence="1"]',
          },
          {
            label: "己方额外卡组栈顶 (-30°, EXTRA:4)",
            selector:
              '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="EXTRA"][data-card-sequence="4"]',
          },
        ];

        const dropdownAlignments: DropdownAlignmentSample[] = [];
        for (const target of dropdownTargets) {
          // 点击左上角安全空白处收起前一次打开的菜单，并关闭任何侧边抽屉避免遮挡
          await page.mouse.click(720, 24);
          await page.evaluate(() => {
            for (const closeBtn of document.querySelectorAll<HTMLElement>(
              ".neos-drawer-open .neos-drawer-close",
            )) {
              closeBtn.click();
            }
          });
          await expect(
            page.locator(".neos-dropdown:not(.neos-dropdown-hidden)"),
          ).toHaveCount(0);

          const cardLoc = page.locator(target.selector);
          const surface = visualCardSurface(cardLoc);
          await surface.hover();
          // 等待手牌悬停上浮稳定，同时确保不发生边缘振荡
          await page.waitForTimeout(240);
          await surface.click();

          const visibleDropdown = page
            .locator(".neos-dropdown:not(.neos-dropdown-hidden)")
            .first();
          await expect(visibleDropdown).toBeVisible();

          const sample = await page.evaluate(
            ({ selector, label }) =>
              new Promise<DropdownAlignmentSample>((resolve) => {
                requestAnimationFrame(() => {
                  requestAnimationFrame(() => {
                    const cardEl =
                      document.querySelector<HTMLElement>(selector)!;
                    const surfaceEl =
                      cardEl.querySelector<HTMLElement>(
                        '[class*="hitSurface"], [class*="img-wrap"]',
                      ) ?? cardEl;
                    const dropdownEl = document.querySelector<HTMLElement>(
                      ".neos-dropdown:not(.neos-dropdown-hidden)",
                    )!;

                    const cardRect = surfaceEl.getBoundingClientRect();
                    const dropRect = dropdownEl.getBoundingClientRect();

                    const cardCenterX = (cardRect.left + cardRect.right) / 2;
                    const dropCenterX = (dropRect.left + dropRect.right) / 2;
                    const horizontalDeltaPx = Number(
                      Math.abs(dropCenterX - cardCenterX).toFixed(2),
                    );
                    const verticalGapPx = Number(
                      (cardRect.top - dropRect.bottom).toFixed(2),
                    );
                    const inViewport =
                      dropRect.left >= 0 &&
                      dropRect.top >= 0 &&
                      dropRect.right <= window.innerWidth &&
                      dropRect.bottom <= window.innerHeight &&
                      dropRect.width > 20 &&
                      dropRect.height > 16;
                    const aboveCard =
                      (dropRect.top + dropRect.bottom) / 2 < cardRect.top &&
                      dropRect.bottom <= cardRect.top + 8;
                    const actionTestIds = [
                      ...dropdownEl.querySelectorAll<HTMLElement>(
                        "[data-testid^='duel-action-']",
                      ),
                    ].map((n) => n.getAttribute("data-testid") ?? "");

                    resolve({
                      targetLabel: label,
                      inViewport,
                      aboveCard,
                      horizontalDeltaPx,
                      verticalGapPx,
                      actionTestIds,
                    });
                  });
                });
              }),
            { selector: target.selector, label: target.label },
          );
          dropdownAlignments.push(sample);
        }

        if (renderer === "webgl") {
          await page.mouse.click(720, 24);
          await page.evaluate(() => {
            for (const button of document.querySelectorAll<HTMLElement>(
              ".neos-drawer-open .neos-drawer-close",
            )) {
              button.click();
            }
          });
          const first = visualCardSurface(
            page.locator(dropdownTargets[0].selector),
          );
          const second = visualCardSurface(
            page.locator(dropdownTargets[1].selector),
          );
          const menu = page.locator(
            ".neos-dropdown:not(.neos-dropdown-hidden)",
          );
          const checkAlignment = async (surface: typeof first) => {
            await expect(menu).toHaveCount(1);
            await expect
              .poll(async () => {
                const [trigger, popup] = await Promise.all([
                  surface.boundingBox(),
                  menu.boundingBox(),
                ]);
                return trigger && popup
                  ? Math.abs(
                      trigger.x + trigger.width / 2 - popup.x - popup.width / 2,
                    )
                  : Infinity;
              })
              .toBeLessThanOrEqual(0.5);
          };
          await first.click({ button: "right" });
          await expect(menu.getByTestId("duel-action-summon")).toBeVisible();
          await checkAlignment(first);
          await second.click({ button: "right" });
          await expect(menu.getByTestId("duel-action-activate")).toBeVisible();
          await expect(first).toHaveAttribute("aria-expanded", "false");
          await page.keyboard.press("Escape");
          await expect(menu).toHaveCount(0);
          await expect(second).toBeFocused();

          await second.press("Enter");
          await expect(menu.getByTestId("duel-action-activate")).toBeVisible();
          await checkAlignment(second);
          await page.keyboard.press("Escape");
          await expect(menu).toHaveCount(0);
          await expect(second).toBeFocused();
        }

        return {
          renderer,
          modalOptions,
          modalInspections,
          modalResponse,
          fieldSelectableCards,
          shuffledCardInspection,
          fieldSelectionResponse,
          dropdownAlignments,
        };
      } finally {
        await context.close();
      }
    };

    const dom = await runPointingScenario("dom");
    const webgl = await runPointingScenario("webgl");
    summaryResults.pointing = { dom, webgl };

    await testInfo.attach("ab-pointing-parity.json", {
      body: JSON.stringify({ dom, webgl }, null, 2),
      contentType: "application/json",
    });

    // 1. SelectCardsModal 候选、左侧 CardModal 详情与 CTOS_RESPONSE 字节流 100% 恒等
    expect(webgl.modalOptions).toEqual(dom.modalOptions);
    expect(webgl.modalInspections).toEqual(dom.modalInspections);
    expect(webgl.modalInspections[0].code).toBe("1000006");
    expect(webgl.modalInspections[0].name).toContain("灰流春风使");
    expect(webgl.modalInspections[1].code).toBe("1000008");
    expect(webgl.modalInspections[1].name).toContain("墓地苏生龙");
    expect(webgl.modalResponse).toEqual(dom.modalResponse);

    // 2. FieldSelection 盖卡洗切后槽位、左侧 CardModal 详情与 CTOS_RESPONSE 100% 恒等
    expect(webgl.fieldSelectableCards).toEqual(dom.fieldSelectableCards);
    expect(webgl.fieldSelectableCards).toEqual([
      { code: 1000002, zone: "MZONE", sequence: 1 },
      { code: 1000005, zone: "SZONE", sequence: 1 },
      { code: 1000004, zone: "SZONE", sequence: 3 },
    ]);
    expect(webgl.shuffledCardInspection).toEqual(dom.shuffledCardInspection);
    expect(webgl.shuffledCardInspection.code).toBe("1000005");
    expect(webgl.shuffledCardInspection.name).toContain("次元幽闭");
    expect(webgl.fieldSelectionResponse).toEqual(dom.fieldSelectionResponse);

    // 3. 5 类多角度卡片 .neos-dropdown 动作菜单视口可见、位于卡片正上方且水平偏差 <= 0.5px
    for (const report of [dom, webgl]) {
      for (const sample of report.dropdownAlignments) {
        expect(
          sample.inViewport,
          `${report.renderer} ${sample.targetLabel} 菜单在视口内`,
        ).toBe(true);
        expect(
          sample.aboveCard,
          `${report.renderer} ${sample.targetLabel} 菜单位于卡片正上方 (gap=${sample.verticalGapPx}px)`,
        ).toBe(true);
        expect(
          sample.horizontalDeltaPx,
          `${report.renderer} ${sample.targetLabel} 水平中心偏差 <= 0.5px`,
        ).toBeLessThanOrEqual(0.5);
        expect(sample.actionTestIds.length).toBeGreaterThan(0);
      }
    }
    expect(webgl.dropdownAlignments.map((d) => d.actionTestIds)).toEqual(
      dom.dropdownAlignments.map((d) => d.actionTestIds),
    );
  });

  test("3. 极致性能压测对比指标（Extreme Performance Benchmarks）", async ({
    browser,
  }, testInfo) => {
    const replayBytes = [
      ...(await readFile("tests/e2e/fixtures/replays/1/replay.yrp3d")),
    ];

    const runPerfBenchmark = async (
      renderer: RendererMode,
    ): Promise<{
      report: ExtremePerfReport;
      finalBoardSnapshot: Awaited<ReturnType<typeof snapshotDuelDom>>;
    }> => {
      const { context, page } = await createDuelHarnessPage(browser, renderer);
      try {
        // 3.1 满场 (174 张卡 + 超量素材 + 指示物) 合成层与布局 DOM 节点采样
        const fullBoardCardCount = await page.evaluate(() =>
          (window as unknown as AbHarnessWindow).__abPopulateFullBoard(),
        );

        const domMetrics = await page.evaluate(() => {
          const mat = document.querySelector<HTMLElement>(".duel-mat")!;
          const allMatElements = [...mat.querySelectorAll("*")];
          let visibleLayoutNodes = 0;
          let preserve3dNodes = 0;
          let cardImgNodes = 0;

          for (const el of allMatElements) {
            const style = getComputedStyle(el);
            if (style.transformStyle === "preserve-3d") {
              preserve3dNodes += 1;
            }
            const isInternalSvgPrimitive =
              el instanceof SVGElement && el.tagName.toLowerCase() !== "svg";
            if (!isInternalSvgPrimitive && style.display !== "none") {
              const rect = el.getBoundingClientRect();
              if (rect.width > 0 || rect.height > 0) {
                visibleLayoutNodes += 1;
              }
            }
            if (
              el.tagName.toLowerCase() === "img" &&
              el.getAttribute("data-testid") !== "duel-field-artwork" &&
              style.display !== "none"
            ) {
              cardImgNodes += 1;
            }
          }

          return {
            totalDomNodes: document.querySelectorAll("*").length,
            matDomNodes: allMatElements.length,
            matVisibleLayoutNodes: visibleLayoutNodes,
            cardImgNodes,
            preserve3dNodes,
          };
        });

        // 3.2 静止长考 0 空转休眠断言：盘面稳定 600ms 后采样 500ms 静止窗口内的 WebGL 绘制调用 / rAF 活跃度
        await page.waitForTimeout(650);
        const idleSample = await page.evaluate(() =>
          (
            window as unknown as AbHarnessWindow
          ).__abPerfProbe.measureIdleWindow(500),
        );

        // 3.3 连续高频帧播放与 64 帧原地 Diff 跳帧耗时采样
        await page.evaluate(
          (bytes) =>
            (window as unknown as AbHarnessWindow).__abLoadReplay(bytes),
          replayBytes,
        );
        await expect(page.getByTestId("replay-toggle")).toBeVisible();

        // 暂停回放并回到第 1 帧准备连续高频帧播放压测
        const playbackAndSeek = await page.evaluate(async () => {
          const { replayStore } = await import("/src/stores/index.ts");
          const { settingStore } = await import(
            "/src/stores/settingStore/index.ts"
          );
          const probe = (window as unknown as AbHarnessWindow).__abPerfProbe;

          replayStore.pause();
          await replayStore.seek(1);
          settingStore.saveAnimationConfig({ enabled: true, speed: 1 });
          replayStore.setSpeed(4);

          // 阶段 A：连续高频帧自动播放 (~110 帧实战连续动作)
          const targetContinuousIndex = Math.min(115, replayStore.total - 1);
          probe.beginActiveSampling();
          replayStore.resume();
          await new Promise<void>((resolve) => {
            const check = () => {
              if (
                replayStore.currentIndex >= targetContinuousIndex ||
                replayStore.ended
              ) {
                resolve();
              } else {
                setTimeout(check, 25);
              }
            };
            setTimeout(check, 25);
          });
          replayStore.pause();
          const dispatchedFrames = replayStore.currentIndex;
          const playbackSample = probe.endActiveSampling();

          // 先推进到第 1100 帧建好前 3 个回合与每 64 帧的 DuelCheckpointCache 快照，并排空预热期的性能缓冲条目
          const maxHorizon = Math.min(1100, replayStore.total - 1);
          await replayStore.seek(maxHorizon);
          await new Promise((r) => setTimeout(r, 80));

          // 阶段 B：跨回合与 64 帧边界原地 Diff 跳帧 (replayStore.seek) 延迟与 LongTask 采样
          const rawTargets = [455, 996, 70, 518, 198, 1030, 452, 132].map(
            (idx) => Math.min(idx, maxHorizon),
          );
          const seekDurationsMs: number[] = [];
          let seekLongTasks = 0;
          let seekObserver: PerformanceObserver | null = null;
          try {
            seekObserver = new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (entry.duration > 50) seekLongTasks += 1;
              }
            });
            seekObserver.observe({ type: "longtask" });
          } catch {
            seekObserver = null;
          }

          for (const target of rawTargets) {
            await new Promise((r) => setTimeout(r, 32));
            const t0 = performance.now();
            const ok = await replayStore.seek(target);
            if (!ok) {
              throw new Error(`replayStore.seek(${target}) 未能完成渲染确认`);
            }
            seekDurationsMs.push(Number((performance.now() - t0).toFixed(2)));
          }
          seekObserver?.disconnect();

          return {
            dispatchedFrames,
            playbackSample,
            seekTargets: rawTargets,
            seekDurationsMs,
            seekLongTasks,
          };
        });

        const finalBoardSnapshot = await snapshotDuelDom(page);
        const sortedSeeks = playbackAndSeek.seekDurationsMs
          .slice()
          .sort((a, b) => a - b);
        const seekAvgMs = Number(
          (
            playbackAndSeek.seekDurationsMs.reduce((a, b) => a + b, 0) /
            playbackAndSeek.seekDurationsMs.length
          ).toFixed(2),
        );

        return {
          report: {
            renderer,
            fullBoardCardCount,
            ...domMetrics,
            idle500msRafCallbacks: idleSample.rafCallbacks,
            idle500msWebglDrawCalls: idleSample.webglDrawCalls,
            playbackFramesDispatched: playbackAndSeek.dispatchedFrames,
            playbackSample: playbackAndSeek.playbackSample,
            seekTargets: playbackAndSeek.seekTargets,
            seekDurationsMs: playbackAndSeek.seekDurationsMs,
            seekAvgMs,
            seekP95Ms: quantile(sortedSeeks, 0.95),
            seekMaxMs: sortedSeeks[sortedSeeks.length - 1] ?? 0,
            seekLongTasks: playbackAndSeek.seekLongTasks,
          },
          finalBoardSnapshot,
        };
      } finally {
        await context.close();
      }
    };

    // 双端严格顺序独立采样，避免共享 GPU/CPU 干扰帧间隔与 LongTask 精度
    const domResult = await runPerfBenchmark("dom");
    const webglResult = await runPerfBenchmark("webgl");
    const dom = domResult.report;
    const webgl = webglResult.report;
    summaryResults.perf = { dom, webgl };

    await testInfo.attach("ab-extreme-perf.json", {
      body: JSON.stringify({ dom, webgl }, null, 2),
      contentType: "application/json",
    });

    // 跨回合 64 帧原地 Diff 跳帧后，双端盘面状态必须 100% 恒等
    expect(webglResult.finalBoardSnapshot).toEqual(
      domResult.finalBoardSnapshot,
    );

    // 1. 满场合成层与布局 DOM 节点断言：WebGL 显著精简且 0 个 preserve-3d 3D 卡片节点、0 张决斗盘卡图 <img>
    expect(webgl.fullBoardCardCount).toBe(174);
    expect(webgl.preserve3dNodes).toBe(0);
    expect(dom.preserve3dNodes).toBeGreaterThan(20);
    expect(webgl.cardImgNodes).toBe(0);
    expect(dom.cardImgNodes).toBeGreaterThan(30);
    expect(webgl.matVisibleLayoutNodes).toBeLessThan(
      dom.matVisibleLayoutNodes * 0.75,
    );

    // 2. 静止长考 0 空转休眠断言：稳定 600ms 后 500ms 窗口内 0 WebGL 重绘、0 rAF 空转
    expect(webgl.idle500msWebglDrawCalls).toBe(0);
    expect(webgl.idle500msRafCallbacks).toBe(0);

    // 3. 连续高频帧播放与 64 帧原地 Diff 跳帧断言：longtask (>50ms) = 0
    expect(webgl.playbackSample.longTasks).toBe(0);
    expect(webgl.seekLongTasks).toBe(0);
  });

  test("波次 1：手牌悬停不做布局，呼吸帧跳过整盘同步，暂停回放停止绘制", async ({
    browser,
  }, testInfo) => {
    const { context, page } = await createDuelHarnessPage(browser, "webgl");
    try {
      await page.evaluate(() =>
        (window as unknown as AbHarnessWindow).__abPopulateFullBoard(),
      );
      await page.waitForTimeout(650);
      const hand = page
        .locator('[data-testid="duel-card"][data-own-hand]')
        .last();
      const box = (await visualCardSurface(hand).boundingBox())!;
      const cdp = await context.newCDPSession(page);
      await cdp.send("Performance.enable");
      const layoutCount = async () =>
        (await cdp.send("Performance.getMetrics")).metrics.find(
          ({ name }) => name === "LayoutCount",
        )!.value;
      const beforeHover = await layoutCount();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await expect(hand).toHaveAttribute("data-card-hovered", "true");
      await page.waitForTimeout(270);
      await page.mouse.move(1, 1);
      await expect(hand).toHaveAttribute("data-card-hovered", "false");
      await page.waitForTimeout(270);
      const hoverLayouts = (await layoutCount()) - beforeHover;

      await page.evaluate(
        async (uuid) => {
          const { cardStore } = await import("/src/stores/index.ts");
          const { ygopro } = await import("/src/api/index.ts");
          cardStore.byUuid(uuid!)!.selectInfo = {
            selected: false,
            selectable: true,
          };
          const field = cardStore.byUuid("full-0-szone-4")!;
          field.code = 1000009;
          field.location = { ...field.location, sequence: 5 };
          const cover = cardStore.byUuid("full-0-szone-0")!;
          cover.location = {
            ...cover.location,
            position: ygopro.CardPosition.FACEDOWN_DEFENSE,
          };
        },
        await hand.getAttribute("data-card-uuid"),
      );
      const artwork = page.getByTestId("duel-field-artwork");
      await expect(artwork).toHaveAttribute("data-card-code", "1000009");
      expect(await artwork.evaluate((node) => node.tagName)).toBe("SPAN");
      await page.waitForTimeout(350);
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.start");
      const phase = await page.evaluate(async () => {
        const { PixiDuelStageRenderer } = await import(
          "/src/ui/Duel/PlayMat/PixiStage/stageRenderer.ts"
        );
        const renderer = PixiDuelStageRenderer.prototype as unknown as {
          syncSceneGraph: (...args: unknown[]) => void;
          updateContinuousVisuals: (now: number) => void;
        };
        const sync = renderer.syncSceneGraph;
        const update = renderer.updateContinuousVisuals;
        let sceneSyncs = 0;
        const phaseMs: number[] = [];
        renderer.syncSceneGraph = function (...args) {
          sceneSyncs++;
          sync.apply(this, args);
        };
        renderer.updateContinuousVisuals = function (now) {
          const started = performance.now();
          update.call(this, now);
          phaseMs.push(performance.now() - started);
        };
        try {
          const sample = await (
            window as unknown as AbHarnessWindow
          ).__abPerfProbe.measureIdleWindow(800);
          return { ...sample, sceneSyncs, phaseMs };
        } finally {
          renderer.syncSceneGraph = sync;
          renderer.updateContinuousVisuals = update;
        }
      });
      const { profile } = await cdp.send("Profiler.stop");
      await testInfo.attach("wave1-phase.cpuprofile", {
        body: JSON.stringify(profile),
        contentType: "application/json",
      });

      const replayBytes = [
        ...(await readFile("tests/e2e/fixtures/replays/1/replay.yrp3d")),
      ];
      await page.evaluate(async (bytes) => {
        const harness = window as unknown as AbHarnessWindow;
        await harness.__abLoadReplay(bytes);
        const { cardStore, replayStore } = await import("/src/stores/index.ts");
        const { ygopro } = await import("/src/api/index.ts");
        replayStore.pause();
        await replayStore.seek(1);
        await harness.__abPopulateFullBoard();
        const cover = cardStore.byUuid("full-0-szone-0")!;
        cover.location = {
          ...cover.location,
          position: ygopro.CardPosition.FACEDOWN_DEFENSE,
        };
        cardStore.byUuid("full-0-hand-5")!.selectInfo = {
          selected: false,
          selectable: true,
        };
      }, replayBytes);
      await expect(page.getByTestId("replay-toggle")).toHaveAttribute(
        "data-replay-paused",
        "true",
      );
      await expect(page.getByTestId("duel-set-card-preview")).toHaveCount(1);
      await page.waitForTimeout(650);
      const paused = await page.evaluate(() =>
        (window as unknown as AbHarnessWindow).__abPerfProbe.measureIdleWindow(
          800,
        ),
      );
      const { phaseMs, ...phaseCounts } = phase;
      await testInfo.attach("wave1-rendering.json", {
        body: JSON.stringify(
          {
            hoverLayouts,
            phase: {
              ...phaseCounts,
              frames: phaseMs.length,
              phaseP95Ms: quantile(
                phaseMs.sort((a, b) => a - b),
                0.95,
              ),
            },
            paused,
          },
          null,
          2,
        ),
        contentType: "application/json",
      });
      expect(hoverLayouts).toBe(0);
      expect(phase.sceneSyncs).toBe(0);
      expect(phase.phaseMs.length).toBeGreaterThan(5);
      expect(phase.webglDrawCalls).toBeGreaterThan(0);
      expect(paused.rafCallbacks).toBe(0);
      expect(paused.webglDrawCalls).toBe(0);
    } finally {
      await context.close();
    }
  });

  test("暂停正在聚焦的回放后停止画布与帧回调，仍可推进下一条消息", async ({
    browser,
  }, testInfo) => {
    const { context, page } = await createDuelHarnessPage(browser, "webgl");
    try {
      const messages = [
        new wire.YGOProMsgStart().fromPartial({
          playerType: 0,
          duelRule: 5,
          startLp0: 8000,
          startLp1: 8000,
          player0: { deckCount: 1, extraCount: 0 },
          player1: { deckCount: 1, extraCount: 0 },
        }),
        new wire.YGOProMsgDraw().fromPartial({
          player: 0,
          count: 1,
          cards: [1000001],
        }),
        new wire.YGOProMsgChaining().fromPartial({
          code: 1000001,
          controller: 0,
          location: LOC_HAND,
          sequence: 0,
          chainCardLocation: { controller: 0, location: LOC_HAND, sequence: 0 },
          desc: 1000001 * 16,
          chainCount: 1,
        }),
        new wire.YGOProMsgDamage().fromPartial({ player: 0, value: 1200 }),
      ];
      const bytes = messages.flatMap((message) => {
        const [code, ...data] = encodeGamePayload(message);
        return [...buildReplayRecord(code, Uint8Array.from(data))];
      });
      await page.evaluate(async (records) => {
        await (window as unknown as AbHarnessWindow).__abLoadReplay(records);
        const { replayStore } = await import("/src/stores/index.ts");
        if (!(await replayStore.seek(1))) throw Error("无法定位到抽卡后");
      }, bytes);

      const speed = page.getByTestId("replay-speed");
      await speed.press("ArrowDown");
      const menu = page.locator(".neos-dropdown");
      const slower = menu.getByRole("menuitem", { name: "0.5×" });
      await expect(slower).toBeFocused();
      await slower.press("Enter");
      await expect(speed).toHaveAttribute("data-replay-speed", "0.5");
      await expect(menu).toHaveCount(0);

      const hand = page.locator(
        '[data-testid="duel-card"][data-card-code="1000001"][data-card-zone="HAND"]',
      );
      const resting = await hand.evaluate((element) => element.style.transform);
      const toggle = page.getByTestId("replay-toggle");
      await toggle.click();
      await page.waitForFunction(() => {
        if (
          !document.querySelector(
            '[data-testid="duel-card"][data-card-code="1000001"][data-card-focusing="true"]',
          )
        )
          return false;
        document
          .querySelector<HTMLButtonElement>('[data-testid="replay-toggle"]')!
          .click();
        return true;
      });
      await expect(toggle).toHaveAttribute("data-replay-paused", "true");
      await expect(toggle).toHaveAttribute("data-replay-index", "2");
      await expect(hand).toHaveAttribute("data-card-focusing", "false");
      expect(await hand.evaluate((element) => element.style.transform)).toBe(
        resting,
      );

      const idle = await page.evaluate(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return (
          window as unknown as AbHarnessWindow
        ).__abPerfProbe.measureIdleWindow(800);
      });
      await testInfo.attach("paused-focus-idle.json", {
        body: JSON.stringify(idle),
        contentType: "application/json",
      });
      expect(idle.rafCallbacks).toBe(0);
      expect(idle.webglDrawCalls).toBe(0);

      const advance = page.getByTestId("replay-advance");
      await expect(advance).toBeEnabled();
      await advance.click();
      await expect(
        page.locator('[data-testid="duel-player-life"][data-player="me"]'),
      ).toHaveAttribute("data-life", "6800");
    } finally {
      await context.close();
    }
  });

  test.afterAll(() => {
    const anim = summaryResults.animation;
    const pt = summaryResults.pointing;
    const perf = summaryResults.perf;
    if (!anim && !pt && !perf) return;

    const lines: string[] = [
      "",
      "================================================================================",
      "  Neos 双端 A/B 交互对等性与极致性能对比报告 (?renderer=dom vs ?renderer=webgl)",
      "================================================================================",
    ];

    if (anim) {
      lines.push(
        "",
        "### [维度 1] 交互与全动画时长 1:1 对等性",
        "| 指标项 | DOM 基准 (?renderer=dom) | PixiJS WebGL (?renderer=webgl) | 判定 |",
        "| --- | --- | --- | --- |",
        `| 开局合并帧耗时 (ms) | ${anim.dom.openingBatchMs} | ${anim.webgl.openingBatchMs} | PASS |`,
        `| 通常召唤法阵可见时长 (ms / 帧) | ${anim.dom.normalSummonVisibleMs}ms (${anim.dom.normalSummonFrames}f) | ${anim.webgl.normalSummonVisibleMs}ms (${anim.webgl.normalSummonFrames}f) | PASS |`,
        `| 特殊召唤法阵可见时长 (ms / 帧) | ${anim.dom.spSummonVisibleMs}ms (${anim.dom.spSummonFrames}f) | ${anim.webgl.spSummonVisibleMs}ms (${anim.webgl.spSummonFrames}f) | PASS |`,
        `| 反转召唤翻面过渡时长 (ms / 中间帧) | ${anim.dom.flipTransitionMs}ms (${anim.dom.flipIntermediateFrames}f) | ${anim.webgl.flipTransitionMs}ms (${anim.webgl.flipIntermediateFrames}f) | PASS (>=180ms) |`,
        `| 第 6 张手牌发动 Focus 时长 (ms) | ${anim.dom.sixthHandFocusMs} | ${anim.webgl.sixthHandFocusMs} | PASS |`,
        `| 场上怪兽连锁 Focus 时长 (ms) | ${anim.dom.fieldChainFocusMs} | ${anim.webgl.fieldChainFocusMs} | PASS |`,
        `| 边缘格关系虚线贴边误差 (起点/终点 px) | ${anim.dom.relationSourceEdgeDistPx} / ${anim.dom.relationTargetEdgeDistPx} | ${anim.webgl.relationSourceEdgeDistPx} / ${anim.webgl.relationTargetEdgeDistPx} | PASS |`,
        `| 破坏送墓阶段与可见时长 (ms) | [${anim.dom.destructionStages.join(
          "->",
        )}] ${
          anim.dom.destructionVisibleMs
        }ms | [${anim.webgl.destructionStages.join("->")}] ${
          anim.webgl.destructionVisibleMs
        }ms | PASS |`,
      );
    }

    if (pt) {
      const maxDomDelta = Math.max(
        ...pt.dom.dropdownAlignments.map((d) => d.horizontalDeltaPx),
      );
      const maxWebglDelta = Math.max(
        ...pt.webgl.dropdownAlignments.map((d) => d.horizontalDeltaPx),
      );
      lines.push(
        "",
        "### [维度 2] 弹窗与多角度卡片指向 100% 精确性对拍",
        "| 指标项 | DOM 基准 (?renderer=dom) | PixiJS WebGL (?renderer=webgl) | 判定 |",
        "| --- | --- | --- | --- |",
        `| SelectCardsModal 候选序列与响应字节 | [${pt.dom.modalResponse.join(
          ",",
        )}] | [${pt.webgl.modalResponse.join(",")}] | 100% 恒等 |`,
        `| 盖卡洗切后 FieldSelection 指向与响应 | ${
          pt.dom.shuffledCardInspection.name
        } [${pt.dom.fieldSelectionResponse.join(",")}] | ${
          pt.webgl.shuffledCardInspection.name
        } [${pt.webgl.fieldSelectionResponse.join(",")}] | 100% 恒等 |`,
        `| 5 类区域 .neos-dropdown 最大水平偏差 | ${maxDomDelta}px | ${maxWebglDelta}px | PASS (<=0.5px) |`,
      );
    }

    if (perf) {
      const layoutReduction = (
        (1 -
          perf.webgl.matVisibleLayoutNodes / perf.dom.matVisibleLayoutNodes) *
        100
      ).toFixed(1);
      lines.push(
        "",
        "### [维度 3] 极致性能压测对比指标 (174 卡满场 + 2909 帧真实录像)",
        "| 性能指标 | DOM 基准 (?renderer=dom) | PixiJS WebGL (?renderer=webgl) | 优化幅度 |",
        "| --- | --- | --- | --- |",
        `| 决斗盘总 DOM 节点数 (.duel-mat) | ${perf.dom.matDomNodes} | ${
          perf.webgl.matDomNodes
        } | ${(
          (1 - perf.webgl.matDomNodes / perf.dom.matDomNodes) *
          100
        ).toFixed(1)}% 精简 |`,
        `| 决斗盘可见布局 DOM 节点数 | ${perf.dom.matVisibleLayoutNodes} | ${perf.webgl.matVisibleLayoutNodes} | ${layoutReduction}% 精简 |`,
        `| 3D preserve-3d 合成层节点数 | ${perf.dom.preserve3dNodes} | ${perf.webgl.preserve3dNodes} | 100% 消除 (0) |`,
        `| 决斗盘卡图 <img> 节点数 | ${perf.dom.cardImgNodes} | ${perf.webgl.cardImgNodes} | 100% 消除 (0) |`,
        `| 静止 500ms 窗口 rAF / WebGL DrawCalls | rAF=${perf.dom.idle500msRafCallbacks} | rAF=${perf.webgl.idle500msRafCallbacks}, Draw=${perf.webgl.idle500msWebglDrawCalls} | 0 空转休眠 |`,
        `| 高频连续播放 LongTasks (>50ms) | ${perf.dom.playbackSample.longTasks} (${perf.dom.playbackSample.longTaskTotalMs}ms) | ${perf.webgl.playbackSample.longTasks} (${perf.webgl.playbackSample.longTaskTotalMs}ms) | 0 卡顿 |`,
        `| 高频连续播放帧间隔 P95 / P99 (ms) | ${perf.dom.playbackSample.frameGapP95Ms} / ${perf.dom.playbackSample.frameGapP99Ms} | ${perf.webgl.playbackSample.frameGapP95Ms} / ${perf.webgl.playbackSample.frameGapP99Ms} | 丝滑帧率 |`,
        `| 跨回合 64 帧原地 Diff Seek 平均 / P95 | ${perf.dom.seekAvgMs}ms / ${perf.dom.seekP95Ms}ms | ${perf.webgl.seekAvgMs}ms / ${perf.webgl.seekP95Ms}ms | LongTask=${perf.webgl.seekLongTasks} |`,
        "================================================================================",
      );
    }

    console.log(lines.join("\n"));
  });
});
