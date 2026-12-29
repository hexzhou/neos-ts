import assert from "node:assert/strict";
import { test } from "node:test";
import { compileFunction } from "node:vm";

import { build } from "esbuild";
import { deflateSync, zipSync } from "fflate";

import {
  createLazyZipScriptReader,
  hasZipMagic,
  indexZipScripts,
  LazyZipScriptReader,
} from "../../src/api/ocgcore/lazyZipScriptReader.ts";
import { replayFixture } from "../helpers/codecFixtures.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function decodeText(result: string | Uint8Array | null | undefined) {
  if (result === null || result === undefined) return null;
  return typeof result === "string" ? result : decoder.decode(result);
}

/** 构造带 Data Descriptor（LFH bit 3 置位且 LFH 内长度字段为 0）的标准 ZIP。 */
function buildDataDescriptorZip(
  entries: Array<{ name: string; body: string; deflate: boolean }>,
): Uint8Array {
  const chunks: Uint8Array[] = [];
  const cdChunks: Uint8Array[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBytes = encoder.encode(item.name);
    const raw = encoder.encode(item.body);
    const compressed = item.deflate ? deflateSync(raw) : raw;
    const method = item.deflate ? 8 : 0;

    // Local File Header：bit 3 = 0x0008 (Data Descriptor)，compSize/uncompSize 均置 0。
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lfhView = new DataView(lfh.buffer);
    lfhView.setUint32(0, 0x04034b50, true);
    lfhView.setUint16(4, 20, true);
    lfhView.setUint16(6, 0x0808, true); // UTF-8 + Data Descriptor
    lfhView.setUint16(8, method, true);
    lfhView.setUint32(14, 0, true);
    lfhView.setUint32(18, 0, true);
    lfhView.setUint32(22, 0, true);
    lfhView.setUint16(26, nameBytes.length, true);
    lfhView.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    // Data Descriptor（含可选签名 0x08074b50）。
    const dd = new Uint8Array(16);
    const ddView = new DataView(dd.buffer);
    ddView.setUint32(0, 0x08074b50, true);
    ddView.setUint32(4, 0, true);
    ddView.setUint32(8, compressed.length, true);
    ddView.setUint32(12, raw.length, true);

    // Central Directory Header 保留真实 compSize / uncompSize。
    const cd = new Uint8Array(46 + nameBytes.length);
    const cdView = new DataView(cd.buffer);
    cdView.setUint32(0, 0x02014b50, true);
    cdView.setUint16(4, 20, true);
    cdView.setUint16(6, 20, true);
    cdView.setUint16(8, 0x0808, true);
    cdView.setUint16(10, method, true);
    cdView.setUint32(20, compressed.length, true);
    cdView.setUint32(24, raw.length, true);
    cdView.setUint16(28, nameBytes.length, true);
    cdView.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    chunks.push(lfh, compressed, dd);
    cdChunks.push(cd);
    offset += lfh.length + compressed.length + dd.length;
  }

  const cdOffset = offset;
  const cdSize = cdChunks.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, cdSize, true);
  eocdView.setUint32(16, cdOffset, true);

  const total = cdOffset + cdSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...chunks, ...cdChunks, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

/** 构造带 ZIP64 EOCD Locator、ZIP64 EOCD 与条目 ZIP64 Extra Field (0x0001) 的 ZIP。 */
function buildZip64Archive(name: string, body: string): Uint8Array {
  const nameBytes = encoder.encode(name);
  const raw = encoder.encode(body);
  const compressed = deflateSync(raw);

  // LFH 附带一段 4 字节自定义 extra，验证解压按 LFH extraLen 准确定位数据偏移。
  const lfhExtra = new Uint8Array([0x55, 0x54, 0x00, 0x00]);
  const lfh = new Uint8Array(30 + nameBytes.length + lfhExtra.length);
  const lfhView = new DataView(lfh.buffer);
  lfhView.setUint32(0, 0x04034b50, true);
  lfhView.setUint16(4, 45, true);
  lfhView.setUint16(8, 8, true);
  lfhView.setUint32(18, compressed.length, true);
  lfhView.setUint32(22, raw.length, true);
  lfhView.setUint16(26, nameBytes.length, true);
  lfhView.setUint16(28, lfhExtra.length, true);
  lfh.set(nameBytes, 30);
  lfh.set(lfhExtra, 30 + nameBytes.length);

  // ZIP64 extra field (headerId = 0x0001, uncompSize + compSize + localHeaderOffset = 24 bytes)。
  const zip64Extra = new Uint8Array(4 + 24);
  const extraView = new DataView(zip64Extra.buffer);
  extraView.setUint16(0, 0x0001, true);
  extraView.setUint16(2, 24, true);
  extraView.setBigUint64(4, BigInt(raw.length), true);
  extraView.setBigUint64(12, BigInt(compressed.length), true);
  extraView.setBigUint64(20, 0n, true);

  const cdOffset = lfh.length + compressed.length;
  const cd = new Uint8Array(46 + nameBytes.length + zip64Extra.length);
  const cdView = new DataView(cd.buffer);
  cdView.setUint32(0, 0x02014b50, true);
  cdView.setUint16(4, 45, true);
  cdView.setUint16(6, 45, true);
  cdView.setUint16(10, 8, true);
  cdView.setUint32(20, 0xffffffff, true);
  cdView.setUint32(24, 0xffffffff, true);
  cdView.setUint16(28, nameBytes.length, true);
  cdView.setUint16(30, zip64Extra.length, true);
  cdView.setUint32(42, 0xffffffff, true);
  cd.set(nameBytes, 46);
  cd.set(zip64Extra, 46 + nameBytes.length);

  const zip64EocdOffset = cdOffset + cd.length;
  const zip64Eocd = new Uint8Array(56);
  const z64View = new DataView(zip64Eocd.buffer);
  z64View.setUint32(0, 0x06064b50, true);
  z64View.setBigUint64(4, 44n, true);
  z64View.setUint16(12, 45, true);
  z64View.setUint16(14, 45, true);
  z64View.setBigUint64(24, 1n, true);
  z64View.setBigUint64(32, 1n, true);
  z64View.setBigUint64(40, BigInt(cd.length), true);
  z64View.setBigUint64(48, BigInt(cdOffset), true);

  const locator = new Uint8Array(20);
  const locView = new DataView(locator.buffer);
  locView.setUint32(0, 0x07064b50, true);
  locView.setBigUint64(8, BigInt(zip64EocdOffset), true);
  locView.setUint32(16, 1, true);

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, 0xffff, true);
  eocdView.setUint16(10, 0xffff, true);
  eocdView.setUint32(12, 0xffffffff, true);
  eocdView.setUint32(16, 0xffffffff, true);

  const parts = [lfh, compressed, cd, zip64Eocd, locator, eocd];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

test("parses method 0 (store) and method 8 (deflate) ZIP entries on demand with prefix and case matching", () => {
  const archive = zipSync(
    {
      "script/c89631139.lua": [
        encoder.encode("-- Blue-Eyes stored script\n"),
        { level: 0 },
      ],
      "script/c46986414.lua": [
        encoder.encode("-- Dark Magician deflated script\n".repeat(20)),
        { level: 6 },
      ],
      "Script/Sub/Helper.LUA": [
        encoder.encode("-- Mixed case nested helper\n"),
        { level: 6 },
      ],
      "c10000.lua": [encoder.encode("-- Root level card\n"), { level: 6 }],
      "single/puzzle.lua": [encoder.encode("-- Single puzzle\n"), { level: 0 }],
      "script/empty.lua": [new Uint8Array(0), { level: 6 }],
      "README.txt": [encoder.encode("ignore non-lua"), { level: 0 }],
    },
    { comment: "neos script bundle" },
  );

  const index = indexZipScripts(archive);
  assert.equal(index.exactEntries.get("c89631139.lua")?.method, 0);
  assert.equal(index.exactEntries.get("c46986414.lua")?.method, 8);
  assert.equal(index.exactEntries.has("README.txt"), false);

  const decompressedPaths: string[] = [];
  const read = createLazyZipScriptReader([archive], {
    onDecompress: (_entry, path) => decompressedPaths.push(path),
  });

  // 索引阶段未触发任何文件解压。
  assert.equal(decompressedPaths.length, 0);

  // method 0 读取与多前缀/反斜杠兼容。
  assert.equal(
    decodeText(read("./script/c89631139.lua")),
    "-- Blue-Eyes stored script\n",
  );
  assert.equal(
    decodeText(read("script\\c89631139.lua")),
    "-- Blue-Eyes stored script\n",
  );
  // 同一条目通过不同前缀访问应共享缓存，仅解压一次。
  assert.equal(decompressedPaths.length, 1);

  // method 8 Deflate 读取。
  assert.equal(
    decodeText(read("c46986414.lua")),
    "-- Dark Magician deflated script\n".repeat(20),
  );
  assert.equal(decompressedPaths.length, 2);

  // 大小写不敏感匹配与嵌套路径。
  assert.equal(
    decodeText(read("./script/sub/helper.lua")),
    "-- Mixed case nested helper\n",
  );
  assert.equal(
    decodeText(read("SCRIPT/SUB/HELPER.LUA")),
    "-- Mixed case nested helper\n",
  );
  assert.equal(decompressedPaths.length, 3);

  // 无 script/ 前缀根目录脚本、残局脚本、空脚本与非 lua 文件过滤。
  assert.equal(decodeText(read("./script/c10000.lua")), "-- Root level card\n");
  assert.equal(decodeText(read("./single/puzzle.lua")), "-- Single puzzle\n");
  assert.equal(decodeText(read("./script/empty.lua")), "");
  assert.equal(read("./script/README.txt"), null);
  assert.equal(read("./script/nonexistent.lua"), null);
});

test("maintains LRU cache eviction order and preserves multi-archive priority", () => {
  const zip1 = zipSync({
    "script/c1.lua": [encoder.encode("from zip1 c1"), { level: 6 }],
    "script/c2.lua": [encoder.encode("from zip1 c2"), { level: 6 }],
    "script/c3.lua": [encoder.encode("from zip1 c3"), { level: 6 }],
    "script/c4.lua": [encoder.encode("from zip1 c4"), { level: 6 }],
  });
  const zip2 = zipSync({
    "script/c1.lua": [encoder.encode("from zip2 c1"), { level: 6 }],
    "script/c5.lua": [encoder.encode("from zip2 c5"), { level: 6 }],
  });

  let decompressCount = 0;
  const read = createLazyZipScriptReader([zip1, zip2], {
    maxCacheEntries: 3,
    onDecompress: () => {
      decompressCount++;
    },
  });

  // 多包优先级：zip1 覆盖 zip2，zip2 补齐缺失项。
  assert.equal(decodeText(read("./script/c1.lua")), "from zip1 c1");
  assert.equal(decodeText(read("./script/c5.lua")), "from zip2 c5");
  assert.equal(decodeText(read("./script/c2.lua")), "from zip1 c2");
  assert.equal(decompressCount, 3);

  // 刷新 c1 为最近使用，此时顺序为 [c5, c2, c1]。
  assert.equal(decodeText(read("./script/c1.lua")), "from zip1 c1");
  assert.equal(decompressCount, 3);

  // 读取 c3 淘汰最久未使用的 c5；此时缓存为 [c2, c1, c3]。
  assert.equal(decodeText(read("./script/c3.lua")), "from zip1 c3");
  assert.equal(decompressCount, 4);

  // c1 与 c2 仍在缓存中；c5 已被淘汰需要重新解压。
  assert.equal(decodeText(read("./script/c1.lua")), "from zip1 c1");
  assert.equal(decodeText(read("./script/c2.lua")), "from zip1 c2");
  assert.equal(decompressCount, 4);
  assert.equal(decodeText(read("./script/c5.lua")), "from zip2 c5");
  assert.equal(decompressCount, 5);
});

test("reads ZIP entries with Data Descriptors and ZIP64 headers accurately", () => {
  const ddZip = buildDataDescriptorZip([
    { name: "script/store_dd.lua", body: "-- stored with dd", deflate: false },
    {
      name: "script/deflate_dd.lua",
      body: "-- deflated with data descriptor\n".repeat(12),
      deflate: true,
    },
  ]);
  const readDd = LazyZipScriptReader(ddZip);
  assert.equal(
    decodeText(readDd("./script/store_dd.lua")),
    "-- stored with dd",
  );
  assert.equal(
    decodeText(readDd("./script/deflate_dd.lua")),
    "-- deflated with data descriptor\n".repeat(12),
  );

  const z64 = buildZip64Archive(
    "script/c99999999.lua",
    "-- zip64 lua payload\n".repeat(16),
  );
  const readZ64 = LazyZipScriptReader(z64);
  assert.equal(
    decodeText(readZ64("./script/c99999999.lua")),
    "-- zip64 lua payload\n".repeat(16),
  );
});

test("rejects malformed ZIP archives and handles empty input lists safely", () => {
  const emptyReader = LazyZipScriptReader();
  assert.equal(emptyReader("./script/c1.lua"), null);
  assert.equal(hasZipMagic(new Uint8Array([0x50, 0x4b])), true);
  assert.equal(hasZipMagic(new Uint8Array([0x50])), false);

  assert.throws(() => LazyZipScriptReader(new Uint8Array(10)), /EOCD/);
  assert.throws(
    () => LazyZipScriptReader(encoder.encode("not a valid zip archive data")),
    /EOCD/,
  );
});

test("replayWorker reuses idle worker and cached resources across runs, and terminates immediately on error or abort", async () => {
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
        name: "mock-replay-engine-cache",
        setup(builder) {
          builder.onLoad({ filter: /\/localReplayEngine\.ts$/ }, () => ({
            contents: `
              export async function renderYrp(_yrp, data, resources, _progress, options) {
                if (resources.preReleaseScriptsUrl === "fail-now") {
                  throw new Error("模拟演算失败");
                }
                if (options?.cache && options?.resourceKeys) {
                  const keys = options.resourceKeys;
                  if (keys.scriptsKey && !options.cache.scripts) {
                    options.cache.scripts = { key: keys.scriptsKey, reader: () => null };
                  }
                  if (keys.sqlWasmKey && !options.cache.sql) {
                    options.cache.sql = { key: keys.sqlWasmKey, instance: {} };
                  }
                  if (keys.sqlWasmKey && keys.releaseDbKey && keys.preReleaseDbKey && !options.cache.sources) {
                    options.cache.sources = {
                      key: keys.sqlWasmKey + "|" + keys.releaseDbKey + "|" + keys.preReleaseDbKey,
                      instance: { close() {} },
                    };
                  }
                }
                return { decks: [], replay: data.slice(0) };
              }
            `,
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

  const createdWorkers: MockReplayWorker[] = [];
  const sentPayloads: Array<{ message: any; transfer?: Transferable[] }> = [];

  class MockReplayWorker {
    public onmessage: ((event: { data: unknown }) => void) | null = null;
    public onerror: ((event: unknown) => void) | null = null;
    public terminated = false;
    private readonly scope: {
      onmessage: (event: { data: unknown }) => void;
      postMessage: (response: unknown) => void;
    };

    constructor() {
      createdWorkers.push(this);
      this.scope = {
        onmessage: () => {},
        postMessage: (response: unknown) => {
          if (!this.terminated) this.onmessage?.({ data: response });
        },
      };
      loadWorker(this.scope, site);
    }

    public postMessage(message: unknown, transfer?: Transferable[]) {
      sentPayloads.push({ message, transfer });
      queueMicrotask(() => {
        if (!this.terminated) this.scope.onmessage({ data: message });
      });
    }

    public terminate() {
      this.terminated = true;
    }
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
    MockReplayWorker,
    site,
  );

  try {
    const yrpBytes = replayFixture();
    const scriptBuf = zipSync({
      "script/c1.lua": [encoder.encode("-- ok"), { level: 0 }],
    }).slice().buffer;
    const sqlWasm = new Uint8Array([1, 2, 3, 4]).buffer;
    const releaseDb = new Uint8Array([5, 6, 7, 8]).buffer;
    const preReleaseDb = new Uint8Array([9, 10, 11, 12]).buffer;

    // 首次执行：创建 Worker，通过 Transferable 移交独占 script.zip。
    await entry.exports.runReplayWorker(yrpBytes, {
      scriptsCacheKey: "/assets/hash/script.zip",
      transferScripts: true,
      resources: {
        scripts: [scriptBuf],
        sqlWasm,
        databases: { release: releaseDb, preRelease: preReleaseDb },
      },
    });
    assert.equal(createdWorkers.length, 1);
    assert.equal(createdWorkers[0].terminated, false);
    assert.equal(sentPayloads[0].transfer?.length, 1);
    assert.equal(
      entry.exports.hasCachedReplayScripts("/assets/hash/script.zip"),
      true,
    );

    // 二次执行：复用同一空闲 Worker，且省略已缓存的 scripts / sqlWasm / databases 传输。
    await entry.exports.runReplayWorker(yrpBytes, {
      scriptsCacheKey: "/assets/hash/script.zip",
      resources: {
        scripts: [],
        sqlWasm,
        databases: { release: releaseDb, preRelease: preReleaseDb },
      },
    });
    assert.equal(createdWorkers.length, 1);
    assert.equal(sentPayloads[1].message.resources.scripts, undefined);
    assert.equal(sentPayloads[1].message.resources.sqlWasm, undefined);
    assert.equal(sentPayloads[1].message.resources.databases, undefined);

    // 发生异常：立即终止 Worker，不留复用缓存；下一次自动新建 Worker。
    await assert.rejects(
      entry.exports.runReplayWorker(yrpBytes, {
        scriptsCacheKey: "/assets/hash/script.zip",
        resources: {
          scripts: [],
          sqlWasm,
          databases: { release: releaseDb, preRelease: preReleaseDb },
          preReleaseScriptsUrl: "fail-now",
        },
      }),
      /模拟演算失败/,
    );
    assert.equal(createdWorkers[0].terminated, true);
    assert.equal(
      entry.exports.hasCachedReplayScripts("/assets/hash/script.zip"),
      false,
    );

    // 取消信号：立即终止新创建的 Worker。
    const controller = new AbortController();
    const aborted = entry.exports.runReplayWorker(yrpBytes, {
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(aborted, /已取消/);
    assert.equal(createdWorkers.length, 2);
    assert.equal(createdWorkers[1].terminated, true);
  } finally {
    entry.exports.disposeIdleReplayWorker();
  }
});
