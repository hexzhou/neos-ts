import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";

import { build } from "esbuild";
import initSqlJs from "sql.js";

import {
  columnarCacheKey,
  compileCardColumnarBlob,
  CoreColumnarView,
  extractCoreColumnarSlice,
  fingerprintArrayBuffer,
  FullColumnarView,
} from "../../src/api/ocgcore/cardColumnar.ts";
import * as cardSources from "../../src/api/ocgcore/cardSources.ts";
import { SharedAudioEngine } from "../../src/infra/audio/core/context.ts";
import {
  CardImageRegistry,
  type ManagedImageElement,
} from "../../src/infra/cardImageRegistry.ts";
import type { FtsConditions } from "../../src/middleware/sqlite/fts.ts";
import {
  computeCardDropAfter,
  getDeckGridGeometry,
  resolveGridDropTarget,
} from "../../src/ui/Shared/DeckCard/gridGeometry.ts";
import { localReplayResources } from "../helpers/localReplayResources.ts";

const conditions: FtsConditions = {
  levels: [],
  lscales: [],
  types: [],
  races: [],
  attributes: [],
  atk: { min: null, max: null },
  def: { min: null, max: null },
};

// 只替换浏览器边界，实际业务模块由 esbuild 在内存中打包。
async function loadModule<T>(
  file: string,
  mocks: Record<string, unknown>,
  globals: Record<string, unknown> = {},
) {
  const { outputFiles } = await build({
    entryPoints: [file],
    bundle: true,
    platform: "node",
    format: "cjs",
    write: false,
    external: Object.keys(mocks),
    define: { "import.meta.url": JSON.stringify(import.meta.url) },
    supported: { "dynamic-import": false },
  });
  const mod = { exports: {} as T };
  compileFunction(outputFiles[0].text, [
    "module",
    "require",
    ...Object.keys(globals),
  ])(
    mod,
    (id: string) => {
      assert.ok(Object.hasOwn(mocks, id), id);
      return mocks[id];
    },
    ...Object.values(globals),
  );
  return mod.exports;
}

test("F-058 正式库和超先行库按 texts 行序检索，稀疏倒排命中也保持分页顺序", async () => {
  const SQL = await initSqlJs();
  const makeDb = (ids: number[], prefix: string) => {
    const db = new SQL.Database();
    // 不将卡号声明成行号别名，以免 SQLite 自动按卡号读出。
    db.run(
      "CREATE TABLE datas (id INTEGER PRIMARY KEY, type INTEGER); CREATE TABLE texts (id INTEGER UNIQUE, name TEXT, desc TEXT)",
    );
    for (const id of ids) {
      db.run("INSERT INTO datas VALUES (?, 1)", [id]);
      db.run("INSERT INTO texts VALUES (?, ?, ?)", [
        id,
        prefix + (id < 4 ? "稀有" : "普通") + id,
        "效果",
      ]);
    }
    db.run(
      "INSERT INTO texts VALUES (999, '无数据', ''); INSERT INTO datas VALUES (998, 1)",
    );
    const bytes = db.export().slice().buffer as ArrayBuffer;
    db.close();
    return bytes;
  };
  const resources = {
    release: makeDb(
      Array.from({ length: 31 }, (_, i) => 31 - i),
      "正式",
    ),
    preRelease: makeDb([3, 1, 2], "先行"),
  };
  const original = new cardSources.CardSources(SQL, resources);
  const blob = compileCardColumnarBlob(SQL, resources);
  try {
    for (const view of [
      new FullColumnarView(blob),
      new CoreColumnarView(extractCoreColumnarSlice(blob)),
    ]) {
      assert.equal(view.findRowIndex(1, false), 0);
      assert.equal(view.fetchCard(1, true).text.name, "先行稀有1");
      for (const query of ["", "稀有", "稀%有", "效果"]) {
        const params = { query, conditions, namesOnly: query !== "效果" };
        const hits = view.search(params).map((card) => card.text.name);
        assert.deepEqual(
          hits,
          original.searchFts(params).map((card) => card.text.name),
        );
        if (!query)
          assert.deepEqual(hits.slice(30), [
            "正式稀有1",
            "先行稀有3",
            "先行稀有1",
            "先行稀有2",
          ]);
      }
    }
  } finally {
    original.close();
  }
});

test("F-044 800×620 视口缩放至 0.8 时，第八列在实际中线两侧分别向前、向后插入", (t) => {
  const previous = globalThis.window;
  t.after(() => {
    if (previous) globalThis.window = previous;
    else Reflect.deleteProperty(globalThis, "window");
  });
  Object.assign(globalThis, {
    window: {
      addEventListener() {},
      getComputedStyle: () => ({
        gridTemplateColumns: "80px ".repeat(10),
        columnGap: "5px",
        rowGap: "10px",
      }),
    },
  });
  const cards = Array.from({ length: 12 }, (_, i) => ({
    offsetWidth: 80,
    getBoundingClientRect: () => ({
      left: 20 + (i % 10) * 68,
      top: 10 + Math.floor(i / 10) * 104,
      width: 64,
      height: 96,
    }),
  }));
  const container = {
    querySelectorAll: () => cards,
    closest: () => null,
    getBoundingClientRect: () => ({ width: 676 }),
  };
  const geometry = getDeckGridGeometry(container as unknown as HTMLElement)!;
  const middle = cards[7].getBoundingClientRect().left + 32;
  assert.equal(computeCardDropAfter(geometry, 7, middle), false);
  assert.equal(computeCardDropAfter(geometry, 7, middle + 0.1), true);
  assert.deepEqual(resolveGridDropTarget(geometry, middle - 0.1, 40), {
    index: 7,
    position: "before",
  });
  assert.deepEqual(resolveGridDropTarget(geometry, 22, 115), {
    index: 10,
    position: "before",
  });
  const single = getDeckGridGeometry({
    ...container,
    querySelectorAll: () => [cards[0]],
  } as unknown as HTMLElement)!;
  assert.equal(single.columnGap, 4);
  assert.equal(single.rowGap, 8);
});

test("F-054 已加载的文本优先，缺失的条目才回退本地存储", async () => {
  const stored = new Map([
    ["!system_1", "旧文本"],
    ["!system_2", "本地文本"],
    ["ja-JP:!system_2", "日本語のキャッシュ"],
  ]);
  let locale = "zh-CN";
  const { Region, initStrings, fetchStrings } = await loadModule<
    typeof import("../../src/api/strings.ts")
  >(
    "src/api/strings.ts",
    {
      "@/config": { useConfig: () => ({ stringsUrl: "zh-CN/strings.conf" }) },
      "@/infra/cardResource": {
        fetchCardResource: async (url: string) =>
          new Response(
            url.startsWith("ja-JP/")
              ? "!system 1 日本語のテキスト"
              : "!system 1 新文本",
          ),
      },
      "@/infra/language": { getCardResourceLocale: () => locale },
      "./cards": {},
    },
    { localStorage: { getItem: (key: string) => stored.get(key) ?? null } },
  );
  assert.equal(fetchStrings(Region.System, 1), "旧文本");
  await initStrings();
  assert.equal(fetchStrings(Region.System, 1), "新文本");
  assert.equal(fetchStrings(Region.System, "2"), "本地文本");
  assert.equal(fetchStrings(Region.System, 3), "?");
  locale = "ja-JP";
  assert.equal(fetchStrings(Region.System, 1), "?");
  assert.equal(fetchStrings(Region.System, 2), "日本語のキャッシュ");
  await initStrings();
  assert.equal(fetchStrings(Region.System, 1), "日本語のテキスト");
  locale = "zh-CN";
  assert.equal(fetchStrings(Region.System, 1), "新文本");
});

test("F-050/051 等待室清理只撤销本局待发的卡套和已知卡图，进入决斗时继续预热", async () => {
  const started: ManagedImageElement[] = [];
  const registry = new CardImageRegistry({
    maxLowConcurrency: 1,
    createImage: () => {
      const image: ManagedImageElement = {
        src: "",
        crossOrigin: null,
        complete: false,
        naturalWidth: 1,
        naturalHeight: 1,
        onload: null,
        onerror: null,
        removeAttribute() {
          assert.fail("不应中止在途请求");
        },
      };
      started.push(image);
      return image;
    },
  });
  let cleanup: (() => void) | undefined;
  const roomStore = { stage: "waiting" };
  const resolved: number[] = [];
  const { useDeckImagePreload } = await loadModule<
    typeof import("../../src/ui/WaitRoom/useDeckImagePreload.ts")
  >(
    "src/ui/WaitRoom/useDeckImagePreload.ts",
    {
      react: {
        useEffect: (start: () => (() => void) | undefined) => {
          cleanup = start();
        },
        useSyncExternalStore: (_subscribe: unknown, read: () => string) =>
          read(),
      },
      valtio: { useSnapshot: (state: unknown) => state },
      "@/stores": {
        replayStore: { isReplay: false },
        roomStore,
        RoomStage: { DUEL_START: "duel" },
      },
      "@/stores/connectionStore": { connectionStore: { phase: "connected" } },
      "@/api/cards": {
        fetchCard: (code: number) => ({
          data: { type: code === 99 ? undefined : 1 },
        }),
        getCardImgUrl: (code: number) => {
          resolved.push(code);
          return "image-" + code;
        },
      },
      "@/infra/cardImageRegistry": { cardImageRegistry: registry },
      "@/infra/language": { getCardImageLocale: () => "en-US" },
      "@/stores/appearanceStore": {
        appearanceStore: {
          meMain: "sleeve-a",
          meExtra: "sleeve-b",
          opMain: "sleeve-a",
          opExtra: "sleeve-b",
        },
        sleeveUrl: (url: string) => url,
      },
    },
    { navigator: { connection: { saveData: false } } },
  );
  const deck = { deckName: "测试", main: [1, 99, 1], extra: [2], side: [3] };
  useDeckImagePreload(deck, 0);
  assert.deepEqual(resolved, [0, 1, 2, 3]);
  assert.equal(registry.inFlightCount, 6);
  registry.preloadUrls(["other"], { priority: "low", sessionTag: "other" });
  const visible = registry.load("image-2", { priority: "high" });
  cleanup?.();
  assert.equal(registry.inFlightCount, 3);
  started[0].onload?.(new Event("load"));
  started[1].onload?.(new Event("load"));
  await visible;
  assert.deepEqual(
    started.map((image) => image.src),
    ["sleeve-a", "image-2", "other"],
  );
  useDeckImagePreload(deck, 0);
  roomStore.stage = "duel";
  cleanup?.();
  for (let i = 2; i < started.length; i++)
    started[i].onload?.(new Event("load"));
  assert.deepEqual(
    started.slice(3).map((image) => image.src),
    ["sleeve-b", "image-0", "image-1", "image-3"],
  );
});

test("F-040/041 线程启动失败当轮回退，已挂载后崩溃仍可检索，下载失败不切换线程", async () => {
  const { databases, sqlWasm } = await localReplayResources();
  const coreBuffer = extractCoreColumnarSlice(
    compileCardColumnarBlob(await initSqlJs(), databases),
  );
  const initInfo = {
    releaseDbUrl: "release",
    preReleaseDbUrl: "preRelease",
    preReleaseDbVersion: "v1",
  };
  let worker: FakeWorker;
  let terminated = 0;
  let sqlLoads = 0;
  let failure = "startup";
  class FakeWorker {
    onerror?: (event: { message: string }) => void;
    onmessage?: (event: { data: unknown }) => void;
    constructor() {
      if (failure === "constructor") throw new Error("无法创建线程");
      worker = this;
    }
    terminate() {
      terminated++;
    }
    postMessage({ id, type }: { id: number; type: string }) {
      if (failure === "send") throw new Error("通信失败");
      if (failure === "startup") {
        queueMicrotask(() => this.onerror?.({ message: "模块加载失败" }));
      } else if (type === "SEARCH") {
        this.onmessage?.({
          data: { id, ok: false, error: "卡库尚未加载完成" },
        });
      } else {
        this.onmessage?.({
          data: { id, ok: true, meta: null, hit: true, coreBuffer },
        });
      }
    }
  }
  const setup = async () => {
    const sqlite = await loadModule<
      typeof import("../../src/middleware/sqlite/index.ts")
    >(
      "src/middleware/sqlite/index.ts",
      {
        "@/api": { isSuperReleaseCard: () => false },
        "@/api/ocgcore/cardSources": cardSources,
        "@/api/ocgcore/cardColumnar": { columnarCacheKey },
        "@/infra/cardResource": {},
        "@/infra/language": { getCardResourceLocale: () => "zh-CN" },
        "@/infra/pfetch": {
          pfetch: async () => {
            sqlLoads++;
            return new Response(sqlWasm);
          },
        },
        "@/infra/resourceCache": {
          ValidationDeferredError: class extends Error {},
          cachedBinary: async (url: keyof typeof databases) => {
            if (failure === "download") throw new Error("下载失败");
            return databases[url];
          },
        },
        "sql.js": initSqlJs,
        "sql.js/dist/sql-wasm.wasm?url": "sql-wasm.wasm",
      },
      { globalThis: { Worker: FakeWorker } },
    );
    await sqlite.default({ cmd: sqlite.sqliteCmd.INIT, initInfo });
    return sqlite;
  };
  const params = { query: "白龙", conditions };
  for (failure of ["constructor", "startup", "send"]) {
    const fallback = await setup();
    assert.equal((await fallback.searchCardAsync(params))[0]?.id, 89631139);
  }
  assert.equal(terminated, 2);
  assert.equal(sqlLoads, 3);
  failure = "download";
  await assert.rejects(setup, /下载失败/);
  assert.equal(sqlLoads, 3);
  failure = "";
  const active = await setup();
  const replayDatabases = active.getReplaySqlResources().databases;
  assert.ok("columnarFingerprint" in replayDatabases);
  assert.deepEqual(replayDatabases.columnarFingerprint, {
    releaseUrl: initInfo.releaseDbUrl,
    preReleaseUrl: initInfo.preReleaseDbUrl,
    releaseFingerprint: fingerprintArrayBuffer(databases.release),
    preReleaseFingerprint: fingerprintArrayBuffer(databases.preRelease),
    preReleaseVersion: "v1",
  });
  assert.equal((await active.searchCardAsync(params))[0]?.id, 89631139);
  const initialized = worker!;
  initialized.onerror?.({ message: "线程崩溃" });
  assert.equal(terminated, 3);
  assert.equal((await active.searchCardAsync(params))[0]?.id, 89631139);
  assert.equal(worker!, initialized);
});

test("F-052 恢复只补播最近一次短音效，静音或超过 600 毫秒时丢弃", async (t) => {
  const previous = globalThis.AudioContext;
  const played: AudioBuffer[] = [];
  let unlock = Promise.withResolvers<void>();
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  class Context extends EventTarget {
    state = "interrupted";
    createGain() {
      return { gain: { value: 1 } };
    }
    createBufferSource() {
      return {
        buffer: {} as AudioBuffer,
        start() {
          played.push(this.buffer);
        },
      };
    }
    resume() {
      return unlock.promise;
    }
  }
  Object.assign(globalThis, { AudioContext: Context });
  const engine = new SharedAudioEngine();
  t.after(() => {
    engine.reset();
    if (previous) globalThis.AudioContext = previous;
    else Reflect.deleteProperty(globalThis, "AudioContext");
  });
  const ctx = engine.getContext() as unknown as Context;
  const latest = { length: 2 } as AudioBuffer;
  for (const mode of ["正常", "过期", "静音"]) {
    ctx.state = "suspended";
    unlock = Promise.withResolvers<void>();
    engine.playEffectBuffer({ length: 1 } as AudioBuffer);
    engine.playEffectBuffer(latest);
    if (mode === "过期") now += 601;
    if (mode === "静音") engine.stopAllEffects();
    ctx.state = "running";
    unlock.resolve();
    await setImmediate();
    ctx.dispatchEvent(new Event("statechange"));
    assert.deepEqual(played, [latest]);
  }
});

test("F-053 流式音乐失败后仅尝试一次本地缓存，换曲和停止释放临时地址", async () => {
  const revoked: string[] = [];
  let created = 0;
  const { AudioManager } = await loadModule<
    typeof import("../../src/infra/audio/core/manager.ts")
  >(
    "src/infra/audio/core/manager.ts",
    {
      "@/config": { useConfig: () => ({ assetsPath: "/test" }) },
      "idb-keyval": {
        createStore: () => ({}),
        get: async (name: string) =>
          name.startsWith("/test/") ? new ArrayBuffer(4) : undefined,
      },
    },
    {
      URL: {
        createObjectURL: () => "blob:" + ++created,
        revokeObjectURL: (url: string) => revoked.push(url),
      },
    },
  );
  const { AudioActionType } = await loadModule<
    typeof import("../../src/infra/audio/type.ts")
  >("src/infra/audio/type.ts", {});
  const plays: string[] = [];
  const audio = Object.assign(new EventTarget(), {
    src: "",
    play: async () => {
      plays.push(audio.src);
    },
  });
  const manager = new AudioManager({
    createAudioElement: () => audio as HTMLAudioElement,
  });
  manager.changeScene(AudioActionType.BGM_WIN, true);
  manager.setMusicEnabled(true);
  for (const index of [1, 2]) {
    audio.dispatchEvent(new Event("error"));
    audio.dispatchEvent(new Event("error"));
    await setImmediate();
    assert.equal(plays.at(-1), "blob:" + index);
    if (index === 1) manager.changeScene(AudioActionType.BGM_LOSE, true);
    else manager.setMusicEnabled(false);
    assert.equal(revoked.at(-1), "blob:" + index);
  }
  manager.dispose();
  assert.equal(created, 2);
  assert.equal(revoked.length, 2);
});
