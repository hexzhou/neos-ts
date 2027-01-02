import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

import { build } from "esbuild";
import initSqlJs from "sql.js";

import { columnarCacheKey } from "../../src/api/ocgcore/cardColumnar.ts";
import * as cardSources from "../../src/api/ocgcore/cardSources.ts";
import { localReplayResources } from "../helpers/localReplayResources.ts";

const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(
      new URL("../../src/middleware/sqlite/index.ts", import.meta.url),
    ),
  ],
  bundle: true,
  external: ["idb-keyval", "sql.js", "@/api"],
  define: {
    "import.meta.env": '{"DEV":true}',
    "import.meta.url": JSON.stringify(import.meta.url),
  },
  platform: "node",
  format: "cjs",
  supported: { "dynamic-import": false },
  write: false,
});
const load = compileFunction(outputFiles[0].text, [
  "module",
  "require",
  "localStorage",
]);
const { databases, sqlWasm } = await localReplayResources();
const wasmUrl = "sql-wasm.wasm";
const releaseDbUrl = "cards.cdb";
const preReleaseDbUrl = "test-release.cdb";
const releaseKey = "neos-replay-resource-v1:" + releaseDbUrl;

interface CacheEntry {
  bytes: ArrayBuffer;
  savedAt: number;
}

// 重建模块模拟刷新页面，允许各页面共用同一份持久缓存。
function setup(
  records = new Map<string, CacheEntry>(),
  language = "manual:cn",
) {
  const module = {
    exports: {} as typeof import("../../src/middleware/sqlite/index.ts"),
  };
  const loadedModules: string[] = [];
  const imports = new Map<string, unknown>([
    ["crypto", crypto],
    ["sql.js", initSqlJs],
    ["sql.js/dist/sql-wasm.wasm?url", wasmUrl],
    ["@/api", { isSuperReleaseCard: () => false }],
    ["@/api/ocgcore/cardSources", cardSources],
    ["@/api/ocgcore/cardColumnar", { columnarCacheKey }],
    [
      "idb-keyval",
      {
        get: async (key: string) => structuredClone(records.get(key)),
        set: async (key: string, value: CacheEntry) =>
          records.set(key, structuredClone(value)),
        update: async (
          key: string,
          change: (current?: CacheEntry) => CacheEntry | undefined,
        ) => {
          const next = change(structuredClone(records.get(key)));
          if (next === undefined) records.delete(key);
          else records.set(key, structuredClone(next));
        },
      },
    ],
  ]);
  load(
    module,
    (id: string) => {
      assert.ok(imports.has(id), id);
      loadedModules.push(id);
      return imports.get(id);
    },
    { getItem: (key: string) => (key === "language" ? language : null) },
  );
  const {
    default: sqlite,
    sqliteCmd,
    getReplaySqlResources,
    getCoreColumnarBuffer,
  } = module.exports;
  const init = (
    preReleaseDbVersion?: string | Promise<string | undefined>,
    overrides?: { preReleaseDbUrl?: string },
  ) =>
    sqlite({
      cmd: sqliteCmd.INIT,
      initInfo: {
        releaseDbUrl,
        preReleaseDbUrl: overrides?.preReleaseDbUrl ?? preReleaseDbUrl,
        preReleaseDbVersion,
      },
    });
  return {
    records,
    loadedModules,
    loadSql: module.exports.loadSql,
    init,
    getReplaySqlResources,
    getCoreColumnarBuffer,
    emptyInit: () => sqlite({ cmd: sqliteCmd.INIT }),
  };
}

function resource(url: string) {
  if (url === wasmUrl) return new Response(sqlWasm);
  return new Response(
    url === releaseDbUrl ? databases.release : databases.preRelease,
  );
}

test("a failed SQL download preserves completed downloads and existing caches across retries", async (t) => {
  const requests: string[] = [];
  const wasm = Promise.withResolvers<Response>();
  let failure = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    requests.push(url);
    return url === wasmUrl && failure ? wasm.promise : resource(url);
  });
  const first = setup();
  const initialization = first.init();
  await setImmediate();
  wasm.resolve(new Response(null, { status: 503 }));
  await assert.rejects(initialization, /503/);
  assert.equal(first.records.size, 0);
  failure = false;
  await first.init();
  assert.deepEqual(first.getReplaySqlResources().databases, databases);
  assert.equal(first.records.size, 2);

  const second = setup(first.records);
  failure = true;
  await assert.rejects(second.init(), /503/);
  await setImmediate();
  failure = false;
  await second.init();
  assert.deepEqual(second.getReplaySqlResources().databases, databases);
  assert.equal(requests.filter((url) => url === wasmUrl).length, 4);
  assert.deepEqual(
    requests.filter((url) => url !== wasmUrl),
    [releaseDbUrl, preReleaseDbUrl],
  );
});

test("1103 can retry the lazy engine without initializing or replacing the regular database", async (t) => {
  const page = setup();
  let downloads = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === wasmUrl && ++downloads === 1)
      return new Response(null, { status: 503 });
    return resource(url);
  });
  await assert.rejects(page.loadSql(), /503/);
  const [first, second] = await Promise.all([page.loadSql(), page.loadSql()]);
  assert.equal(first, second);
  assert.equal(page.getCoreColumnarBuffer(), undefined);
  await page.init();
  assert.deepEqual(page.getReplaySqlResources().databases, databases);
  assert.equal(downloads, 2);
});

test("a legacy database missing a required column is replaced in the foreground", async (t) => {
  const { init, records, getReplaySqlResources } = setup();
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run("CREATE TABLE datas (id, type); CREATE TABLE texts (id, name)");
  records.set(releaseKey, {
    bytes: db.export().slice().buffer,
    savedAt: 0,
  });
  db.close();
  t.mock.method(globalThis, "fetch", async (url: string) => resource(url));
  await init();
  assert.deepEqual(
    getReplaySqlResources().databases.release,
    databases.release,
  );
});

test("a refresh that completes before the initial open only affects the next page", async (t) => {
  const page = setup();
  page.records.set(releaseKey, { bytes: databases.release, savedAt: 0 });
  const updated = databases.preRelease;
  let downloads = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url !== releaseDbUrl) return resource(url);
    downloads++;
    return new Response(updated);
  });
  const version = Promise.withResolvers<undefined>();
  const loading = page.init(version.promise);
  try {
    await setImmediate();
    assert.deepEqual(page.records.get(releaseKey)?.bytes, updated);
  } finally {
    version.resolve(undefined);
  }
  await loading;
  assert.deepEqual(
    page.getReplaySqlResources().databases.release,
    databases.release,
  );
  const next = setup(page.records);
  await next.init();
  assert.deepEqual(next.getReplaySqlResources().databases.release, updated);
  assert.equal(downloads, 1);
});

test("only a newer valid INIT supersedes a pending database initialization", async (t) => {
  const { init, emptyInit } = setup();
  t.mock.method(globalThis, "fetch", async (url: string) => resource(url));
  t.mock.method(console, "warn", () => {});
  const first = init();
  await emptyInit();
  await first;
  const version = Promise.withResolvers<undefined>();
  const superseded = init(version.promise);
  await init();
  version.resolve(undefined);
  await assert.rejects(superseded, /资源初始化已被新请求替代/);
});

test("a late superseded prerelease download never overwrites the newer cached version", async (t) => {
  const { init, records } = setup();
  const versionedPreUrl = "https://example.test/test-release.cdb";
  const slowV1 = Promise.withResolvers<Response>();
  const v1Started = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === versionedPreUrl + "?v=1") {
      v1Started.resolve();
      return slowV1.promise;
    }
    if (url === versionedPreUrl + "?v=2")
      return new Response(databases.preRelease);
    return resource(url);
  });
  const first = init("1", { preReleaseDbUrl: versionedPreUrl });
  await v1Started.promise;
  await init("2", { preReleaseDbUrl: versionedPreUrl });
  const preKey = "neos-replay-resource-v1:" + versionedPreUrl;
  assert.equal((records.get(preKey) as { version?: string })?.version, "2");
  slowV1.resolve(new Response(databases.release));
  await assert.rejects(first, /资源初始化已被新请求替代/);
  assert.equal((records.get(preKey) as { version?: string })?.version, "2");
  assert.deepEqual(records.get(preKey)?.bytes, databases.preRelease);
});

test("a truncated sql-wasm 200 response is rejected before sql.js caches a failed init", async (t) => {
  const { init, getReplaySqlResources } = setup();
  let broken = true;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url === wasmUrl && broken)
      return new Response(new Uint8Array([0, 97, 115]), { status: 200 });
    return resource(url);
  });
  await assert.rejects(init(), /不完整/);
  broken = false;
  await init();
  assert.deepEqual(getReplaySqlResources().databases, databases);
});

test("sql.js and sql-wasm?url are never imported at module evaluation time and worker cache hit skips sql.js entirely", async (t) => {
  const page = setup();
  // 首屏模块同步求值期间绝不触发 sql.js 或 sql-wasm?url 加载
  assert.equal(page.loadedModules.includes("sql.js"), false);
  assert.equal(
    page.loadedModules.includes("sql.js/dist/sql-wasm.wasm?url"),
    false,
  );

  // 模拟浏览器常驻 cardDb.worker 命中列式缓存：全程不请求 sql.js 也不请求 sql-wasm?url，且无 IndexedDB 时自动附带 CoreColumnarView 二进制兜底
  const SQL = await initSqlJs();
  const fullBlob = cardSources.compileCardColumnarBlob(SQL, databases);
  const coreSlice = cardSources.extractCoreColumnarSlice(fullBlob);
  const releaseFp = cardSources.fingerprintArrayBuffer(databases.release);
  const preReleaseFp = cardSources.fingerprintArrayBuffer(databases.preRelease);

  page.records.set(releaseKey, { bytes: databases.release, savedAt: 1 });
  page.records.set("neos-replay-resource-v1:" + preReleaseDbUrl, {
    bytes: databases.preRelease,
    savedAt: 1,
  });

  const originalWorker = globalThis.Worker;
  class MockCardDbWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    postMessage(msg: { id: number; type: string }) {
      queueMicrotask(() => {
        if (msg.type === "RESET_SQL_ERROR") {
          this.onmessage?.({ data: { id: msg.id, ok: true, reset: true } });
        } else if (msg.type === "READ_META") {
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              meta: {
                formatVersion: cardSources.COLUMNAR_FORMAT_VERSION,
                locale: "zh-CN",
                releaseUrl: releaseDbUrl,
                preReleaseUrl: preReleaseDbUrl,
                releaseFingerprint: releaseFp,
                preReleaseFingerprint: preReleaseFp,
                savedAt: 1,
                coreByteLength: coreSlice.byteLength,
                totalByteLength: fullBlob.byteLength,
              },
            },
          });
        } else if (msg.type === "LOAD_CACHED") {
          this.onmessage?.({
            data: {
              id: msg.id,
              ok: true,
              hit: true,
              coreBuffer: coreSlice.slice(0),
            },
          });
        } else if (msg.type === "VALIDATE") {
          this.onmessage?.({ data: { id: msg.id, ok: true, validated: true } });
        } else if (msg.type === "RELEASE_SQL") {
          this.onmessage?.({ data: { id: msg.id, ok: true, released: true } });
        }
      });
    }
    terminate() {}
  }

  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: MockCardDbWorker,
  });
  t.mock.method(globalThis, "fetch", async (url: string) => resource(url));

  try {
    const workerPage = setup(page.records, "tw");
    await workerPage.init();
    // 繁中沿用简中列式缓存，全程不加载主线程 sql.js。
    assert.equal(workerPage.loadedModules.includes("sql.js"), false);

    const replayRes = workerPage.getReplaySqlResources() as {
      locale?: string;
      columnarBuffer?: ArrayBuffer;
      sqlWasm: ArrayBuffer;
    };
    assert.equal(replayRes.locale, "zh-CN");
    assert.equal(replayRes.sqlWasm.byteLength, 0);
    // Node 环境无 indexedDB，自动提供 CoreColumnarSlice 二进制副本供回放引擎兜底
    assert.ok(replayRes.columnarBuffer instanceof ArrayBuffer);
    assert.equal(replayRes.columnarBuffer.byteLength, coreSlice.byteLength);

    const cloned = workerPage.getCoreColumnarBuffer();
    assert.ok(cloned instanceof ArrayBuffer);
    assert.equal(cloned.byteLength, coreSlice.byteLength);
    assert.notEqual(cloned, replayRes.columnarBuffer);
  } finally {
    if (originalWorker === undefined) {
      delete (globalThis as { Worker?: unknown }).Worker;
    } else {
      Object.defineProperty(globalThis, "Worker", {
        configurable: true,
        value: originalWorker,
      });
    }
  }
});
