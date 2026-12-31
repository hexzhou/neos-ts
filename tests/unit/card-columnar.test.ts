import assert from "node:assert/strict";
import Module from "node:module";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";
import initSqlJs, { type Database } from "sql.js";

import {
  COLUMNAR_FORMAT_VERSION,
  COLUMNAR_MAGIC,
  columnarCacheKey,
  compileCardColumnarBlob,
  CoreColumnarView,
  extractCoreColumnarSlice,
  fingerprintArrayBuffer,
  FullColumnarView,
  readLatestColumnarCacheBlob,
  touchColumnarCacheSavedAt,
} from "../../src/api/ocgcore/cardColumnar.ts";
import {
  CardSources,
  constructCardMeta,
} from "../../src/api/ocgcore/cardSources.ts";
import { parseYrp } from "../../src/api/ocgcore/yrp.ts";
import type {
  FtsConditions,
  FtsParams,
} from "../../src/middleware/sqlite/fts.ts";
import { typeCondition } from "../../src/middleware/sqlite/typeCondition.ts";
import {
  finishedReplayFixture,
  localReplayResources,
} from "../helpers/localReplayResources.ts";

const EMPTY_CONDITIONS: FtsConditions = {
  levels: [],
  lscales: [],
  types: [],
  races: [],
  attributes: [],
  atk: { min: null, max: null },
  def: { min: null, max: null },
};

const FULL_SCHEMA_SQL = `
CREATE TABLE datas (
  id INTEGER PRIMARY KEY,
  ot INTEGER,
  alias INTEGER,
  setcode INTEGER,
  type INTEGER,
  atk INTEGER,
  def INTEGER,
  level INTEGER,
  race INTEGER,
  attribute INTEGER,
  category INTEGER
);
CREATE TABLE texts (
  id INTEGER PRIMARY KEY,
  name TEXT,
  desc TEXT,
  str1 TEXT, str2 TEXT, str3 TEXT, str4 TEXT,
  str5 TEXT, str6 TEXT, str7 TEXT, str8 TEXT,
  str9 TEXT, str10 TEXT, str11 TEXT, str12 TEXT,
  str13 TEXT, str14 TEXT, str15 TEXT, str16 TEXT
);
`;

interface SeedCard {
  id: number;
  ot?: number | null;
  alias?: number | null;
  setcode?: string | number | null;
  type?: number | null;
  atk?: number | null;
  def?: number | null;
  level?: number | null;
  race?: number | null;
  attribute?: number | null;
  category?: number | null;
  name?: string | null;
  desc?: string | null;
  strs?: Partial<Record<number, string | null>>;
  datasOnly?: boolean;
  textsOnly?: boolean;
}

function insertSeedCards(db: Database, cards: readonly SeedCard[]) {
  for (const c of cards) {
    if (!c.textsOnly) {
      // 使用 SQL 字面量插入 64 位整数 setcode，避免 JS Number 丢失精度
      const setcodeLiteral =
        c.setcode === undefined || c.setcode === null
          ? "NULL"
          : String(c.setcode);
      db.run(
        `INSERT INTO datas (id, ot, alias, setcode, type, atk, def, level, race, attribute, category)
         VALUES (?, ?, ?, ${setcodeLiteral}, ?, ?, ?, ?, ?, ?, ?)`,
        [
          c.id,
          c.ot ?? null,
          c.alias ?? null,
          c.type ?? null,
          c.atk ?? null,
          c.def ?? null,
          c.level ?? null,
          c.race ?? null,
          c.attribute ?? null,
          c.category ?? null,
        ],
      );
    }
    if (!c.datasOnly) {
      const strVals: Array<string | null> = [];
      for (let i = 1; i <= 16; i++) {
        const val = c.strs?.[i];
        strVals.push(val === undefined ? null : val);
      }
      db.run(
        `INSERT INTO texts (
          id, name, desc,
          str1, str2, str3, str4, str5, str6, str7, str8,
          str9, str10, str11, str12, str13, str14, str15, str16
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [c.id, c.name ?? null, c.desc ?? null, ...strVals],
      );
    }
  }
}

function normalizeMetaForComparison(
  meta: ReturnType<CardSources["searchFts"]>[number],
) {
  // 去掉值为 undefined 的可选键，确保结构比对只关注真实有效值
  const clean = (obj: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined) out[k] = v;
    }
    return out;
  };
  return {
    id: meta.id,
    data: clean(meta.data as Record<string, unknown>),
    text: clean(meta.text as Record<string, unknown>),
  };
}

test("CardColumnarBlob 在复杂边界卡库上与原 CardSources 保持 100% 单卡与检索恒等，且释放 SQLite 后仍可独立工作", async () => {
  const SQL = await initSqlJs();
  const relDb = new SQL.Database();
  const preDb = new SQL.Database();
  relDb.run(FULL_SCHEMA_SQL);
  preDb.run(FULL_SCHEMA_SQL);

  // 正式卡库：覆盖生僻字、代理对、异名卡、64 位多段 setcode（含最高位负数）、空文本、str1..16、Link/灵摆、单边表
  const releaseCards: SeedCard[] = [
    {
      id: 1001,
      ot: 3,
      alias: 1002,
      // 4 段 16 位系列号：0x1234 | 0x00ab | 0x0000 | 0x0001
      setcode: "1311673391471722497",
      type: 0x1000021, // 灵摆效果怪兽
      atk: 1500,
      def: 1200,
      level: (8 << 24) | (3 << 16) | 4,
      race: 0x1,
      attribute: 0x10,
      category: 0x40000001,
      name: "Blue-Eyes Hero",
      desc: "Destroy _all_ 100% cards.\nThen draw 1 card.",
      strs: { 1: "发动效果①", 2: "", 16: "特殊提示 str16" },
    },
    {
      id: 1002,
      ot: 3,
      alias: 5000,
      // 最高位 bit63 置位的有符号 64 位整数（0x8001_0002_0003_0004）
      setcode: "-9223090553277644796",
      type: 0x11, // 通常怪兽
      atk: 3000,
      def: 2500,
      level: 8,
      race: 0x2000,
      attribute: 0x10,
      category: 0,
      name: "青眼 White 𪚥龍",
      desc: "跨边界后缀：以高攻击力著称的传说之龙。",
      strs: { 1: "", 3: "第三条提示" },
    },
    {
      id: 1003,
      ot: 1,
      alias: 0,
      setcode: 0,
      type: 0x4000021, // 连接怪兽
      atk: -2, // ? 攻击力
      def: 0x145, // 连接标记
      level: 3, // Link-3
      race: 0x1000000,
      attribute: 0x20,
      category: 0x2,
      name: "Dark Link %",
      desc: "Éclair 与 éclair 非 ASCII 大小写严格区分。",
      strs: {},
    },
    {
      id: 1004,
      ot: 2,
      alias: 0,
      setcode: 0x00dd,
      type: 0x2, // 魔法卡
      atk: 0,
      def: 0,
      level: 0,
      race: 0,
      attribute: 0,
      category: 0,
      name: "甲𠮷乙",
      desc: "",
    },
    {
      id: 1005,
      ot: 3,
      alias: 0,
      setcode: 0,
      type: 0x4, // 陷阱卡
      atk: 0,
      def: 0,
      level: 0,
      race: 0,
      attribute: 0,
      category: 0,
      name: "",
      desc: "仅有效果文本而卡名为空字符串",
    },
    {
      id: 1006,
      ot: 3,
      alias: 0,
      setcode: 0,
      type: 0x21,
      atk: 0,
      def: -2,
      level: 1,
      race: 0x2,
      attribute: 0x1,
      category: 0,
      name: "边界前缀A",
      desc: "B边界后缀",
    },
    {
      id: 1007,
      ot: 3,
      alias: 0,
      setcode: 0,
      type: 0x21,
      atk: 500,
      def: 500,
      level: 2,
      race: 0x4,
      attribute: 0x2,
      category: 0,
      datasOnly: true,
    },
    {
      id: 1008,
      name: "孤立文本卡",
      desc: "仅在 texts 中存在，datas 缺失",
      textsOnly: true,
    },
    {
      id: 89631139,
      ot: 3,
      alias: 0,
      setcode: 0x00dd,
      type: 0x11,
      atk: 3000,
      def: 2500,
      level: 8,
      race: 0x2000,
      attribute: 0x10,
      category: 0,
      name: "青眼白龙",
      desc: "正式卡库版本的青眼白龙",
    },
  ];

  // 超先行卡库：包含同 ID 覆写（89631139）、超先行独有卡与 Token / 通常灵摆
  const preReleaseCards: SeedCard[] = [
    {
      id: 89631139,
      ot: 1,
      alias: 0,
      setcode: 0x00dd,
      type: 0x21,
      atk: 123,
      def: 456,
      level: 4,
      race: 0x1,
      attribute: 0x1,
      category: 0,
      name: "青眼白龙（超先行覆写）",
      desc: "超先行卡库独立文本，用于验证超先行优先级",
      strs: { 5: "超先行 str5" },
    },
    {
      id: 100000001,
      ot: 1,
      alias: 0,
      setcode: 0x0199,
      type: 0x21,
      atk: 2400,
      def: 1800,
      level: 6,
      race: 0x80,
      attribute: 0x4,
      category: 0,
      name: "超先行炎星 𠮷",
      desc: "仅存在于超先行卡库的效果怪兽",
    },
    {
      id: 100000002,
      ot: 1,
      alias: 0,
      setcode: 0,
      type: 0x1000011, // 通常灵摆（需要 Lua 脚本）
      atk: 1800,
      def: 1000,
      level: (2 << 24) | (2 << 16) | 4,
      race: 0x1,
      attribute: 0x8,
      category: 0,
      name: "超先行通常灵摆",
      desc: "通常灵摆怪兽",
    },
    {
      id: 100000003,
      ot: 1,
      alias: 0,
      setcode: 0,
      type: 0x4001, // 衍生物（不需要 Lua 脚本）
      atk: 0,
      def: 0,
      level: 1,
      race: 0x1,
      attribute: 0x1,
      category: 0,
      name: "超先行衍生物",
      desc: "Token",
    },
  ];

  insertSeedCards(relDb, releaseCards);
  insertSeedCards(preDb, preReleaseCards);

  const resources = {
    release: relDb.export().slice().buffer as ArrayBuffer,
    preRelease: preDb.export().slice().buffer as ArrayBuffer,
  };
  relDb.close();
  preDb.close();

  // 编译紧凑二进制 CardColumnarBlob，并立刻关闭黄金对照 CardSources 后检验独立运行能力
  const fullBuffer = compileCardColumnarBlob(SQL, resources);
  const coreBuffer = extractCoreColumnarSlice(fullBuffer);

  // 验证二进制 Header 与切片约束
  const fullHeader = new Uint32Array(fullBuffer, 0, 14);
  const coreHeader = new Uint32Array(coreBuffer, 0, 14);
  assert.equal(fullHeader[0], COLUMNAR_MAGIC);
  assert.equal(fullHeader[1], COLUMNAR_FORMAT_VERSION);
  assert.equal(coreHeader[0], COLUMNAR_MAGIC);
  assert.equal(coreHeader[1], COLUMNAR_FORMAT_VERSION);
  assert.ok(coreBuffer.byteLength <= fullBuffer.byteLength);

  const fullView = new FullColumnarView(fullBuffer);
  const coreView = new CoreColumnarView(coreBuffer);
  assert.equal(fullView.hasFullBigrams, true);
  assert.equal(coreView.hasFullBigrams, false);

  const baseline = new CardSources(SQL, resources);
  try {
    // 1. 单卡查询、超先行覆写、hasReleasedCard、preReleaseScriptCards 全量对拍
    assert.deepEqual(
      [...coreView.preReleaseScriptCards()],
      [...baseline.preReleaseScriptCards()],
    );
    assert.deepEqual(
      [...fullView.preReleaseScriptCards()],
      [...baseline.preReleaseScriptCards()],
    );

    const checkIds = [
      1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 89631139, 100000001,
      100000002, 100000003, 999999,
    ];
    for (const id of checkIds) {
      assert.equal(coreView.hasReleasedCard(id), baseline.hasReleasedCard(id));
      assert.equal(fullView.hasReleasedCard(id), baseline.hasReleasedCard(id));
      for (const superPre of [false, true]) {
        const expected = baseline.readDisplayCard(id, superPre);
        const actualCore = coreView.readDisplayCard(id, superPre);
        const actualFull = fullView.readDisplayCard(id, superPre);
        assert.equal(
          actualCore.data.atk,
          expected.data.atk,
          `atk id=${id} pre=${superPre}`,
        );
        assert.equal(
          actualCore.data.def,
          expected.data.def,
          `def id=${id} pre=${superPre}`,
        );
        assert.equal(
          actualCore.data.type,
          expected.data.type,
          `type id=${id} pre=${superPre}`,
        );
        assert.equal(
          actualCore.data.alias,
          expected.data.alias,
          `alias id=${id} pre=${superPre}`,
        );
        assert.equal(
          actualCore.text.name,
          expected.text.name,
          `name id=${id} pre=${superPre}`,
        );
        assert.equal(
          actualCore.text.desc,
          expected.text.desc,
          `desc id=${id} pre=${superPre}`,
        );
        assert.deepEqual(
          actualCore.text,
          expected.text,
          `text id=${id} pre=${superPre}`,
        );
        assert.deepEqual(
          actualFull.text,
          expected.text,
          `full text id=${id} pre=${superPre}`,
        );
      }
    }

    // 校验 64 位 setcodeExact 与异名卡 artworkBaseAlias
    const card1001 = coreView.fetchCard(1001, false);
    assert.equal(card1001.data.setcodeExact, "1311673391471722497");
    assert.equal(card1001.data.artworkBaseAlias, 5000);
    assert.equal(card1001.data.level, 4);
    assert.equal(card1001.data.lscale, 8);
    assert.equal(card1001.data.rscale, 3);
    assert.equal(card1001.text.str1, "发动效果①");
    assert.equal(card1001.text.str2, "");
    assert.equal(card1001.text.str3, undefined);
    assert.equal(card1001.text.str16, "特殊提示 str16");

    const card1002 = coreView.fetchCard(1002, false);
    assert.equal(card1002.data.setcodeExact, "-9223090553277644796");

    const card1003 = coreView.fetchCard(1003, false);
    assert.equal(card1003.data.link, 3);
    assert.equal(card1003.data.linkMarkers, 0x145);

    // 校验超先行同 ID 覆写独立性
    assert.equal(coreView.fetchCard(89631139, false).data.atk, 3000);
    assert.equal(coreView.fetchCard(89631139, true).data.atk, 123);
    assert.equal(coreView.fetchCard(89631139, true).text.str5, "超先行 str5");

    // 2. 全量 FTS 检索案例与 CardSources.searchFts 100% 逐字段对拍
    const searchCases: FtsParams[] = [
      { query: "", conditions: EMPTY_CONDITIONS, namesOnly: false },
      { query: "", conditions: EMPTY_CONDITIONS, namesOnly: true },
      { query: "blue hero", conditions: EMPTY_CONDITIONS, namesOnly: true },
      { query: "BLUE   HERO", conditions: EMPTY_CONDITIONS, namesOnly: true },
      { query: "WHITE", conditions: EMPTY_CONDITIONS, namesOnly: true },
      { query: "𪚥龍", conditions: EMPTY_CONDITIONS, namesOnly: true },
      { query: "青眼白龙", conditions: EMPTY_CONDITIONS, namesOnly: true },
      { query: "Éclair", conditions: EMPTY_CONDITIONS, namesOnly: false },
      { query: "éclair", conditions: EMPTY_CONDITIONS, namesOnly: false },
      {
        query: "destroy then draw",
        conditions: EMPTY_CONDITIONS,
        namesOnly: false,
      },
      // 跨 name + desc 边界匹配（"边界前缀A" + "B边界后缀" -> "AB"）
      { query: "AB", conditions: EMPTY_CONDITIONS, namesOnly: false },
      { query: "AB", conditions: EMPTY_CONDITIONS, namesOnly: true },
      // 通配符 % 与 _（含换行符与 Unicode 增补平面代理对 𠮷）
      { query: "100%", conditions: EMPTY_CONDITIONS, namesOnly: false },
      { query: "_all_", conditions: EMPTY_CONDITIONS, namesOnly: false },
      { query: "甲_乙", conditions: EMPTY_CONDITIONS, namesOnly: true },
      { query: "cards._Then", conditions: EMPTY_CONDITIONS, namesOnly: false },
      {
        query: "%%blue%%hero%%",
        conditions: EMPTY_CONDITIONS,
        namesOnly: true,
      },
      { query: "_", conditions: EMPTY_CONDITIONS, namesOnly: true },
      { query: "%", conditions: EMPTY_CONDITIONS, namesOnly: true },
      // 数值与多条件组合位掩码过滤
      {
        query: "",
        conditions: {
          ...EMPTY_CONDITIONS,
          types: [0x1000000, 0x4000000],
        },
        namesOnly: false,
      },
      {
        query: "",
        conditions: {
          ...EMPTY_CONDITIONS,
          levels: [4, 8],
          lscales: [8],
          atk: { min: 1000, max: 2000 },
          def: { min: 1000, max: 1500 },
        },
        namesOnly: false,
      },
      {
        query: "",
        conditions: {
          ...EMPTY_CONDITIONS,
          atk: { min: -2, max: -2 },
        },
        namesOnly: false,
      },
      {
        query: "",
        conditions: {
          ...EMPTY_CONDITIONS,
          def: { min: -2, max: 0 },
        },
        namesOnly: false,
      },
      {
        query: "",
        conditions: {
          ...EMPTY_CONDITIONS,
          races: [0x2000, 0x1000000],
          attributes: [0x10, 0x20],
        },
        namesOnly: false,
      },
      {
        query: "不存在的关键词",
        conditions: EMPTY_CONDITIONS,
        namesOnly: false,
      },
    ];

    // 直接执行 SQLite 谓词，避免两个 JS 检索器带着同一错误通过对拍。
    for (const typeMatch of [undefined, "any", "all"] as const) {
      for (const types of [
        [],
        [1],
        [1, 0x20],
        [1, 0x20, 0x20],
        [2, 4],
        [0x1000000, 0x20],
        [1, 0x30],
        [0, 1],
      ]) {
        const params = {
          query: "",
          conditions: { ...EMPTY_CONDITIONS, types, typeMatch },
        };
        const clause = typeCondition(types, typeMatch);
        const ids = baseline.search((db) =>
          (
            db.exec(
              "SELECT id FROM datas INNER JOIN texts USING (id)" +
                (clause ? " WHERE " + clause : "") +
                " ORDER BY id",
            )[0]?.values ?? []
          ).map(([id]) => Number(id)),
        );
        for (const source of [
          baseline.searchFts(params),
          coreView.search(params),
          fullView.search(params),
        ]) {
          assert.deepEqual(
            source.map((card) => card.id),
            ids,
            JSON.stringify(params),
          );
        }
      }
      searchCases.push({
        query: "hero",
        namesOnly: true,
        conditions: {
          ...EMPTY_CONDITIONS,
          types: [1, 0x20],
          typeMatch,
          levels: [4, 8],
        },
      });
    }

    for (const params of searchCases) {
      const expected = baseline
        .searchFts(params)
        .map(normalizeMetaForComparison);
      const actualCore = coreView
        .search(params)
        .map(normalizeMetaForComparison);
      const actualFull = fullView
        .search(params)
        .map(normalizeMetaForComparison);
      assert.deepEqual(
        actualCore,
        expected,
        `CoreColumnarView 检索不等价: ${JSON.stringify(params)}`,
      );
      assert.deepEqual(
        actualFull,
        expected,
        `FullColumnarView 检索不等价: ${JSON.stringify(params)}`,
      );
    }

    // 3. 列式扩展筛选条件（id / setcode 64 位多段 / ot / rscale / banlistIds）
    assert.deepEqual(
      fullView
        .search({
          query: "",
          conditions: { ...EMPTY_CONDITIONS, ids: [1004, 100000001] },
        })
        .map((m) => m.id),
      [1004, 100000001],
    );
    assert.deepEqual(
      fullView
        .search({
          query: "",
          conditions: { ...EMPTY_CONDITIONS, setcodes: [0x1234] },
        })
        .map((m) => m.id),
      [1001],
    );
    // 命中 bit63 置位 64 位 setcode 的高段 0x8001 与低段 0x0004
    assert.deepEqual(
      fullView
        .search({
          query: "",
          conditions: { ...EMPTY_CONDITIONS, setcodes: [0x8001] },
        })
        .map((m) => m.id),
      [1002],
    );
    assert.deepEqual(
      fullView
        .search({
          query: "",
          conditions: { ...EMPTY_CONDITIONS, rscales: [3] },
        })
        .map((m) => m.id),
      [1001],
    );
    // ot 为位掩码：2 表示 TCG，会同时命中纯 TCG (2) 与 OCG/TCG 共有卡 (3)
    assert.deepEqual(
      fullView
        .search({
          query: "",
          conditions: { ...EMPTY_CONDITIONS, ots: [2] },
        })
        .map((m) => m.id),
      [1001, 1002, 1004, 1005, 1006, 89631139],
    );
    assert.deepEqual(
      fullView
        .search({
          query: "",
          conditions: { ...EMPTY_CONDITIONS, ots: [1] },
        })
        .map((m) => m.id),
      [
        1001, 1002, 1003, 1005, 1006, 89631139, 89631139, 100000001, 100000002,
        100000003,
      ],
    );
    assert.deepEqual(
      fullView
        .search({
          query: "",
          conditions: {
            ...EMPTY_CONDITIONS,
            banlistIds: new Set([1001, 1003]),
          },
        })
        .map((m) => m.id),
      [1001, 1003],
    );
  } finally {
    // 彻底关闭并释放 SQLite 实例
    baseline.close();
  }

  // 4. 验证释放全部 SQLite 实例后，CoreColumnarView 与 FullColumnarView 仍 100% 正常工作
  assert.equal(coreView.fetchCard(1001, false).text.name, "Blue-Eyes Hero");
  assert.equal(
    fullView.search({
      query: "超先行炎星",
      conditions: EMPTY_CONDITIONS,
      namesOnly: true,
    })[0]?.id,
    100000001,
  );

  // 5. 验证 hotCardCache 独立可变浅拷贝隔离（改写返回值绝不污染缓存）
  const firstRead = coreView.readDisplayCard(1001, false);
  firstRead.data.atk = 99999;
  firstRead.text.name = "已被对局改写";
  firstRead.text.str1 = "已污染";
  const secondRead = coreView.readDisplayCard(1001, false);
  assert.equal(secondRead.data.atk, 1500);
  assert.equal(secondRead.text.name, "Blue-Eyes Hero");
  assert.equal(secondRead.text.str1, "发动效果①");
  assert.equal(
    constructCardMeta(1001, secondRead.data, secondRead.text).data.lscale,
    8,
  );

  const readonly = coreView.fetchCardReadonly(1001);
  assert.equal(coreView.fetchCardReadonly(1001), readonly);
  assert.deepEqual(readonly, coreView.fetchCard(1001));
  for (const record of [readonly, readonly.data, readonly.text]) {
    assert.equal(Object.isFrozen(record), true);
  }
  const mutable = coreView.fetchCard(1001);
  mutable.data.atk = 0;
  mutable.text.name = "对局改名";
  assert.equal(readonly.data.atk, 1500);
  assert.equal(readonly.text.name, "Blue-Eyes Hero");
  assert.equal(coreView.fetchCardReadonly(89631139).data.atk, 3000);
  assert.equal(coreView.fetchCardReadonly(89631139, true).data.atk, 123);
});

test("极简 schema（缺失可选列）与空超先行库正确编译且指纹检测单字节篡改", async () => {
  const SQL = await initSqlJs();
  const relDb = new SQL.Database();
  const preDb = new SQL.Database();
  relDb.run(
    "CREATE TABLE datas (id INTEGER, type INTEGER); CREATE TABLE texts (id INTEGER, name TEXT, desc TEXT);",
  );
  preDb.run(
    "CREATE TABLE datas (id INTEGER, type INTEGER); CREATE TABLE texts (id INTEGER, name TEXT, desc TEXT);",
  );
  relDb.run("INSERT INTO datas VALUES (55, 33)");
  relDb.run("INSERT INTO texts VALUES (55, '极简卡片', '无可选列测试')");

  const release = relDb.export().slice().buffer as ArrayBuffer;
  const preRelease = preDb.export().slice().buffer as ArrayBuffer;
  relDb.close();
  preDb.close();

  const fullBuffer = compileCardColumnarBlob(SQL, { release, preRelease });
  const coreView = new CoreColumnarView(extractCoreColumnarSlice(fullBuffer));
  const card = coreView.readDisplayCard(55, false);
  assert.equal(card.data.type, 33);
  assert.equal(card.data.atk, undefined);
  assert.equal(card.data.level, undefined);
  assert.equal(card.data.setcodeExact, undefined);
  assert.equal(card.text.name, "极简卡片");
  // atk 为 undefined 时，atk 范围过滤不能将其误当成 0
  assert.deepEqual(
    coreView.search({
      query: "",
      conditions: { ...EMPTY_CONDITIONS, atk: { min: -2, max: 1000 } },
    }),
    [],
  );

  // 单字节篡改指纹检测
  const fpOriginal = fingerprintArrayBuffer(release);
  const mutated = release.slice(0);
  const u8 = new Uint8Array(mutated);
  u8[u8.byteLength >> 1] ^= 0x01;
  assert.notEqual(fingerprintArrayBuffer(mutated), fpOriginal);
});

test("仓库内置测试夹具全表对拍与 15,000 卡规模紧凑体积/检索延迟/热缓存淘汰验证", async () => {
  const SQL = await initSqlJs();

  // 先对仓库内置 localReplayResources 夹具进行全表对拍
  const fixture = await localReplayResources();
  const fixtureSources = new CardSources(SQL, fixture.databases);
  const fixtureBlob = compileCardColumnarBlob(SQL, fixture.databases);
  const fixtureView = new FullColumnarView(fixtureBlob);
  try {
    assert.deepEqual(
      fixtureView
        .search({ query: "", conditions: EMPTY_CONDITIONS })
        .map(normalizeMetaForComparison),
      fixtureSources
        .searchFts({ query: "", conditions: EMPTY_CONDITIONS })
        .map(normalizeMetaForComparison),
    );
  } finally {
    fixtureSources.close();
  }

  // 构造 15,000 张模拟真实中英文卡库，实测二进制体积、hotCardCache 512 槽淘汰与查询延迟
  const CARD_TOTAL = 15_000;
  const relDb = new SQL.Database();
  const preDb = new SQL.Database();
  relDb.run(FULL_SCHEMA_SQL);
  preDb.run(FULL_SCHEMA_SQL);

  relDb.run("BEGIN TRANSACTION");
  const insertData = relDb.prepare(
    "INSERT INTO datas VALUES (?, 3, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
  );
  const insertText = relDb.prepare(
    "INSERT INTO texts VALUES (?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)",
  );
  for (let i = 1; i <= CARD_TOTAL; i++) {
    const id = 10_000_000 + i;
    const isDragon = i % 25 === 0;
    const name = isDragon
      ? `青眼混沌龙 #${i} Dragon`
      : `决斗怪兽样本卡 ${i} Duelist`;
    const desc =
      i % 100 === 0
        ? `①：这张卡特殊召唤成功时可以发动，破坏对方场上1张卡并抽1张卡。编号${i}。`
        : `①：自己主要阶段可以发动，从卡组把1只怪兽加入手卡。这个效果1回合只能使用1次。编号${i}。`;
    insertData.run([
      id,
      0,
      isDragon ? 0x00dd : 0x0010,
      33,
      (i % 40) * 100,
      (i % 30) * 100,
      (i % 12) + 1,
      isDragon ? 0x2000 : 0x1,
      1 << i % 6,
    ]);
    insertText.run([id, name, desc, i % 5 === 0 ? `发动效果 ${i}` : null]);
  }
  insertData.free();
  insertText.free();
  relDb.run("COMMIT");

  const relBuf = relDb.export().slice().buffer as ArrayBuffer;
  const preBuf = preDb.export().slice().buffer as ArrayBuffer;
  relDb.close();
  preDb.close();

  const tCompile0 = performance.now();
  const fullBuffer = compileCardColumnarBlob(SQL, {
    release: relBuf,
    preRelease: preBuf,
  });
  const compileMs = performance.now() - tCompile0;
  const coreBuffer = extractCoreColumnarSlice(fullBuffer);

  const coreView = new CoreColumnarView(coreBuffer);
  const fullView = new FullColumnarView(fullBuffer);
  const stats = fullView.getStats();

  assert.equal(stats.totalCount, CARD_TOTAL);
  // 15,000 张中文卡的 CoreColumnarSlice 应紧凑控制在 10 MiB 以内（真实卡库约 5~7 MiB）
  assert.ok(
    coreBuffer.byteLength < 10 * 1024 * 1024,
    `CoreColumnarSlice 过大: ${(coreBuffer.byteLength / 1024 / 1024).toFixed(
      2,
    )} MiB`,
  );

  // 触发超过 512 槽位的读取以验证 LRU 淘汰与二分定位正确性
  const tFetch0 = performance.now();
  for (let i = 1; i <= 1000; i++) {
    const id = 10_000_000 + i * 15;
    const card = coreView.fetchCard(id, false);
    assert.equal(card.id, id);
  }
  const fetchAvgUs = ((performance.now() - tFetch0) * 1000) / 1000;

  // FullColumnarView 与 CoreColumnarView 全文及卡名检索严格一致
  const tFullSearch0 = performance.now();
  const fullHits = fullView.search({
    query: "青眼混沌龙 破坏对方场上",
    conditions: EMPTY_CONDITIONS,
    namesOnly: false,
  });
  const fullSearchMs = performance.now() - tFullSearch0;

  const tCoreSearch0 = performance.now();
  const coreHits = coreView.search({
    query: "青眼混沌龙 破坏对方场上",
    conditions: EMPTY_CONDITIONS,
    namesOnly: false,
  });
  const coreSearchMs = performance.now() - tCoreSearch0;

  assert.equal(fullHits.length, CARD_TOTAL / 100);
  assert.deepEqual(
    coreHits.map((c) => c.id),
    fullHits.map((c) => c.id),
  );
  // 验证微秒级单卡查询与毫秒级全文检索
  assert.ok(fetchAvgUs < 500, `单卡查询耗时异常: ${fetchAvgUs.toFixed(2)} us`);
  assert.ok(
    fullSearchMs < 200,
    `FullColumnarView 全文检索耗时异常: ${fullSearchMs.toFixed(2)} ms`,
  );

  // 输出实测指标，便于汇总校验
  console.log(
    `[columnar-bench 15k] core=${(coreBuffer.byteLength / 1024 / 1024).toFixed(
      2,
    )}MiB ` +
      `full=${(fullBuffer.byteLength / 1024 / 1024).toFixed(2)}MiB ` +
      `compile=${compileMs.toFixed(1)}ms ` +
      `fetchAvg=${fetchAvgUs.toFixed(2)}us ` +
      `fullSearch=${fullSearchMs.toFixed(2)}ms ` +
      `coreSearch=${coreSearchMs.toFixed(2)}ms`,
  );
});

test("本地 YRP 录像重演在零 SQLite 占位资源下无缝通过列式卡库产出逐字节一致的回放包", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const wasmPath = path.join(
    root,
    "node_modules/koishipro-core.js/dist/vendor/wasm_esm/libocgcore.wasm",
  );
  const { outputFiles } = await build({
    entryPoints: [path.join(root, "src/api/ocgcore/localReplayEngine.ts")],
    alias: { "@": path.join(root, "src") },
    define: { "import.meta.env": '{"DEV":true,"PROD":false}' },
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    supported: { "dynamic-import": false },
    write: false,
    plugins: [
      {
        name: "mock-ocgcore-wasm-url",
        setup(b) {
          b.onResolve({ filter: /libocgcore\.wasm\?url$/ }, () => ({
            path: "ocgcore-wasm-url",
            namespace: "mock",
          }));
          b.onLoad({ filter: /.*/, namespace: "mock" }, () => ({
            contents: `export default ${JSON.stringify(wasmPath)};`,
            loader: "js",
          }));
        },
      },
    ],
  });
  const filename = path.join(root, ".card-columnar-replay-unit.cjs");
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = (
    Module as unknown as { _nodeModulePaths: (p: string) => string[] }
  )._nodeModulePaths(root);
  (
    mod as unknown as { _compile: (code: string, name: string) => void }
  )._compile(outputFiles[0].text, filename);
  const { renderYrp } =
    mod.exports as typeof import("../../src/api/ocgcore/localReplayEngine.ts");

  const resources = await localReplayResources();
  const yrpBytes = await finishedReplayFixture(resources);
  const yrp = parseYrp(yrpBytes);
  const SQL = await initSqlJs();
  const fullBlob = compileCardColumnarBlob(SQL, resources.databases);

  // 1. 传统 SQLite 路径作为基准
  const baseline = await renderYrp(yrp, yrpBytes, resources, () => {});

  // 2. 注入内存版 IndexedDB 模拟 neos-card-columnar-v2 缓存，走零 SQLite 列式回放路径
  const originalIndexedDb = globalThis.indexedDB;
  const mockMeta = {
    formatVersion: COLUMNAR_FORMAT_VERSION,
    locale: "zh-CN",
    releaseUrl: "cards.cdb",
    preReleaseUrl: "test-release.cdb",
    releaseFingerprint: fingerprintArrayBuffer(resources.databases.release),
    preReleaseFingerprint: fingerprintArrayBuffer(
      resources.databases.preRelease,
    ),
    savedAt: Date.now(),
    coreByteLength: extractCoreColumnarSlice(fullBlob).byteLength,
    totalByteLength: fullBlob.byteLength,
  };
  const makeRequest = <T>(result: T) => {
    const req: {
      result?: T;
      onsuccess?: () => void;
      onerror?: () => void;
    } = {};
    queueMicrotask(() => {
      req.result = result;
      req.onsuccess?.();
    });
    return req;
  };
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open: () => {
        const openReq: {
          result?: unknown;
          onsuccess?: () => void;
          onerror?: () => void;
          onupgradeneeded?: () => void;
        } = {};
        const db = {
          objectStoreNames: { contains: () => true },
          close: () => {},
          transaction: () => {
            const tx: {
              objectStore: (name: string) => unknown;
              oncomplete?: () => void;
            } = {
              objectStore: (name: string) =>
                name === "meta"
                  ? {
                      getAll: () => makeRequest([mockMeta]),
                      get: () => makeRequest(mockMeta),
                    }
                  : {
                      get: () => makeRequest(fullBlob),
                    },
            };
            queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.()));
            return tx;
          },
        };
        queueMicrotask(() => {
          openReq.result = db;
          openReq.onsuccess?.();
        });
        return openReq;
      },
    },
  });

  try {
    const columnarResult = await renderYrp(
      yrp,
      yrpBytes,
      {
        ...resources,
        sqlWasm: new ArrayBuffer(0),
        databases: {
          release: new ArrayBuffer(0),
          preRelease: new ArrayBuffer(0),
        },
      },
      () => {},
    );
    assert.deepEqual(
      new Uint8Array(columnarResult.replay),
      new Uint8Array(baseline.replay),
    );
    assert.deepEqual(columnarResult.decks, baseline.decks);
  } finally {
    if (originalIndexedDb === undefined) {
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    } else {
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        value: originalIndexedDb,
      });
    }
  }

  // 3. 完全无 IndexedDB / 隐私受限环境下，分别验证直传 columnarBuffer 与按需 loadColumnarBuffer 内存兜底
  const mainThreadCoreView = new CoreColumnarView(
    extractCoreColumnarSlice(fullBlob),
  );
  assert.equal(
    mainThreadCoreView.getBuffer().byteLength,
    mainThreadCoreView.coreByteLength,
  );
  const directFallbackResult = await renderYrp(
    yrp,
    yrpBytes,
    {
      ...resources,
      locale: "zh-CN",
      columnarBuffer: mainThreadCoreView.cloneCoreBuffer(),
      sqlWasm: new ArrayBuffer(0),
      databases: {
        release: new ArrayBuffer(0),
        preRelease: new ArrayBuffer(0),
      },
    },
    () => {},
  );
  assert.deepEqual(
    new Uint8Array(directFallbackResult.replay),
    new Uint8Array(baseline.replay),
  );

  let pullCount = 0;
  const pullFallbackResult = await renderYrp(
    yrp,
    yrpBytes,
    {
      ...resources,
      locale: "en-US",
      sqlWasm: new ArrayBuffer(0),
      databases: {
        release: new ArrayBuffer(0),
        preRelease: new ArrayBuffer(0),
      },
    },
    () => {},
    {
      loadColumnarBuffer: async () => {
        pullCount++;
        return mainThreadCoreView.cloneCoreBuffer();
      },
    },
  );
  assert.equal(pullCount, 1);
  assert.deepEqual(
    new Uint8Array(pullFallbackResult.replay),
    new Uint8Array(baseline.replay),
  );
});

test("CoreColumnarView 与 FullColumnarView 完整支持回放引擎全部卡片数值字段，且多语言列式缓存精确优先匹配 preferredLocale", async () => {
  const { _CardDataEntry: CardDataEntry } = await import("koishipro-core.js");
  const SQL = await initSqlJs();
  const relDb = new SQL.Database();
  const preDb = new SQL.Database();
  relDb.run(FULL_SCHEMA_SQL);
  preDb.run(FULL_SCHEMA_SQL);

  // 覆盖普通/效果、灵摆（lscale/rscale）、连接（linkMarkers/def）、异画 alias 与同名规则 ruleCode、64 位 setcode
  insertSeedCards(relDb, [
    {
      id: 2000,
      ot: 3,
      alias: 0,
      setcode: "-9223090553277644796",
      type: 0x1000021, // 灵摆效果怪兽
      atk: 2500,
      def: 2000,
      level: (7 << 24) | (2 << 16) | 7,
      race: 0x2,
      attribute: 0x20,
      category: 0x100,
      name: "灵摆基准卡",
      desc: "灵摆测试",
    },
    {
      id: 2005,
      ot: 3,
      alias: 2000, // 差值 < 20，属于异画卡，alias 保留为 2000，ruleCode 为 0
      setcode: 0x00dd,
      type: 0x1000021,
      atk: 2500,
      def: 2000,
      level: (7 << 24) | (2 << 16) | 7,
      race: 0x2,
      attribute: 0x20,
      category: 0x100,
      name: "灵摆异画卡",
      desc: "异画测试",
    },
    {
      id: 3000,
      ot: 1,
      alias: 2000, // 差值 >= 20，属于同名规则卡，ruleCode 解析为 2000
      setcode: 0x1234,
      type: 0x4000021, // 连接效果怪兽
      atk: 2300,
      def: 0x147, // 连接标记位掩码
      level: 3,
      race: 0x1000000,
      attribute: 0x10,
      category: 0x4,
      name: "连接规则同名卡",
      desc: "连接测试",
    },
  ]);

  const release = relDb.export().slice().buffer as ArrayBuffer;
  const preRelease = preDb.export().slice().buffer as ArrayBuffer;
  relDb.close();
  preDb.close();

  const fullBlob = compileCardColumnarBlob(SQL, { release, preRelease });
  const fullView = new FullColumnarView(fullBlob);
  const clonedCoreBuf = fullView.cloneCoreBuffer();
  assert.ok(clonedCoreBuf.byteLength <= fullBlob.byteLength);
  const coreView = new CoreColumnarView(clonedCoreBuf);

  for (const id of [2000, 2005, 3000]) {
    const coreRow = coreView.readCoreRow(id)!;
    const fullRow = fullView.readCoreRow(id)!;
    assert.deepEqual(coreRow, fullRow);

    const entry = new CardDataEntry().fromSqljsRow({
      id: coreRow.id,
      ot: coreRow.ot,
      alias: coreRow.alias,
      setcode: coreRow.setcode.toString(),
      type: coreRow.type,
      atk: coreRow.atk,
      def: coreRow.def,
      level: coreRow.level,
      race: coreRow.race,
      attribute: coreRow.attribute,
      category: coreRow.category,
    } as never);

    if (id === 2000) {
      assert.equal(entry.code, 2000);
      assert.equal(entry.level, 7);
      assert.equal(entry.lscale, 7);
      assert.equal(entry.rscale, 2);
      assert.equal(entry.attack, 2500);
      assert.equal(entry.defense, 2000);
      assert.equal(entry.race, 0x2);
      assert.equal(entry.attribute, 0x20);
    } else if (id === 2005) {
      assert.equal(entry.alias, 2000);
      assert.equal(entry.ruleCode, 0);
    } else if (id === 3000) {
      assert.equal(entry.alias, 0);
      assert.equal(entry.ruleCode, 2000);
      assert.equal(entry.linkMarker, 0x147);
      assert.equal(entry.defense, 0);
      assert.equal(entry.level, 3);
    }
  }

  // 验证 readLatestColumnarCacheBlob(preferredLocale) 多语言精确匹配、降序回退与 touchColumnarCacheSavedAt
  const originalIndexedDb = globalThis.indexedDB;
  const metaMap = new Map<string, Record<string, unknown>>([
    [
      "zh-CN",
      {
        formatVersion: COLUMNAR_FORMAT_VERSION,
        locale: "zh-CN",
        releaseUrl: "zh/cards.cdb",
        preReleaseUrl: "zh/pre.cdb",
        releaseFingerprint: "fp-zh",
        preReleaseFingerprint: "fp-pre-zh",
        savedAt: 1000,
        coreByteLength: clonedCoreBuf.byteLength,
        totalByteLength: fullBlob.byteLength,
      },
    ],
    [
      "en-US",
      {
        formatVersion: COLUMNAR_FORMAT_VERSION,
        locale: "en-US",
        releaseUrl: "en/cards.cdb",
        preReleaseUrl: "en/pre.cdb",
        releaseFingerprint: "fp-en",
        preReleaseFingerprint: "fp-pre-en",
        savedAt: 5000,
        coreByteLength: clonedCoreBuf.byteLength,
        totalByteLength: fullBlob.byteLength,
      },
    ],
  ]);
  const blobMap = new Map<string, ArrayBuffer>([
    ["zh-CN", clonedCoreBuf],
    ["en-US", fullBlob],
  ]);
  const makeReq = <T>(fn: () => T) => {
    const req: { result?: T; onsuccess?: () => void; onerror?: () => void } =
      {};
    queueMicrotask(() => {
      req.result = fn();
      req.onsuccess?.();
    });
    return req;
  };
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: {
      open: () => {
        const openReq: { result?: unknown; onsuccess?: () => void } = {};
        const db = {
          objectStoreNames: { contains: () => true },
          close: () => {},
          transaction: () => {
            const tx: {
              objectStore: (name: string) => unknown;
              oncomplete?: () => void;
            } = {
              objectStore: (name: string) =>
                name === "meta"
                  ? {
                      getAll: () => makeReq(() => [...metaMap.values()]),
                      get: (key: string) => makeReq(() => metaMap.get(key)),
                      put: (val: Record<string, unknown>, key: string) =>
                        makeReq(() => {
                          metaMap.set(key, val);
                          return key;
                        }),
                    }
                  : {
                      get: (key: string) => makeReq(() => blobMap.get(key)),
                    },
            };
            queueMicrotask(() =>
              queueMicrotask(() => queueMicrotask(() => tx.oncomplete?.())),
            );
            return tx;
          },
        };
        queueMicrotask(() => {
          openReq.result = db;
          openReq.onsuccess?.();
        });
        return openReq;
      },
    },
  });

  try {
    // 尽管 en-US 的 savedAt (5000) 更新，请求 zh-CN 必须精确命中 zh-CN！
    const exactZh = await readLatestColumnarCacheBlob("zh-CN");
    assert.equal(exactZh?.meta.locale, "zh-CN");
    assert.equal(exactZh?.blob, clonedCoreBuf);
    assert.ok(exactZh);
    const key = columnarCacheKey("zh-CN", exactZh.meta);
    assert.equal(
      (await readLatestColumnarCacheBlob("zh-CN", { expectedKey: key }))?.blob,
      clonedCoreBuf,
    );
    const otherSource = columnarCacheKey("zh-CN", {
      ...exactZh.meta,
      releaseUrl: "https://other.example.test/zh-CN/cards.cdb",
    });
    assert.equal(
      await readLatestColumnarCacheBlob("zh-CN", { expectedKey: otherSource }),
      null,
    );

    // 请求尚未缓存的 ja-JP 时，exactLocaleOnly: true 严格返回 null（供回放引擎优先拉取主线程最新同语种 CoreColumnarView），默认模式则按 savedAt 降序回退至 en-US (5000)
    const exactMissJa = await readLatestColumnarCacheBlob("ja-JP", {
      exactLocaleOnly: true,
    });
    assert.equal(exactMissJa, null);
    const fallbackEn = await readLatestColumnarCacheBlob("ja-JP");
    assert.equal(fallbackEn?.meta.locale, "en-US");

    // 刷新 zh-CN 的 savedAt 后，再次回退应命中刚被刷新的 zh-CN (9000)
    assert.equal(await touchColumnarCacheSavedAt("zh-CN", 9000), true);
    const fallbackAfterTouch = await readLatestColumnarCacheBlob("ja-JP");
    assert.equal(fallbackAfterTouch?.meta.locale, "zh-CN");
  } finally {
    if (originalIndexedDb === undefined) {
      delete (globalThis as { indexedDB?: unknown }).indexedDB;
    } else {
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        value: originalIndexedDb,
      });
    }
  }
});

test("isSuperReleaseCard 使用 O(1) Set 索引准确匹配并支持版本记录", async (t) => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { outputFiles } = await build({
    entryPoints: [path.join(root, "src/api/superPreRelease.ts")],
    alias: { "@": path.join(root, "src") },
    define: { "import.meta.env": '{"DEV":true,"PROD":false}' },
    bundle: true,
    packages: "external",
    platform: "node",
    format: "cjs",
    supported: { "dynamic-import": false },
    write: false,
  });
  const filename = path.join(root, ".super-pre-release-unit.cjs");
  const mod = new Module(filename);
  mod.filename = filename;
  mod.paths = (
    Module as unknown as { _nodeModulePaths: (p: string) => string[] }
  )._nodeModulePaths(root);
  (
    mod as unknown as { _compile: (code: string, name: string) => void }
  )._compile(outputFiles[0].text, filename);
  const { initSuperPrerelease, isSuperReleaseCard, getSuperPrereleaseVersion } =
    mod.exports as typeof import("../../src/api/superPreRelease.ts");

  const payload = JSON.stringify(
    Array.from({ length: 10_000 }, (_, i) => ({ id: 100_000_000 + i })),
  );
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(payload, { status: 200 }),
  );
  await initSuperPrerelease("v-test-2026");
  assert.equal(getSuperPrereleaseVersion(), "v-test-2026");
  assert.equal(isSuperReleaseCard(100_000_000), true);
  assert.equal(isSuperReleaseCard(100_009_999), true);
  assert.equal(isSuperReleaseCard(89631139), false);

  const t0 = performance.now();
  for (let i = 0; i < 10_000; i++) {
    assert.equal(isSuperReleaseCard(100_000_000 + i), true);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 100, `O(1) Set 查 10,000 次耗时异常: ${elapsedMs}ms`);
});
