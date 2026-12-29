import { createHash } from "node:crypto";

import { expect, type Page, type Route } from "@playwright/test";
import initSqlJs from "sql.js";

import config from "../../neos.config.json";
import { returningDeckEditor } from "./helpers/deckTour";
import { test } from "./offline";

const resourceUrl = "/download-test.bin";

async function download(page: Page, chunkSize = 4) {
  return page.evaluate(
    async ({ resourceUrl, chunkSize }) => {
      const modulePath = "/src/infra/pfetch.ts";
      const { pfetch } = await import(modulePath);
      const progress: number[] = [];
      try {
        const response = await pfetch(resourceUrl, {
          chunkSize,
          progressCallback: (value: number) => progress.push(value),
        });
        const bytes = await response.arrayBuffer();
        const digest = await crypto.subtle.digest("SHA-256", bytes);
        return {
          status: response.status,
          length: bytes.byteLength,
          contentLength: response.headers.get("content-length"),
          contentRange: response.headers.get("content-range"),
          hash: Array.from(new Uint8Array(digest), (value) =>
            value.toString(16).padStart(2, "0"),
          ).join(""),
          progress,
          error: "",
        };
      } catch (error) {
        return { error: (error as Error).message, progress };
      }
    },
    { resourceUrl, chunkSize },
  );
}

test.beforeEach(async ({ page }) => {
  await returningDeckEditor({ page });
  await page.route("**/download-test-page", (route) =>
    route.fulfill({ contentType: "text/html", body: "<html></html>" }),
  );
  await page.goto("/download-test-page");
});

test("downloads 5 MB ranges and assembles the exact file", async ({ page }) => {
  const body = Buffer.alloc(12_300_001);
  for (let index = 0; index < body.length; index++) body[index] = index % 251;
  const requests: string[] = [];
  await page.route(`**${resourceUrl}`, async (route) => {
    const range = route.request().headers().range;
    requests.push(range);
    const [, startText, endText] = range.match(/^bytes=(\d+)-(\d+)$/)!;
    const start = Number(startText);
    const end = Math.min(Number(endText), body.length - 1);
    await route.fulfill({
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end}/${body.length}`,
        ETag: '"test-version"',
      },
      body: body.subarray(start, end + 1),
    });
  });

  const result = await download(page, 5_000_000);
  expect(result.error).toBe("");
  expect(result.status).toBe(200);
  expect(result.length).toBe(body.length);
  expect(result.contentLength).toBe(String(body.length));
  expect(result.contentRange).toBeNull();
  expect(result.hash).toBe(createHash("sha256").update(body).digest("hex"));
  expect(requests).toEqual([
    "bytes=0-4999999",
    "bytes=5000000-9999999",
    "bytes=10000000-12300000",
  ]);
  expect(result.progress.at(-1)).toBe(1);
  expect(result.progress.slice(0, -1).every((value) => value < 1)).toBe(true);
  expect(result.progress).toEqual([...result.progress].sort((a, b) => a - b));
});

test("uses the full response when the server ignores Range", async ({
  page,
}) => {
  let requests = 0;
  await page.route(`**${resourceUrl}`, (route) => {
    requests++;
    return route.fulfill({ body: "complete resource" });
  });
  const result = await download(page);
  expect(result.error).toBe("");
  expect(result.length).toBe(17);
  expect(requests).toBe(1);
});

test("falls back to a full GET when Content-Range is unavailable", async ({
  page,
}) => {
  const requests: (string | undefined)[] = [];
  await page.route(`**${resourceUrl}`, (route) => {
    const range = route.request().headers().range;
    requests.push(range);
    return route.fulfill({
      status: range ? 206 : 200,
      body: range ? "abcd" : "abcdefgh",
    });
  });
  const result = await download(page);
  expect(result.error).toBe("");
  expect(result.length).toBe(8);
  expect(requests).toEqual(["bytes=0-3", undefined]);
});

test("retries only the failed range", async ({ page }) => {
  const requests: string[] = [];
  await page.route(`**${resourceUrl}`, (route) => {
    const range = route.request().headers().range;
    requests.push(range);
    if (requests.length === 2) return route.fulfill({ status: 503 });
    const start = range === "bytes=0-3" ? 0 : 4;
    return route.fulfill({
      status: 206,
      headers: { "Content-Range": `bytes ${start}-${start + 3}/8` },
      body: start === 0 ? "abcd" : "efgh",
    });
  });
  const result = await download(page);
  expect(result.error).toBe("");
  expect(result.length).toBe(8);
  expect(requests).toEqual(["bytes=0-3", "bytes=4-7", "bytes=4-7"]);
});

for (const fault of ["offset", "truncated", "version"] as const) {
  test(`rejects a ${fault} error instead of assembling corrupt data`, async ({
    page,
  }) => {
    await page.route(`**${resourceUrl}`, (route) => {
      const second = route.request().headers().range === "bytes=4-7";
      const start = second ? (fault === "offset" ? 0 : 4) : 0;
      return route.fulfill({
        status: 206,
        headers: {
          "Content-Range": `bytes ${start}-${start + 3}/8`,
          ETag: fault === "version" && second ? '"v2"' : '"v1"',
        },
        body: fault === "truncated" && second ? "ef" : "abcd",
      });
    });
    const result = await download(page);
    expect(result.error).toContain(
      fault === "version" ? "资源已更新" : "分段内容不完整",
    );
    expect(result.progress).not.toContain(1);
  });
}

test("times out reading a range body and stops retrying after cancellation", async ({
  page,
}) => {
  const result = await page.evaluate(async () => {
    const modulePath = "/src/infra/pfetch.ts";
    const { pfetch } = await import(modulePath);
    const fetchOriginal = window.fetch;
    const requests: string[] = [];
    const controller = new AbortController();
    window.fetch = async (_input, init) => {
      requests.push(new Headers(init?.headers).get("range")!);
      return new Response(
        new ReadableStream({
          start(stream) {
            stream.enqueue(new Uint8Array([1]));
            init?.signal?.addEventListener("abort", () => {
              stream.error(new DOMException("Aborted", "AbortError"));
            });
          },
        }),
        { status: 206, headers: { "Content-Range": "bytes 0-3/8" } },
      );
    };
    let timeoutError = "";
    let cancelError = "";
    try {
      try {
        await pfetch("/test", { chunkSize: 4, timeoutMs: 30 });
      } catch (error) {
        timeoutError = (error as Error).message;
      }
      setTimeout(() => controller.abort(), 10);
      try {
        await pfetch("/test", {
          chunkSize: 4,
          init: { signal: controller.signal },
        });
      } catch (error) {
        cancelError = (error as Error).message;
      }
    } finally {
      window.fetch = fetchOriginal;
    }
    return { requests, timeoutError, cancelError };
  });
  expect(result.timeoutError).toContain("超时或已取消");
  expect(result.cancelError).toContain("超时或已取消");
  expect(result.requests).toEqual(Array(4).fill("bytes=0-3"));
});

const versionUrl = "**/ygopro-super-pre/data/version.txt";
const releaseUrl = "**/cards.cdb";
const preReleaseUrl = /\/test-release\.cdb(?:\?.*)?$/;
const startButton = (page: Page) =>
  page.getByRole("button", { name: /开始游戏/ });
const modified = "Mon, 01 Jun 2026 08:00:00 GMT";

function databaseHeaders(etag: string) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Range, ETag",
    ETag: etag,
    "Last-Modified": modified,
  };
}

function fulfillRange(route: Route, body: Buffer, etag = '"v1"') {
  const range = route.request().headers().range;
  const [, startText, endText] = range.match(/^bytes=(\d+)-(\d+)$/)!;
  const start = Number(startText);
  const end = Math.min(Number(endText), body.length - 1);
  return route.fulfill({
    status: 206,
    headers: {
      ...databaseHeaders(etag),
      "Content-Range": `bytes ${start}-${end}/${body.length}`,
    },
    body: body.subarray(start, end + 1),
  });
}

async function cardName(page: Page, id = 123) {
  return page.evaluate(async (id) => {
    const modulePath = "/src/api/cards.ts";
    const { fetchCard } = await import(modulePath);
    return fetchCard(id).text.name;
  }, id);
}

async function releaseCache(page: Page, expire = false) {
  return page.evaluate(async (expire) => {
    const configPath = "/src/config/index.ts";
    const storagePath = "/node_modules/idb-keyval/dist/index.js";
    const { useConfig } = await import(configPath);
    const { get, set } = await import(storagePath);
    const key = "neos-replay-resource-v1:" + useConfig().releaseResource.cdb;
    const record = await get(key);
    if (expire) await set(key, { ...record, savedAt: 0 });
    const { etag, lastModified, savedAt } = record;
    return { etag, lastModified, savedAt };
  }, expire);
}

test.describe("same-origin CDN proxy", () => {
  const path = "/cdn/ygopro-database/zh-CN/cards.cdb";
  const raw = "https://sapi.moecube.com:444" + path;

  test.beforeEach(async ({ page }) => {
    await page.evaluate(async () => {
      const configPath = "/src/config/env.ts";
      const { envConfig } = await import(configPath);
      envConfig.cdnProxyPath = "/cdn";
    });
  });

  test("reports progress from decoded bytes without sending Range", async ({
    page,
  }) => {
    const result = await page.evaluate(async (raw) => {
      const modulePath = "/src/infra/cdnProxy.ts";
      const { fetchCdnResource } = await import(modulePath);
      const original = window.fetch;
      const requests: (string | null)[][] = [];
      const progress: number[] = [];
      window.fetch = async (input, init) => {
        const request = new Request(input, init);
        requests.push([request.url, request.headers.get("range")]);
        // 模拟浏览器已经解压的两段正文，保留压缩传输时的响应头。
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(1024));
              controller.enqueue(new Uint8Array(3072));
              controller.close();
            },
          }),
          {
            headers: {
              "Content-Encoding": "br",
              "Content-Length": "512",
              "X-Uncompressed-Content-Length": "4096",
              "X-Neos-Cdn-Proxy": "1",
            },
          },
        );
      };

      try {
        const response = await fetchCdnResource(raw, {
          chunkSize: 5_000_000,
          progressCallback: (value: number) => progress.push(value),
        });
        return {
          requests,
          progress,
          length: (await response.arrayBuffer()).byteLength,
        };
      } finally {
        window.fetch = original;
      }
    }, raw);
    expect(result.requests).toEqual([[new URL(path, page.url()).href, null]]);
    expect(result.progress).toEqual([0.25, 0.99, 1]);
    expect(result.length).toBe(4096);
  });

  test("an unmarked SPA response falls back to upstream 5 MB ranges for the session", async ({
    page,
  }) => {
    const body = Buffer.alloc(5_000_003, 42);
    const requests: (string | undefined)[][] = [];
    const proxy = new URL(path, page.url()).href;
    await page.route(releaseUrl, async (route) => {
      const request = route.request();
      requests.push([request.url(), request.headers().range]);
      if (request.url() === proxy)
        return route.fulfill({
          contentType: "text/html",
          body: "<html></html>",
        });
      if (!request.headers().range) return route.abort();
      return fulfillRange(route, body);
    });
    const results = await page.evaluate(async (raw) => {
      const modulePath = "/src/infra/cdnProxy.ts";
      const { fetchCdnResource } = await import(modulePath);
      const results = [];
      for (let i = 0; i < 2; i++) {
        const progress: number[] = [];
        const response = await fetchCdnResource(raw, {
          chunkSize: 5_000_000,
          progressCallback: (value: number) => progress.push(value),
        });
        const bytes = new Uint8Array(await response.arrayBuffer());
        results.push({
          length: bytes.length,
          last: bytes.at(-1),
          completed: progress.filter((value) => value === 1).length,
        });
      }
      return results;
    }, raw);
    expect(results).toEqual(
      Array(2).fill({ length: body.length, last: 42, completed: 1 }),
    );
    expect(requests).toEqual([
      [proxy, undefined],
      [raw, "bytes=0-4999999"],
      [raw, "bytes=5000000-5000002"],
      [raw, "bytes=0-4999999"],
      [raw, "bytes=5000000-5000002"],
    ]);
  });
});

test.describe("home resource loading", () => {
  let preRelease: Buffer;
  let release: Buffer;
  let updated: Buffer;
  let largeRelease: Buffer;
  let missingTable: Buffer;

  test.beforeAll(async () => {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.run("CREATE TABLE datas (id INTEGER, type INTEGER)");
    missingTable = Buffer.from(db.export());
    db.run(
      "CREATE TABLE texts (id INTEGER, name TEXT, desc TEXT); INSERT INTO datas VALUES (123, 1); INSERT INTO texts VALUES (123, '分段下载测试', '');",
    );
    release = Buffer.from(db.export());
    db.run("UPDATE texts SET name = '更新后的卡片'");
    updated = Buffer.from(db.export());
    db.run(
      "UPDATE datas SET id = 456; UPDATE texts SET id = 456, name = '超先行测试'",
    );
    preRelease = Buffer.from(db.export());
    db.close();
    const large = new SQL.Database(new Uint8Array(release));
    large.run(
      "CREATE TABLE padding (data BLOB); INSERT INTO padding VALUES (zeroblob(7000000));",
    );
    largeRelease = Buffer.from(large.export());
    large.close();
    const original = new SQL.Database(new Uint8Array(release));
    try {
      expect(original.exec("PRAGMA quick_check(1)")[0].values).toEqual([
        ["ok"],
      ]);
    } finally {
      original.close();
    }
  });

  test.beforeEach(async ({ page }) => {
    await page.evaluate(async () => {
      const modulePath = "/src/api/cookies.ts";
      const { setCookie, CookieKeys } = await import(modulePath);
      setCookie(
        CookieKeys.USER,
        JSON.stringify({ id: 123, username: "download-test" }),
      );
    });
    await page.route(versionUrl, (route) =>
      route.fulfill({ body: "1792173550" }),
    );
    await page.route(preReleaseUrl, (route) =>
      route.fulfill({ body: preRelease }),
    );
    await page.route(releaseUrl, (route) => fulfillRange(route, release));
    await page.route("**/*.conf", (route) => route.fulfill({ body: "" }));
    await page.route(/\/test-release-v2\.json(?:\?.*)?$/, (route) =>
      route.fulfill({ json: [{ id: 456 }] }),
    );
    await page.route("**/api/mdpro3/**", (route) =>
      route.fulfill({ json: { code: 0, data: { total: 0, records: [] } } }),
    );
  });

  test("downloads only the release database in 5 MB ranges", async ({
    page,
  }) => {
    const ranges: string[] = [];
    const small: (string | undefined)[] = [];
    await page.route(releaseUrl, (route) => {
      ranges.push(route.request().headers().range);
      return fulfillRange(route, largeRelease);
    });
    await page.route(preReleaseUrl, (route) => {
      small.push(route.request().headers().range);
      return route.fulfill({ body: preRelease });
    });
    await page.goto("/");
    await waitForResources(page);
    expect(await cardName(page)).toBe("分段下载测试");
    expect(ranges).toEqual([
      "bytes=0-4999999",
      `bytes=5000000-${largeRelease.length - 1}`,
    ]);
    expect(small).toEqual([undefined]);
  });

  test("the home button stays usable and reports weighted card download progress", async ({
    page,
  }) => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const ranges: string[] = [];
    try {
      await page.route(releaseUrl, async (route) => {
        ranges.push(route.request().headers().range);
        await (ranges.length === 1 ? first : second).promise;
        await fulfillRange(route, largeRelease);
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      const start = startButton(page);
      await expect(start).toBeEnabled();
      await expect(start).toContainText(/\D14%$/);
      expect(ranges).toEqual(["bytes=0-4999999"]);
      first.resolve();
      await expect.poll(() => ranges.length).toBe(2);
      const afterFirst = Math.floor(
        (0.15 + 0.85 * (5_000_000 / largeRelease.length)) * 95,
      );
      await expect(start).toContainText(afterFirst + "%");
      await expect(start).toBeEnabled();
      second.resolve();
      await waitForResources(page);
      await expect(start).not.toContainText("%");
    } finally {
      first.resolve();
      second.resolve();
    }
  });

  test("starts the release database and SQL while the version is pending", async ({
    page,
  }) => {
    const version = Promise.withResolvers<void>();
    const requested = page.waitForRequest(versionUrl);
    const seen: string[] = [];
    page.on("request", (request) => {
      if (request.resourceType() === "fetch")
        seen.push(new URL(request.url()).pathname.split("/").pop()!);
    });
    try {
      await page.route(versionUrl, async (route) => {
        await version.promise;
        await route.fulfill({ body: "1792173550" });
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await requested;
      await expect
        .poll(() => seen, { timeout: 4000 })
        .toEqual(
          expect.arrayContaining([
            "version.txt",
            "cards.cdb",
            "sql-wasm.wasm",
            "lflist.conf",
            "strings.conf",
          ]),
        );
      expect(seen).not.toContain("test-release.cdb");
      expect(seen).not.toContain("test-release-v2.json");
      version.resolve();
      await waitForResources(page);
      expect(seen.filter((name) => name === "version.txt")).toHaveLength(1);
    } finally {
      version.resolve();
    }
  });

  test("a failed first download can be retried with SQL already initialized", async ({
    page,
  }) => {
    let attempts = 0;
    let wasm = 0;
    let versions = 0;
    const first = Promise.withResolvers<void>();
    const retry = Promise.withResolvers<void>();
    page.on("request", (request) => {
      if (request.url().endsWith("/sql-wasm.wasm")) wasm++;
      if (request.url().endsWith("/version.txt")) versions++;
    });
    try {
      await page.route(releaseUrl, async (route) => {
        if (++attempts === 1) {
          await first.promise;
          return route.fulfill({ body: "invalid" });
        }
        await retry.promise;
        await fulfillRange(route, release);
      });
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(startButton(page)).toContainText(/\D14%$/);
      first.resolve();
      await expect(page.getByTestId("connection-status")).toContainText(
        "卡片数据库格式无效",
      );
      await expect(startButton(page)).toBeEnabled();
      await page.getByRole("button", { name: "重新加载资源" }).click();
      await expect(startButton(page)).toContainText(/\D14%$/);
      retry.resolve();
      await waitForResources(page);
      expect([attempts, wasm, versions]).toEqual([2, 1, 1]);
    } finally {
      first.resolve();
      retry.resolve();
    }
  });

  async function primeExpiredCache(page: Page) {
    await page.goto("/");
    await waitForResources(page);
    expect(await releaseCache(page, true)).toMatchObject({
      etag: '"v1"',
      lastModified: modified,
    });
  }

  test("opens the cached database during HEAD and renews it without a GET", async ({
    page,
  }) => {
    await primeExpiredCache(page);
    const head = Promise.withResolvers<void>();
    const requests: string[] = [];
    try {
      await page.route(releaseUrl, async (route) => {
        requests.push(route.request().method());
        await head.promise;
        await route.fulfill({
          headers: {
            ...databaseHeaders('"v1"'),
            "Content-Length": String(release.length),
          },
        });
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForResources(page);
      expect(await cardName(page)).toBe("分段下载测试");
      await expect.poll(() => requests).toEqual(["HEAD"]);
      expect((await releaseCache(page)).savedAt).toBe(0);
      head.resolve();
      await expect
        .poll(async () => (await releaseCache(page)).savedAt)
        .toBeGreaterThan(0);
      expect(requests).toEqual(["HEAD"]);
    } finally {
      head.resolve();
    }
  });

  test("keeps the current database after a background update and uses the new one on reload", async ({
    page,
  }) => {
    await primeExpiredCache(page);
    const download = Promise.withResolvers<void>();
    const requests: string[] = [];
    try {
      await page.route(releaseUrl, async (route) => {
        const method = route.request().method();
        requests.push(method);
        if (method === "HEAD")
          return route.fulfill({
            headers: {
              ...databaseHeaders('"v2"'),
              "Content-Length": String(updated.length),
            },
          });
        await download.promise;
        await fulfillRange(route, updated, '"v2"');
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect.poll(() => requests).toEqual(["HEAD", "GET"]);
      await waitForResources(page);
      expect(await cardName(page)).toBe("分段下载测试");
      expect((await releaseCache(page)).savedAt).toBe(0);
      download.resolve();
      await expect
        .poll(async () => (await releaseCache(page)).etag)
        .toBe('"v2"');
      expect(await cardName(page)).toBe("分段下载测试");
      expect(await cardName(page, 456)).toBe("超先行测试");
      await page.reload();
      await waitForResources(page);
      expect(await cardName(page)).toBe("更新后的卡片");
      expect(requests).toEqual(["HEAD", "GET"]);
    } finally {
      download.resolve();
    }
  });

  test("rejects an incomplete SQLite update without replacing or renewing the old database", async ({
    page,
  }) => {
    await primeExpiredCache(page);
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    const requests: string[] = [];
    await page.route(releaseUrl, async (route) => {
      requests.push(route.request().method());
      if (route.request().method() === "HEAD")
        return route.fulfill({ status: 405 });
      await fulfillRange(route, missingTable, '"broken"');
    });
    await page.reload();
    await waitForResources(page);
    await expect.poll(() => requests).toEqual(["HEAD", "GET"]);
    await expect
      .poll(async () => {
        // 复用同一条后台任务；只有上次校验失败并清理后才能再次请求。
        await page.evaluate(async () => {
          const configPath = "/src/config/index.ts";
          const cachePath = "/src/infra/resourceCache.ts";
          const { useConfig } = await import(configPath);
          const { cachedBinary } = await import(cachePath);
          await cachedBinary(useConfig().releaseResource.cdb, {
            staleWhileRevalidate: true,
            chunkSize: 5_000_000,
            validate: (bytes: ArrayBuffer, source: string) => {
              if (source === "download") throw new Error("无效的卡库");
            },
          });
        });
        return requests.length;
      })
      .toBeGreaterThan(2);
    expect(await cardName(page)).toBe("分段下载测试");
    expect(await releaseCache(page)).toMatchObject({
      etag: '"v1"',
      savedAt: 0,
    });
    expect(errors).toEqual([]);
  });
});

async function databaseRoutes(page: Page) {
  const state = {
    mismatch: false as false | "length" | "etag" | "modified",
    recovery: "http" as
      | "http"
      | "truncated"
      | "emptyDatabase"
      | "missingColumn"
      | "ok",
  };
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(
    "CREATE TABLE datas (id INTEGER, type INTEGER, alias INTEGER DEFAULT 0, setcode INTEGER DEFAULT 0); CREATE TABLE texts (id INTEGER, name TEXT, desc TEXT);",
  );
  const preRelease = Buffer.from(db.export());
  db.run(
    "INSERT INTO datas (id,type) VALUES (123, 1); INSERT INTO texts VALUES (123, '分段下载测试', '卡库初始化成功'); ALTER TABLE datas DROP COLUMN setcode;",
  );
  const missingColumn = Buffer.from(db.export());
  db.run(
    "ALTER TABLE datas ADD COLUMN setcode INTEGER DEFAULT 0; CREATE TABLE padding (data BLOB); INSERT INTO padding VALUES (zeroblob(5100000));",
  );
  const release = Buffer.from(db.export());
  db.run("UPDATE texts SET name = '旧版下载测试'");
  const stale = Buffer.from(db.export());
  db.run("INSERT INTO padding VALUES (zeroblob(8192))");
  const longer = Buffer.from(db.export());
  db.close();
  const requests: { file: string; range?: string; url: string }[] = [];
  await page.route("**/ygopro-super-pre/data/version.txt", (route) =>
    route.fulfill({ body: "1792173550" }),
  );
  await page.route(/\.cdb(?:\?.*)?$/, (route) => {
    const url = route.request().url();
    const file = new URL(url).pathname.split("/").pop()!;
    if (route.request().method() === "HEAD")
      return route.fulfill({ status: 405 });
    const range = route.request().headers().range;
    requests.push({ file, range, url });
    if (!range) {
      if (file !== "cards.cdb") {
        return route.fulfill({
          body: preRelease,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      }
      if (state.recovery === "http") return route.fulfill({ status: 503 });
      const body = {
        emptyDatabase: preRelease,
        missingColumn,
        ok: release,
        truncated: release.subarray(0, -4096),
      }[state.recovery];
      return route.fulfill({
        body,
        headers: { "Access-Control-Allow-Origin": "*" },
      });
    }
    const [, startText, endText] = range.match(/^bytes=(\d+)-(\d+)$/)!;
    const start = Number(startText);
    const outdated = file === "cards.cdb" && start === 0 && state.mismatch;
    const body =
      file !== "cards.cdb"
        ? preRelease
        : outdated === "length"
        ? longer
        : outdated
        ? stale
        : release;
    const end = Math.min(Number(endText), body.length - 1);
    return route.fulfill({
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end}/${body.length}`,
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Range, ETag, Last-Modified",
        ETag: outdated === "etag" ? '"v1"' : '"v2"',
        "Last-Modified":
          outdated === "modified"
            ? "Sun, 01 Nov 2026 00:00:00 GMT"
            : "Mon, 02 Nov 2026 00:00:00 GMT",
      },
      body: body.subarray(start, end + 1),
    });
  });
  await page.route("**/*.conf", (route) => route.fulfill({ body: "" }));
  await page.route(/\/test-release-v2\.json(?:\?.*)?$/, (route) =>
    route.fulfill({ json: [] }),
  );
  await page.route("**/api/mdpro3/deck/list?*", (route) =>
    route.fulfill({ json: { code: 0, data: { total: 0, records: [] } } }),
  );
  await page.route(/\/\d+\.(webp|jpg)$/, (route) =>
    route.fulfill({ path: "neos-assets/card_back.webp" }),
  );
  return { state, requests, release };
}

test("starts the release download before the prerelease version resolves", async ({
  page,
}) => {
  const { requests } = await databaseRoutes(page);
  const version = Promise.withResolvers<void>();
  await page.route("**/version.txt", async (route) => {
    await version.promise;
    await route.fallback();
  });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await expect
    .poll(() => requests.some(({ file }) => file === "cards.cdb"))
    .toBe(true);
  expect(requests.some(({ file }) => file === "test-release.cdb")).toBe(false);
  expect((await initializationState(page)).ready).toBe(false);
  version.resolve();
  await expect
    .poll(async () => (await initializationState(page)).ready)
    .toBe(true);
  expect(
    requests.find(({ file }) => file === "test-release.cdb")?.url,
  ).toContain("?v=1792173550");
});

test("card database and configuration requests use the mirror selected by the active environment", async ({
  page,
}) => {
  const { requests } = await databaseRoutes(page);
  const source = new URL(config.releaseResource.cdb).origin;
  const target = "https://test-mirror.example.test";
  const resourceMirrors = { [source + "/"]: target + "/" };
  await page.route("**/neos.config.json*", (route) =>
    route.fulfill({
      contentType: "application/javascript",
      body: "export default " + JSON.stringify({ ...config, resourceMirrors }),
    }),
  );
  const paths = new Set<string>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === target) paths.add(url.pathname + url.search);
  });
  await page.route(source + "/**", (route) => route.abort("failed"));
  await page.goto("/match");
  await expect
    .poll(async () => (await initializationState(page)).ready)
    .toBe(true);
  expect(requests).toHaveLength(3);
  for (const { url } of requests) expect(new URL(url).origin).toBe(target);
  for (const url of [
    config.stringsUrl,
    config.releaseResource.lflist,
    config.env408Resource.lflist,
    config.preReleaseResource.version,
    config.preReleaseResource.config + "?v=1792173550",
  ]) {
    const { pathname, search } = new URL(url);
    expect(paths.has(pathname + search)).toBe(true);
  }
});

test("a cold lobby can initialize and search with the primary card CDN offline", async ({
  page,
}) => {
  const { requests } = await databaseRoutes(page);
  const source = new URL(config.releaseResource.cdb).origin;
  await page.route(source + "/**", (route) => route.abort("failed"));
  await page.goto("/match");
  await expect
    .poll(async () => (await initializationState(page)).ready)
    .toBe(true);
  expect(requests).toHaveLength(3);
  for (const { url } of requests)
    expect(new URL(url).origin).toBe("https://cdncf.moecube.com");
  await searchReleaseCard(page);
  await page.reload();
  await expect
    .poll(async () => (await initializationState(page)).ready)
    .toBe(true);
  expect(requests).toHaveLength(3);
});

test("neither MC queue accepts a match before recovery, and recovery never queues automatically", async ({
  page,
}) => {
  const { state } = await databaseRoutes(page);
  state.mismatch = "etag";
  const queues: string[] = [];
  await page.route("**/accounts/authUser", (route) =>
    route.fulfill({ json: { u16Secret: 123 } }),
  );
  await page.route("**/ygopro/match?*", (route) => {
    queues.push(new URL(route.request().url()).searchParams.get("arena")!);
    return route.fulfill({ status: 503 });
  });
  const login = Buffer.from(
    "id=42&external_id=42&username=Test&token=fixture",
  ).toString("base64");
  await page.goto("/match/?sso=" + encodeURIComponent(login));
  const retry = page.getByRole("button", { name: "重新加载资源" });
  await expect(retry).toBeVisible();
  const athletic = page.getByRole("button", { name: /MC竞技匹配/ });
  const entertain = page.getByRole("button", { name: /MC娱乐匹配/ });
  for (const button of [athletic, entertain]) {
    await expect(button).toBeDisabled();
    await button.evaluate((element: HTMLButtonElement) => element.click());
  }
  expect(queues).toEqual([]);
  state.mismatch = false;
  await retry.click();
  await expect(athletic).toBeEnabled();
  await expect(entertain).toBeEnabled();
  expect(queues).toEqual([]);
  await athletic.click();
  await expect.poll(() => queues).toEqual(["athletic"]);
  await entertain.click();
  await expect.poll(() => queues).toEqual(["athletic", "entertain"]);
});

test("initializes the app from release ranges and a complete prerelease database", async ({
  page,
}) => {
  const { requests, release } = await databaseRoutes(page);
  await page.goto("/");
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const modulePath = "/src/api/cards.ts";
        const { fetchCard } = await import(modulePath);
        return fetchCard(123).text.name;
      }),
    )
    .toBe("分段下载测试");
  expect(
    requests
      .filter(({ file }) => file === "cards.cdb")
      .map(({ range }) => range),
  ).toEqual(["bytes=0-4999999", `bytes=5000000-${release.length - 1}`]);
  expect(
    requests
      .filter(({ file }) => file === "test-release.cdb")
      .map(({ range }) => range),
  ).toEqual([undefined]);
});

async function waitForResources(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const { initStore } = await import("/src/stores/index.ts");
        return initStore.ready;
      }),
    )
    .toBe(true);
}

async function initializationState(page: Page) {
  return page.evaluate(async () => {
    const { initStore } = await import("/src/stores/index.ts");
    const { useConfig } = await import("/src/config/index.ts");
    const key = "neos-replay-resource-v1:" + useConfig().releaseResource.cdb;
    const cached = await new Promise<ArrayBuffer | undefined>(
      (resolve, reject) => {
        const open = indexedDB.open("keyval-store");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const get = db.transaction("keyval").objectStore("keyval").get(key);
          get.onsuccess = () => resolve(get.result?.bytes);
          get.onerror = () => reject(get.error);
          db.close();
        };
      },
    );
    return {
      ready: initStore.ready,
      progress: initStore.sqlite.progress,
      cached: cached
        ? Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", cached)),
          )
        : null,
    };
  });
}

async function searchReleaseCard(page: Page) {
  await page.getByRole("button", { name: "卡组编辑" }).click();
  const search = page.getByTestId("deck-search-input");
  await search.fill("分段下载测试");
  await search.press("Enter");
  const card = page.locator(
    '[data-card-source="search"][data-card-code="123"]',
  );
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeInViewport();
}

for (const field of ["length", "etag", "modified"] as const) {
  test(`automatically replaces conflicting ${field} ranges with one complete database`, async ({
    page,
  }) => {
    const { state, requests, release } = await databaseRoutes(page);
    state.mismatch = field;
    state.recovery = "ok";
    await page.goto("/match");
    await expect
      .poll(() => initializationState(page))
      .toEqual({
        ready: true,
        progress: 1,
        cached: Array.from(createHash("sha256").update(release).digest()),
      });
    await expect(page.getByTestId("connection-status")).toHaveCount(0);
    const calls = requests.filter(({ file }) => file === "cards.cdb");
    expect(calls).toHaveLength(3);
    expect(calls[0].range).toBe("bytes=0-4999999");
    expect(calls[1].range).toMatch(/^bytes=5000000-/);
    expect(calls[1].url).toBe(calls[0].url);
    expect(calls[2].range).toBeUndefined();
    expect(new URL(calls[2].url).searchParams.get("retry")).toBeTruthy();
    await searchReleaseCard(page);
  });
}

for (const invalid of ["emptyDatabase", "missingColumn"] as const) {
  test(`rejects a complete SQLite response that cannot supply searchable cards (${invalid})`, async ({
    page,
  }) => {
    const { state, requests } = await databaseRoutes(page);
    state.mismatch = "modified";
    state.recovery = invalid;
    await page.goto("/match");
    await expect(page.getByTestId("connection-status")).toContainText(
      "下载期间资源已更新",
    );
    expect(await initializationState(page)).toEqual({
      ready: false,
      progress: 0,
      cached: null,
    });
    expect(requests.filter(({ file }) => file === "cards.cdb")).toHaveLength(3);
  });
}

test("keeps an expired complete database intact if the replacement is truncated", async ({
  page,
}) => {
  const { state, requests } = await databaseRoutes(page);
  await page.goto("/match");
  await expect
    .poll(async () => (await initializationState(page)).ready)
    .toBe(true);
  const before = await initializationState(page);
  expect(before.cached).not.toBeNull();
  await page.clock.setFixedTime(new Date(Date.now() + 25 * 60 * 60 * 1000));
  state.mismatch = "etag";
  state.recovery = "truncated";
  for (const count of [1, 2]) {
    await page.reload();
    await expect
      .poll(
        () =>
          requests.filter(({ file, range }) => file === "cards.cdb" && !range)
            .length,
      )
      .toBe(count);
    await expect.poll(() => initializationState(page)).toEqual(before);
  }
  await searchReleaseCard(page);
});

for (const via of ["banner", "account menu"]) {
  test(`recovers from stale ranges via the ${via} without a refresh`, async ({
    page,
    context,
  }, info) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.setViewportSize({ width: 390, height: 844 });
    const { state, requests, release } = await databaseRoutes(page);
    state.mismatch = "etag";
    state.recovery = via === "banner" ? "http" : "truncated";
    await page.addInitScript(() => {
      const fetch = window.fetch;
      window.fetch = (input, init) => {
        if (String(input).includes("/cards.cdb") && init?.cache !== "no-store")
          throw new Error("Database range could reuse stale HTTP cache");
        return fetch(input, init);
      };
    });
    let navigations = 0;
    page.on("request", (request) => {
      if (request.isNavigationRequest()) navigations++;
    });
    await page.goto("/match");
    const banner = page.getByTestId("connection-status");
    const retry = banner.getByRole("button", { name: "重新加载资源" });
    const failed = { ready: false, progress: 0, cached: null };
    const ranges = () =>
      requests
        .filter(({ file }) => file === "cards.cdb")
        .map(({ range }) => range);
    const attempt = [
      "bytes=0-4999999",
      `bytes=5000000-${release.length - 1}`,
      undefined,
    ];
    const expectFailure = async (count: number) => {
      await expect.poll(() => ranges().length).toBe(3 * count);
      await expect(banner).toHaveCount(1);
      await expect(banner).toContainText("下载期间资源已更新");
      expect(await initializationState(page)).toEqual(failed);
    };
    await expectFailure(1);
    await banner.getByRole("button", { name: "复制诊断编号" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(await banner.locator("code").innerText());
    await retry.click();
    await expectFailure(2);
    await retry.click();
    await expectFailure(3);
    await expect(page.getByTestId("site-entrance")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("failure.png") });
    const retryFromMenu = async () => {
      await banner.getByRole("button", { name: "知道了" }).click();
      await expect(banner).toHaveCount(0);
      expect(await initializationState(page)).toEqual(failed);
      await page.getByTestId("match-mode-appearance").click();
      await expect(page.getByTestId("sleeve-slot-meMain")).toBeVisible();
      await page.getByRole("button", { name: "完成" }).click();
      await page.getByRole("button", { name: "账号菜单" }).click();
      const action = page.getByRole("menuitem", { name: "重新加载资源" });
      await expect(action).toBeVisible();
      await expect(banner).toHaveCount(0);
      await page.screenshot({ path: info.outputPath("menu.png") });
      await action.click();
    };
    if (via === "account menu") {
      await retryFromMenu();
      await expectFailure(4);
    }
    state.recovery = "ok";
    if (via === "account menu") await retryFromMenu();
    else await retry.click();
    await expect
      .poll(() => initializationState(page))
      .toEqual({
        ready: true,
        progress: 1,
        cached: Array.from(createHash("sha256").update(release).digest()),
      });
    await expect(banner).toHaveCount(0);
    expect(ranges()).toEqual(
      Array(via === "account menu" ? 5 : 4)
        .fill(attempt)
        .flat(),
    );
    expect(
      requests.filter(({ file }) => file === "test-release.cdb"),
    ).toHaveLength(1);
    await searchReleaseCard(page);
    expect(navigations).toBe(1);
    await page.screenshot({ path: info.outputPath("search.png") });
  });
}

test("waits for the pending database before offering a retry after a WASM failure", async ({
  page,
}) => {
  const { requests } = await databaseRoutes(page);
  await page.route("**/sql-wasm.wasm", (route) =>
    route.fulfill({ status: 503 }),
  );
  const pending = Promise.withResolvers<void>();
  await page.route(/\/test-release\.cdb\?/, async (route) => {
    await pending.promise;
    await route.fallback();
  });
  await page.goto("/match");
  // The release database has finished downloading, while the prerelease request is still outstanding.
  await expect
    .poll(() => requests.filter(({ file }) => file === "cards.cdb").length)
    .toBe(2);
  const banner = page.getByTestId("connection-status");
  await expect(banner).toHaveCount(0);
  pending.resolve();
  await expect(banner).toContainText("HTTP 503");
  expect((await initializationState(page)).progress).toBe(0);
  await page.unroute("**/sql-wasm.wasm");
  await banner.getByRole("button", { name: "重新加载资源" }).click();
  await expect
    .poll(async () => (await initializationState(page)).ready)
    .toBe(true);
  expect(requests).toHaveLength(3);
});

test("a failed room initialization can be dismissed and retried without a second connection error", async ({
  page,
}) => {
  const { state } = await databaseRoutes(page);
  state.mismatch = "etag";
  await page.goto("/match");
  const banner = page.getByTestId("connection-status");
  const dismiss = banner.getByRole("button", { name: "知道了" });
  await dismiss.click();
  await page.getByTestId("match-mode-custom-room").click();
  await page.getByTestId("match-modal-join").click();
  await expect(banner).toContainText("下载期间资源已更新");
  await expect(banner).toHaveAttribute("data-phase", "idle");
  await dismiss.click();
  await expect(banner).toHaveCount(0);
  await page.getByRole("dialog").getByRole("button", { name: "关闭" }).click();
  await expect(page.getByTestId("match-modal-join")).toBeHidden();
  state.mismatch = false;
  await page.getByRole("button", { name: "账号菜单" }).hover();
  await page.getByRole("menuitem", { name: "重新加载资源" }).click();
  await expect
    .poll(async () => (await initializationState(page)).ready)
    .toBe(true);
  await expect(banner).toHaveCount(0);
  await expect(page).toHaveURL(/\/match$/);
});

test("dismissing a resource failure keeps independent connection controls", async ({
  page,
}) => {
  const { state } = await databaseRoutes(page);
  state.mismatch = "etag";
  await page.goto("/match");
  const banner = page.getByTestId("connection-status");
  await expect(banner).toContainText("下载期间资源已更新");
  await page.evaluate(async () => {
    const { connectionStore } = await import("/src/stores/connectionStore.ts");
    connectionStore.set("error", "连接失败");
  });
  await banner.getByRole("button", { name: "知道了" }).click();
  await expect(banner).toHaveText(/连接失败/);
  await expect(banner.getByRole("button", { name: "返回重试" })).toBeVisible();
  await expect(banner.getByRole("button", { name: "知道了" })).toHaveCount(0);
  expect((await initializationState(page)).ready).toBe(false);
});

test("offline notices cannot dismiss a pending resource failure", async ({
  page,
  context,
}) => {
  const { state } = await databaseRoutes(page);
  state.mismatch = "etag";
  await page.goto("/match");
  const banner = page.getByTestId("connection-status");
  await expect(banner).toContainText("下载期间资源已更新");
  const id = await banner.locator("code").innerText();
  await context.setOffline(true);
  await expect(banner).toContainText("网络不可用");
  await expect(banner.locator("code")).toHaveCount(0);
  await expect(
    banner.getByRole("button", { name: /知道了|重新加载资源/ }),
  ).toHaveCount(0);
  await context.setOffline(false);
  await expect(banner).toContainText("下载期间资源已更新");
  await expect(banner.locator("code")).toHaveText(id);
  await banner.getByRole("button", { name: "知道了" }).click();
  await expect(banner).toHaveCount(0);
  await context.setOffline(true);
  await expect(banner).toContainText("网络不可用");
  await context.setOffline(false);
  await expect(banner).toHaveCount(0);
  expect((await initializationState(page)).ready).toBe(false);
});

test("keeps only the current replay ZIP and never falls back across builds", async ({
  page,
}) => {
  const load = (build: string) =>
    page.evaluate(
      async (path) => {
        const modulePath = "/src/infra/resourceCache.ts";
        const { cachedBinary } = await import(modulePath);
        const bytes = await cachedBinary(path, { cacheSlot: "replay-scripts" });
        return new TextDecoder().decode(bytes);
      },
      "/assets/" + build + "/script-zip/script.zip",
    );
  let online = true;
  await page.route("**/script-zip/script.zip", (route) =>
    online
      ? route.fulfill({
          body: new URL(route.request().url()).pathname.split("/")[2],
        })
      : route.fulfill({ status: 503 }),
  );
  expect(await load("first")).toBe("first");
  online = false;
  expect(await load("first")).toBe("first");
  await expect(load("second")).rejects.toThrow();
  online = true;
  expect(await load("second")).toBe("second");
  online = false;
  expect(await load("second")).toBe("second");
  await expect(load("first")).rejects.toThrow();
});
