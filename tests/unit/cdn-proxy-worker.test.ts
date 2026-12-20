import assert from "node:assert/strict";
import { test } from "node:test";

import { handleCdnRequest } from "../../worker/cdnProxy.ts";

const site = "https://neos.example.com";
const upstream = "https://sapi.moecube.com:444";
const cards = "/cdn/ygopro-database/zh-CN/cards.cdb";
const pre = "/cdn/ygopro-super-pre/data/";
const marker = "x-neos-cdn-proxy";
const plainText = "text/plain; charset=utf-8";
const database = "application/x-protobuf";
const modified = "Mon, 01 Jun 2026 08:00:00 GMT";
const sourceHeaders = {
  "Content-Type": "binary/octet-stream",
  "Content-Length": "4096",
  ETag: '"cards"',
  "Last-Modified": modified,
  Vary: "Origin",
  "Set-Cookie": "test=value",
};

function sqlite(size = 4096) {
  const bytes = new Uint8Array(size);
  bytes.set(new TextEncoder().encode("SQLite format 3\0"));
  return bytes;
}

function validResponse(method: string, path: string) {
  if (path.endsWith(".cdb"))
    return new Response(method === "HEAD" ? null : sqlite(), {
      headers: sourceHeaders,
    });
  if (method === "HEAD") return new Response(null);
  if (path.endsWith(".json")) return new Response('[{"id":123}]');
  if (path.endsWith(".txt")) return new Response("123\n");
  return new Response("-- test");
}

function setup(reply = validResponse) {
  const entries = new Map<string, Response>();
  const tasks: Promise<void>[] = [];
  const keys: string[] = [];
  const requests: Request[] = [];
  const ctx = {
    cache: {
      async match(key: Request) {
        keys.push(key.method + " " + key.url);
        return entries.get(key.url)?.clone();
      },
      async put(key: Request, response: Response) {
        assert.equal(key.method, "GET");
        entries.set(key.url, response);
      },
    },
    waitUntil(task: Promise<void>) {
      tasks.push(task);
    },
    async fetch(url: string, init: RequestInit) {
      const request = new Request(url, init);
      requests.push(request);
      return reply(request.method, new URL(url).pathname);
    },
  };
  const send = (path: string, method = "GET") =>
    handleCdnRequest(
      new Request(site + path, {
        method,
        headers: { Range: "bytes=0-15", Cookie: "browser=value" },
      }),
      ctx,
    );
  return { send, requests, entries, tasks, keys, cache: ctx.cache };
}

function assertError(response: Response, status: number) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get(marker), "1");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.body, null);
}

test("only the five supported languages and allowlisted resources reach the origin", async () => {
  const { send, requests, keys } = setup();
  for (const lang of ["zh-CN", "en-US", "ja-JP", "ko-KR", "es-ES"]) {
    for (const file of ["cards.cdb", "lflist.conf", "strings.conf"]) {
      const path = `/cdn/ygopro-database/${lang}/${file}`;
      const response = await send(path + "?noise=1&v=123");
      assert.equal(response.status, 200);
      assert.equal(
        response.headers.get("content-type"),
        file === "cards.cdb" ? database : plainText,
      );
      assert.equal(
        response.headers.get("cache-control"),
        "public, max-age=0, s-maxage=3600",
      );
      assert.equal(requests.at(-1)?.url, upstream + path);
      assert.equal(keys.at(-1), "GET " + site + path);
    }
  }
  for (const [path, type, ttl] of [
    ["/cdn/cn-database/env408-zh-CN/expansions/lflist.conf", plainText, 3600],
    [pre + "version.txt", plainText, 60],
    [pre + "test-release.cdb", database, 300],
    [pre + "test-release-v2.json", "application/json; charset=utf-8", 300],
    [pre + "script/c2.X_y-z.lua", plainText, 300],
  ] as const) {
    const version = ttl === 300 ? "?v=12345678901234567890" : "";
    for (const [query, normalized] of [
      ["?v=1.5", ""],
      ["?v=123456789012345678901", ""],
      ["?x=2&v=12345678901234567890&t=1", version],
    ]) {
      const response = await send(path + query);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), type);
      assert.equal(
        response.headers.get("cache-control"),
        "public, max-age=0, s-maxage=" + (normalized ? 86400 : ttl),
      );
      assert.equal(keys.at(-1), "GET " + site + path + normalized);
      assert.equal(requests.at(-1)?.url, upstream + path + normalized);
    }
  }
});

test("invalid methods and paths bypass both the cache and origin", async () => {
  const { send, requests, keys } = setup();
  for (const method of ["POST", "PUT", "OPTIONS", "DELETE"]) {
    const response = await send(cards, method);
    assertError(response, 405);
    assert.equal(response.headers.get("allow"), "GET, HEAD");
  }
  for (const path of [
    "/cdn/etc/passwd",
    "/cdn/ygopro-database/../../secret",
    "/cdn/%2e%2e/secret",
    "/cdn/ygopro-database/fr-FR/cards.cdb",
    "/cdn/koishipro/script-zip/script.zip",
    cards + ".bak",
    cards + "/",
    pre + "script.zip",
    ...[
      "..",
      ".hidden",
      "a..b",
      "a%2Eb",
      "x%2Fy",
      "x%5cy",
      "a\\b",
      "x\0y",
      "sub/a",
    ].map((name) => pre + "script/" + name + ".lua"),
  ])
    assertError(await send(path), 404);
  assert.deepEqual(keys, []);
  assert.deepEqual(requests, []);
});

function assertHeaders(response: Response) {
  assert.equal(response.headers.get(marker), "1");
  assert.equal(response.headers.get("content-type"), database);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("x-uncompressed-content-length"), "4096");
  assert.equal(response.headers.get("etag"), '"cards"');
  assert.equal(response.headers.get("last-modified"), modified);
  assert.equal(response.headers.get("vary"), null);
  assert.equal(response.headers.get("set-cookie"), null);
}

test("GET streams and stores clean headers; GET and HEAD share its canonical cache key", async () => {
  const { send, requests, entries, tasks, keys } = setup();
  const first = await send(cards + "?random=1");
  assertHeaders(first);
  assert.equal((await first.arrayBuffer()).byteLength, 4096);
  assert.equal(tasks.length, 1);
  await Promise.all(tasks);
  assert.equal(entries.size, 1);
  const second = await send(cards);
  assertHeaders(second);
  assert.equal((await second.arrayBuffer()).byteLength, 4096);
  const head = await send(cards + "?v=99", "HEAD");
  assertHeaders(head);
  assert.equal(head.body, null);
  assert.deepEqual(keys, Array(3).fill("GET " + site + cards));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].redirect, "follow");
  assert.equal(requests[0].headers.get("range"), null);
  assert.equal(requests[0].headers.get("cookie"), null);
});

test("a cold HEAD fetches only headers and does not populate the cache", async () => {
  const { send, requests, entries, tasks, keys } = setup();
  const head = await send(cards, "HEAD");
  assertHeaders(head);
  assert.equal(head.body, null);
  assert.equal(head.headers.get("cache-control"), "no-store");
  assert.deepEqual(keys, ["GET " + site + cards]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, "HEAD");
  assert.equal(requests[0].redirect, "follow");
  assert.equal(entries.size, 0);
  assert.equal(tasks.length, 0);
});

test("never advertises compressed or malformed lengths as the original size", async () => {
  for (const [encoding, length, expected] of [
    ["br", "81", null],
    ["identity", "4096", "4096"],
    ["identity", "5.1", null],
  ] as const) {
    const { send } = setup(
      () =>
        new Response(sqlite(), {
          headers: { "content-encoding": encoding, "content-length": length },
        }),
    );
    const response = await send(cards);
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), sqlite());
    assert.equal(
      response.headers.get("x-uncompressed-content-length"),
      expected,
    );
  }
});

test("short or invalid SQLite streams cannot poison the next request", async () => {
  for (const [path, bad] of [
    [cards, new Uint8Array(4)],
    [cards, sqlite(4095)],
    [cards, new Uint8Array(4096)],
    [pre + "test-release.cdb?v=123", new Uint8Array(15)],
    [pre + "test-release.cdb?v=123", new Uint8Array(16)],
  ] as const) {
    let broken = true;
    const { send, tasks, entries, requests } = setup(
      () => new Response(broken ? bad : sqlite()),
    );
    assertError(await send(path), 502);
    assert.equal(tasks.length, 0);
    assert.equal(entries.size, 0);
    broken = false;
    const recovered = await send(path);
    assert.equal(recovered.status, 200);
    await Promise.all(tasks);
    assert.equal(entries.size, 1);
    assert.equal(requests.length, 2);
  }
});

test(
  "a split SQLite prefix streams its remainder to both cache and client before EOF",
  { timeout: 2000 },
  async () => {
    const bytes = sqlite(5000);
    bytes.fill(9, 16, 4300);
    bytes.fill(13, 4300);
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const { send, tasks, requests } = setup(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              source = controller;
              source.enqueue(bytes.slice(0, 7));
              source.enqueue(bytes.slice(7, 4300));
            },
          }),
        ),
    );
    const response = await send(cards);
    assert.equal(response.status, 200);
    const downloading = response.arrayBuffer();
    source.enqueue(bytes.slice(4300));
    source.close();
    assert.deepEqual(new Uint8Array(await downloading), bytes);
    await Promise.all(tasks);
    assert.deepEqual(
      new Uint8Array(await (await send(cards)).arrayBuffer()),
      bytes,
    );
    assert.equal(requests.length, 1);
  },
);

test("compressed HEAD may be shorter than the decoded minimum and never claims the compressed size", async () => {
  const { send, tasks } = setup(
    () =>
      new Response(null, {
        headers: { "content-encoding": "gzip", "content-length": "81" },
      }),
  );
  const head = await send(cards, "HEAD");
  assert.equal(head.status, 200);
  assert.equal(head.headers.has("x-uncompressed-content-length"), false);
  assert.equal(tasks.length, 0);
});

test("a broken prefix read returns a marked 502 and skips the cache", async () => {
  const { send, tasks } = setup(
    () =>
      new Response(
        new ReadableStream({
          pull() {
            throw new Error("读取失败");
          },
        }),
      ),
  );
  assertError(await send(cards), 502);
  assert.equal(tasks.length, 0);
});

test("invalid versioned JSON is never cached and can immediately recover", async () => {
  const path = pre + "test-release-v2.json?v=123";
  for (const invalid of [
    "[",
    "{}",
    "[null]",
    "[{}]",
    '[{"id":123},{"id":"1"}]',
    '[{"id":1e999}]',
  ]) {
    const bodies = [invalid, "[]"];
    const { send, entries, tasks, requests } = setup(
      () => new Response(bodies.shift()),
    );
    assertError(await send(path), 502);
    assert.equal(entries.size, 0);
    assert.equal(tasks.length, 0);
    const response = await send(path);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "[]");
    await Promise.all(tasks);
    assert.equal(entries.size, 1);
    assert.equal(requests.length, 2);
  }
});

const conf = "/cdn/ygopro-database/zh-CN/lflist.conf";
const lua = pre + "script/helper.lua?v=7";

test("Lua, conf and version validation uses content even for a generic MIME type", async () => {
  for (const path of [
    lua,
    conf,
    conf.replace("lflist", "strings"),
    pre + "version.txt",
  ]) {
    for (const body of [
      null,
      "",
      "  ",
      "\n <!DoCtYpE html>",
      "  <HTML>",
      "\t<?XML",
      " <Error>",
    ]) {
      const { send, tasks } = setup(
        () =>
          new Response(body, {
            headers: { "content-type": "binary/octet-stream" },
          }),
      );
      assertError(await send(path), 502);
      assert.equal(tasks.length, 0);
    }
  }
  for (const body of ["v123", "123.4", "1".repeat(21), "1".padEnd(65)]) {
    const { send, tasks } = setup(() => new Response(body));
    assertError(await send(pre + "version.txt"), 502);
    assert.equal(tasks.length, 0);
  }
});

test(
  "invalid or oversized streams are cancelled without waiting for EOF",
  { timeout: 2000 },
  async () => {
    for (const [path, chunk] of [
      [cards, new Uint8Array(4096)],
      [conf, new TextEncoder().encode(" <html>".padEnd(1024))],
      [lua, new Uint8Array(1024 * 1024 + 1).fill(65)],
      [pre + "version.txt", new TextEncoder().encode("1".padEnd(65))],
      [
        pre + "test-release-v2.json?v=1",
        new TextEncoder().encode("[]".padEnd(2 * 1024 * 1024 + 1)),
      ],
    ] as const) {
      let cancelled = false;
      const { send, tasks } = setup(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(chunk);
              },
              cancel() {
                cancelled = true;
              },
            }),
          ),
      );
      assertError(await send(path), 502);
      assert.equal(cancelled, true);
      assert.equal(tasks.length, 0);
    }
  },
);

test("valid text is preserved at the length limit and across prefix boundaries", async () => {
  for (const [path, text] of [
    [pre + "version.txt", "12345678901234567890".padEnd(64)],
    [
      pre + "test-release-v2.json?v=123",
      '[{"id":123}]'.padEnd(2 * 1024 * 1024),
    ],
    [lua, "return 123".padEnd(1024 * 1024)],
    [conf, "!测试禁限表\n".repeat(500)],
  ]) {
    const { send } = setup(() => new Response(text));
    assert.equal(await (await send(path)).text(), text);
  }
});

test("cache read failures and synchronous or asynchronous write failures preserve the response", async () => {
  for (const sync of [true, false]) {
    const { send, cache, tasks, requests } = setup();
    cache.match = async () => {
      throw new Error("缓存查询失败");
    };
    let writes = 0;
    cache.put = () => {
      writes++;
      if (sync) throw new Error("缓存写入失败");
      return Promise.reject(new Error("缓存写入失败"));
    };
    const response = await send(cards);
    assert.equal(response.status, 200);
    await Promise.all(tasks);
    assert.equal(writes, 1);
    assert.equal(requests.length, 1);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), sqlite());
  }
});

test(
  "cancelling both outgoing streams cancels the upstream reader",
  { timeout: 2000 },
  async () => {
    let cancelled = false;
    const { send, cache, tasks } = setup(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(sqlite());
            },
            cancel() {
              cancelled = true;
            },
          }),
        ),
    );
    cache.put = async (_key, response) => {
      await response.body!.cancel();
    };
    const response = await send(cards);
    await response.body!.cancel();
    await Promise.all(tasks);
    assert.equal(cancelled, true);
  },
);

for (const method of ["GET", "HEAD"]) {
  test(
    method +
      " rejects error pages, partial data and short databases without caching",
    async () => {
      for (const [path, headers] of [
        [cards, { "content-type": "Text/HTML; charset=utf-8" }],
        [pre + "version.txt", { "content-type": "application/xml" }],
        [pre + "script/c1.lua", { "content-type": "text/xml" }],
        [cards, { "content-length": "4095" }],
        [pre + "test-release.cdb", { "content-length": "15" }],
        [cards, { "content-range": "bytes 0-1/99" }],
      ] as const) {
        const { send, entries, tasks } = setup(
          () => new Response(null, { headers }),
        );
        assertError(await send(path, method), 502);
        assert.equal(entries.size, 0);
        assert.equal(tasks.length, 0);
      }
    },
  );

  test(
    method +
      " preserves missing resources and handles upstream failures without caching",
    async () => {
      for (const [status, expected] of [
        [404, 404],
        [206, 502],
        [503, method === "HEAD" ? 502 : 503],
        [0, 502],
      ]) {
        const { send, entries, tasks } = setup(() => {
          if (!status) throw new TypeError("网络不可用");
          return new Response(null, { status });
        });
        assertError(await send(cards, method), expected);
        assert.equal(entries.size, 0);
        assert.equal(tasks.length, 0);
      }
    },
  );
}
