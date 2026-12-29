import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

import { build } from "esbuild";

import { replayFixture } from "../helpers/codecFixtures.ts";

// 加载 Vite 生产配置，保留下载模块与代理模块共用的错误类型。
const { outputFiles } = await build({
  stdin: {
    contents: 'export * from "./cdnProxy.ts"; export * from "./pfetch.ts";',
    resolveDir: fileURLToPath(new URL("../../src/infra/", import.meta.url)),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  define: {
    "import.meta.env": '{"DEV":false}',
    "globalThis.location": "testLocation",
  },
  write: false,
});
const location = { protocol: "https:" };
const module = {
  exports: {} as typeof import("../../src/infra/cdnProxy.ts") &
    typeof import("../../src/infra/pfetch.ts"),
};
compileFunction(outputFiles[0].text, ["module", "testLocation"])(
  module,
  location,
);
const {
  CDN_PROXY_HEADER,
  resolveCdnProxyUrl,
  fetchCdnResource,
  headCdnResource,
  isCdnProxyUnavailable,
  setCdnProxyUnavailable,
  resetCdnProxyState,
  pfetch,
  ResourceHttpError,
} = module.exports;
const origin = "https://sapi.moecube.com:444";
const path = "/cdn/ygopro-database/zh-CN/cards.cdb";
const raw = origin + path;
const pre = "/cdn/ygopro-super-pre/data/";
const marked = { "x-neos-cdn-proxy": "1" };
const chunkSize = 5_000_000;

beforeEach(() => {
  resetCdnProxyState();
  location.protocol = "https:";
});

test("only matching upstream URLs resolve to same-origin paths with canonical queries", () => {
  assert.equal(CDN_PROXY_HEADER, "x-neos-cdn-proxy");
  for (const item of [
    path,
    "/cdn/ygopro-database/es-ES/strings.conf",
    "/cdn/ygopro-database/en-US/lflist.conf",
    "/cdn/cn-database/env408-zh-CN/expansions/lflist.conf",
    pre + "version.txt",
  ]) {
    assert.equal(resolveCdnProxyUrl(origin + item + "?v=123&x=y#hash"), item);
  }
  for (const file of [
    "test-release.cdb",
    "test-release-v2.json",
    "script/c12-a.b_1.lua",
  ]) {
    const item = pre + file;
    assert.equal(
      resolveCdnProxyUrl(origin + item + "?x=y&v=00123&z=1"),
      item + "?v=00123",
    );
    assert.equal(resolveCdnProxyUrl(origin + item + "?v=-5"), item);
  }
  assert.equal(
    resolveCdnProxyUrl(raw, "/other///"),
    path.replace("/cdn", "/other"),
  );
  for (const prefix of ["", "/", "//other.test", "https://other.test"])
    assert.equal(resolveCdnProxyUrl(raw, prefix), undefined);
  for (const url of [
    path,
    "https://sapi.moecube.com" + path,
    "http://sapi.moecube.com:444" + path,
    "https://other.test:444" + path,
    origin + "/cdn/koishipro/script-zip/script.zip",
    origin + pre + "script/.bad.lua",
    origin + pre + "script/sub/x.lua",
    origin + "/bad/%2E%2e" + path,
    raw + ".zip",
  ])
    assert.equal(resolveCdnProxyUrl(url), undefined);
  location.protocol = "file:";
  assert.equal(resolveCdnProxyUrl(raw), undefined);
  location.protocol = "blob:";
  assert.equal(resolveCdnProxyUrl(raw), undefined);
  module.exports.setCdnProxyOrigin("https://example.test");
  assert.equal(resolveCdnProxyUrl(raw), "https://example.test" + path);
  module.exports.setCdnProxyOrigin("javascript:alert(1)");
  assert.equal(resolveCdnProxyUrl(raw), undefined);
});

test("progress uses decoded lengths and never divides by the compressed length", async (t) => {
  const headers = new Headers({
    "content-encoding": "br",
    "content-length": "1",
  });
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(3));
            controller.enqueue(new Uint8Array(9));
            controller.close();
          },
        }),
        { headers },
      ),
  );
  async function read() {
    const progress: number[] = [];
    await pfetch(raw, { progressCallback: (value) => progress.push(value) });
    return progress;
  }
  assert.deepEqual(await read(), [1]);
  headers.set("x-uncompressed-content-length", "12.0");
  assert.deepEqual(await read(), [1]);
  headers.set("x-uncompressed-content-length", "12");
  assert.deepEqual(await read(), [0.25, 0.99, 1]);
  headers.set("x-uncompressed-content-length", "0");
  headers.set("content-encoding", "identity");
  headers.set("content-length", "12");
  assert.deepEqual(await read(), [0.25, 0.99, 1]);
});

test("the proxy never sends Range; script.zip stays on the segmented upstream path", async (t) => {
  const calls: (string | null)[][] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    calls.push([url, new Headers(init.headers).get("range")]);
    return new Response("full", { headers: marked });
  });
  const zip = origin + "/cdn/koishipro/script-zip/script.zip";
  await fetchCdnResource(raw, { chunkSize });
  await fetchCdnResource(raw, { init: { headers: { Range: "bytes=0-5" } } });
  await fetchCdnResource(zip, { chunkSize });
  assert.deepEqual(calls, [
    [path, null],
    [path, null],
    [zip, "bytes=0-4999999"],
  ]);
});

test(
  "an unmarked open body is cancelled and aborted before direct fallback",
  { timeout: 2000 },
  async (t) => {
    let cancelled = false;
    let signal: AbortSignal | undefined;
    const calls: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init: RequestInit) => {
        calls.push(url);
        if (url === path) {
          signal = init.signal!;
          return new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
          );
        }
        assert.equal(cancelled, true);
        assert.equal(signal?.aborted, true);
        return new Response("direct");
      },
    );
    const progress: number[] = [];
    const response = await fetchCdnResource(raw, {
      progressCallback: (value) => progress.push(value),
    });
    assert.equal(await response.text(), "direct");
    assert.deepEqual(calls, [path, raw]);
    assert.deepEqual(progress, [1]);
    assert.equal(isCdnProxyUnavailable(), true);
  },
);

test("a caller may reject a marked 200 without fallback or disabling the proxy", async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    return new Response("proxy", { headers: marked });
  });
  await assert.rejects(
    fetchCdnResource(raw, {
      acceptResponse: (response) => response.headers.has("etag"),
    }),
    (error: unknown) =>
      error instanceof ResourceHttpError &&
      error.status === 200 &&
      error.headers?.get(CDN_PROXY_HEADER) === "1",
  );
  assert.equal(isCdnProxyUnavailable(), false);
  assert.equal(await (await fetchCdnResource(raw)).text(), "proxy");
  assert.deepEqual(calls, [path, path]);
});

test("a proxy stream failing at 75% preserves progress across direct ranges", async (t) => {
  const progress: number[] = [];
  const calls: (string | null)[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    const range = new Headers(init.headers).get("range");
    calls.push(range);
    if (url === path) {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(6));
          },
          pull(controller) {
            controller.error(new Error("代理断流"));
          },
        }),
        { headers: { ...marked, "x-uncompressed-content-length": "8" } },
      );
    }
    const start = range === "bytes=0-3" ? 0 : 4;
    return new Response(start === 0 ? "abcd" : "efgh", {
      status: 206,
      headers: { "content-range": `bytes ${start}-${start + 3}/8` },
    });
  });
  const result = await fetchCdnResource(raw, {
    chunkSize: 4,
    progressCallback: (value) => progress.push(value),
  });
  assert.equal(await result.text(), "abcdefgh");
  assert.deepEqual(calls, [null, "bytes=0-3", "bytes=4-7"]);
  assert.deepEqual(progress, [0.75, 0.99, 1]);
  assert.equal(isCdnProxyUnavailable(), false);
});

test("a session can restore the disabled state and explicitly reset it", async (t) => {
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string) => {
    calls.push(url);
    return new Response("ok", { headers: url === path ? marked : {} });
  });
  setCdnProxyUnavailable(true);
  assert.equal(isCdnProxyUnavailable(), true);
  await fetchCdnResource(raw);
  setCdnProxyUnavailable(false);
  assert.equal(isCdnProxyUnavailable(), false);
  await fetchCdnResource(raw);
  setCdnProxyUnavailable(true);
  resetCdnProxyState();
  assert.equal(isCdnProxyUnavailable(), false);
  await fetchCdnResource(raw);
  assert.deepEqual(calls, [raw, path, path]);
});

test(
  "successive replay workers share a single unsuccessful proxy probe even after a replay error",
  { timeout: 3000 },
  async (t) => {
    // 两个入口分别打包，每个新录像线程重新执行模块，只替换内核演算和浏览器消息通道。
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
          name: "replay-version-only",
          setup(builder) {
            builder.onLoad({ filter: /\/localReplayEngine\.ts$/ }, () => ({
              contents: `
            import { readResourceVersion } from "@/infra/resourceVersion";
            export async function renderYrp(_yrp, data, resources) {
              const version = await readResourceVersion(resources.preReleaseVersionUrl);
              if (version !== "123") throw new Error("版本检查失败");
              return { decks: [], replay: data };
            }`,
            }));
          },
        },
      ],
    });
    const site = new URL("https://example.test/");
    const loadWorker = compileFunction(
      outputFiles.find((file) => file.path.endsWith("/replayYrp.worker.js"))!
        .text,
      ["self", "location"],
    );
    class ReplayWorker {
      onmessage!: (event: { data: unknown }) => void;
      postMessage(data: unknown) {
        const scope = {
          onmessage: (_event: { data: unknown }) => {},
          postMessage: (response: unknown) =>
            this.onmessage({ data: response }),
        };
        loadWorker(scope, site);
        scope.onmessage({ data });
      }
      terminate() {}
    }
    const entry = {
      exports: {} as typeof import("../../src/api/ocgcore/replayWorker.ts"),
    };
    compileFunction(
      outputFiles.find((file) => file.path.endsWith("/replayWorker.js"))!.text,
      ["module", "require", "Worker", "location"],
    )(
      entry,
      (name: string) => (name.endsWith("?worker&url") ? "/worker.js" : {}),
      ReplayWorker,
      site,
    );
    const calls: string[] = [];
    const version = pre + "version.txt";
    t.mock.method(globalThis, "fetch", async (url: string) => {
      calls.push(url);
      return new Response(
        url === version ? "<html/>" : calls.length === 2 ? "invalid" : "123",
      );
    });
    const data = replayFixture();
    const resources = {
      preReleaseVersionUrl: origin + version,
      scripts: [],
      sqlWasm: data,
      databases: { release: data, preRelease: data },
    };
    const run = () => entry.exports.runReplayWorker(data, { resources });
    await assert.rejects(run(), /版本检查失败/);
    await run();
    assert.deepEqual(calls, [version, origin + version, origin + version]);
  },
);

test(
  "cross-origin blob replay worker uses the page origin to reach the same-origin CDN proxy",
  { timeout: 3000 },
  async (t) => {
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
          name: "replay-lua-fetch",
          setup(builder) {
            builder.onLoad({ filter: /\/localReplayEngine\.ts$/ }, () => ({
              contents: `
            import { fetchCdnResource } from "@/infra/cdnProxy";
            export async function renderYrp(_yrp, data, resources) {
              const res = await fetchCdnResource(resources.preReleaseScriptsUrl + "/c1000001.lua?v=9");
              if ((await res.text()) !== "lua-ok") throw new Error("脚本加载失败");
              return { decks: [], replay: data };
            }`,
            }));
          },
        },
      ],
    });
    const pageLocation = new URL("https://neos.example.test/duel");
    const blobLocation = {
      protocol: "blob:",
      href: "blob:https://neos.example.test/worker-id",
      origin: "null",
    };
    const loadWorker = compileFunction(
      outputFiles.find((file) => file.path.endsWith("/replayYrp.worker.js"))!
        .text,
      ["self", "location"],
    );
    class BlobReplayWorker {
      onmessage!: (event: { data: unknown }) => void;
      constructor(url: unknown) {
        assert.match(String(url), /^blob:/);
      }
      postMessage(data: unknown) {
        const scope = {
          onmessage: (_event: { data: unknown }) => {},
          postMessage: (response: unknown) =>
            this.onmessage({ data: response }),
        };
        loadWorker(scope, blobLocation);
        scope.onmessage({ data });
      }
      terminate() {}
    }
    const entry = {
      exports: {} as typeof import("../../src/api/ocgcore/replayWorker.ts"),
    };
    compileFunction(
      outputFiles.find((file) => file.path.endsWith("/replayWorker.js"))!.text,
      ["module", "require", "Worker", "location"],
    )(
      entry,
      (name: string) =>
        name.endsWith("?worker&url")
          ? "https://assets.example.test/worker.js"
          : {},
      BlobReplayWorker,
      pageLocation,
    );
    const calls: string[] = [];
    const expectedProxy =
      "https://neos.example.test/cdn/ygopro-super-pre/data/script/c1000001.lua?v=9";
    t.mock.method(globalThis, "fetch", async (url: string) => {
      calls.push(url);
      if (url === expectedProxy)
        return new Response("lua-ok", { headers: marked });
      return new Response(null, { status: 503 });
    });
    const data = replayFixture();
    await entry.exports.runReplayWorker(data, {
      resources: {
        preReleaseScriptsUrl: origin + pre + "script",
        scripts: [],
        sqlWasm: data,
        databases: { release: data, preRelease: data },
      },
    });
    assert.deepEqual(calls, [expectedProxy]);
  },
);

test(
  "renderLocalReplay fetches script.zip in 5MB segments and retries only the failed segment",
  { timeout: 3000 },
  async (t) => {
    const { outputFiles } = await build({
      entryPoints: ["src/api/ocgcore/localReplay.ts"],
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
      external: [
        "idb-keyval",
        "crypto",
        "./replayWorker",
        "@/middleware/sqlite",
      ],
      define: {
        "import.meta.env":
          '{"DEV":false,"BASE_URL":"https://example.test/","NEOS_REPLAY_SCRIPT":"script.zip"}',
        "globalThis.location":
          '{"protocol":"https:","href":"https://example.test/"}',
      },
    });
    let receivedScripts: ArrayBuffer[] = [];
    const mod = {
      exports: {} as typeof import("../../src/api/ocgcore/localReplay.ts"),
    };
    compileFunction(outputFiles[0].text, ["module", "require"])(
      mod,
      (id: string) => {
        if (id === "idb-keyval")
          return {
            get: async () => undefined,
            update: async () => {},
          };
        if (id === "./replayWorker")
          return {
            runReplayWorker: async (
              _data: ArrayBuffer,
              opts: { resources: { scripts: ArrayBuffer[] } },
            ) => {
              receivedScripts = opts.resources.scripts;
              return { decks: [] };
            },
          };
        if (id === "@/middleware/sqlite")
          return {
            getReplaySqlResources: () => ({
              sqlWasm: new ArrayBuffer(0),
              databases: {
                release: new ArrayBuffer(0),
                preRelease: new ArrayBuffer(0),
              },
            }),
          };
        return {};
      },
    );
    const ranges: (string | null)[] = [];
    let secondSegmentAttempts = 0;
    const part1 = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
    const part2 = new Uint8Array([0x05, 0x06, 0x07, 0x08]);
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        const range = new Headers(init.headers).get("range");
        ranges.push(range);
        if (range === "bytes=0-4999999") {
          return new Response(part1, {
            status: 206,
            headers: { "content-range": "bytes 0-3/8" },
          });
        }
        secondSegmentAttempts++;
        if (secondSegmentAttempts === 1)
          return new Response(null, { status: 503 });
        return new Response(part2, {
          status: 206,
          headers: { "content-range": "bytes 4-7/8" },
        });
      },
    );
    await mod.exports.renderLocalReplay(new ArrayBuffer(0));
    assert.deepEqual(ranges, ["bytes=0-4999999", "bytes=4-7", "bytes=4-7"]);
    assert.equal(receivedScripts.length, 1);
    assert.deepEqual(
      new Uint8Array(receivedScripts[0]),
      new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08]),
    );
  },
);

for (const method of ["GET", "HEAD"]) {
  const request = (signal?: AbortSignal) =>
    method === "GET"
      ? fetchCdnResource(raw, { chunkSize, init: { signal } })
      : headCdnResource(raw, signal);
  for (const status of [200, 404, 405]) {
    test(`unmarked ${method} ${status} disables the proxy across GET and HEAD, restoring Range`, async (t) => {
      const calls: (string | null)[][] = [];
      t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
          calls.push([
            init.method ?? "GET",
            url,
            new Headers(init.headers).get("range"),
          ]);
          if (url === path)
            return new Response(method === "GET" ? "<html/>" : null, {
              status,
              headers: { "content-type": "text/html" },
            });
          return new Response(init.method === "HEAD" ? null : "direct");
        },
      );

      const response = await request();
      assert.equal(isCdnProxyUnavailable(), true);
      assert.equal(response.status, 200);
      if (method === "GET") assert.equal(await response.text(), "direct");
      await headCdnResource(raw);
      await fetchCdnResource(raw, { chunkSize });
      const range = "bytes=0-4999999";
      assert.deepEqual(calls, [
        [method, path, null],
        [method, raw, method === "GET" ? range : null],
        ["HEAD", raw, null],
        ["GET", raw, range],
      ]);
    });
  }

  test(
    method + " preserves a marked 404 without a second request",
    async (t) => {
      const target = pre + "script/optional.lua";
      const calls: string[] = [];
      t.mock.method(globalThis, "fetch", async (url: string) => {
        calls.push(url);
        return new Response(null, { status: 404, headers: marked });
      });
      await assert.rejects(
        method === "HEAD"
          ? headCdnResource(origin + target)
          : fetchCdnResource(origin + target),
        (error: unknown) =>
          error instanceof ResourceHttpError &&
          error.status === 404 &&
          error.headers?.get(CDN_PROXY_HEADER) === "1",
      );
      assert.deepEqual(calls, [target]);
    },
  );

  for (const fault of [
    "502",
    "unmarked 502",
    "unmarked 504",
    "network",
    "timeout",
  ]) {
    test(`${method} falls back once after ${fault} and retries the proxy next time`, async (t) => {
      const calls: (string | null)[][] = [];
      const timers: number[] = [];
      if (fault === "timeout") {
        const schedule = globalThis.setTimeout;
        t.mock.method(
          globalThis,
          "setTimeout",
          (fn: () => void, ms: number) => {
            timers.push(ms);
            return schedule(fn, 0);
          },
        );
      }
      t.mock.method(
        globalThis,
        "fetch",
        async (url: string, init: RequestInit) => {
          calls.push([
            url,
            init.method ?? "GET",
            new Headers(init.headers).get("range"),
          ]);
          if (calls.length === 1) {
            if (fault === "network") throw new TypeError("网络中断");
            if (fault === "timeout")
              return new Promise<Response>((_resolve, reject) => {
                init.signal!.addEventListener("abort", () =>
                  reject(new Error("超时")),
                );
              });
            return new Response(null, {
              status: fault === "unmarked 504" ? 504 : 502,
              headers: fault === "502" ? marked : {},
            });
          }
          return new Response(method === "HEAD" ? null : "ok", {
            headers: url === path ? marked : {},
          });
        },
      );
      assert.equal((await request()).headers.has(CDN_PROXY_HEADER), false);
      assert.equal(isCdnProxyUnavailable(), false);
      assert.equal((await request()).headers.get(CDN_PROXY_HEADER), "1");
      assert.deepEqual(calls, [
        [path, method, null],
        [raw, method, method === "GET" ? "bytes=0-4999999" : null],
        [path, method, null],
      ]);
      if (fault === "timeout" && method === "HEAD")
        assert.deepEqual(timers, [5000, 5000, 5000]);
    });
  }

  test(method + " never retries an external cancellation", async (t) => {
    const controller = new AbortController();
    const calls: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (url: string, init: RequestInit) => {
        calls.push(url);
        controller.abort();
        assert.equal(init.signal?.aborted, true);
        throw new Error("已取消");
      },
    );
    await assert.rejects(request(controller.signal), /已取消/);
    await assert.rejects(request(controller.signal), /已取消/);
    assert.deepEqual(calls, [path]);
  });
}
