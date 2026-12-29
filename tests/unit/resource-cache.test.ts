import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

import { build } from "esbuild";

// 使用生产配置和真实的缓存、下载模块，只把浏览器存储换成内存实现。
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL("../../src/infra/resourceCache.ts", import.meta.url)),
  ],
  bundle: true,
  external: ["idb-keyval"],
  platform: "node",
  format: "cjs",
  define: {
    "import.meta.env": '{"DEV":false}',
    "globalThis.location":
      '{"protocol":"https:","href":"https://example.test/"}',
  },
  write: false,
});
const load = compileFunction(outputFiles[0].text, ["module", "require"]);
const url = "https://example.test/cards.cdb";
const modified = "Mon, 01 Jun 2026 08:00:00 GMT";
const bytes = new Uint8Array([1, 2, 3]).buffer;
const old = {
  bytes,
  savedAt: 0,
  version: "1",
  etag: '"v1"',
  lastModified: modified,
};

interface RecordData {
  bytes: ArrayBuffer;
  savedAt: number;
  url?: string;
  version?: string;
  etag?: string;
  lastModified?: string;
}

function setup(
  initial: RecordData | null = old,
  hooks?: {
    onUpdate?: () => Promise<void> | void;
  },
) {
  let record = initial ?? undefined;
  const keys: string[] = [];
  const module = {
    exports: {} as typeof import("../../src/infra/resourceCache.ts"),
  };
  load(module, (id: string) => {
    if (id === "crypto") return crypto;
    assert.equal(id, "idb-keyval");
    return {
      get: async (key: string) => {
        keys.push(key);
        return structuredClone(record);
      },
      set: async (key: string, next: RecordData) => {
        keys.push(key);
        record = structuredClone(next);
      },
      update: async (
        key: string,
        change: (current?: RecordData) => RecordData | undefined,
      ) => {
        await hooks?.onUpdate?.();
        keys.push(key);
        record = structuredClone(change(structuredClone(record)));
      },
    };
  });
  return { ...module.exports, keys, stored: () => record };
}

test("a matching Last-Modified renews the original version without a body", async (t) => {
  const { cachedBinary, stored } = setup();
  const requests: RequestInit[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(init);
      return new Response(null, {
        headers: { "Last-Modified": modified, "Content-Length": "3" },
      });
    },
  );
  const progress: number[] = [];
  assert.deepEqual(
    await cachedBinary(url, { progress: (value) => progress.push(value) }),
    bytes,
  );
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "HEAD");
  assert.equal(requests[0].cache, "no-cache");
  assert.equal(requests[0].headers, undefined);
  assert.deepEqual(progress, [1]);
  assert.equal(stored()?.version, old.version);
  assert.equal(stored()?.etag, old.etag);
  assert.ok((stored()?.savedAt ?? 0) > 0);
});

const cardsPath = "/cdn/ygopro-database/zh-CN/cards.cdb";
const upstream = "https://sapi.moecube.com:444";

test("a compressed proxy HEAD renews the original upstream cache key without GET", async (t) => {
  const { cachedBinary, keys, stored } = setup();
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push((init.method ?? "GET") + " " + url);
    return new Response(null, {
      headers: {
        "x-neos-cdn-proxy": "1",
        "content-encoding": "br",
        "content-length": "2",
        "x-uncompressed-content-length": "3",
        etag: old.etag,
      },
    });
  });
  const raw = upstream + cardsPath;
  assert.deepEqual(await cachedBinary(raw, { chunkSize: 5_000_000 }), bytes);
  assert.deepEqual(requests, ["HEAD " + cardsPath]);
  assert.deepEqual(keys, Array(2).fill("neos-replay-resource-v1:" + raw));
  assert.ok((stored()?.savedAt ?? 0) > 0);
});

test("an unexpected proxy 206 cannot populate the cache even with a direct chunk size", async (t) => {
  const { cachedBinary, stored } = setup(null);
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response("abc", {
        status: 206,
        headers: { "x-neos-cdn-proxy": "1" },
      }),
  );
  await assert.rejects(
    cachedBinary(upstream + cardsPath, { chunkSize: 5_000_000 }),
    /资源响应不完整/,
  );
  assert.equal(stored(), undefined);
});

for (const [reason, headers] of [
  [
    "only compressed length",
    { etag: old.etag, "content-encoding": "br", "content-length": "3" },
  ],
  [
    "invalid original length",
    {
      etag: old.etag,
      "x-uncompressed-content-length": "3.0",
      "content-length": "3",
    },
  ],
  [
    "different original length",
    {
      etag: old.etag,
      "x-uncompressed-content-length": "4",
      "content-length": "3",
    },
  ],
  ["missing length", { etag: old.etag }],
  ["invalid length", { etag: old.etag, "content-length": "3.0" }],
  ["different length", { etag: old.etag, "content-length": "4" }],
  [
    "changed ETag despite matching date",
    { etag: '"v2"', "last-modified": modified, "content-length": "3" },
  ],
  ["no validators", { "content-length": "3" }],
] as const) {
  test("downloads after HEAD reports " + reason, async (t) => {
    const { cachedBinary, stored } = setup();
    const requests: string[] = [];
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        requests.push(init.method ?? "GET");
        if (init.method === "HEAD") return new Response(null, { headers });
        return new Response("updated", { headers: { etag: '"v2"' } });
      },
    );
    assert.equal(new TextDecoder().decode(await cachedBinary(url)), "updated");
    assert.deepEqual(requests, ["HEAD", "GET"]);
    assert.equal(stored()?.etag, '"v2"');
  });
}

test("cancelling HEAD neither downloads nor renews a cached resource", async (t) => {
  const { cachedBinary, stored } = setup();
  const controller = new AbortController();
  const requests: RequestInit[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(init);
      controller.abort();
      throw new Error("请求已取消");
    },
  );
  await assert.rejects(cachedBinary(url, { signal: controller.signal }), {
    message: "资源加载已取消",
  });
  assert.deepEqual(
    requests.map((request) => request.method),
    ["HEAD"],
  );
  assert.equal(requests[0].signal?.aborted, true);
  assert.deepEqual(stored(), old);
});

test("stale reads share a silent refresh independent of the first caller", async (t) => {
  const { cachedBinary, stored } = setup({ bytes, savedAt: 0 });
  const pending = Promise.withResolvers<Response>();
  const requests: RequestInit[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(init);
      return pending.promise;
    },
  );
  const progress: number[] = [];
  const options = {
    staleWhileRevalidate: true,
    chunkSize: 5,
    progress: (value: number) => progress.push(value),
  };
  const controller = new AbortController();
  const reads = await Promise.all([
    cachedBinary(url, { ...options, signal: controller.signal }),
    cachedBinary(url, options),
  ]);
  controller.abort();
  assert.equal(requests[0].signal?.aborted, false);
  assert.deepEqual(reads, [bytes, bytes]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].cache, "no-cache");
  assert.equal(new Headers(requests[0].headers).get("range"), "bytes=0-4");
  pending.resolve(new Response("fresh"));
  await setImmediate();
  assert.equal(new TextDecoder().decode(stored()?.bytes), "fresh");
  assert.deepEqual(progress, [1, 1]);
});

test("a failed background check does not renew the old cache or block retry", async (t) => {
  const { cachedBinary, stored } = setup();
  const requests: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(init.method ?? "GET");
      if (init.method === "HEAD") throw new Error("网络不可用");
      return new Response("invalid");
    },
  );
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      await cachedBinary(url, {
        staleWhileRevalidate: true,
        validate(data) {
          if (data.byteLength !== 3) throw new Error("校验失败");
        },
      }),
      bytes,
    );
    await setImmediate();
    assert.deepEqual(stored(), old);
  }
  assert.deepEqual(requests, ["HEAD", "GET", "HEAD", "GET"]);
});

test("a new explicit version skips both HEAD and stale delivery and retries after failure", async (t) => {
  const { cachedBinary, stored } = setup();
  const requests: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (target: string, init: RequestInit) => {
      requests.push((init.method ?? "GET") + " " + target);
      return requests.length === 1
        ? new Response(null, { status: 503 })
        : new Response("fresh");
    },
  );
  const options = { version: "2", staleWhileRevalidate: true };
  assert.deepEqual(await cachedBinary(url, options), bytes);
  assert.deepEqual(stored(), old);
  assert.equal(
    new TextDecoder().decode(await cachedBinary(url, options)),
    "fresh",
  );
  assert.deepEqual(requests, Array(2).fill("GET " + url + "?v=2"));
  assert.equal(stored()?.version, "2");
});

test("a late matching HEAD never rolls back an intervening version update", async (t) => {
  const { cachedBinary, stored } = setup();
  const head = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      if (init.method === "HEAD") {
        started.resolve();
        return head.promise;
      }
      return new Response("fresh", { headers: { etag: '"v2"' } });
    },
  );
  const first = cachedBinary(url);
  await started.promise;
  await cachedBinary(url, { version: "2" });
  const newer = structuredClone(stored());
  assert.equal(newer?.version, "2");
  head.resolve(
    new Response(null, { headers: { etag: old.etag, "content-length": "3" } }),
  );
  assert.deepEqual(await first, bytes);
  assert.deepEqual(stored(), newer);
});

test("a newly exposed ETag requires a body even if the date matches", async (t) => {
  const { cachedBinary, stored } = setup({ ...old, etag: undefined });
  const headers = {
    etag: '"v2"',
    "last-modified": modified,
    "content-length": "3",
  };
  const requests: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(init.method ?? "GET");
      return new Response(init.method === "HEAD" ? null : "new", { headers });
    },
  );
  assert.equal(new TextDecoder().decode(await cachedBinary(url)), "new");
  assert.deepEqual(requests, ["HEAD", "GET"]);
  assert.equal(stored()?.etag, '"v2"');
});

for (const status of [200, 206]) {
  test(
    "rejects an unexpected partial response to a plain GET: " + status,
    async (t) => {
      const { cachedBinary, stored } = setup(null);
      t.mock.method(
        globalThis,
        "fetch",
        async () =>
          new Response("abc", {
            status,
            headers: status === 200 ? { "content-range": "bytes 0-2/9" } : {},
          }),
      );
      await assert.rejects(cachedBinary(url), /资源响应不完整/);
      assert.equal(stored(), undefined);
    },
  );
}

test("background downloads with distinct versions or chunk sizes are independent", async (t) => {
  const { cachedBinary } = setup({ bytes, version: "1", savedAt: 0 });
  const gate = Promise.withResolvers<void>();
  const requests: (string | null)[][] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (target: string, init: RequestInit) => {
      requests.push([
        new URL(target).searchParams.get("v"),
        new Headers(init.headers).get("range"),
      ]);
      await gate.promise;
      return new Response("new");
    },
  );
  const swr = { staleWhileRevalidate: true };
  try {
    await cachedBinary(url, swr);
    await cachedBinary(url, { ...swr, version: "1" });
    await cachedBinary(url, { ...swr, version: "1", chunkSize: 5 });
    await cachedBinary(url, { ...swr, version: "1", chunkSize: 5 });
    assert.deepEqual(requests, [
      [null, null],
      ["1", null],
      ["1", "bytes=0-4"],
    ]);
  } finally {
    gate.resolve();
  }
  await setImmediate();
});

test("a future or non-finite savedAt is never fresh", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("fresh"));
  for (const savedAt of [Date.now() + 60_000, Infinity, NaN]) {
    const { cachedBinary } = setup({ bytes, savedAt });
    assert.equal(new TextDecoder().decode(await cachedBinary(url)), "fresh");
  }
});

test("deferred validation keeps downloaded bytes and headers in memory until a successful retry", async (t) => {
  const { cachedBinary, stored, ValidationDeferredError } = setup(null);
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response("new", {
        headers: { etag: '"v2"', "last-modified": modified },
      }),
  );
  let available = false;
  const checked: string[] = [];
  const options = {
    version: "2",
    validate(data: ArrayBuffer, source: string) {
      checked.push(source + ":" + new TextDecoder().decode(data));
      if (!available) throw new ValidationDeferredError("SQL 未就绪");
    },
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(cachedBinary(url, options), ValidationDeferredError);
    assert.equal(stored(), undefined);
  }
  available = true;
  const progress: number[] = [];
  const result = await cachedBinary(url, {
    ...options,
    progress: (value) => progress.push(value),
  });
  assert.equal(new TextDecoder().decode(result), "new");
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(progress, [1]);
  assert.deepEqual(checked, Array(3).fill("download:new"));
  assert.deepEqual(stored(), {
    bytes: result,
    savedAt: stored()?.savedAt,
    version: "2",
    etag: '"v2"',
    lastModified: modified,
  });
});

test("failed cache validation due to missing SQL does not fetch or change the cache", async (t) => {
  const { cachedBinary, stored, ValidationDeferredError } = setup();
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("unexpected"),
  );
  await assert.rejects(
    cachedBinary(url, {
      staleWhileRevalidate: true,
      validate() {
        throw new ValidationDeferredError("SQL 503");
      },
    }),
    /SQL 503/,
  );
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(stored(), old);
});

test("a bad deferred file is discarded and does not block a fresh download", async (t) => {
  const { cachedBinary, stored, ValidationDeferredError } = setup(null);
  const bodies = ["bad", "good"];
  t.mock.method(globalThis, "fetch", async () => new Response(bodies.shift()));
  await assert.rejects(
    cachedBinary(url, {
      validate() {
        throw new ValidationDeferredError();
      },
    }),
    ValidationDeferredError,
  );
  const result = await cachedBinary(url, {
    validate(data) {
      if (new TextDecoder().decode(data) === "bad") throw new Error("卡库损坏");
    },
  });
  assert.equal(new TextDecoder().decode(result), "good");
  assert.deepEqual(stored()?.bytes, result);
});

test("deferred bytes are isolated by resource version", async (t) => {
  const { cachedBinary, ValidationDeferredError } = setup(null);
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (target: string) =>
      new Response(new URL(target).searchParams.get("v")),
  );
  await assert.rejects(
    cachedBinary(url, {
      version: "1",
      validate() {
        throw new ValidationDeferredError();
      },
    }),
    ValidationDeferredError,
  );
  const result = await cachedBinary(url, { version: "2", validate() {} });
  assert.equal(new TextDecoder().decode(result), "2");
  assert.equal(fetch.mock.callCount(), 2);
});

test("downloads and cancels without newer AbortSignal methods", async (t) => {
  const targets = [
    [AbortSignal.prototype, "throwIfAborted"],
    [AbortSignal, "timeout"],
    [AbortSignal, "any"],
  ] as const;
  const descriptors = targets.map(([target, name]) =>
    Object.getOwnPropertyDescriptor(target, name),
  );
  const { cachedBinary } = setup();
  const controller = new AbortController();
  const requests: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      requests.push(init.method ?? "GET");
      if (requests.length === 1) controller.abort();
      if (init.method === "HEAD") return new Response(null, { status: 405 });
      return new Response("fresh");
    },
  );
  try {
    for (const [target, name] of targets) Reflect.deleteProperty(target, name);
    await assert.rejects(
      cachedBinary(url, { signal: controller.signal }),
      /资源加载已取消/,
    );
    assert.equal(new TextDecoder().decode(await cachedBinary(url)), "fresh");
    assert.deepEqual(requests, ["HEAD", "HEAD", "GET"]);
  } finally {
    targets.forEach(([target, name], i) => {
      const descriptor = descriptors[i];
      if (descriptor) Object.defineProperty(target, name, descriptor);
    });
  }
});

for (const [changed, field] of Object.entries({
  total: "length",
  ETag: "etag",
  "Last-Modified": "last_modified",
})) {
  test(`discards ranges with a changed ${changed} and retries from byte zero`, async (t) => {
    const { cachedBinary } = setup(null);
    const calls: string[] = [];
    let stable = false;
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        assert.equal(init.cache, "no-store");
        const range = new Headers(init.headers).get("Range")!;
        calls.push(range);
        const first = range === "bytes=0-4999999";
        const old = first && !stable;
        const total = old && changed === "total" ? 9 : 8;
        return new Response(first ? (old ? "old!" : "new!") : "data", {
          status: 206,
          headers: {
            "Content-Range": `bytes ${first ? "0-3" : "4-7"}/${total}`,
            ETag: old && changed === "ETag" ? '"old"' : '"new"',
            "Last-Modified":
              old && changed === "Last-Modified"
                ? "Sun, 01 Nov 2026 00:00:00 GMT"
                : "Mon, 02 Nov 2026 00:00:00 GMT",
          },
        });
      },
    );
    const progress: number[] = [];
    const load = () =>
      cachedBinary("https://example.test/cards.cdb", {
        database: "prerelease",
        chunkSize: 5_000_000,
        progress: (value) => progress.push(value),
      });
    await assert.rejects(load(), {
      message: /下载期间资源已更新/,
      kind: `cdb_prerelease_${field}`,
    });
    assert.ok(!progress.includes(1));
    stable = true;
    assert.equal(new TextDecoder().decode(await load()), "new!data");
    assert.equal(progress.at(-1), 1);
    assert.deepEqual(calls, [
      "bytes=0-4999999",
      changed === "total" ? "bytes=4-8" : "bytes=4-7",
      "bytes=0-4999999",
      "bytes=4-7",
    ]);
  });
}

const releaseUrl = "https://example.test/cards.cdb?locale=cn&retry=existing";

function conflictingRanges(range: string) {
  const first = range === "bytes=0-4999999";
  return new Response(first ? "old!" : "data", {
    status: 206,
    headers: {
      "Content-Range": `bytes ${first ? "0-3" : "4-7"}/8`,
      ETag: first ? '"v1"' : '"v2"',
    },
  });
}

test("each release conflict starts one fresh GET with the original query", async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.cache, "no-store");
    const range = new Headers(init.headers).get("Range");
    if (range) {
      assert.equal(url, releaseUrl);
      return conflictingRanges(range);
    }
    urls.push(url);
    const fresh = new URL(url);
    const retries = fresh.searchParams.getAll("retry");
    assert.equal(retries.length, 2);
    assert.equal(retries[0], "existing");
    assert.ok(retries[1]);
    assert.equal(fresh.href, `${releaseUrl}&retry=${retries[1]}`);
    return new Response("new!data");
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const { cachedBinary } = setup(null);
    const progress: number[] = [];
    const bytes = await cachedBinary(releaseUrl, {
      database: "release",
      chunkSize: 5_000_000,
      progress: (value) => progress.push(value),
      validate: async (data, source) => {
        assert.equal(source, "recovery");
        assert.equal(new TextDecoder().decode(data), "new!data");
        assert.ok(!progress.includes(1));
      },
    });
    assert.equal(new TextDecoder().decode(bytes), "new!data");
    assert.equal(progress.at(-1), 1);
  }
  assert.equal(urls.length, 2);
  assert.notEqual(urls[0], urls[1]);
});

for (const failure of ["206", "content-range", "empty", "invalid", "cancel"]) {
  test(`rejects a failed replacement (${failure}) without another attempt`, async (t) => {
    const { cachedBinary } = setup(null);
    const controller = new AbortController();
    const progress: number[] = [];
    let full = 0;
    t.mock.method(
      globalThis,
      "fetch",
      async (_url: string, init: RequestInit) => {
        const range = new Headers(init.headers).get("Range");
        if (range) return conflictingRanges(range);
        full++;
        if (failure === "cancel") {
          controller.abort();
          assert.ok(init.signal?.aborted);
          throw new Error("cancelled");
        }
        return new Response(failure === "empty" ? "" : "data", {
          status: failure === "206" ? 206 : 200,
          headers:
            failure === "content-range"
              ? { "Content-Range": "bytes 0-3/8" }
              : {},
        });
      },
    );
    await assert.rejects(
      cachedBinary(releaseUrl, {
        database: "release",
        chunkSize: 5_000_000,
        signal: controller.signal,
        progress: (value) => progress.push(value),
        validate: async () => {
          if (failure === "invalid") throw new Error("invalid");
        },
      }),
      failure === "cancel" ? /取消/ : { kind: "cdb_release_etag" },
    );
    assert.equal(full, 1);
    assert.ok(!progress.includes(1));
  });
}

test("keeps the version error when a release caller cannot validate a replacement", async (t) => {
  const { cachedBinary } = setup(null);
  const requests: (string | null)[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range");
      requests.push(range);
      return range
        ? conflictingRanges(range)
        : new Response("<html>maintenance</html>");
    },
  );
  await assert.rejects(
    cachedBinary(releaseUrl, { database: "release", chunkSize: 5_000_000 }),
    {
      kind: "cdb_release_etag",
    },
  );
  assert.deepEqual(requests, ["bytes=0-4999999", "bytes=4-7"]);
});

test("release conflict recovery after proxy 503 bypasses proxy normalization and keeps retry query", async (t) => {
  const { cachedBinary, stored } = setup(null);
  const raw = upstream + cardsPath;
  const calls: string[] = [];
  t.mock.method(
    globalThis,
    "fetch",
    async (target: string, init: RequestInit) => {
      calls.push(target);
      if (target === cardsPath) return new Response(null, { status: 503 });
      const range = new Headers(init.headers).get("Range");
      if (range) return conflictingRanges(range);
      const parsed = new URL(target);
      assert.equal(parsed.origin, upstream);
      assert.equal(parsed.pathname, cardsPath);
      assert.ok(parsed.searchParams.get("retry"));
      return new Response("recovered");
    },
  );
  const data = await cachedBinary(raw, {
    database: "release",
    chunkSize: 5_000_000,
    validate: async (_bytes, source) => {
      assert.equal(source, "recovery");
    },
  });
  assert.equal(new TextDecoder().decode(data), "recovered");
  assert.equal(calls.length, 4);
  assert.equal(calls[0], cardsPath);
  assert.equal(calls[1], raw);
  assert.equal(calls[2], raw);
  assert.match(calls[3], /\?retry=/);
  assert.equal(new TextDecoder().decode(stored()?.bytes), "recovered");
});

test("a late download or background refresh never overwrites a newer cached version", async (t) => {
  const { cachedBinary, stored } = setup(null);
  const v1 = Promise.withResolvers<Response>();
  const v1Started = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", async (target: string) => {
    if (target.includes("v=1")) {
      v1Started.resolve();
      return v1.promise;
    }
    return new Response("v2-body", { headers: { etag: '"v2"' } });
  });
  const first = cachedBinary(url, { version: "1" });
  await v1Started.promise;
  await cachedBinary(url, { version: "2" });
  assert.equal(stored()?.version, "2");
  v1.resolve(new Response("v1-body", { headers: { etag: '"v1"' } }));
  assert.equal(new TextDecoder().decode(await first), "v1-body");
  assert.equal(stored()?.version, "2");
  assert.equal(new TextDecoder().decode(stored()?.bytes), "v2-body");
});

test("a recovered release database deferred by missing SQL is staged and revalidated as recovery", async (t) => {
  const { cachedBinary, stored, ValidationDeferredError } = setup(null);
  let fetchCount = 0;
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      fetchCount++;
      const range = new Headers(init.headers).get("Range");
      if (range) return conflictingRanges(range);
      return new Response("recovered-sql", { headers: { etag: '"r1"' } });
    },
  );
  let ready = false;
  const sources: string[] = [];
  const options = {
    database: "release" as const,
    chunkSize: 5_000_000,
    validate(_bytes: ArrayBuffer, source: "cache" | "download" | "recovery") {
      sources.push(source);
      if (!ready) throw new ValidationDeferredError("SQL 未就绪");
    },
  };
  await assert.rejects(
    cachedBinary(releaseUrl, options),
    ValidationDeferredError,
  );
  assert.equal(stored(), undefined);
  assert.equal(fetchCount, 3);
  ready = true;
  const result = await cachedBinary(releaseUrl, options);
  assert.equal(new TextDecoder().decode(result), "recovered-sql");
  assert.equal(fetchCount, 3);
  assert.deepEqual(sources, ["recovery", "recovery"]);
  assert.equal(stored()?.etag, '"r1"');
});

test("aborting while saving to IndexedDB rejects without reporting completion", async (t) => {
  const saveGate = Promise.withResolvers<void>();
  const saveStarted = Promise.withResolvers<void>();
  const { cachedBinary } = setup(null, {
    onUpdate: async () => {
      saveStarted.resolve();
      await saveGate.promise;
    },
  });
  t.mock.method(
    globalThis,
    "fetch",
    async (_url: string, init: RequestInit) => {
      const range = new Headers(init.headers).get("Range");
      if (range) return conflictingRanges(range);
      return new Response("recovered-abort");
    },
  );
  const controller = new AbortController();
  const progress: number[] = [];
  const loading = cachedBinary(releaseUrl, {
    database: "release",
    chunkSize: 5_000_000,
    signal: controller.signal,
    progress: (value) => progress.push(value),
    validate: () => {},
  });
  await saveStarted.promise;
  controller.abort();
  saveGate.resolve();
  await assert.rejects(loading, /资源加载已取消/);
  assert.ok(!progress.includes(1));
});
