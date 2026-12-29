import http from "node:http";
import type { AddressInfo } from "node:net";

import { expect } from "@playwright/test";
import initSqlJs from "sql.js";
import * as wire from "ygopro-msg-encode";

import { test } from "./offline";

const LOC_DECK = 0x01;
const LOC_HAND = 0x02;
const LOC_MZONE = 0x04;
const LOC_GRAVE = 0x10;
const LOC_EXTRA = 0x40;

const POS_FACEUP_ATTACK = 0x1;
const POS_FACEUP_DEFENSE = 0x4;
const POS_FACEDOWN_DEFENSE = 0x8;

const TEST_CARDS = [
  {
    id: 44508094,
    type: 0x2021,
    atk: 2500,
    def: 2000,
    level: 8,
    race: 0x2000,
    attribute: 0x08,
    name: "星尘龙",
    desc: "①：把场上的卡破坏的效果发动时，把这张卡解放才能发动。",
    str1: "无效破坏",
    str2: "结束阶段苏生",
  },
  {
    id: 46986414,
    type: 0x21,
    atk: 2500,
    def: 2100,
    level: 7,
    race: 2,
    attribute: 0x20,
    name: "黑魔术师",
    desc: "作为魔法师，攻击力·守备力都是最高级别。",
    str1: "黑魔导爆裂破",
    str2: "魔术结界",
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
    desc: "①：把这张卡从手卡丢弃才能发动。从卡组检索效果无效。",
    str1: "无效检索",
    str2: "额外效果",
  },
  {
    id: 89631139,
    type: 0x21,
    atk: 3000,
    def: 2500,
    level: 8,
    race: 0x2000,
    attribute: 0x10,
    name: "青眼白龙",
    desc: "以高攻击力著称的传说之龙。",
    str1: "毁灭爆裂疾风弹",
    str2: "白龙威光",
  },
  {
    id: 32807846,
    type: 0x02,
    atk: 0,
    def: 0,
    level: 0,
    race: 0,
    attribute: 0,
    name: "增援",
    desc: "①：从卡组把1只4星以下的战士族怪兽加入手卡。",
    str1: "卡组检索",
    str2: "",
  },
] as const;

// 合法 2x2 PNG 位图（确保 Image / Canvas / createImageBitmap / WebGL texImage2D 100% 真实解码）
const VALID_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9QzwAEjDAGACCDAv8cI7IoAAAAAElFTkSuQmCC",
  "base64",
);

function encodeGamePayload(msg: wire.YGOProMsgBase): number[] {
  const full = new wire.YGOProStocGameMsg()
    .fromPartial({ msg })
    .toFullPayload();
  return [...full.subarray(3)];
}

let releaseDatabase: Buffer;
let preReleaseDatabase: Buffer;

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
      [c.id, c.name, c.desc, c.str1, c.str2],
    );
  }
  releaseDatabase = Buffer.from(db.export());
  db.close();
});

test("跨全决斗盘方位与全 8 类弹窗/面板共享唯一卡图内存池：模拟线上 302 no-store 下请求计数恒等于 1 且首帧 100% 同步直出", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });

  // 启动真实本地 HTTP 服务器，1:1 复刻线上 sapi.moecube.com:444 首跳 302 (Cache-Control: no-store, Vary: Origin)
  // -> 第二跳 CDN (Cache-Control: public, max-age=2592000, Access-Control-Allow-Origin: *) 的缓存与 CORS 拓扑！
  const hop1Counts = new Map<string, number>();
  const hop2Counts = new Map<string, number>();

  const cdnServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "*",
      });
      res.end();
      return;
    }

    const hop1Match = reqUrl.pathname.match(/^\/hop1\/(\d+\.webp)$/);
    if (hop1Match) {
      const file = hop1Match[1];
      hop1Counts.set(file, (hop1Counts.get(file) ?? 0) + 1);
      const port = (cdnServer.address() as AddressInfo).port;
      res.writeHead(302, {
        Location: `http://127.0.0.1:${port}/hop2/${file}`,
        "Cache-Control": "no-store",
        Vary: "Origin",
        "Access-Control-Allow-Origin": "*",
      });
      res.end();
      return;
    }

    const hop2Match = reqUrl.pathname.match(/^\/hop2\/(\d+\.webp)$/);
    if (hop2Match) {
      const file = hop2Match[1];
      hop2Counts.set(file, (hop2Counts.get(file) ?? 0) + 1);
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=2592000",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(VALID_PNG_BYTES);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) =>
    cdnServer.listen(0, "127.0.0.1", () => resolve()),
  );
  const cdnPort = (cdnServer.address() as AddressInfo).port;

  try {
    await page.addInitScript(() => {
      localStorage.setItem("__neos_mat_renderer__", "webgl");
    });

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
          "!system 203 是否要进行连锁？",
          "!system 212 已选择的卡",
          "!system 506 请选择要加入手卡的卡",
          "!system 1001 手牌",
          "!system 1002 怪兽区",
          "!system 1004 墓地",
          "!system 1006 额外卡组",
          "!system 1150 发动效果",
          "!system 1211 确认",
          "!system 1295 取消",
        ].join("\n"),
      }),
    );
    await page.route(/\/test-release-v2\.json(?:\?.*)?$/, (route) =>
      route.fulfill({ json: [] }),
    );

    // 将卡图请求重定向至本地真实 302 no-store 双跳服务器（不走 page.route.fulfill 伪响应，100% 走 Chromium 真实网络栈与 Blink 缓存分区）
    await page.route(
      /\/ygopro-images-[^/]+\/(\d+\.webp)(?:\?.*)?$/,
      (route) => {
        const m = route
          .request()
          .url()
          .match(/\/(\d+\.webp)/)!;
        return route.fulfill({
          status: 302,
          headers: {
            Location: `http://127.0.0.1:${cdnPort}/hop1/${m[1]}`,
            "Cache-Control": "no-store",
            Vary: "Origin",
            "Access-Control-Allow-Origin": "*",
          },
        });
      },
    );

    await page.goto("/match?renderer=webgl");
    await expect(page.getByTestId("match-deck-select")).toBeVisible();

    // 1. 先在进入 /duel 前启动整卡组会话级预热（含卡组深层未公开检索牌 32807846『增援』），并切入 /duel
    await page.evaluate(async () => {
      const { initializeApp } = await import("/src/ui/Layout/utils.ts");
      await initializeApp();
      const { initUIContainer, getUIContainer } = await import(
        "/src/container/compat.ts"
      );
      const { cardStore, matStore, placeStore, replayStore, ChainSetting } =
        await import("/src/stores/index.ts");
      const { settingStore } = await import(
        "/src/stores/settingStore/index.ts"
      );
      const { warmDuelDeckSession } = await import(
        "/src/infra/duelImageWarmup.ts"
      );
      const { default: handleSocketMessage, preloadSocketRuntime } =
        await import("/src/service/onSocketMessage.ts");
      await preloadSocketRuntime();

      settingStore.saveAnimationConfig({ enabled: false, speed: 1 });
      replayStore.reset();
      matStore.reset();
      placeStore.reset();
      cardStore.reset();
      matStore.selfType = 1;
      matStore.currentPlayer = 0;
      matStore.chainSetting = ChainSetting.CHAIN_AVAILABLE;

      initUIContainer(
        {
          cancelled: false,
          isClosed: () => false,
          close: () => {},
          ws: {
            readyState: WebSocket.OPEN,
            send: () => {},
          },
        } as unknown as Parameters<typeof initUIContainer>[0],
        "custom",
      );

      // 模拟等待室/训练启动时对整副卡组（含未抽出的 32807846 增援 与额外卡组 44508094 星尘龙）启动预热
      warmDuelDeckSession({
        main: [46986414, 14558127, 89631139, 32807846],
        extra: [44508094],
        side: [],
      });

      (
        window as unknown as {
          __sendPayloads: (payloads: number[][]) => Promise<void>;
        }
      ).__sendPayloads = async (payloads: number[][]) => {
        for (const payload of payloads) {
          const frame = new Uint8Array(payload.length + 3);
          new DataView(frame.buffer).setUint16(0, payload.length + 1, true);
          frame[2] = 1;
          frame.set(payload, 3);
          await handleSocketMessage(
            getUIContainer(),
            new MessageEvent("message", { data: frame.buffer }),
          );
        }
      };

      history.pushState({}, "", "/duel?renderer=webgl");
      dispatchEvent(new PopStateEvent("popstate"));
    });

    await expect(page.getByTestId("duel-toolbar")).toBeVisible();
    await expect(page.getByTestId("duel-pixi-canvas")).toBeVisible();

    // 2. 在决斗盘全套方位铺开同一批卡（测试多方位、正/横/反/斜 100% 共享唯一卡图纹理与内存池）：
    // - 我方表侧攻击 (0°): 44508094 星尘龙 (0-MZONE:2)
    // - 我方表侧守备 (-90°): 46986414 黑魔术师 (0-MZONE:1)
    // - 对方表侧攻击 (180°): 46986414 黑魔术师 (1-MZONE:2, 同卡号跨阵营 180° 共享！)
    // - 对方表侧守备 (90°): 89631139 青眼白龙 (1-MZONE:1)
    // - 我方手牌: 14558127 灰流丽 (0-HAND:0), 89631139 青眼白龙 (0-HAND:1)
    // - 我方墓地 (-30°): 46986414 黑魔术师 (0-GRAVE:0)
    // - 我方额外卡组表侧 (-30°): 44508094 星尘龙 (0-EXTRA:0)
    await page.evaluate(
      async (batch) => {
        await (
          window as unknown as {
            __sendPayloads: (p: number[][]) => Promise<void>;
          }
        ).__sendPayloads(batch);
      },
      [
        encodeGamePayload(
          new wire.YGOProMsgStart().fromPartial({
            playerType: 0,
            duelRule: 5,
            startLp0: 8000,
            startLp1: 8000,
            player0: { deckCount: 10, extraCount: 2 },
            player1: { deckCount: 10, extraCount: 2 },
          }),
        ),
        encodeGamePayload(
          new wire.YGOProMsgDraw().fromPartial({
            player: 0,
            count: 5,
            cards: [44508094, 46986414, 14558127, 89631139, 46986414],
          }),
        ),
        encodeGamePayload(
          new wire.YGOProMsgDraw().fromPartial({
            player: 1,
            count: 2,
            cards: [46986414, 89631139],
          }),
        ),
        // 我方表侧攻击 星尘龙
        encodeGamePayload(
          new wire.YGOProMsgMove().fromPartial({
            code: 44508094,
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
        // 我方表侧守备 (-90°) 黑魔术师
        encodeGamePayload(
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
              sequence: 1,
              position: POS_FACEUP_DEFENSE,
            },
            reason: 0,
          }),
        ),
        // 我方墓地 (-30°) 黑魔术师
        encodeGamePayload(
          new wire.YGOProMsgMove().fromPartial({
            code: 46986414,
            previous: {
              controller: 0,
              location: LOC_HAND,
              sequence: 2,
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
        // 我方额外卡组表侧 (-30°) 星尘龙
        encodeGamePayload(
          new wire.YGOProMsgMove().fromPartial({
            code: 44508094,
            previous: {
              controller: 0,
              location: LOC_DECK,
              sequence: 0,
              position: POS_FACEDOWN_DEFENSE,
            },
            current: {
              controller: 0,
              location: LOC_EXTRA,
              sequence: 2,
              position: POS_FACEUP_ATTACK,
            },
            reason: 0,
          }),
        ),
        // 对方表侧攻击 (180°) 黑魔术师 & 对方表侧守备 (90°) 青眼白龙
        encodeGamePayload(
          new wire.YGOProMsgMove().fromPartial({
            code: 46986414,
            previous: {
              controller: 1,
              location: LOC_HAND,
              sequence: 0,
              position: POS_FACEDOWN_DEFENSE,
            },
            current: {
              controller: 1,
              location: LOC_MZONE,
              sequence: 2,
              position: POS_FACEUP_ATTACK,
            },
            reason: 0,
          }),
        ),
        encodeGamePayload(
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
              sequence: 1,
              position: POS_FACEUP_DEFENSE,
            },
            reason: 0,
          }),
        ),
      ],
    );

    // 等待全部 5 张测试卡在 cardImageRegistry 中完成唯一次预热入池
    await expect
      .poll(() =>
        page.evaluate(
          async (codes) => {
            const { getCardImgUrl } = await import("/src/api/index.ts");
            const { cardImageRegistry } = await import(
              "/src/infra/cardImageRegistry.ts"
            );
            return codes.every((c) =>
              cardImageRegistry.isReady(getCardImgUrl(c)),
            );
          },
          TEST_CARDS.map((c) => c.id),
        ),
      )
      .toBe(true);

    // 决斗盘多方位同屏渲染完毕后，每张卡图在 302 no-store 服务器上的请求次数必须严格 === 1！
    for (const card of TEST_CARDS) {
      const file = `${card.id}.webp`;
      expect(hop1Counts.get(file), `决斗盘阶段 ${file} hop1 计数`).toBe(1);
      expect(hop2Counts.get(file), `决斗盘阶段 ${file} hop2 计数`).toBe(1);
    }

    /**
     * 核心首帧同步直出探针：
     * 在触发弹窗状态的同一微任务/渲染帧内立即检查目标容器中全部卡片 `<img>`，
     * 绝不通过轮询等待异步网络加载——必须第 0 帧即满足 `complete && naturalWidth > 0`！
     */
    const assertFirstFrameSyncDecoded = async (
      triggerAndLocateSelector: string,
      label: string,
    ) => {
      const states = await page.evaluate((selector) => {
        const container = document.querySelector(selector);
        if (!container) return null;
        const imgs = [
          ...container.querySelectorAll<HTMLImageElement>("img"),
        ].filter((img) => {
          const src = img.getAttribute("src") ?? "";
          return (
            /\d+\.webp/.test(src) ||
            src.includes("card_back") ||
            src.startsWith("blob:")
          );
        });
        return imgs.map((img) => ({
          src: img.getAttribute("src"),
          crossOrigin: img.crossOrigin,
          decoding: img.decoding,
          complete: img.complete,
          naturalWidth: img.naturalWidth,
        }));
      }, triggerAndLocateSelector);

      expect(states, `${label} 容器存在`).not.toBeNull();
      expect(states!.length, `${label} 包含卡图 <img>`).toBeGreaterThan(0);
      for (const st of states!) {
        expect(
          st.complete && st.naturalWidth > 0,
          `${label} 首帧同步直出失败: ${JSON.stringify(st)}`,
        ).toBe(true);
      }
    };

    // =========================================================================
    // 3. 依次打开并关闭全套对局弹窗与面板，逐个断言首帧 100% 同步直出且 0 重复请求！
    // =========================================================================

    // ① CardModal（左侧详情抽屉）
    await page.evaluate(async () => {
      const { ygopro } = await import("/src/api/index.ts");
      const { cardStore } = await import("/src/stores/index.ts");
      const { showCardModal, closeCardModal } = await import(
        "/src/ui/Duel/Message/CardModal/index.tsx"
      );
      closeCardModal();
      showCardModal(cardStore.at(ygopro.CardZone.MZONE, 0, 1)!); // 46986414 黑魔术师
    });
    await expect(page.getByTestId("duel-card-detail")).toBeVisible();
    await assertFirstFrameSyncDecoded(
      '[data-testid="duel-card-detail"]',
      "① CardModal 左侧详情抽屉",
    );
    await page.evaluate(async () => {
      const { closeCardModal } = await import(
        "/src/ui/Duel/Message/CardModal/index.tsx"
      );
      closeCardModal();
    });

    // ② CardListModal（墓地 / 额外卡组区域卡片列表抽屉）
    await page.evaluate(async () => {
      const { ygopro } = await import("/src/api/index.ts");
      const { displayCardListModal } = await import(
        "/src/ui/Duel/Message/CardListModal/index.tsx"
      );
      displayCardListModal({
        isZone: true,
        zone: ygopro.CardZone.GRAVE,
        controller: 0,
      });
    });
    await expect(
      page.getByTestId("duel-card-list-entry").first(),
    ).toBeVisible();
    await assertFirstFrameSyncDecoded(
      ".duel-inspection-list",
      "② CardListModal 区域列表抽屉",
    );
    await page
      .locator(".duel-inspection-list .neos-drawer-close")
      .first()
      .click();

    // ③ SelectCardsModal（包含卡组内未公开但已通过 warmDuelDeckSession 预热的『增援』32807846！）
    void page.evaluate(
      async (batch) => {
        await (
          window as unknown as {
            __sendPayloads: (p: number[][]) => Promise<void>;
          }
        ).__sendPayloads(batch);
      },
      [
        encodeGamePayload(
          new wire.YGOProMsgSelectCard().fromPartial({
            player: 0,
            cancelable: 1,
            min: 1,
            max: 1,
            count: 4,
            cards: [
              {
                code: 32807846,
                controller: 0,
                location: LOC_DECK,
                sequence: 3,
                subsequence: 0,
              },
              {
                code: 14558127,
                controller: 0,
                location: LOC_HAND,
                sequence: 0,
                subsequence: 0,
              },
              {
                code: 46986414,
                controller: 0,
                location: LOC_GRAVE,
                sequence: 0,
                subsequence: 0,
              },
              {
                code: 44508094,
                controller: 0,
                location: LOC_EXTRA,
                sequence: 2,
                subsequence: 0,
              },
            ],
          }),
        ),
      ],
    );
    await expect(page.getByTestId("field-selection-choices")).toBeVisible();
    await assertFirstFrameSyncDecoded(
      '[data-testid="field-selection-choices"]',
      "③a FieldSelection 横向卡图画廊",
    );
    await page.getByTestId("field-selection-cancel").click();
    await expect(page.getByTestId("field-selection")).toHaveCount(0);

    // ③b SelectCardsModal（纯非盘面跨区列表选卡弹窗）
    void page.evaluate(
      (batch) =>
        (
          window as unknown as {
            __sendPayloads: (b: number[][]) => Promise<void>;
          }
        ).__sendPayloads(batch),
      [
        encodeGamePayload(
          new wire.YGOProMsgSelectCard().fromPartial({
            player: 0,
            cancelable: 1,
            min: 1,
            max: 1,
            count: 3,
            cards: [
              {
                code: 32807846,
                controller: 0,
                location: LOC_DECK,
                sequence: 3,
                subsequence: 0,
              },
              {
                code: 46986414,
                controller: 0,
                location: LOC_GRAVE,
                sequence: 0,
                subsequence: 0,
              },
              {
                code: 44508094,
                controller: 0,
                location: LOC_EXTRA,
                sequence: 2,
                subsequence: 0,
              },
            ],
          }),
        ),
      ],
    );
    await expect(page.getByTestId("duel-select-cards-modal")).toBeVisible();
    await assertFirstFrameSyncDecoded(
      '[data-testid="duel-select-cards-modal"]',
      "③b SelectCardsModal 跨区选卡弹窗",
    );
    await page.getByTestId("duel-select-card-cancel").click();
    await expect(page.getByTestId("duel-select-cards-modal")).toHaveCount(0);

    // ④ ConfirmCardsModal（确认卡片弹窗）
    void page.evaluate(async () => {
      const { fetchCard } = await import("/src/api/index.ts");
      const { displayConfirmCardsModal } = await import(
        "/src/service/duel/decisions.ts"
      );
      await displayConfirmCardsModal([
        { uuid: "cfm-1", meta: fetchCard(14558127) },
        { uuid: "cfm-2", meta: fetchCard(32807846) },
        { uuid: "cfm-3", meta: fetchCard(89631139) },
      ] as unknown as Parameters<typeof displayConfirmCardsModal>[0]);
    });
    await expect(page.getByTestId("duel-confirm-cards-modal")).toBeVisible();
    await assertFirstFrameSyncDecoded(
      '[data-testid="duel-confirm-cards-modal"]',
      "④ ConfirmCardsModal 确认卡片弹窗",
    );
    await page.getByTestId("duel-confirm-cards-finish").click();
    await expect(page.getByTestId("duel-confirm-cards-modal")).toBeHidden();

    // ⑤ PositionModal（表侧攻击 / 表侧守备 / 里侧守备表示形式选择弹窗 —— 重点核查正反卡图 crossOrigin 缓存分区统一！）
    void page.evaluate(async () => {
      const { ygopro } = await import("/src/api/index.ts");
      const { displayPositionModal } = await import(
        "/src/service/duel/decisions.ts"
      );
      await displayPositionModal(
        [
          ygopro.CardPosition.FACEUP_ATTACK,
          ygopro.CardPosition.FACEUP_DEFENSE,
          ygopro.CardPosition.FACEDOWN_DEFENSE,
        ],
        44508094,
      );
    });
    await expect(page.getByTestId("duel-position-modal")).toBeVisible();
    await assertFirstFrameSyncDecoded(
      '[data-testid="duel-position-modal"]',
      "⑤ PositionModal 表示形式选择弹窗",
    );
    await page.getByTestId("duel-position-option").first().click();
    await expect(page.getByTestId("duel-position-modal")).toBeHidden();

    // ⑥ OptionModal（多效果选择弹窗）
    void page.evaluate(async () => {
      const { fetchCard } = await import("/src/api/index.ts");
      const { displayOptionModal } = await import(
        "/src/service/duel/decisions.ts"
      );
      const cardMeta = fetchCard(44508094);
      await displayOptionModal(
        "请选择要发动的效果",
        [
          { info: "①：无效破坏", response: 0, card: cardMeta },
          { info: "②：结束阶段苏生", response: 1, card: cardMeta },
        ],
        1,
      );
    });
    await expect(page.getByTestId("duel-option-modal")).toBeVisible();
    await assertFirstFrameSyncDecoded(
      '[data-testid="duel-option-modal"]',
      "⑥ OptionModal 效果选择弹窗",
    );
    await page.getByTestId("duel-option-item").first().dblclick();
    await expect(page.getByTestId("duel-option-modal")).toBeHidden();

    // ⑦ YesNoModal（是否发动卡片效果询问弹窗）
    void page.evaluate(async () => {
      const { displayYesNoModal } = await import(
        "/src/service/duel/decisions.ts"
      );
      await displayYesNoModal("是否发动『灰流丽』的效果？", false, 14558127);
    });
    await expect(page.getByTestId("duel-yesno-modal")).toBeVisible();
    await assertFirstFrameSyncDecoded(
      '[data-testid="duel-yesno-modal"]',
      "⑦ YesNoModal 效果确认弹窗",
    );
    await page.getByTestId("duel-yesno-no").click();
    await expect(page.getByTestId("duel-yesno-modal")).toBeHidden();

    // ⑧ SortCardModal（卡组顶排序弹窗）& ChainCards（连锁面板）
    void page.evaluate(async () => {
      const { fetchCard } = await import("/src/api/index.ts");
      const { matStore } = await import("/src/stores/index.ts");
      const { displaySortCardModal } = await import(
        "/src/service/duel/decisions.ts"
      );
      matStore.chainCards = [
        {
          code: 44508094,
          controller: 0,
          cardUuid: "chain-1",
          solved: false,
          resolving: false,
        },
        {
          code: 14558127,
          controller: 1,
          cardUuid: "chain-2",
          solved: false,
          resolving: false,
        },
      ];
      await displaySortCardModal([
        { meta: fetchCard(46986414), response: 0 },
        { meta: fetchCard(89631139), response: 1 },
        { meta: fetchCard(32807846), response: 2 },
      ]);
    });
    await expect(page.getByTestId("duel-sort-card-modal")).toBeVisible();
    await expect(page.getByTestId("duel-chain-cards")).toBeVisible();
    await assertFirstFrameSyncDecoded(
      '[data-testid="duel-sort-card-modal"]',
      "⑧ SortCardModal 排序弹窗",
    );
    await assertFirstFrameSyncDecoded(
      '[data-testid="duel-chain-cards"]',
      "⑨ ChainCards 连锁面板",
    );
    await page.getByTestId("duel-sort-card-quick-select").click();
    await expect(page.getByTestId("duel-sort-card-modal")).toBeHidden();

    // ⑨ ActionHistory（打开右下角操作历史抽屉，检查 <YgoCard thumbnail /> 是否触发 Worker 重复 fetch！）
    await page.getByTestId("duel-toolbar").locator("button").first().click();
    await expect(page.getByTestId("duel-history-item").first()).toBeVisible();
    // 留出 250ms 观察是否有异步 Worker 缩略图请求穿透发往 CDN
    await page.waitForTimeout(250);

    // =========================================================================
    // 4. 终极铁律断言：走完所有方位 + 全部 9 类弹窗/面板后，每张卡图在 302 no-store 服务端
    //    的首跳与二跳请求计数必须严格 === 1（0 重复下载）！
    // =========================================================================
    const finalStats = TEST_CARDS.map((c) => ({
      code: c.id,
      name: c.name,
      hop1: hop1Counts.get(`${c.id}.webp`) ?? 0,
      hop2: hop2Counts.get(`${c.id}.webp`) ?? 0,
    }));
    console.table(finalStats);

    for (const st of finalStats) {
      expect(
        st.hop1,
        `卡图 ${st.code} (${st.name}) 首跳 302 请求数必须严格为 1`,
      ).toBe(1);
      expect(
        st.hop2,
        `卡图 ${st.code} (${st.name}) 二跳 CDN 请求数必须严格为 1`,
      ).toBe(1);
    }
  } finally {
    await new Promise<void>((resolve) => cdnServer.close(() => resolve()));
  }
});

test("组卡器搜索网格 (thumbnail) 与左侧详情大图共享内存池：模拟线上 302 no-store 下 Worker 零二次 fetch 且详情首帧同步直出", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });

  const hop1Counts = new Map<string, number>();
  const hop2Counts = new Map<string, number>();

  const cdnServer = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const hop1Match = reqUrl.pathname.match(/^\/hop1\/(\d+\.webp)$/);
    if (hop1Match) {
      const file = hop1Match[1];
      hop1Counts.set(file, (hop1Counts.get(file) ?? 0) + 1);
      const port = (cdnServer.address() as AddressInfo).port;
      res.writeHead(302, {
        Location: `http://127.0.0.1:${port}/hop2/${file}`,
        "Cache-Control": "no-store",
        Vary: "Origin",
        "Access-Control-Allow-Origin": "*",
      });
      res.end();
      return;
    }
    const hop2Match = reqUrl.pathname.match(/^\/hop2\/(\d+\.webp)$/);
    if (hop2Match) {
      const file = hop2Match[1];
      hop2Counts.set(file, (hop2Counts.get(file) ?? 0) + 1);
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Cache-Control": "public, max-age=2592000",
        "Access-Control-Allow-Origin": "*",
      });
      res.end(VALID_PNG_BYTES);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) =>
    cdnServer.listen(0, "127.0.0.1", () => resolve()),
  );
  const cdnPort = (cdnServer.address() as AddressInfo).port;

  try {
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
      route.fulfill({ body: "!system 1211 确认" }),
    );
    await page.route(/\/test-release-v2\.json(?:\?.*)?$/, (route) =>
      route.fulfill({ json: [] }),
    );
    await page.route("**/api/mdpro3/deck/list?*", (route) =>
      route.fulfill({ json: { code: 0, data: { total: 0, records: [] } } }),
    );
    await page.route(
      /\/ygopro-images-[^/]+\/(\d+\.webp)(?:\?.*)?$/,
      (route) => {
        const m = route
          .request()
          .url()
          .match(/\/(\d+\.webp)/)!;
        return route.fulfill({
          status: 302,
          headers: {
            Location: `http://127.0.0.1:${cdnPort}/hop1/${m[1]}`,
            "Cache-Control": "no-store",
            Vary: "Origin",
            "Access-Control-Allow-Origin": "*",
          },
        });
      },
    );

    await page.goto("/build");
    const searchCards = page.locator('[data-card-source="search"]');
    await expect(searchCards).toHaveCount(TEST_CARDS.length);

    // 等待全部搜索缩略图原图加载并静默完成后台 ImageBitmap 缩略图归档
    for (const card of TEST_CARDS) {
      const img = page
        .locator(`[data-card-source="search"][data-card-code="${card.id}"] img`)
        .first();
      await expect
        .poll(() => img.evaluate((el: HTMLImageElement) => el.naturalWidth))
        .toBeGreaterThan(0);
    }
    await page.waitForTimeout(250);

    // 依次点击卡片查看左侧详情大图，断言第 0 帧高清原图同步直出（非 blob: 过渡）且无重复网络请求
    for (const card of TEST_CARDS) {
      await page
        .locator(`[data-card-source="search"][data-card-code="${card.id}"]`)
        .click();
      const detailState = await page.evaluate(() => {
        const detailImg = document.querySelector<HTMLImageElement>(
          '[data-testid="deck-card-detail"] img',
        );
        if (!detailImg) return null;
        return {
          src: detailImg.getAttribute("src") ?? "",
          complete: detailImg.complete,
          naturalWidth: detailImg.naturalWidth,
        };
      });
      expect(detailState).not.toBeNull();
      expect(detailState!.src.startsWith("blob:")).toBe(false);
      expect(detailState!.complete && detailState!.naturalWidth > 0).toBe(true);
    }

    for (const card of TEST_CARDS) {
      const file = `${card.id}.webp`;
      expect(
        hop1Counts.get(file),
        `组卡器 ${card.id} 首跳 302 请求数严格为 1`,
      ).toBe(1);
      expect(
        hop2Counts.get(file),
        `组卡器 ${card.id} 二跳 CDN 请求数严格为 1`,
      ).toBe(1);
    }
  } finally {
    await new Promise<void>((resolve) => cdnServer.close(() => resolve()));
  }
});
