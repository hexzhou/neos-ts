import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

import initSqlJs from "sql.js";

import {
  CardSources,
  validateCardDatabase,
} from "../../src/api/ocgcore/cardSources.ts";
import {
  localReplayResources,
  preReleaseReplayResources,
} from "../helpers/localReplayResources.ts";

test("display classification and core precedence remain independent when card IDs overlap", async () => {
  const resources = await localReplayResources();
  const SQL = await initSqlJs();
  const db = new SQL.Database(new Uint8Array(resources.databases.preRelease));
  db.run(
    "INSERT INTO datas VALUES (89631139, 1, 0, 0, 33, 123, 123, 4, 1, 1, 0); INSERT INTO texts VALUES (89631139, '超先行版本', '');",
  );
  resources.databases.preRelease = db.export().slice().buffer;
  db.close();
  const sources = new CardSources(SQL, resources.databases);
  try {
    assert.equal(sources.readDisplayCard(89631139, true).data.atk, 123);
    assert.equal(sources.readDisplayCard(89631139, false).data.atk, 3000);
    const require = createRequire(import.meta.url);
    const { SqljsCardReader } = require("koishipro-core.js");
    const reader = SqljsCardReader(SQL, ...sources.coreBuffers());
    assert.equal(reader.apply(89631139).attack, 3000);
    assert.equal(sources.preReleaseScriptCards().has(89631139), true);
  } finally {
    sources.close();
  }
});

test("Lua requirements include effects and normal pendulums but exclude normal monsters and tokens", async () => {
  const resources = await localReplayResources();
  const SQL = await initSqlJs();
  const db = new SQL.Database(new Uint8Array(resources.databases.preRelease));
  for (const [id, type] of [
    [1, 17],
    [2, 33],
    [3, 0x1000011],
    [4, 0x4001],
  ])
    db.run("INSERT INTO datas VALUES (?, 1, 0, 0, ?, 0, 0, 4, 1, 1, 0)", [
      id,
      type,
    ]);
  resources.databases.preRelease = db.export().slice().buffer;
  db.close();
  const sources = new CardSources(SQL, resources.databases);
  try {
    assert.deepEqual([...sources.preReleaseScriptCards()], [2, 3]);
  } finally {
    sources.close();
  }
});

test("search retains both sources and absent display cards stay absent", async () => {
  const resources = await localReplayResources();
  const SQL = await initSqlJs();
  const sources = new CardSources(SQL, resources.databases);
  try {
    assert.deepEqual(
      sources.search(
        (db) =>
          db
            .exec("SELECT id FROM datas ORDER BY id")[0]
            ?.values.map(([id]) => id) ?? [],
      ),
      [46986414, 89631139],
    );
    assert.equal(sources.readDisplayCard(89631139, true).data.atk, undefined);
    assert.equal(sources.readDisplayCard(999, false).data.atk, undefined);
  } finally {
    sources.close();
  }
});

test("only the official database can confirm the target of a password change", async () => {
  const { resources } = await preReleaseReplayResources();
  const sources = new CardSources(await initSqlJs(), resources.databases);
  try {
    assert.equal(sources.hasReleasedCard(89631139), true);
    assert.equal(sources.hasReleasedCard(100000001), false);
    assert.equal(sources.hasReleasedCard(999), false);
  } finally {
    sources.close();
  }
});

for (const [table, column] of [
  ["datas", "id"],
  ["datas", "type"],
  ["texts", "id"],
  ["texts", "name"],
  ["texts", "desc"],
]) {
  test(`rejects a card database missing ${table}.${column} even on a cache hit`, async () => {
    const SQL = await initSqlJs();
    const db = new SQL.Database();
    db.run(
      "CREATE TABLE datas (id, type); CREATE TABLE texts (id, name, desc)",
    );
    db.run(`ALTER TABLE ${table} DROP COLUMN ${column}`);
    const bytes = db.export().slice().buffer;
    db.close();
    for (const full of [false, true])
      assert.throws(
        () => validateCardDatabase(SQL, bytes, full),
        /no such column/,
      );
    assert.throws(
      () => new CardSources(SQL, { release: bytes, preRelease: bytes }),
      /no such column/,
    );
  });
}

test("full validation rejects a truncated file and a corrupt data page with an intact schema", async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(
    "CREATE TABLE datas (id, type); CREATE TABLE texts (id, name, desc); INSERT INTO datas VALUES (1, 2)",
  );
  const size = Number(db.exec("PRAGMA page_size")[0].values[0][0]);
  const page = Number(
    db.exec("SELECT rootpage FROM sqlite_master WHERE name = 'datas'")[0]
      .values[0][0],
  );
  const bytes = db.export().slice().buffer;
  db.close();
  validateCardDatabase(SQL, bytes);
  assert.throws(() => validateCardDatabase(SQL, bytes.slice(0, -1)));
  // 破坏数据页的页类型，保持文件长度和 sqlite_master 不变。
  new Uint8Array(bytes)[(page - 1) * size] = 0;
  validateCardDatabase(SQL, bytes, false);
  assert.throws(
    () => validateCardDatabase(SQL, bytes),
    /完整性校验失败|malformed/,
  );
});

test("a missing source cannot be exposed as ready", async () => {
  const resources = await localReplayResources();
  const SQL = await initSqlJs();
  assert.throws(
    () =>
      new CardSources(SQL, {
        ...resources.databases,
        preRelease: new ArrayBuffer(0),
      }),
    /全部加载完成/,
  );
});

test("memory FTS matches SQLite LIKE across ASCII case, wildcards, and filters", async () => {
  const resources = await localReplayResources();
  const SQL = await initSqlJs();
  const rel = new SQL.Database(new Uint8Array(resources.databases.release));
  const cards = [
    [
      101,
      0x1000021,
      1000,
      1200,
      (5 << 24) | (5 << 16) | 4,
      1,
      2,
      "Blue-Eyes Hero",
      "Destroy _all_ 100% cards",
    ],
    [102, 17, 3000, 2500, 8, 8192, 16, "青眼 White", "Normal monster"],
    [103, 2, 0, 0, 0, 0, 0, "Dark Spell %", "Draw 2 cards\nThen discard"],
    [104, 17, 0, 0, 1, 1, 1, "甲𠮷乙", ""],
  ] as const;
  for (const [id, type, atk, def, lv, race, attr, name, desc] of cards) {
    rel.run("INSERT INTO datas VALUES (?, 3, 0, 0, ?, ?, ?, ?, ?, ?, 0)", [
      id,
      type,
      atk,
      def,
      lv,
      race,
      attr,
    ]);
    rel.run("INSERT INTO texts VALUES (?, ?, ?)", [id, name, desc]);
  }
  rel.run(
    "UPDATE datas SET setcode = 1311673391471722497, alias = 102 WHERE id = 101; UPDATE datas SET alias = 5000 WHERE id = 102",
  );
  resources.databases.release = rel.export().slice().buffer;
  const sources = new CardSources(SQL, resources.databases);
  const empty = {
    levels: [] as number[],
    lscales: [] as number[],
    types: [] as number[],
    races: [] as number[],
    attributes: [] as number[],
    atk: { min: null as number | null, max: null as number | null },
    def: { min: null as number | null, max: null as number | null },
  };
  const sqliteQuery = (q: string, namesOnly: boolean, extraSql = "") => {
    const col = namesOnly
      ? "COALESCE(texts.name, '')"
      : "(COALESCE(texts.name, '') || COALESCE(texts.desc, ''))";
    const stmt = rel.prepare(
      `SELECT datas.id FROM datas INNER JOIN texts ON datas.id = texts.id WHERE (${col} LIKE $q) ${extraSql}`,
    );
    stmt.bind({ $q: `%${q.trim().split(" ").join("%")}%` });
    const ids: number[] = [];
    while (stmt.step()) ids.push(Number(stmt.getAsObject().id));
    stmt.free();
    return ids;
  };
  const cases = [
    { query: "", conditions: empty, namesOnly: false, sql: "" },
    { query: "blue hero", conditions: empty, namesOnly: true, sql: "" },
    { query: "WHITE", conditions: empty, namesOnly: true, sql: "" },
    { query: "cards then", conditions: empty, namesOnly: false, sql: "" },
    { query: "100%", conditions: empty, namesOnly: false, sql: "" },
    { query: "_all_", conditions: empty, namesOnly: false, sql: "" },
    { query: "甲_乙", conditions: empty, namesOnly: true, sql: "" },
    {
      query: "",
      conditions: {
        ...empty,
        levels: [4],
        lscales: [5],
        atk: { min: 500, max: 1500 },
      },
      namesOnly: false,
      sql: "AND ((level & 0xff) = 4) AND (((level >> 24) & 0xff) = 5) AND (atk BETWEEN 500 AND 1500 AND (type & 1) > 0)",
    },
    {
      query: "",
      conditions: { ...empty, atk: { min: -2, max: 1000 } },
      namesOnly: false,
      sql: "AND (atk BETWEEN -2 AND 1000 AND (type & 1) > 0)",
    },
  ];
  try {
    const [first] = sources.searchFts({
      query: "blue",
      namesOnly: true,
      conditions: empty,
    });
    assert.equal(first.data.setcodeExact, "1311673391471722497");
    assert.equal(first.data.artworkBaseAlias, 5000);
    const copy = sources.readDisplayCard(101, false);
    copy.data.atk = 0;
    assert.equal(sources.readDisplayCard(101, false).data.atk, 1000);
    for (const c of cases) {
      const expected = sqliteQuery(c.query, c.namesOnly, c.sql);
      const actual = sources.searchFts(c).map((m) => m.id);
      assert.deepEqual(actual, expected, JSON.stringify(c));
    }
  } finally {
    rel.close();
    sources.close();
  }
});
