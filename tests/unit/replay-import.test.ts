import assert from "node:assert/strict";
import { test } from "node:test";
import { compileFunction } from "node:vm";

import { build } from "esbuild";
import { zipSync } from "fflate";

import {
  type PreparedReplay,
  ReplayImportSession,
} from "../../src/stores/replayImportSession.ts";
import { replayFixture } from "../helpers/codecFixtures.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
const file = (id: number) => new Uint8Array([id]).buffer;
const result = (id: number): PreparedReplay<number> => ({
  decks: [id],
  deckError: "",
  replay: file(id),
});
function session(
  prepare = async (data: ArrayBuffer) => result(new Uint8Array(data)[0]),
  startPlayback = async () => true,
) {
  const published: PreparedReplay<number>[] = [];
  const opened: number[] = [];
  const importer = new ReplayImportSession<number>({
    prepare,
    publishDecks: (value) => published.push(value),
    startPlayback: async (data) => {
      opened.push(new Uint8Array(data)[0]);
      return startPlayback();
    },
  });
  return { importer, published, opened };
}

test("the latest selected file wins even when an old read finishes later", async () => {
  const { importer, published } = session();
  const old = deferred<ArrayBuffer>();
  const reading = importer.select({ arrayBuffer: () => old.promise });
  await importer.select(file(2));
  old.resolve(file(1));
  await reading;
  assert.equal(importer.state.hasFile, true);
  assert.equal(await importer.run("extract"), true);
  assert.deepEqual(published.at(-1)?.decks, [2]);
});

test("changing files during extraction prevents the stale deck result from publishing", async () => {
  const pending = deferred<PreparedReplay<number>>();
  const { importer, published } = session(() => pending.promise);
  await importer.select(file(1));
  const extracting = importer.run("extract");
  await importer.select(file(2));
  pending.resolve(result(1));
  assert.equal(await extracting, false);
  assert.deepEqual(published.at(-1)?.decks, []);
  assert.equal(importer.state.busy, false);
});

test("cancelling preparation prevents playback and ignores late errors and progress", async () => {
  const pending = deferred<PreparedReplay<number>>();
  let progress!: (text: string) => void;
  const published: number[] = [];
  const opened: number[] = [];
  const importer = new ReplayImportSession<number>({
    prepare: (_data, _mode, options) => {
      progress = options.onProgress!;
      return pending.promise;
    },
    publishDecks: (value) => published.push(...value.decks),
    startPlayback: async () => {
      opened.push(1);
      return true;
    },
  });
  await importer.select(file(1));
  const playback = importer.run("play");
  importer.cancel();
  progress("stale progress");
  pending.reject(new Error("stale failure"));
  assert.equal(await playback, false);
  assert.deepEqual(opened, []);
  assert.deepEqual(published, []);
  assert.equal(importer.state.error, "");
  assert.equal(importer.state.progress, "");
});

test("a cancelled or superseded connection cannot mark the new file as started", async () => {
  const connection = deferred<boolean>();
  const { importer, opened } = session(undefined, () => connection.promise);
  await importer.select(file(1));
  const playback = importer.run("play");
  await Promise.resolve();
  assert.deepEqual(opened, [1]);
  await importer.select(file(2));
  connection.resolve(true);
  assert.equal(await playback, false);
  assert.equal(importer.state.started, false);
});

test("only an accepted connection starts playback; extraction never starts it", async () => {
  const { importer, opened } = session();
  await importer.select(file(1));
  assert.equal(await importer.run("extract"), true);
  assert.deepEqual(opened, []);
  assert.equal(await importer.run("play"), true);
  assert.equal(importer.state.started, true);
  assert.deepEqual(opened, [1]);
  const rejected = session(undefined, async () => false);
  await rejected.importer.select(file(1));
  assert.equal(await rejected.importer.run("play"), false);
  assert.equal(rejected.importer.state.started, false);
});

test("external abort cancels the current task and the file remains available for retry", async () => {
  const pending = deferred<PreparedReplay<number>>();
  let signal: AbortSignal | undefined;
  const importer = new ReplayImportSession<number>({
    prepare: (_data, _mode, options) => {
      signal = options.signal;
      return pending.promise;
    },
    publishDecks: () => {},
    startPlayback: async () => true,
  });
  await importer.select(file(1));
  const abort = new AbortController();
  const playback = importer.run("play", { signal: abort.signal });
  abort.abort();
  assert.equal(signal?.aborted, true);
  pending.resolve(result(1));
  assert.equal(await playback, false);
  assert.equal(importer.state.hasFile, true);
  assert.equal(importer.state.busy, false);
});

test("a failed new file read cannot fall back to the previous file", async () => {
  const { importer, opened } = session();
  await importer.select(file(1));
  await importer.select({
    arrayBuffer: async () => {
      throw new Error("read failed");
    },
  });
  assert.equal(importer.state.error, "read failed");
  assert.equal(importer.state.hasFile, false);
  assert.equal(await importer.run("play"), false);
  assert.deepEqual(opened, []);
});

test("replayWorker recovers from partial cacheMiss when transferScripts detaches scripts ArrayBuffer without throwing DataCloneError", async () => {
  const { outputFiles } = await build({
    entryPoints: [
      "src/api/ocgcore/replayWorker.ts",
      "src/api/ocgcore/replayYrp.worker.ts",
    ],
    bundle: true,
    platform: "node",
    format: "cjs",
    outdir: "out",
    write: false,
    define: {
      "import.meta.env": '{"DEV":false}',
      "globalThis.location": "location",
    },
    external: ["../releasedCardCode", "./replayYrp.worker.ts?worker&url"],
    plugins: [
      {
        name: "mock-replay-engine",
        setup(builder) {
          builder.onLoad({ filter: /\/localReplayEngine\.ts$/ }, () => ({
            contents: `
              export async function renderYrp(_yrp, data, resources, _progress, options) {
                if (options?.cache && options?.resourceKeys) {
                  const keys = options.resourceKeys;
                  if (keys.scriptsKey && resources.scripts?.length) {
                    options.cache.scripts = { key: keys.scriptsKey, reader: () => null };
                  }
                  if (keys.sqlWasmKey && resources.sqlWasm) {
                    options.cache.sql = { key: keys.sqlWasmKey, instance: {} };
                  }
                  if (keys.sqlWasmKey && keys.releaseDbKey && keys.preReleaseDbKey && resources.databases) {
                    options.cache.sources = {
                      key: keys.sqlWasmKey + "|" + keys.releaseDbKey + "|" + keys.preReleaseDbKey,
                      instance: { close() {} },
                    };
                  }
                }
                if (resources.sqlWasm?.byteLength === 0 && options?.loadColumnarBuffer) {
                  const fallback = await options.loadColumnarBuffer();
                  if (!fallback || fallback.byteLength === 0) {
                    throw new Error("未收到主线程 CoreColumnarView 二进制兜底");
                  }
                }
                return {
                  decks: [],
                  replay: data.slice(0),
                };
              }
            `,
          }));
        },
      },
    ],
  });

  const site = new URL("https://example.test/");
  const loadWorker = compileFunction(
    outputFiles.find((f) => f.path.endsWith("/replayYrp.worker.js"))!.text,
    ["self", "location"],
  );

  let simulateSqlCacheLossOnNextMessage = false;
  let simulateTotalCacheLossWithoutKeys = false;
  const observedMessages: Array<{
    hasScripts: boolean;
    hasSql: boolean;
    locale?: string;
    transferCount: number;
  }> = [];

  class DetachingReplayWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: ((event: unknown) => void) | null = null;
    terminated = false;
    private readonly scope: {
      onmessage: (event: { data: any }) => void;
      postMessage: (response: any) => void;
    };

    constructor() {
      this.scope = {
        onmessage: () => {},
        postMessage: (response: any) => {
          if (this.terminated) return;
          if (response.cacheMiss && simulateTotalCacheLossWithoutKeys) {
            delete response.cachedKeys;
          }
          this.onmessage?.({ data: response });
        },
      };
      loadWorker(this.scope, site);
    }

    postMessage(message: any, transfer?: Transferable[]) {
      // 严格模拟浏览器结构化克隆与 Transferable 语义：
      // 1. 任何已 detached (byteLength === 0 且在 detachedSet 中) 的 ArrayBuffer 出现在 transfer 或 payload 中立即同步抛 DataCloneError！
      if (transfer) {
        for (const item of transfer) {
          if (item instanceof ArrayBuffer && detachedBuffers.has(item)) {
            const err = new Error("ArrayBuffer is already detached");
            err.name = "DataCloneError";
            throw err;
          }
        }
      }
      if (message?.resources?.scripts) {
        for (const buf of message.resources.scripts) {
          if (buf instanceof ArrayBuffer && detachedBuffers.has(buf)) {
            const err = new Error("Payload contains detached ArrayBuffer");
            err.name = "DataCloneError";
            throw err;
          }
        }
      }

      // 将需要 transfer 的 ArrayBuffer 克隆到 Worker 侧，并在主线程侧将其真正 detach（借助 structuredClone transfer）
      const clonedMessage =
        transfer && transfer.length > 0
          ? structuredClone(message, { transfer })
          : structuredClone(message);
      if (transfer) {
        for (const item of transfer) {
          if (item instanceof ArrayBuffer) detachedBuffers.add(item);
        }
      }

      if (clonedMessage?.resources) {
        observedMessages.push({
          hasScripts: Array.isArray(clonedMessage.resources.scripts),
          hasSql: clonedMessage.resources.sqlWasm instanceof ArrayBuffer,
          locale: clonedMessage.resources.locale,
          transferCount: transfer?.length ?? 0,
        });
      }

      queueMicrotask(() => {
        if (this.terminated) return;
        if (simulateSqlCacheLossOnNextMessage) {
          simulateSqlCacheLossOnNextMessage = false;
          // 模拟 Worker 端收到了新移交的 scripts，但先前的 sqlWasm 缓存已失效，触发真实 cacheMiss
          this.scope.onmessage({
            data: {
              ...clonedMessage,
              resources: {
                ...clonedMessage.resources,
                sqlWasm: undefined,
              },
              resourceKeys: {
                ...clonedMessage.resourceKeys,
                sqlWasmKey: "buf:evicted-sql-cache",
              },
            },
          });
          return;
        }
        this.scope.onmessage({ data: clonedMessage });
      });
    }

    terminate() {
      this.terminated = true;
    }
  }

  const detachedBuffers = new WeakSet<ArrayBuffer>();
  const entry = {
    exports: {} as typeof import("../../src/api/ocgcore/replayWorker.ts"),
  };
  compileFunction(
    outputFiles.find((f) => f.path.endsWith("/replayWorker.js"))!.text,
    ["module", "require", "Worker", "location"],
  )(
    entry,
    (name: string) => (name.endsWith("?worker&url") ? "/worker.js" : {}),
    DetachingReplayWorker,
    site,
  );

  const yrpBytes = replayFixture();
  const encoder = new TextEncoder();
  const makeScriptsBuffer = () =>
    zipSync({
      "script/c1.lua": [encoder.encode("-- ok"), { level: 0 }],
    }).slice().buffer as ArrayBuffer;
  const sqlWasm = new Uint8Array([1, 2, 3, 4]).buffer;
  const releaseDb = new Uint8Array([5, 6, 7, 8]).buffer;
  const preReleaseDb = new Uint8Array([9, 10, 11, 12]).buffer;

  try {
    // 1. 先预热空闲 Worker 的 sqlWasm + databases 缓存
    const warmScript = makeScriptsBuffer();
    await entry.exports.runReplayWorker(yrpBytes, {
      scriptsCacheKey: "/assets/v1/script.zip",
      transferScripts: true,
      resources: {
        scripts: [warmScript],
        sqlWasm,
        databases: { release: releaseDb, preRelease: preReleaseDb },
      },
    });
    assert.equal(warmScript.byteLength, 0);

    // 2. 传入新版本 scripts 且开启 transferScripts: true，同时模拟 Worker 端 sqlWasm 发生 cacheMiss：
    //    第一次发送 detach 了 freshScript；Worker 暂存了 freshScript 并在 cacheMiss 中带回 scriptsKey；
    //    主线程重试必须跳过已 detached 的 freshScript，仅补发完整 sqlWasm/databases 并成功完成！
    observedMessages.length = 0;
    const freshScript = makeScriptsBuffer();
    simulateSqlCacheLossOnNextMessage = true;
    const recovered = await entry.exports.runReplayWorker(yrpBytes, {
      scriptsCacheKey: "/assets/v2/script.zip",
      transferScripts: true,
      resources: {
        locale: "en-US",
        scripts: [freshScript],
        sqlWasm,
        databases: { release: releaseDb, preRelease: preReleaseDb },
      },
    });
    assert.equal(freshScript.byteLength, 0);
    assert.ok(recovered.replay instanceof ArrayBuffer);
    assert.equal(observedMessages.length, 2);
    // 第一次移交了 scripts，省略了 sqlWasm
    assert.equal(observedMessages[0].hasScripts, true);
    assert.equal(observedMessages[0].hasSql, false);
    assert.equal(observedMessages[0].transferCount, 1);
    assert.equal(observedMessages[0].locale, "en-US");
    // 第二次重试复用了 Worker 已暂存的 scripts（0 个 detached transfer），补齐了完整 sqlWasm
    assert.equal(observedMessages[1].hasScripts, false);
    assert.equal(observedMessages[1].hasSql, true);
    assert.equal(observedMessages[1].transferCount, 0);
    assert.equal(observedMessages[1].locale, "en-US");

    // 3. 验证隐私模式下 Worker 请求 requestColumnarBuffer 时，主线程通过 getFallbackColumnarBuffer 零拷贝移交兜底缓冲
    const columnarFallback = new Uint8Array([0x4e, 0x43, 0x44, 0x42]).buffer;
    let fallbackRequested = 0;
    const privacyResult = await entry.exports.runReplayWorker(yrpBytes, {
      scriptsCacheKey: "/assets/v2/script.zip",
      getFallbackColumnarBuffer: () => {
        fallbackRequested++;
        return columnarFallback.slice(0);
      },
      resources: {
        locale: "ja-JP",
        scripts: [],
        sqlWasm: new ArrayBuffer(0),
        databases: {
          release: new ArrayBuffer(0),
          preRelease: new ArrayBuffer(0),
        },
      },
    });
    assert.equal(fallbackRequested, 1);
    assert.ok(privacyResult.replay instanceof ArrayBuffer);

    // 4. 极端异常：若 scripts 已 detached 且异常 Worker 未带回 cachedKeys，必须干净拒绝为 ReplayWorkerCacheMissError 而绝不抛 DataCloneError 或悬空
    const lostScript = makeScriptsBuffer();
    simulateSqlCacheLossOnNextMessage = true;
    simulateTotalCacheLossWithoutKeys = true;
    await assert.rejects(
      entry.exports.runReplayWorker(yrpBytes, {
        scriptsCacheKey: "/assets/v3/script.zip",
        transferScripts: true,
        resources: {
          scripts: [lostScript],
          sqlWasm,
          databases: { release: releaseDb, preRelease: preReleaseDb },
        },
      }),
      (err: Error) => err.name === "ReplayWorkerCacheMissError",
    );
  } finally {
    simulateTotalCacheLossWithoutKeys = false;
    entry.exports.disposeIdleReplayWorker();
  }
});
