#!/usr/bin/env node
/**
 * Neos 双端 A/B 交互对等性与极致性能自动化对比 CLI 工具
 *
 * 支持对任意两个本地或线上 URL（零 /src 内部模块依赖，纯黑盒 WebSocket 协议帧 + 真实 UI 驱动）
 * 执行同一套确定性协议剧本与真实录像压测，输出 Markdown / JSON 对比报告。
 *
 * 示例：
 *   node scripts/ab-compare-neos.mjs \
 *     --baseline "http://127.0.0.1:3030?renderer=dom" \
 *     --candidate "http://127.0.0.1:3030?renderer=webgl"
 *
 *   node scripts/ab-compare-neos.mjs \
 *     --baseline "https://neos.ihex.dev" \
 *     --candidate "https://neos-beta.ihex.dev" \
 *     --out-md ab-report.md --out-json ab-report.json
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

import { chromium } from "@playwright/test";
import initSqlJs from "sql.js";
import * as wire from "ygopro-msg-encode";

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
const CTOS_JOIN_GAME = 0x12;
const CTOS_RESPONSE = 0x01;

// 使用任何版本 YGOPro cards.cdb 均内置的经典实卡密码，确保线上生产环境与本地离线沙箱 100% 通用
const CLASSIC_CARDS = [
  {
    id: 46986414,
    type: 0x11,
    atk: 2500,
    def: 2100,
    level: 7,
    race: 2,
    attribute: 0x20,
    name: "黑魔术师",
    desc: "作为魔法师，攻击力·守备力都是最高级别。",
    str1: "黑魔导爆裂破",
  },
  {
    id: 15025844,
    type: 0x11,
    atk: 800,
    def: 2000,
    level: 4,
    race: 2,
    attribute: 0x10,
    name: "神秘的精灵",
    desc: "吟唱咒文提升同伴力量的光之精灵。",
    str1: "精灵守护",
  },
  {
    id: 74677422,
    type: 0x200021,
    atk: 2400,
    def: 2000,
    level: 7,
    race: 0x2000,
    attribute: 0x20,
    name: "真红眼黑龙",
    desc: "拥有真红之眼的黑龙，愤怒的黑炎会将映入其眼帘的一切烧尽。",
    str1: "黑炎弹",
  },
  {
    id: 5318639,
    type: 0x10002,
    atk: 0,
    def: 0,
    level: 0,
    race: 0,
    attribute: 0,
    name: "旋风",
    desc: "①：以场上1张魔法·陷阱卡为对象才能发动。那张卡破坏。",
    str1: "破坏魔陷",
  },
  {
    id: 44095762,
    type: 0x04,
    atk: 0,
    def: 0,
    level: 0,
    race: 0,
    attribute: 0,
    name: "神圣防护罩 -反射镜力-",
    desc: "①：对方怪兽的攻击宣言时才能发动。对方场上的攻击表示怪兽全部破坏。",
    str1: "反射破坏",
  },
  {
    id: 14558127,
    type: 0x1021,
    atk: 0,
    def: 1800,
    level: 3,
    race: 0x10,
    attribute: 0x04,
    name: "灰流丽",
    desc: "①：包含从卡组把卡加入手卡效果的魔法·陷阱·怪兽的效果发动时，把这张卡从手卡丢弃才能发动。那个效果无效。",
    str1: "无效卡组检索",
  },
  {
    id: 89631139,
    type: 0x11,
    atk: 3000,
    def: 2500,
    level: 8,
    race: 0x2000,
    attribute: 0x10,
    name: "青眼白龙",
    desc: "以高攻击力著称的传说之龙。任何对手都能粉碎，其破坏力不可估量。",
    str1: "毁灭之爆裂疾风弹",
  },
  {
    id: 70781052,
    type: 0x21,
    atk: 2500,
    def: 1200,
    level: 6,
    race: 8,
    attribute: 0x20,
    name: "恶魔的召唤",
    desc: "使用黑暗力量迷惑人心的恶魔。",
    str1: "魔降雷",
  },
  {
    id: 83764718,
    type: 0x02,
    atk: 0,
    def: 0,
    level: 0,
    race: 0,
    attribute: 0,
    name: "死者苏生",
    desc: "①：以自己或者对方的墓地1只怪兽为对象才能发动。那只怪兽在自己场上特殊召唤。",
    str1: "墓地苏生",
  },
  {
    id: 23995346,
    type: 0x41,
    atk: 4500,
    def: 3800,
    level: 12,
    race: 0x2000,
    attribute: 0x10,
    name: "青眼究极龙",
    desc: "「青眼白龙」＋「青眼白龙」＋「青眼白龙」。",
    str1: "究极融合登场",
  },
];

function printHelp() {
  console.log(`
Neos 双端 A/B 交互对等性与极致性能自动化对比工具

用法:
  node scripts/ab-compare-neos.mjs [选项]

选项:
  --baseline <url>    基准端 URL (默认: http://127.0.0.1:5173?renderer=dom)
  --candidate <url>   候选端 URL (默认: http://127.0.0.1:5173?renderer=webgl)
  --replay <path>     压测使用的 .yrp3d 录像路径 (默认: tests/e2e/fixtures/replays/1/replay.yrp3d)
  --viewport <WxH>    浏览器视口分辨率 (默认: 1440x900)
  --out-md <path>     将 Markdown 对比报告写入指定文件
  --out-json <path>   将完整 JSON 对比数据写入指定文件
  --format <mode>     终端输出格式: md | json | both (默认: md)
  --mock-assets       强制使用本地内存 SQLite 卡库与轻量 SVG 卡图 (本地主机默认开启)
  --real-assets       强制使用目标站点自身的真实 CDN 资源 (远端线上域名默认开启)
  --headed            以有头浏览器窗口模式运行
  -h, --help          显示本帮助信息
`);
}

function parseCliArgs(argv) {
  const opts = {
    baseline: "http://127.0.0.1:5173?renderer=dom",
    candidate: "http://127.0.0.1:5173?renderer=webgl",
    replay: path.resolve(
      process.cwd(),
      "tests/e2e/fixtures/replays/1/replay.yrp3d",
    ),
    viewport: { width: 1440, height: 900 },
    outMd: "",
    outJson: "",
    format: "md",
    assetPolicy: "auto",
    headed: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      printHelp();
      process.exit(0);
    } else if (arg === "--baseline" && argv[i + 1]) {
      opts.baseline = argv[++i];
    } else if (arg === "--candidate" && argv[i + 1]) {
      opts.candidate = argv[++i];
    } else if (arg === "--replay" && argv[i + 1]) {
      opts.replay = path.resolve(process.cwd(), argv[++i]);
    } else if (arg === "--viewport" && argv[i + 1]) {
      const [w, h] = argv[++i].split("x").map(Number);
      if (w > 0 && h > 0) opts.viewport = { width: w, height: h };
    } else if ((arg === "--out-md" || arg === "--md") && argv[i + 1]) {
      opts.outMd = path.resolve(process.cwd(), argv[++i]);
    } else if ((arg === "--out-json" || arg === "--json") && argv[i + 1]) {
      opts.outJson = path.resolve(process.cwd(), argv[++i]);
    } else if (arg === "--format" && argv[i + 1]) {
      opts.format = argv[++i];
    } else if (arg === "--mock-assets") {
      opts.assetPolicy = "mock";
    } else if (arg === "--real-assets") {
      opts.assetPolicy = "real";
    } else if (arg === "--headed") {
      opts.headed = true;
    }
  }
  return opts;
}

function stocGameFrame(msg) {
  return Buffer.from(
    new wire.YGOProStocGameMsg().fromPartial({ msg }).toFullPayload(),
  );
}

function rawGameFrame(payload) {
  const buf = Buffer.alloc(payload.length + 3);
  buf.writeUInt16LE(payload.length + 1, 0);
  buf[2] = 1;
  Buffer.from(payload).copy(buf, 3);
  return buf;
}

function packTarget(
  controller,
  location,
  sequence,
  position = POS_FACEUP_ATTACK,
) {
  return (
    ((controller & 0xff) |
      ((location & 0xff) << 8) |
      ((sequence & 0xff) << 16) |
      ((position & 0xff) << 24)) >>>
    0
  );
}

function updateCardCodeFrame(controller, location, sequence, code) {
  const query = Buffer.alloc(12);
  query.writeUInt32LE(12, 0);
  query.writeUInt32LE(0x1, 4);
  query.writeInt32LE(code, 8);
  return rawGameFrame([7, controller, location, sequence, ...query]);
}

function shuffleSetCardFrame(location, oldSlots, newSlots) {
  const payload = [36, location, oldSlots.length];
  for (const s of oldSlots) {
    payload.push(s.controller, s.location, s.sequence, s.position);
  }
  for (const s of newSlots) {
    payload.push(s.controller, s.location, s.sequence, s.position);
  }
  return rawGameFrame(payload);
}

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.floor(sorted.length * q)),
  );
  return Number(sorted[idx].toFixed(2));
}

async function buildMockDatabases() {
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
  const preRelease = Buffer.from(db.export());

  for (const c of CLASSIC_CARDS) {
    db.run(
      "INSERT INTO datas (id, type, atk, def, level, race, attribute) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [c.id, c.type, c.atk, c.def, c.level, c.race, c.attribute],
    );
    db.run(
      "INSERT INTO texts (id, name, desc, str1, str2) VALUES (?, ?, ?, ?, ?)",
      [c.id, c.name, c.desc, c.str1, c.str1],
    );
  }

  const seen = new Set(CLASSIC_CARDS.map((c) => c.id));
  try {
    const expectedPath = path.resolve(
      process.cwd(),
      "tests/e2e/fixtures/replays/1/expected.json",
    );
    const parsed = JSON.parse(await readFile(expectedPath, "utf8"));
    for (const cp of parsed.checkpoints ?? []) {
      for (const card of cp.cards ?? []) {
        if (card.code && card.code > 0) seen.add(card.code);
      }
    }
  } catch {
    // 自定义外部录像无 expected.json 时走 idChangelog 本地路由兜底
  }
  db.run("BEGIN TRANSACTION");
  for (const code of seen) {
    if (CLASSIC_CARDS.some((c) => c.id === code)) continue;
    db.run(
      "INSERT OR IGNORE INTO datas (id, type, atk, def, level, race, attribute) VALUES (?, 33, 1800, 1500, 4, 1, 1)",
      [code],
    );
    db.run(
      "INSERT OR IGNORE INTO texts (id, name, desc, str1, str2) VALUES (?, ?, ?, '效果1', '效果2')",
      [code, `实卡_${code}`, `录像卡片 ${code} 效果文本`],
    );
  }
  db.run("COMMIT");
  const release = Buffer.from(db.export());
  db.close();
  return { release, preRelease };
}

function resolveTargetUrlInfo(rawUrl) {
  const parsed = new URL(rawUrl);
  const rendererParam = parsed.searchParams.get("renderer");
  const rendererOverride =
    rendererParam === "dom" ||
    rendererParam === "webgl" ||
    rendererParam === "pixi"
      ? rendererParam === "pixi"
        ? "webgl"
        : rendererParam
      : null;
  const isLocal =
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "localhost" ||
    parsed.hostname === "[::1]";
  const matchUrl = new URL("/match", parsed.origin);
  if (rendererOverride) {
    matchUrl.searchParams.set("renderer", rendererOverride);
  }
  return {
    rawUrl,
    origin: parsed.origin,
    matchHref: matchUrl.href,
    rendererOverride,
    isLocal,
  };
}

async function installTargetContext(browser, targetInfo, opts, mockDbs) {
  const context = await browser.newContext({ viewport: opts.viewport });
  await context.addInitScript((rendererOverride) => {
    if (rendererOverride) {
      localStorage.setItem("__neos_mat_renderer__", rendererOverride);
    } else {
      localStorage.removeItem("__neos_mat_renderer__");
    }
    localStorage.setItem(
      "__neo_setting_config__",
      JSON.stringify({ animation: { enabled: true, speed: 0.7 } }),
    );

    let rafCount = 0;
    let drawCallCount = 0;
    let activeSampling = false;
    let startedAt = 0;
    let lastFrameAt = null;
    let gaps = [];
    let longTasks = [];
    let observer = null;
    let loopId = null;

    const rawRaf = window.requestAnimationFrame.bind(window);
    const rawCancel = window.cancelAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => {
      rafCount += 1;
      return rawRaf(cb);
    };

    const hookGl = (proto) => {
      if (!proto) return;
      for (const fn of [
        "drawElements",
        "drawArrays",
        "drawElementsInstanced",
        "drawArraysInstanced",
      ]) {
        const orig = proto[fn];
        if (typeof orig !== "function") continue;
        proto[fn] = function (...args) {
          drawCallCount += 1;
          return orig.apply(this, args);
        };
      }
    };
    if (typeof WebGLRenderingContext !== "undefined") {
      hookGl(WebGLRenderingContext.prototype);
    }
    if (typeof WebGL2RenderingContext !== "undefined") {
      hookGl(WebGL2RenderingContext.prototype);
    }

    const q = (sorted, ratio) => {
      if (!sorted.length) return 0;
      const idx = Math.min(
        sorted.length - 1,
        Math.max(0, Math.floor(sorted.length * ratio)),
      );
      return Number(sorted[idx].toFixed(2));
    };

    window.__abPerfProbe = {
      async measureIdleWindow(ms) {
        const r0 = rafCount;
        const d0 = drawCallCount;
        const t0 = performance.now();
        await new Promise((r) => setTimeout(r, ms));
        return {
          durationMs: Number((performance.now() - t0).toFixed(2)),
          rafCallbacks: rafCount - r0,
          webglDrawCalls: drawCallCount - d0,
        };
      },
      beginActiveSampling() {
        if (activeSampling) return;
        activeSampling = true;
        rafCount = 0;
        drawCallCount = 0;
        gaps = [];
        longTasks = [];
        lastFrameAt = null;
        startedAt = performance.now();
        if (typeof PerformanceObserver !== "undefined") {
          try {
            observer = new PerformanceObserver((list) => {
              for (const entry of list.getEntries()) {
                if (entry.duration > 50) longTasks.push(entry.duration);
              }
            });
            observer.observe({ type: "longtask" });
          } catch {
            observer = null;
          }
        }
        const tick = (now) => {
          if (!activeSampling) return;
          if (lastFrameAt !== null) gaps.push(now - lastFrameAt);
          lastFrameAt = now;
          loopId = rawRaf(tick);
        };
        loopId = rawRaf(tick);
      },
      endActiveSampling() {
        activeSampling = false;
        if (loopId !== null) {
          rawCancel(loopId);
          loopId = null;
        }
        if (observer) {
          observer.disconnect();
          observer = null;
        }
        const sorted = gaps.slice().sort((a, b) => a - b);
        return {
          durationMs: Number((performance.now() - startedAt).toFixed(2)),
          rafCallbacks: rafCount,
          webglDrawCalls: drawCallCount,
          longTasks: longTasks.length,
          longTaskTotalMs: Number(
            longTasks.reduce((a, b) => a + b, 0).toFixed(2),
          ),
          frameGapP50Ms: q(sorted, 0.5),
          frameGapP95Ms: q(sorted, 0.95),
          frameGapP99Ms: q(sorted, 0.99),
          maxFrameGapMs: sorted.length
            ? Number(sorted[sorted.length - 1].toFixed(2))
            : 0,
        };
      },
    };
  }, targetInfo.rendererOverride);

  const page = await context.newPage();
  const useMock =
    opts.assetPolicy === "mock" ||
    (opts.assetPolicy === "auto" && targetInfo.isLocal);

  if (useMock && mockDbs) {
    await page.route("**/ygopro-super-pre/data/version.txt", (route) =>
      route.fulfill({ body: "1792173550" }),
    );
    await page.route(/\.cdb(?:\?.*)?$/, (route) =>
      route.fulfill({
        body: route.request().url().includes("test-release")
          ? mockDbs.preRelease
          : mockDbs.release,
      }),
    );
    await page.route("**/*.conf", (route) =>
      route.fulfill({
        body: [
          "!system 203 是否要进行连锁？",
          "!system 212 已选择的卡",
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
        ].join("\n"),
      }),
    );
    await page.route(/\/test-release-v2\.json(?:\?.*)?$/, (route) =>
      route.fulfill({ json: [] }),
    );
    await page.route("**/api/v0/idChangelog.jsonp", (route) =>
      route.fulfill({
        path: path.resolve(
          process.cwd(),
          "tests/e2e/fixtures/replays/idChangelog.json",
        ),
        contentType: "application/json",
      }),
    );
    await page.route("**/api/mdpro3/**", (route) =>
      route.fulfill({ json: { code: 0, data: { total: 0, records: [] } } }),
    );
    await page.route(/\.(webp|jpg)(\?.*)?$/, (route) => {
      const req = route.request();
      const reqUrl = req.url();
      if (
        req.resourceType() === "script" ||
        /[?&]import(?:&|$|=)/.test(reqUrl) ||
        /\/(?:src|neos-assets|neos-filed)\//.test(reqUrl)
      ) {
        return route.continue();
      }
      return route.fulfill({
        contentType: "image/svg+xml",
        body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 177 258"><rect width="177" height="258" fill="#5e4b3a"/><rect x="8" y="8" width="161" height="242" fill="#233044"/></svg>',
      });
    });
  }

  return { context, page };
}

function visualSurface(cardLocator) {
  return cardLocator
    .locator('[class*="hitSurface"], [class*="img-wrap"]')
    .first();
}

/**
 * 在单个目标 URL 上纯黑盒运行完整 4 维对拍 + 录像压测并采集全部数据。
 */
async function evaluateSingleEndpoint(browser, label, rawUrl, opts, mockDbs) {
  const targetInfo = resolveTargetUrlInfo(rawUrl);
  const { context, page } = await installTargetContext(
    browser,
    targetInfo,
    opts,
    mockDbs,
  );

  try {
    let activeSocket = null;
    const ctosResponses = [];
    const responseWaiters = [];

    const waitNextResponse = (expectedCount, timeoutMs = 15000) => {
      if (ctosResponses.length >= expectedCount) {
        return Promise.resolve(ctosResponses[expectedCount - 1]);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(
                `[${label}] 等待第 ${expectedCount} 条 CTOS_RESPONSE 超时`,
              ),
            ),
          timeoutMs,
        );
        responseWaiters.push({
          expectedCount,
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
        });
      });
    };

    await page.routeWebSocket(/duel\.ab-compare\.test/, (socket) => {
      activeSocket = socket;
      socket.onMessage((raw) => {
        const buf = Buffer.from(raw);
        const proto = buf[2];
        if (proto === CTOS_JOIN_GAME) {
          socket.send(
            Buffer.concat([
              Buffer.from(
                new wire.YGOProStocJoinGame()
                  .fromPartial({ info: { mode: 0 } })
                  .toFullPayload(),
              ),
              Buffer.from(
                new wire.YGOProStocTypeChange()
                  .fromPartial({ type: 0x10 })
                  .toFullPayload(),
              ),
              Buffer.from(
                new wire.YGOProStocHsPlayerEnter()
                  .fromPartial({ name: "ABHarness", pos: 0 })
                  .toFullPayload(),
              ),
              Buffer.from(
                new wire.YGOProStocHsPlayerEnter()
                  .fromPartial({ name: "Opponent", pos: 1 })
                  .toFullPayload(),
              ),
              Buffer.from(new wire.YGOProStocDuelStart().toFullPayload()),
            ]),
          );
          return;
        }
        if (proto === CTOS_RESPONSE) {
          ctosResponses.push([...buf]);
          for (let i = responseWaiters.length - 1; i >= 0; i--) {
            if (ctosResponses.length >= responseWaiters[i].expectedCount) {
              const waiter = responseWaiters.splice(i, 1)[0];
              waiter.resolve(ctosResponses[waiter.expectedCount - 1]);
            }
          }
        }
      });
    });

    // 通过真实 UI 自定义房间入局（零 /src 模块依赖，线上生产环境 100% 兼容）
    await page.goto(targetInfo.matchHref, { waitUntil: "domcontentloaded" });
    const customRoomBtn = page
      .locator('[data-testid="match-mode-custom-room"]')
      .or(page.getByRole("button", { name: /^(?:私密房间|自定义房间)$/ }))
      .first();
    await customRoomBtn.waitFor({ state: "visible", timeout: 45000 });
    await customRoomBtn.click();

    await page.getByTestId("match-modal-server").click();
    await page
      .locator(".neos-select-item-option")
      .filter({ hasText: "自定义服务器" })
      .click();
    await page
      .getByTestId("match-modal-server-address")
      .fill("duel.ab-compare.test:7911");
    const playerInput = page.getByTestId("match-modal-player");
    if ((await playerInput.inputValue()).trim() === "") {
      await playerInput.fill("ABHarness");
    }
    await page.getByTestId("match-modal-join").click();

    // YGOPro 房间协议中 STOC_DUEL_START 先进入准备室猜拳态，收到 MSG_START 后才跳转 /duel
    await page.waitForURL(/\/waitroom/, { timeout: 45000 });
    activeSocket.send(
      stocGameFrame(
        new wire.YGOProMsgStart().fromPartial({
          playerType: 0,
          duelRule: 5,
          startLp0: 8000,
          startLp1: 8000,
          player0: { deckCount: 20, extraCount: 5 },
          player1: { deckCount: 20, extraCount: 5 },
        }),
      ),
    );

    await page
      .getByTestId("duel-toolbar")
      .waitFor({ state: "visible", timeout: 45000 });
    await page
      .locator('[data-testid="duel-card"][data-card-zone="DECK"]')
      .first()
      .waitFor({ state: "attached", timeout: 15000 });

    const detectedRenderer = await page.evaluate(() => {
      const mat = document.querySelector(".duel-mat");
      const attr = mat?.getAttribute("data-renderer");
      if (attr === "webgl" || attr === "dom") return attr;
      return document.querySelector('[data-testid="duel-pixi-canvas"]')
        ? "webgl"
        : "dom";
    });
    if (detectedRenderer === "webgl") {
      await page
        .getByTestId("duel-pixi-canvas")
        .waitFor({ state: "attached", timeout: 15000 });
    }
    await page.waitForTimeout(600);

    // ================= 维度 1：交互与全动画时长 1:1 对等性 =================
    const tOpening0 = performance.now();
    activeSocket.send(
      Buffer.concat([
        updateCardCodeFrame(0, LOC_EXTRA, 4, 23995346),
        stocGameFrame(
          new wire.YGOProMsgDraw().fromPartial({
            player: 0,
            count: 5,
            cards: [46986414, 15025844, 74677422, 5318639, 44095762],
          }),
        ),
        stocGameFrame(
          new wire.YGOProMsgDraw().fromPartial({
            player: 1,
            count: 5,
            cards: [0, 0, 0, 0, 0],
          }),
        ),
        stocGameFrame(new wire.YGOProMsgNewTurn().fromPartial({ player: 0 })),
        stocGameFrame(new wire.YGOProMsgNewPhase().fromPartial({ phase: 4 })),
        stocGameFrame(
          new wire.YGOProMsgDraw().fromPartial({
            player: 0,
            count: 1,
            cards: [14558127],
          }),
        ),
        stocGameFrame(
          new wire.YGOProMsgSelectIdleCmd().fromPartial({
            player: 0,
            summonableCount: 1,
            summonableCards: [
              {
                code: 46986414,
                controller: 0,
                location: LOC_HAND,
                sequence: 0,
              },
            ],
            spSummonableCount: 1,
            spSummonableCards: [
              {
                code: 15025844,
                controller: 0,
                location: LOC_HAND,
                sequence: 1,
              },
            ],
            reposableCount: 0,
            reposableCards: [],
            msetableCount: 1,
            msetableCards: [
              {
                code: 74677422,
                controller: 0,
                location: LOC_HAND,
                sequence: 2,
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
      ]),
    );

    await page
      .locator(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="5"][data-card-code="14558127"]',
      )
      .waitFor({ state: "attached", timeout: 15000 });
    await page
      .locator(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="0"][data-card-idle-actions*="SUMMON"]',
      )
      .waitFor({ state: "attached", timeout: 15000 });
    const openingBatchMs = Number((performance.now() - tOpening0).toFixed(2));

    // 通常召唤
    await visualSurface(
      page.locator(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="0"]',
      ),
    ).click();
    await page.getByTestId("duel-action-summon").click();
    const normalSummonResponse = await waitNextResponse(1);

    const normalSummonWatch = page.evaluate(async () => {
      let first = null;
      let last = null;
      let frames = 0;
      return new Promise((resolve) => {
        const start = performance.now();
        const tick = (now) => {
          const el = document.querySelector(
            '[data-testid="duel-summon-effect"]',
          );
          if (el && el.getBoundingClientRect().width > 0) {
            if (first === null) first = now;
            last = now;
            frames += 1;
          }
          const idleReady = document.querySelector(
            '[data-testid="duel-card"][data-card-zone="HAND"][data-card-sequence="0"][data-card-idle-actions*="SP_SUMMON"]',
          );
          if (idleReady && now - start > 120) {
            resolve({
              frames,
              visibleMs:
                first !== null && last !== null
                  ? Number((last - first + 16.7).toFixed(2))
                  : 0,
              elapsedMs: Number((now - start).toFixed(2)),
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    });

    activeSocket.send(
      Buffer.concat([
        stocGameFrame(
          new wire.YGOProMsgMove().fromPartial({
            code: 46986414,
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
        stocGameFrame(
          new wire.YGOProMsgSummoning().fromPartial({
            code: 46986414,
            controller: 0,
            location: LOC_MZONE,
            sequence: 2,
            position: POS_FACEUP_ATTACK,
          }),
        ),
        stocGameFrame(new wire.YGOProMsgSummoned()),
        stocGameFrame(
          new wire.YGOProMsgSelectIdleCmd().fromPartial({
            player: 0,
            summonableCount: 0,
            summonableCards: [],
            spSummonableCount: 1,
            spSummonableCards: [
              {
                code: 15025844,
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
                code: 74677422,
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
      ]),
    );
    const normalSummonStats = await normalSummonWatch;

    // 特殊召唤守备怪兽 + 里侧守备盖放
    await visualSurface(
      page.locator(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="0"]',
      ),
    ).click();
    await page.getByTestId("duel-action-sp_summon").click();
    const spSummonResponse = await waitNextResponse(2);

    activeSocket.send(
      Buffer.concat([
        stocGameFrame(
          new wire.YGOProMsgMove().fromPartial({
            code: 15025844,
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
        stocGameFrame(
          new wire.YGOProMsgSpSummoning().fromPartial({
            code: 15025844,
            controller: 0,
            location: LOC_MZONE,
            sequence: 1,
            position: POS_FACEUP_DEFENSE,
          }),
        ),
        stocGameFrame(new wire.YGOProMsgSpSummoned()),
        stocGameFrame(
          new wire.YGOProMsgMove().fromPartial({
            code: 74677422,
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
        stocGameFrame(
          new wire.YGOProMsgSelectIdleCmd().fromPartial({
            player: 0,
            summonableCount: 0,
            summonableCards: [],
            spSummonableCount: 0,
            spSummonableCards: [],
            reposableCount: 1,
            reposableCards: [
              {
                code: 74677422,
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
      ]),
    );

    await page
      .locator(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="3"][data-card-idle-actions*="POS_CHANGE"]',
      )
      .waitFor({ state: "attached", timeout: 15000 });

    // 反转召唤翻面采样
    await visualSurface(
      page.locator(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="3"]',
      ),
    ).click();
    await page.getByTestId("duel-action-pos_change").click();
    const flipSummonResponse = await waitNextResponse(3);

    const flipWatch = page.evaluate(async () => {
      const el = document.querySelector(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="3"]',
      );
      const readState = () => {
        const imgWrap = el.querySelector('[class*="img-wrap"]');
        if (imgWrap) {
          const m = new DOMMatrix(getComputedStyle(imgWrap).transform);
          const clamped = Math.max(-1, Math.min(1, m.m33));
          return {
            ryDeg: (Math.acos(clamped) * 180) / Math.PI,
            airborne: m.m43 > 0.15,
          };
        }
        return {
          ryDeg: Math.abs(Number(el.dataset.cardRy ?? "0")),
          airborne: Number(el.dataset.cardDepth ?? "0") > 0.15,
        };
      };
      const samples = [{ t: performance.now(), ...readState() }];
      return new Promise((resolve) => {
        const tick = (now) => {
          samples.push({ t: now, ...readState() });
          const doneIdle = document.querySelector(
            '[data-testid="duel-card"][data-card-controller="1"][data-card-zone="MZONE"][data-card-sequence="0"]',
          );
          const latest = samples[samples.length - 1];
          if (
            doneIdle &&
            ((latest.ryDeg <= 0.8 && !latest.airborne) ||
              now - samples[0].t > 3500)
          ) {
            const firstIdx = samples.findIndex(
              (s) => s.ryDeg < 179.5 || s.airborne,
            );
            let endIdx = samples.length - 1;
            for (let i = samples.length - 1; i >= 0; i--) {
              if (samples[i].ryDeg > 0.8 || samples[i].airborne) {
                endIdx = Math.min(samples.length - 1, i + 1);
                break;
              }
            }
            const startIdx = Math.max(0, firstIdx - 1);
            resolve({
              transitionMs:
                firstIdx >= 0 && endIdx >= startIdx
                  ? Number(
                      (samples[endIdx].t - samples[startIdx].t + 16.7).toFixed(
                        2,
                      ),
                    )
                  : 0,
              intermediateFrames: samples.filter(
                (s) => s.ryDeg > 5 && s.ryDeg < 175,
              ).length,
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    });

    activeSocket.send(
      Buffer.concat([
        stocGameFrame(
          new wire.YGOProMsgPosChange().fromPartial({
            code: 74677422,
            card: { controller: 0, location: LOC_MZONE, sequence: 3 },
            previousPosition: POS_FACEDOWN_DEFENSE,
            currentPosition: POS_FACEUP_ATTACK,
          }),
        ),
        stocGameFrame(
          new wire.YGOProMsgFlipSummoning().fromPartial({
            code: 74677422,
            controller: 0,
            location: LOC_MZONE,
            sequence: 3,
            position: POS_FACEUP_ATTACK,
          }),
        ),
        stocGameFrame(new wire.YGOProMsgFlipSummoned()),
        // 对方边缘格登场青眼白龙作为连锁与破坏对象
        stocGameFrame(
          new wire.YGOProMsgMove().fromPartial({
            code: 89631139,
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
      ]),
    );
    const flipStats = await flipWatch;

    // 第 6 张手牌 (灰流丽 14558127, 现 HAND:2) 发动 + 场上黑魔术师 (MZONE:2) 连锁 + 取对象 + 破坏送墓
    const focusAndDestroyWatch = page.evaluate(async () => {
      const handEl = document.querySelector(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="2"]',
      );
      const fieldEl = document.querySelector(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="2"]',
      );
      let h0 = null;
      let h1 = null;
      let f0 = null;
      let f1 = null;
      let d0 = null;
      let d1 = null;
      const stages = new Set();
      return new Promise((resolve) => {
        const watchStart = performance.now();
        const tick = (now) => {
          if (handEl?.getAttribute("data-card-focusing") === "true") {
            if (h0 === null) h0 = now;
            h1 = now;
          }
          if (fieldEl?.getAttribute("data-card-focusing") === "true") {
            if (f0 === null) f0 = now;
            f1 = now;
          }
          const destEl = document.querySelector(
            '[data-testid="duel-destruction"]',
          );
          if (destEl) {
            if (d0 === null) d0 = now;
            d1 = now;
            const st = destEl.getAttribute("data-stage");
            if (st) stages.add(st);
          }
          const inGrave = document.querySelector(
            '[data-testid="duel-card"][data-card-controller="1"][data-card-zone="GRAVE"][data-card-code="89631139"]',
          );
          if (inGrave && !destEl && (d1 !== null || now - watchStart > 2500)) {
            resolve({
              sixthHandFocusMs:
                h0 !== null && h1 !== null
                  ? Number((h1 - h0 + 16.7).toFixed(2))
                  : 0,
              fieldChainFocusMs:
                f0 !== null && f1 !== null
                  ? Number((f1 - f0 + 16.7).toFixed(2))
                  : 0,
              destructionVisibleMs:
                d0 !== null && d1 !== null
                  ? Number((d1 - d0 + 16.7).toFixed(2))
                  : 0,
              destructionStages: [...stages],
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
    });

    activeSocket.send(
      Buffer.concat([
        stocGameFrame(
          new wire.YGOProMsgChaining().fromPartial({
            code: 14558127,
            controller: 0,
            location: LOC_HAND,
            sequence: 2,
            subsequence: 0,
            chainCardLocation: {
              controller: 0,
              location: LOC_HAND,
              sequence: 2,
            },
            desc: 14558127 * 16,
            chainCount: 1,
          }),
        ),
        stocGameFrame(
          new wire.YGOProMsgChained().fromPartial({ chainCount: 1 }),
        ),
        stocGameFrame(
          new wire.YGOProMsgChaining().fromPartial({
            code: 46986414,
            controller: 0,
            location: LOC_MZONE,
            sequence: 2,
            subsequence: 0,
            chainCardLocation: {
              controller: 0,
              location: LOC_MZONE,
              sequence: 2,
            },
            desc: 46986414 * 16,
            chainCount: 2,
          }),
        ),
        stocGameFrame(
          new wire.YGOProMsgBecomeTarget().fromPartial({
            count: 1,
            targets: [packTarget(1, LOC_MZONE, 0, POS_FACEUP_ATTACK)],
          }),
        ),
        stocGameFrame(
          new wire.YGOProMsgChained().fromPartial({ chainCount: 2 }),
        ),
        stocGameFrame(
          new wire.YGOProMsgChainSolving().fromPartial({ chainCount: 2 }),
        ),
        stocGameFrame(
          new wire.YGOProMsgMove().fromPartial({
            code: 89631139,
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
        stocGameFrame(
          new wire.YGOProMsgChainSolved().fromPartial({ chainCount: 2 }),
        ),
        stocGameFrame(
          new wire.YGOProMsgChainSolving().fromPartial({ chainCount: 1 }),
        ),
        stocGameFrame(
          new wire.YGOProMsgChainSolved().fromPartial({ chainCount: 1 }),
        ),
        stocGameFrame(new wire.YGOProMsgChainEnd()),
      ]),
    );
    const focusAndDestroyStats = await focusAndDestroyWatch;

    // ================= 维度 2：弹窗与卡片指向 100% 精确性对拍 =================
    // 布置盖卡洗切、墓地卡、以及 6 张手牌
    activeSocket.send(
      Buffer.concat([
        // 盖放 HAND:0 (5318639 旋风) 到 SZONE:1，盖放新 HAND:0 (44095762 圣防) 到 SZONE:3
        stocGameFrame(
          new wire.YGOProMsgMove().fromPartial({
            code: 5318639,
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
        stocGameFrame(
          new wire.YGOProMsgMove().fromPartial({
            code: 44095762,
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
        // 从卡组堆墓 70781052 恶魔的召唤 到己方 GRAVE:0
        stocGameFrame(
          new wire.YGOProMsgMove().fromPartial({
            code: 70781052,
            previous: {
              controller: 0,
              location: LOC_DECK,
              sequence: 13,
              position: POS_FACEDOWN_DEFENSE,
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
        // 补抽 5 张手牌凑满 6 张手牌（HAND:0 为 14558127 灰流丽，HAND:5 第 6 张边缘手牌为 83764718 死者苏生）
        stocGameFrame(
          new wire.YGOProMsgDraw().fromPartial({
            player: 0,
            count: 5,
            cards: [46986414, 15025844, 74677422, 5318639, 83764718],
          }),
        ),
        // 盖卡洗切互换 SZONE:1 <-> SZONE:3
        shuffleSetCardFrame(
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
        updateCardCodeFrame(0, LOC_SZONE, 1, 44095762),
        updateCardCodeFrame(0, LOC_SZONE, 3, 5318639),
        // 触发跨区域 SelectCardsModal
        stocGameFrame(
          new wire.YGOProMsgSelectCard().fromPartial({
            player: 0,
            cancelable: 1,
            min: 2,
            max: 2,
            count: 3,
            cards: [
              {
                code: 14558127,
                controller: 0,
                location: LOC_HAND,
                sequence: 0,
                subsequence: 0,
              },
              {
                code: 83764718,
                controller: 0,
                location: LOC_HAND,
                sequence: 5,
                subsequence: 0,
              },
              {
                code: 70781052,
                controller: 0,
                location: LOC_GRAVE,
                sequence: 0,
                subsequence: 0,
              },
            ],
          }),
        ),
      ]),
    );

    const pickerOrModal = page
      .locator(
        '[data-testid="field-selection-choices"], [data-testid="duel-select-cards-modal"]',
      )
      .first();
    await pickerOrModal.waitFor({ state: "visible", timeout: 15000 });
    const isGallery =
      (await pickerOrModal.getAttribute("data-testid")) ===
      "field-selection-choices";
    const modalOptions = await pickerOrModal
      .locator(
        '[data-testid="field-selection-target"], [data-testid="duel-select-card-option"]',
      )
      .evaluateAll((nodes) =>
        nodes.map((n) => ({
          code: Number(n.getAttribute("data-card-code")),
          sequence: Number(n.getAttribute("data-card-sequence")),
          zone: n.getAttribute("data-card-zone") ?? "",
        })),
      );

    await pickerOrModal
      .locator('[data-card-zone="HAND"][data-card-sequence="5"]')
      .first()
      .click();
    await page
      .getByTestId("duel-card-detail")
      .waitFor({ state: "visible", timeout: 5000 });
    const sixthHandModalName = (
      (await page.getByTestId("duel-card-name").textContent()) ?? ""
    ).trim();

    await pickerOrModal
      .locator('[data-card-zone="GRAVE"][data-card-sequence="0"]')
      .first()
      .click();
    await page
      .getByTestId(
        isGallery ? "field-selection-submit" : "duel-select-card-submit",
      )
      .click();
    const modalResponse = await waitNextResponse(4);

    // 触发场上选卡 FieldSelection（检验盖卡洗切后 SZONE:1 精准指向 44095762）
    activeSocket.send(
      stocGameFrame(
        new wire.YGOProMsgSelectCard().fromPartial({
          player: 0,
          cancelable: 1,
          min: 1,
          max: 1,
          count: 2,
          cards: [
            {
              code: 44095762,
              controller: 0,
              location: LOC_SZONE,
              sequence: 1,
              subsequence: 0,
            },
            {
              code: 5318639,
              controller: 0,
              location: LOC_SZONE,
              sequence: 3,
              subsequence: 0,
            },
          ],
        }),
      ),
    );
    await page
      .getByTestId("field-selection")
      .waitFor({ state: "visible", timeout: 10000 });
    await visualSurface(
      page.locator(
        '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="SZONE"][data-card-sequence="1"]',
      ),
    ).click();
    const shuffledInspectedCode = await page
      .getByTestId("duel-card-detail")
      .getAttribute("data-card-code");
    const shuffledInspectedName = (
      (await page.getByTestId("duel-card-name").textContent()) ?? ""
    ).trim();
    await page.getByTestId("field-selection-submit").click();
    const fieldSelectionResponse = await waitNextResponse(5);

    // 触发 5 类多角度区域卡片 .neos-dropdown 居中对齐测量
    activeSocket.send(
      stocGameFrame(
        new wire.YGOProMsgSelectIdleCmd().fromPartial({
          player: 0,
          summonableCount: 1,
          summonableCards: [
            {
              code: 15025844,
              controller: 0,
              location: LOC_HAND,
              sequence: 2,
            },
          ],
          spSummonableCount: 1,
          spSummonableCards: [
            {
              code: 23995346,
              controller: 0,
              location: LOC_EXTRA,
              sequence: 4,
            },
          ],
          reposableCount: 1,
          reposableCards: [
            {
              code: 15025844,
              controller: 0,
              location: LOC_MZONE,
              sequence: 1,
            },
          ],
          msetableCount: 0,
          msetableCards: [],
          ssetableCount: 0,
          ssetableCards: [],
          activatableCount: 2,
          activatableCards: [
            {
              code: 83764718,
              controller: 0,
              location: LOC_HAND,
              sequence: 5,
              desc: 83764718 * 16,
            },
            {
              code: 70781052,
              controller: 0,
              location: LOC_GRAVE,
              sequence: 0,
              desc: 70781052 * 16,
            },
          ],
          canBp: 1,
          canEp: 1,
          canShuffle: 0,
        }),
      ),
    );
    await page
      .locator(
        '[data-testid="duel-card"][data-card-zone="HAND"][data-card-sequence="5"][data-card-idle-actions*="ACTIVATE"]',
      )
      .waitFor({ state: "attached", timeout: 10000 });

    const targets = [
      {
        label: "手牌 (HAND:2)",
        selector:
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="2"]',
      },
      {
        label: "第 6 张边缘手牌 (HAND:5)",
        selector:
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="HAND"][data-card-sequence="5"]',
      },
      {
        label: "守备表示怪兽 (-90°, MZONE:1)",
        selector:
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="MZONE"][data-card-sequence="1"]',
      },
      {
        label: "墓地 (-30°, GRAVE:0)",
        selector:
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="GRAVE"][data-card-sequence="0"]',
      },
      {
        label: "额外卡组 (-30°, EXTRA:4)",
        selector:
          '[data-testid="duel-card"][data-card-controller="0"][data-card-zone="EXTRA"][data-card-sequence="4"]',
      },
    ];

    const dropdownAlignments = [];
    for (const t of targets) {
      await page.mouse.click(720, 24);
      await page.evaluate(() => {
        for (const btn of document.querySelectorAll(
          ".neos-drawer-open .neos-drawer-close",
        )) {
          btn.click();
        }
      });
      await page.waitForTimeout(80);
      const surface = visualSurface(page.locator(t.selector));
      await surface.hover();
      await page.waitForTimeout(240);
      await surface.click();
      await page
        .locator(".neos-dropdown:not(.neos-dropdown-hidden)")
        .first()
        .waitFor({ state: "visible", timeout: 5000 });

      const sample = await page.evaluate(
        ({ selector, targetLabel }) =>
          new Promise((resolve) => {
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                const cardEl = document.querySelector(selector);
                const surfaceEl =
                  cardEl.querySelector(
                    '[class*="hitSurface"], [class*="img-wrap"]',
                  ) ?? cardEl;
                const dropEl = document.querySelector(
                  ".neos-dropdown:not(.neos-dropdown-hidden)",
                );
                const cr = surfaceEl.getBoundingClientRect();
                const dr = dropEl.getBoundingClientRect();
                const deltaX = Number(
                  Math.abs(
                    (dr.left + dr.right) / 2 - (cr.left + cr.right) / 2,
                  ).toFixed(2),
                );
                resolve({
                  targetLabel,
                  horizontalDeltaPx: deltaX,
                  aboveCard:
                    (dr.top + dr.bottom) / 2 < cr.top &&
                    dr.bottom <= cr.top + 8,
                  inViewport:
                    dr.left >= 0 &&
                    dr.top >= 0 &&
                    dr.right <= window.innerWidth &&
                    dr.bottom <= window.innerHeight,
                });
              });
            });
          }),
        { selector: t.selector, targetLabel: t.label },
      );
      dropdownAlignments.push(sample);
    }

    // ================= 维度 3：极致性能压测（录像满场 DOM / 静止 0 空转 / 高频播放 / 跨回合跳帧） =================
    await page.goto(targetInfo.matchHref, { waitUntil: "domcontentloaded" });
    const replayBtn = page
      .locator('[data-testid="match-mode-replay"]')
      .or(page.getByRole("button", { name: /^(?:录像回放|Replay)$/ }))
      .first();
    await replayBtn.waitFor({ state: "visible", timeout: 30000 });
    await replayBtn.click();
    await page.locator('input[type="file"]').setInputFiles(opts.replay);
    await page.getByRole("button", { name: /开始回放|Start Replay/ }).click();
    await page
      .getByTestId("replay-toggle")
      .waitFor({ state: "visible", timeout: 45000 });

    // 先开启高频连续自动播放采样 (~3.2s 实战连续帧)
    await page.evaluate(() => window.__abPerfProbe.beginActiveSampling());
    await page.waitForTimeout(3200);
    const playbackSample = await page.evaluate(() =>
      window.__abPerfProbe.endActiveSampling(),
    );

    // 暂停回放
    const toggle = page.getByTestId("replay-toggle");
    if ((await toggle.getAttribute("data-replay-paused")) !== "true") {
      await toggle.click();
    }
    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-testid="replay-toggle"]')
          ?.getAttribute("data-replay-paused") === "true",
    );

    // 跨回合跳帧采样：利用 UI 按钮「下一回合 / 上一步 / 下一回合 / 重播 / 下一回合 x2」全黑盒测量定位延迟
    const seekButtons = [
      "replay-next-turn",
      "replay-next-turn",
      "replay-previous",
      "replay-restart",
      "replay-next-turn",
      "replay-next-turn",
    ];
    const seekDurationsMs = [];
    for (const btnTestId of seekButtons) {
      const btn = page.getByTestId(btnTestId);
      if (!(await btn.isEnabled())) continue;
      const ms = await page.evaluate(async (id) => {
        const button = document.querySelector(`[data-testid="${id}"]`);
        const toggleEl = document.querySelector(
          '[data-testid="replay-toggle"]',
        );
        const beforeIdx = toggleEl.getAttribute("data-replay-index");
        const t0 = performance.now();
        button.click();
        await new Promise((resolve) => {
          const check = () => {
            const seeking =
              toggleEl.getAttribute("data-replay-seeking") === "true";
            const curIdx = toggleEl.getAttribute("data-replay-index");
            if (!seeking && curIdx !== beforeIdx) {
              resolve();
              return;
            }
            requestAnimationFrame(check);
          };
          requestAnimationFrame(check);
        });
        return Number((performance.now() - t0).toFixed(2));
      }, btnTestId);
      seekDurationsMs.push(ms);
    }

    // 在中盘满场静止态采样 DOM 节点/3D 合成层 + 稳定 600ms 后 500ms 静止窗口 0 空转指标
    const boardDomStats = await page.evaluate(() => {
      const mat = document.querySelector(".duel-mat") ?? document.body;
      const all = [...mat.querySelectorAll("*")];
      let visibleLayoutNodes = 0;
      let preserve3dNodes = 0;
      let cardImgNodes = 0;
      for (const el of all) {
        const st = getComputedStyle(el);
        if (st.transformStyle === "preserve-3d") preserve3dNodes += 1;
        const internalSvg =
          el instanceof SVGElement && el.tagName.toLowerCase() !== "svg";
        if (!internalSvg && st.display !== "none") {
          const r = el.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) visibleLayoutNodes += 1;
        }
        if (
          el.tagName.toLowerCase() === "img" &&
          el.getAttribute("data-testid") !== "duel-field-artwork" &&
          st.display !== "none"
        ) {
          cardImgNodes += 1;
        }
      }
      return {
        cardsOnBoard: document.querySelectorAll('[data-testid="duel-card"]')
          .length,
        totalDomNodes: document.querySelectorAll("*").length,
        matDomNodes: all.length,
        matVisibleLayoutNodes: visibleLayoutNodes,
        cardImgNodes,
        preserve3dNodes,
      };
    });

    await page.waitForTimeout(650);
    const idle500ms = await page.evaluate(() =>
      window.__abPerfProbe.measureIdleWindow(500),
    );

    const sortedSeeks = seekDurationsMs.slice().sort((a, b) => a - b);
    const seekAvgMs = seekDurationsMs.length
      ? Number(
          (
            seekDurationsMs.reduce((a, b) => a + b, 0) / seekDurationsMs.length
          ).toFixed(2),
        )
      : 0;

    return {
      label,
      url: rawUrl,
      detectedRenderer,
      animation: {
        openingBatchMs,
        normalSummonVisibleMs: normalSummonStats.visibleMs,
        normalSummonFrames: normalSummonStats.frames,
        flipTransitionMs: flipStats.transitionMs,
        flipIntermediateFrames: flipStats.intermediateFrames,
        sixthHandFocusMs: focusAndDestroyStats.sixthHandFocusMs,
        fieldChainFocusMs: focusAndDestroyStats.fieldChainFocusMs,
        destructionStages: focusAndDestroyStats.destructionStages,
        destructionVisibleMs: focusAndDestroyStats.destructionVisibleMs,
      },
      pointing: {
        normalSummonResponse,
        spSummonResponse,
        flipSummonResponse,
        modalOptions,
        sixthHandModalName,
        modalResponse,
        shuffledInspectedCode,
        shuffledInspectedName,
        fieldSelectionResponse,
        dropdownAlignments,
        maxDropdownDeltaPx: Math.max(
          ...dropdownAlignments.map((d) => d.horizontalDeltaPx),
        ),
      },
      performance: {
        ...boardDomStats,
        idle500ms,
        playbackSample,
        seekDurationsMs,
        seekAvgMs,
        seekP95Ms: quantile(sortedSeeks, 0.95),
      },
    };
  } finally {
    await context.close();
  }
}

function renderMarkdownReport(baseline, candidate, checks) {
  const pct = (baseVal, candVal) => {
    if (!baseVal) return "-";
    const diff = ((candVal - baseVal) / baseVal) * 100;
    return `${diff >= 0 ? "+" : ""}${diff.toFixed(1)}%`;
  };

  return [
    "# Neos 双端 A/B 交互对等性与极致性能自动化对比报告",
    "",
    `- **基准端 (Baseline)**: \`${baseline.url}\` (实测引擎: \`${baseline.detectedRenderer}\`)`,
    `- **候选端 (Candidate)**: \`${candidate.url}\` (实测引擎: \`${candidate.detectedRenderer}\`)`,
    `- **综合结论**: **${
      checks.allPassed
        ? "ALL PASS (交互 100% 对等且性能达标)"
        : "存在差异项，请核查明细"
    }**`,
    "",
    "## 1. 交互与全动画时长对等性 (Interaction & Animation Parity)",
    "",
    "| 演出与时序指标 | Baseline | Candidate | 对拍结论 |",
    "| --- | --- | --- | --- |",
    `| 开局抽 6 卡合并帧总耗时 | ${baseline.animation.openingBatchMs} ms | ${candidate.animation.openingBatchMs} ms | 正常完整演出 |`,
    `| 通常召唤法阵可见时长 (帧数) | ${
      baseline.animation.normalSummonVisibleMs
    } ms (${baseline.animation.normalSummonFrames}f) | ${
      candidate.animation.normalSummonVisibleMs
    } ms (${candidate.animation.normalSummonFrames}f) | ${
      candidate.animation.normalSummonFrames >= 2 ? "PASS" : "WARN"
    } |`,
    `| 里侧盖放 -> 反转召唤翻面时长 (中间帧) | ${
      baseline.animation.flipTransitionMs
    } ms (${baseline.animation.flipIntermediateFrames}f) | ${
      candidate.animation.flipTransitionMs
    } ms (${candidate.animation.flipIntermediateFrames}f) | ${
      candidate.animation.flipTransitionMs >= 180
        ? "PASS (>=180ms)"
        : "FAIL (<180ms)"
    } |`,
    `| 新抽第 6 张手牌发动 Focus 时长 | ${
      baseline.animation.sixthHandFocusMs
    } ms | ${candidate.animation.sixthHandFocusMs} ms | ${
      candidate.animation.sixthHandFocusMs >= 300 ? "PASS" : "FAIL"
    } |`,
    `| 场上怪兽连锁 Focus 时长 | ${baseline.animation.fieldChainFocusMs} ms | ${
      candidate.animation.fieldChainFocusMs
    } ms | ${candidate.animation.fieldChainFocusMs >= 300 ? "PASS" : "FAIL"} |`,
    `| 破坏送墓阶段与可见时长 | [${baseline.animation.destructionStages.join(
      "->",
    )}] ${
      baseline.animation.destructionVisibleMs
    } ms | [${candidate.animation.destructionStages.join("->")}] ${
      candidate.animation.destructionVisibleMs
    } ms | ${
      candidate.animation.destructionStages.includes("break") ? "PASS" : "FAIL"
    } |`,
    "",
    "## 2. 弹窗与多角度卡片指向 100% 精确性对拍 (Modal & Dropdown Pointing Parity)",
    "",
    "| 对拍维度 | Baseline | Candidate | 恒等 / 精度判定 |",
    "| --- | --- | --- | --- |",
    `| SelectCardsModal 候选序列 | \`${JSON.stringify(
      baseline.pointing.modalOptions.map(
        (o) => `${o.zone}:${o.sequence}=${o.code}`,
      ),
    )}\` | \`${JSON.stringify(
      candidate.pointing.modalOptions.map(
        (o) => `${o.zone}:${o.sequence}=${o.code}`,
      ),
    )}\` | ${checks.modalOptionsEqual ? "100% 恒等" : "不一致"} |`,
    `| SelectCardsModal CTOS_RESPONSE | \`[${baseline.pointing.modalResponse.join(
      ",",
    )}]\` | \`[${candidate.pointing.modalResponse.join(",")}]\` | ${
      checks.modalRespEqual ? "100% 恒等" : "不一致"
    } |`,
    `| 盖卡洗切后 FieldSelection 选中卡 & 响应 | ${
      baseline.pointing.shuffledInspectedName
    } (\`[${baseline.pointing.fieldSelectionResponse.join(",")}]\`) | ${
      candidate.pointing.shuffledInspectedName
    } (\`[${candidate.pointing.fieldSelectionResponse.join(",")}]\`) | ${
      checks.fieldRespEqual ? "100% 恒等" : "不一致"
    } |`,
    `| 5 类区域 .neos-dropdown 最大水平中心偏差 | ${
      baseline.pointing.maxDropdownDeltaPx
    } px | ${candidate.pointing.maxDropdownDeltaPx} px | ${
      candidate.pointing.maxDropdownDeltaPx <= 6
        ? "PASS (<=6px)"
        : "FAIL (>6px)"
    } |`,
    "",
    "### `.neos-dropdown` 分区域指向明细",
    "",
    "| 区域与旋转角 | Baseline 水平偏差 | Candidate 水平偏差 | Candidate 位于正上方 & 视口内 |",
    "| --- | --- | --- | --- |",
    ...candidate.pointing.dropdownAlignments.map((c, idx) => {
      const b = baseline.pointing.dropdownAlignments[idx];
      return `| ${c.targetLabel} | ${b ? `${b.horizontalDeltaPx} px` : "-"} | ${
        c.horizontalDeltaPx
      } px | ${c.aboveCard && c.inViewport ? "YES" : "NO"} |`;
    }),
    "",
    "## 3. 极致性能压测对比指标 (Extreme Performance Benchmarks)",
    "",
    "| 性能压测指标 | Baseline | Candidate | 变化幅度 |",
    "| --- | --- | --- | --- |",
    `| 决斗盘总 DOM 节点数 (.duel-mat) | ${
      baseline.performance.matDomNodes
    } | ${candidate.performance.matDomNodes} | ${pct(
      baseline.performance.matDomNodes,
      candidate.performance.matDomNodes,
    )} |`,
    `| 决斗盘可见布局 DOM 节点数 | ${
      baseline.performance.matVisibleLayoutNodes
    } | ${candidate.performance.matVisibleLayoutNodes} | ${pct(
      baseline.performance.matVisibleLayoutNodes,
      candidate.performance.matVisibleLayoutNodes,
    )} |`,
    `| 3D preserve-3d 合成层节点数 | ${
      baseline.performance.preserve3dNodes
    } | ${candidate.performance.preserve3dNodes} | ${
      candidate.performance.preserve3dNodes === 0
        ? "100% 消除 (0)"
        : pct(
            baseline.performance.preserve3dNodes,
            candidate.performance.preserve3dNodes,
          )
    } |`,
    `| 决斗盘卡图 <img> 节点数 | ${baseline.performance.cardImgNodes} | ${
      candidate.performance.cardImgNodes
    } | ${
      candidate.performance.cardImgNodes === 0
        ? "100% 消除 (0)"
        : pct(
            baseline.performance.cardImgNodes,
            candidate.performance.cardImgNodes,
          )
    } |`,
    `| 静止 500ms 窗口 rAF 回调次数 | ${
      baseline.performance.idle500ms.rafCallbacks
    } | ${candidate.performance.idle500ms.rafCallbacks} | ${
      candidate.performance.idle500ms.rafCallbacks === 0
        ? "0 空转休眠"
        : "存在活跃帧"
    } |`,
    `| 静止 500ms 窗口 WebGL DrawCalls | ${
      baseline.performance.idle500ms.webglDrawCalls
    } | ${candidate.performance.idle500ms.webglDrawCalls} | ${
      candidate.performance.idle500ms.webglDrawCalls === 0
        ? "0 冗余重绘"
        : "存在重绘"
    } |`,
    `| 连续高频帧播放 LongTasks (>50ms) | ${baseline.performance.playbackSample.longTasks} (${baseline.performance.playbackSample.longTaskTotalMs} ms) | ${candidate.performance.playbackSample.longTasks} (${candidate.performance.playbackSample.longTaskTotalMs} ms) | - |`,
    `| 连续高频帧间隔 P95 / P99 | ${baseline.performance.playbackSample.frameGapP95Ms} / ${baseline.performance.playbackSample.frameGapP99Ms} ms | ${candidate.performance.playbackSample.frameGapP95Ms} / ${candidate.performance.playbackSample.frameGapP99Ms} ms | - |`,
    `| 跨回合跳帧 (Seek) 平均 / P95 延迟 | ${
      baseline.performance.seekAvgMs
    } / ${baseline.performance.seekP95Ms} ms | ${
      candidate.performance.seekAvgMs
    } / ${candidate.performance.seekP95Ms} ms | ${pct(
      baseline.performance.seekAvgMs,
      candidate.performance.seekAvgMs,
    )} |`,
    "",
  ].join("\n");
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  await readFile(opts.replay);
  const needMockDb =
    opts.assetPolicy === "mock" ||
    (opts.assetPolicy === "auto" &&
      (resolveTargetUrlInfo(opts.baseline).isLocal ||
        resolveTargetUrlInfo(opts.candidate).isLocal));
  const mockDbs = needMockDb ? await buildMockDatabases() : null;

  const browser = await chromium.launch({
    channel: "chrome",
    headless: !opts.headed,
  });

  try {
    const baseline = await evaluateSingleEndpoint(
      browser,
      "Baseline",
      opts.baseline,
      opts,
      mockDbs,
    );
    const candidate = await evaluateSingleEndpoint(
      browser,
      "Candidate",
      opts.candidate,
      opts,
      mockDbs,
    );

    const modalOptionsEqual =
      JSON.stringify(baseline.pointing.modalOptions) ===
      JSON.stringify(candidate.pointing.modalOptions);
    const modalRespEqual =
      JSON.stringify(baseline.pointing.modalResponse) ===
      JSON.stringify(candidate.pointing.modalResponse);
    const fieldRespEqual =
      JSON.stringify(baseline.pointing.fieldSelectionResponse) ===
        JSON.stringify(candidate.pointing.fieldSelectionResponse) &&
      candidate.pointing.shuffledInspectedCode === "44095762";
    const dropdownOk = candidate.pointing.dropdownAlignments.every(
      (d) => d.inViewport && d.aboveCard && d.horizontalDeltaPx <= 6,
    );
    const animOk =
      candidate.animation.flipTransitionMs >= 180 &&
      candidate.animation.sixthHandFocusMs >= 300 &&
      candidate.animation.destructionStages.includes("break");
    const perfOk =
      candidate.detectedRenderer !== "webgl" ||
      (candidate.performance.preserve3dNodes === 0 &&
        candidate.performance.idle500ms.webglDrawCalls === 0 &&
        candidate.performance.idle500ms.rafCallbacks === 0);

    const checks = {
      modalOptionsEqual,
      modalRespEqual,
      fieldRespEqual,
      dropdownOk,
      animOk,
      perfOk,
      allPassed:
        modalOptionsEqual &&
        modalRespEqual &&
        fieldRespEqual &&
        dropdownOk &&
        animOk &&
        perfOk,
    };

    const jsonPayload = {
      generatedAt: new Date().toISOString(),
      viewport: opts.viewport,
      checks,
      baseline,
      candidate,
    };
    const markdown = renderMarkdownReport(baseline, candidate, checks);

    if (opts.outJson) {
      await mkdir(path.dirname(opts.outJson), { recursive: true });
      await writeFile(
        opts.outJson,
        `${JSON.stringify(jsonPayload, null, 2)}\n`,
      );
    }
    if (opts.outMd) {
      await mkdir(path.dirname(opts.outMd), { recursive: true });
      await writeFile(opts.outMd, `${markdown}\n`);
    }

    if (opts.format === "json") {
      console.log(JSON.stringify(jsonPayload, null, 2));
    } else if (opts.format === "both") {
      console.log(markdown);
      console.log(
        "\n```json\n" + JSON.stringify(jsonPayload, null, 2) + "\n```",
      );
    } else {
      console.log(markdown);
    }

    if (!checks.allPassed) {
      process.exitCode = 1;
    }
  } finally {
    await browser.close();
  }
}

main().catch((error) => {
  console.error("Neos A/B 对比执行失败:", error);
  process.exit(1);
});
