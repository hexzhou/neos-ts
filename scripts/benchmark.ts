import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import { build } from "esbuild";
import initSqlJs from "sql.js";
import { readYrp3dPackets } from "ygopro-yrp3d-encode";

import { loadCjsBundle } from "./ci/cjs-bundle.ts";

const ROOT = process.cwd();

type ProjectBundle = Pick<
  typeof import("../src/api/ocgcore/cardSources"),
  "CardSources"
> &
  Pick<
    typeof import("../src/middleware/sqlite/fts"),
    "invokeFts" | "emptySearchConditions"
  > &
  Pick<
    typeof import("../src/api/strings"),
    "initStrings" | "fetchStrings" | "Region"
  > &
  Pick<typeof import("../src/api/forbiddens"), "Forbidden"> &
  Pick<typeof import("../src/stores/banlistStore"), "banlistStore"> &
  Pick<typeof import("../src/api/ocgcore/ocgAdapter/adapter"), "adaptStoc"> &
  Pick<typeof import("../src/api/ocgcore/ocgAdapter/packet"), "YgoProPacket"> &
  Pick<typeof import("../src/api/ocgcore/protocol"), "ygopro"> &
  Pick<
    typeof import("../src/stores/cardStore"),
    "CardStore" | "isCardDisabled"
  > &
  Pick<
    typeof import("../src/stores/selectionRules"),
    "validSelection" | "canCompleteSelection"
  > &
  Pick<typeof import("../src/common"), "STATUS_DISABLED">;

async function loadProjectBundle() {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        export { CardSources } from "./src/api/ocgcore/cardSources";
        export { invokeFts, emptySearchConditions } from "./src/middleware/sqlite/fts";
        export { initStrings, fetchStrings, Region } from "./src/api/strings";
        export { Forbidden } from "./src/api/forbiddens";
        export { banlistStore } from "./src/stores/banlistStore";
        export { adaptStoc } from "./src/api/ocgcore/ocgAdapter/adapter";
        export { YgoProPacket } from "./src/api/ocgcore/ocgAdapter/packet";
        export { ygopro } from "./src/api/ocgcore/protocol";
        export {
          CardStore,
          isCardDisabled,
          hasIncompleteSummon,
          hasCompleteSummon,
        } from "./src/stores/cardStore";
        export { validSelection, canCompleteSelection } from "./src/stores/selectionRules";
        export { STATUS_DISABLED } from "./src/common";
      `,
      resolveDir: ROOT,
      loader: "ts",
    },
    alias: { "@": path.join(ROOT, "src") },
    define: {
      "import.meta.env.BASE_URL": '"/"',
      "import.meta.env": '{"BASE_URL":"/"}',
    },
    plugins: [
      {
        name: "bench-shims",
        setup(builder) {
          builder.onResolve({ filter: /^idb-keyval$/ }, () => ({
            path: "stub-idb",
            namespace: "stub-idb",
          }));
          builder.onLoad({ filter: /.*/, namespace: "stub-idb" }, () => ({
            contents: `
              export const createStore = () => () => Promise.resolve();
              export const get = async () => undefined;
              export const set = async () => undefined;
              export const del = async () => undefined;
              export const clear = async () => undefined;
              export const values = async () => [];
              export const promisifyRequest = async () => undefined;
            `,
          }));
          builder.onResolve({ filter: /\/infra\/pfetch$/ }, () => ({
            path: "stub-pfetch",
            namespace: "stub",
          }));
          builder.onResolve({ filter: /\?url$/ }, ({ path: p }) => ({
            path: p,
            namespace: "stub",
          }));
          builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: `
              export default "";
              export const pfetch = async () => ({
                text: async () => globalThis.__BENCH_STRINGS_TEXT__ ?? "",
              });
            `,
          }));
        },
      },
    ],
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    write: false,
  });

  const filename = path.join(ROOT, ".bench-bundle.cjs");
  const loaded = loadCjsBundle<ProjectBundle>(outputFiles[0].text, filename);
  return loaded;
}

function setupMockGlobals() {
  const storage = new Map<string, string>();
  const mockStorage = {
    getItem(key: string) {
      // Node 基准使用内存存储，不计浏览器 localStorage 的实际开销。
      return storage.get(String(key)) ?? null;
    },
    setItem(key: string, value: string) {
      storage.set(String(key), String(value));
    },
    removeItem(key: string) {
      storage.delete(String(key));
    },
    clear() {
      storage.clear();
    },
  };
  Object.defineProperty(globalThis, "localStorage", {
    value: mockStorage,
    configurable: true,
  });
  Object.defineProperty(globalThis, "window", {
    value: globalThis,
    configurable: true,
  });
}

function measure(
  name: string,
  fn: () => number | void,
  warmup = 1,
  runs = 5,
): {
  name: string;
  medianMs: number;
  minMs: number;
  maxMs: number;
  opsInfo?: number;
} {
  let lastInfo: number | void = undefined;
  for (let i = 0; i < warmup; i++) lastInfo = fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    lastInfo = fn();
    times.push(performance.now() - start);
  }
  return summarize(
    name,
    times,
    typeof lastInfo === "number" ? lastInfo : undefined,
  );
}

function summarize(name: string, times: number[], opsInfo?: number) {
  times.sort((a, b) => a - b);
  return {
    name,
    medianMs: Number(times[Math.floor(times.length / 2)].toFixed(4)),
    minMs: Number(times[0].toFixed(4)),
    maxMs: Number(times[times.length - 1].toFixed(4)),
    opsInfo,
  };
}

async function main() {
  setupMockGlobals();
  const lib = await loadProjectBundle();
  const SQL = await initSqlJs();

  // 1. 构建 12,000 张卡片的真实 SQLite 双库
  const releaseDb = new SQL.Database();
  releaseDb.run(
    "CREATE TABLE datas (id INTEGER PRIMARY KEY, ot INTEGER, alias INTEGER, setcode INTEGER, type INTEGER, atk INTEGER, def INTEGER, level INTEGER, race INTEGER, attribute INTEGER, category INTEGER); CREATE TABLE texts (id INTEGER PRIMARY KEY, name TEXT, desc TEXT);",
  );
  const preDb = new SQL.Database();
  preDb.run(
    "CREATE TABLE datas (id INTEGER PRIMARY KEY, ot INTEGER, alias INTEGER, setcode INTEGER, type INTEGER, atk INTEGER, def INTEGER, level INTEGER, race INTEGER, attribute INTEGER, category INTEGER); CREATE TABLE texts (id INTEGER PRIMARY KEY, name TEXT, desc TEXT);",
  );

  const releaseIds: number[] = [];
  const preIds: number[] = [];
  const insertCard = (
    db: any,
    id: number,
    type: number,
    atk: number,
    def: number,
    level: number,
    race: number,
    attr: number,
    name: string,
    desc: string,
  ) => {
    db.run("INSERT INTO datas VALUES (?, 3, 0, 0, ?, ?, ?, ?, ?, ?, 0)", [
      id,
      type,
      atk,
      def,
      level,
      race,
      attr,
    ]);
    db.run("INSERT INTO texts VALUES (?, ?, ?)", [id, name, desc]);
  };

  releaseDb.run("BEGIN TRANSACTION");
  for (let i = 0; i < 11000; i++) {
    const id = 1000000 + i;
    releaseIds.push(id);
    const isPend = i % 10 === 0;
    const isSpell = i % 7 === 0;
    const type = isSpell ? 2 : isPend ? 0x1000021 : i % 3 === 0 ? 17 : 33;
    const lv = (i % 12) + 1 + (isPend ? (5 << 24) | (5 << 16) : 0);
    const atk = ((i % 30) + 1) * 100;
    const def = ((i % 25) + 1) * 100;
    const race = 1 << i % 10;
    const attr = 1 << i % 6;
    const tag = i % 40 === 0 ? "青眼" : i % 25 === 0 ? "白龙" : "魔导战士";
    const name = `${tag} 测试卡片 ${i}`;
    const desc = `第 ${i} 张卡的效果文本：可以特殊召唤自己手卡的怪兽，攻击力上升 ${atk}。`;
    insertCard(releaseDb, id, type, atk, def, lv, race, attr, name, desc);
  }
  releaseDb.run("COMMIT");

  preDb.run("BEGIN TRANSACTION");
  for (let i = 0; i < 1000; i++) {
    const id = 100000000 + i;
    preIds.push(id);
    const type = i % 5 === 0 ? 0x1000011 : 33;
    const lv = (i % 12) + 1 + (i % 5 === 0 ? (3 << 24) | (3 << 16) : 0);
    insertCard(
      preDb,
      id,
      type,
      2500,
      2000,
      lv,
      1 << i % 6,
      1 << i % 6,
      `超先行 青眼新星 ${i}`,
      `超先行卡片 ${i} 的效果文本：抽1张卡。`,
    );
  }
  preDb.run("COMMIT");

  const resources = {
    release: releaseDb.export().slice().buffer,
    preRelease: preDb.export().slice().buffer,
  };
  const sources = new lib.CardSources(SQL, resources);
  const hasFastFts = typeof sources.searchFts === "function";
  const search = (source: typeof sources, params: any) =>
    hasFastFts
      ? source.searchFts(params)
      : source.search((db: any) => lib.invokeFts(db, params));
  const results: any[] = [];

  // 每轮重开两份数据库，分别计入构造和第一次卡名搜索，不含生成测试数据的时间。
  const openTimes: number[] = [];
  const firstSearchTimes: number[] = [];
  for (let i = 0; i < 6; i++) {
    const start = performance.now();
    const cold = new lib.CardSources(SQL, resources);
    const opened = performance.now();
    const hits = search(cold, {
      query: "青眼",
      namesOnly: true,
      conditions: lib.emptySearchConditions,
    });
    const searched = performance.now();
    cold.close();
    assert.equal(hits.length, 1275);
    if (i > 0) {
      openTimes.push(opened - start);
      firstSearchTimes.push(searched - opened);
    }
  }
  results.push(
    summarize("card_db_open", openTimes),
    summarize("first_name_search", firstSearchTimes, 1275),
  );

  // Bench 1: CardSources.readDisplayCard x 5,000
  results.push(
    measure("card_select_5000", () => {
      let sum = 0;
      for (let i = 0; i < 5000; i++) {
        const isPre = i % 10 === 0;
        const code = isPre
          ? preIds[i % preIds.length]
          : releaseIds[(i * 7) % releaseIds.length];
        const res = sources.readDisplayCard(code, isPre);
        sum += res.data.atk ?? 0;
      }
      return sum;
    }),
  );

  // Bench 2: CardSources.hasReleasedCard x 10,000
  results.push(
    measure("has_released_card_10000", () => {
      let count = 0;
      for (let i = 0; i < 10000; i++) {
        const code =
          i % 3 === 0
            ? preIds[i % preIds.length]
            : releaseIds[i % releaseIds.length];
        if (sources.hasReleasedCard(code)) count++;
      }
      return count;
    }),
  );

  // Bench 3: FTS announce name search x 50
  const runFts = (params: any) => search(sources, params);

  const nameQueries = ["青眼", "白龙", "魔导", "测试卡片 10", "超先行 新星"];
  results.push(
    measure("fts_announce_name_50", () => {
      let total = 0;
      for (let i = 0; i < 50; i++) {
        const q = nameQueries[i % nameQueries.length];
        total += runFts({
          query: q,
          conditions: lib.emptySearchConditions,
          namesOnly: true,
        }).length;
      }
      return total;
    }),
  );

  // Bench 4: FTS deck filtered search x 50
  results.push(
    measure("fts_deck_filtered_hits_50", () => {
      let total = 0;
      for (let i = 0; i < 50; i++) {
        total += runFts({
          query: "特殊召唤",
          conditions: {
            levels: [4, 8],
            lscales: [],
            types: [33],
            races: [1, 2, 4, 8],
            attributes: [2, 8],
            atk: { min: 1500, max: 3000 },
            def: { min: 1000, max: 2500 },
          },
          namesOnly: false,
        }).length;
      }
      assert.ok(total > 0);
      return total;
    }),
  );

  // Bench 5: strings init (3,000 lines) + fetchStrings x 50,000
  const stringsLines: string[] = [];
  for (let i = 0; i < 3000; i++) {
    stringsLines.push(`!system ${i} 系统提示文本_${i}_[%ls]`);
  }
  (globalThis as any).__BENCH_STRINGS_TEXT__ = stringsLines.join("\n");
  // 注意 initStrings 是异步的，在 async 块单测
  {
    const times: number[] = [];
    for (let r = 0; r < 6; r++) {
      const t0 = performance.now();
      await lib.initStrings();
      let len = 0;
      for (let i = 0; i < 50000; i++) {
        len += lib.fetchStrings(lib.Region.System, i % 3000).length;
      }
      if (r > 0) times.push(performance.now() - t0);
      void len;
    }
    times.sort((a, b) => a - b);
    results.push({
      name: "strings_init_and_fetch_50000",
      medianMs: Number(times[Math.floor(times.length / 2)].toFixed(4)),
      minMs: Number(times[0].toFixed(4)),
      maxMs: Number(times[times.length - 1].toFixed(4)),
    });
  }

  // Bench 6: Forbidden lookup (20 banlists, 50,000 lookups)
  const lfParts: string[] = [];
  for (let b = 0; b < 20; b++) {
    const isTcg = b % 2 === 1 ? " TCG" : "";
    lfParts.push(`!2026.${String(b + 1).padStart(2, "0")}${isTcg}`);
    for (let c = 0; c < 150; c++) {
      lfParts.push(`${1000000 + c * 3} ${c % 3}`);
    }
  }
  const forbidden = new lib.Forbidden("ocg");
  forbidden.load(lfParts.join("\n"));
  const hashTarget = forbidden.itemsFor("ocg")[3].getHash();
  const sampleMetas = Array.from({ length: 100 }, (_, i) => ({
    id: 1000000 + i * 2,
    data: { alias: 1000000 + i * 3 },
    text: {},
  }));
  results.push(
    measure("forbidden_lookup_env_50000", () => {
      let sum = 0;
      for (let i = 0; i < 50000; i++) {
        sum += forbidden.get(sampleMetas[i % 100]) ?? 3;
      }
      return sum;
    }),
  );
  results.push(
    measure("forbidden_lookup_hash_50000", () => {
      let sum = 0;
      for (let i = 0; i < 50000; i++) {
        sum += forbidden.get(sampleMetas[i % 100], hashTarget) ?? 3;
      }
      return sum;
    }),
  );

  // Bench 7: Protocol decode across replays 1..6
  const replayBuffers: Uint8Array[][] = [];
  for (const name of ["1", "2", "3", "4", "5", "6"]) {
    const packets = readYrp3dPackets(
      fs.readFileSync(
        path.join(ROOT, "tests/e2e/fixtures/replays", name, "replay.yrp3d"),
      ),
    );
    const serialized = packets
      .filter((p) => p.type !== 231)
      .map((p) => {
        const payload = Uint8Array.from([p.type, ...p.payload]);
        return new lib.YgoProPacket(payload.length + 1, 1, payload).serialize();
      });
    replayBuffers.push(serialized);
  }
  results.push(
    measure("protocol_decode_replays_1_to_6", () => {
      let count = 0;
      for (const bufs of replayBuffers) {
        for (const buf of bufs) {
          const pkts = lib.YgoProPacket.deserialize(
            Uint8Array.from(buf).buffer,
          );
          for (const pkt of pkts) {
            const msg = lib.adaptStoc(pkt);
            if (msg.msg === "stoc_game_msg") count++;
          }
        }
      }
      return count;
    }),
  );

  // Bench 8: CardStore queries on 150 cards x 50,000
  const cardStore = new lib.CardStore();
  for (let i = 0; i < 150; i++) {
    const controller = i < 75 ? 0 : 1;
    const local = i % 75;
    const zone =
      local < 5
        ? lib.ygopro.CardZone.MZONE
        : local < 10
        ? lib.ygopro.CardZone.SZONE
        : local < 25
        ? lib.ygopro.CardZone.GRAVE
        : local < 65
        ? lib.ygopro.CardZone.DECK
        : lib.ygopro.CardZone.EXTRA;
    const seq =
      zone === lib.ygopro.CardZone.MZONE
        ? local
        : zone === lib.ygopro.CardZone.SZONE
        ? local - 5
        : local - 10;
    cardStore.inner.push({
      uuid: `u-${i}`,
      code: 1000000 + i,
      meta: { id: 1000000 + i, data: { type: 33 }, text: {} },
      location: new lib.ygopro.CardLocation({
        controller,
        zone,
        sequence: seq,
        is_overlay: false,
        position: lib.ygopro.CardPosition.FACEUP_ATTACK,
      }),
      idleInteractivities: [],
      counters: {},
      isToken: false,
      targeted: false,
      selectInfo: { selectable: false, selected: false },
      status: i % 4 === 0 ? lib.STATUS_DISABLED : 0,
    });
  }
  results.push(
    measure("card_store_disabled_hits_50000", () => {
      let hits = 0;
      for (let i = 0; i < 50000; i++) {
        const c = cardStore.at(lib.ygopro.CardZone.MZONE, i & 1, i % 5);
        if (c && lib.isCardDisabled(c)) hits++;
      }
      assert.ok(hits > 0);
      return hits;
    }),
  );

  // Bench 9: selectionRules canCompleteSelection DP x 5,000
  const cand = Array.from({ length: 8 }, (_, i) => ({
    level1: (i % 6) + 1,
    level2: ((i + 2) % 6) + 1,
  }));
  const rules = {
    selectionKind: "sum" as const,
    min: 1,
    max: 5,
    totalLevels: 12,
    overflow: false,
    single: false,
  };
  results.push(
    measure("selection_rules_dp_5000", () => {
      let ok = 0;
      for (let i = 0; i < 5000; i++) {
        if (lib.canCompleteSelection([cand[i % 8]], cand.slice(1), [], rules))
          ok++;
      }
      return ok;
    }),
  );

  sources.close();
  releaseDb.close();
  preDb.close();

  const payload = {
    timestamp: new Date().toISOString(),
    node: process.version,
    hasFastFts,
    results,
  };

  const baselinePath = path.join(ROOT, "docs/benchmark-baseline.json");
  const writeBaseline = process.argv.includes("--write-baseline");
  if (writeBaseline) {
    const sourceRevision =
      spawnSync("git", ["describe", "--always", "--dirty", "--abbrev=40"], {
        cwd: ROOT,
        encoding: "utf8",
      }).stdout?.trim() || undefined;
    fs.writeFileSync(
      baselinePath,
      JSON.stringify({ sourceRevision, ...payload }, null, 2) + "\n",
    );
    console.log("Wrote benchmark baseline to docs/benchmark-baseline.json");
  }

  const baseline = fs.existsSync(baselinePath)
    ? JSON.parse(fs.readFileSync(baselinePath, "utf8"))
    : null;
  const baseMap = new Map<string, { medianMs: number; opsInfo?: number }>(
    baseline?.results?.map((r: any) => [r.name, r]) ?? [],
  );

  console.log("\n=== BENCHMARK RESULTS ===");
  for (const r of results) {
    const base = baseMap.get(r.name);
    if (base?.opsInfo !== undefined)
      assert.equal(r.opsInfo, base.opsInfo, r.name);
    const baseMs = base?.medianMs;
    const speedup =
      baseMs && r.medianMs > 0 ? `${(baseMs / r.medianMs).toFixed(1)}x` : "-";
    console.log(
      `${r.name.padEnd(32)} median=${String(r.medianMs).padStart(9)}ms  (base=${
        baseMs ?? "-"
      }ms, speedup=${speedup})`,
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
