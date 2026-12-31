import type { Database, SqlJsStatic } from "sql.js";

import i18next from "../../infra/i18n.ts";
import type { FtsParams } from "../../middleware/sqlite/fts";
import { matchesType } from "../../middleware/sqlite/typeCondition.ts";
import type { CardData, CardMeta, CardText } from "../cards";

export interface CardDatabaseResources {
  release: ArrayBuffer;
  preRelease: ArrayBuffer;
}

const TYPE_MONSTER = 0x1;
const TYPE_LINK = 0x4000000;
const REQUIRED_COLUMNS =
  "SELECT id, type FROM datas LIMIT 0; SELECT id, name, desc FROM texts LIMIT 0";

function asciiLower(s: string): string {
  // 严格等价 SQLite 默认 LIKE：仅折叠 ASCII A-Z，非 ASCII 字符保持原样。
  let out = "";
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      if (i > last) out += s.slice(last, i);
      out += String.fromCharCode(c + 32);
      last = i + 1;
    }
  }
  return last === 0 ? s : out + s.slice(last);
}

function readTable(db: Database, table: "datas" | "texts", id?: number) {
  // SQL.js converts INTEGER to Number; capture the exact 64-bit series code before conversion.
  const includeSetcode =
    table === "datas" &&
    id === undefined &&
    db
      .exec("PRAGMA table_info(datas)")[0]
      ?.values.some(([, name]) => name === "setcode");
  const columnsSql = includeSetcode
    ? "*, CAST(setcode AS TEXT) AS setcodeExact"
    : "*";
  const res = db.exec(
    `SELECT ${columnsSql} FROM ${table}${
      id === undefined ? "" : " WHERE id = ?"
    }`,
    id === undefined ? undefined : [id],
  );
  if (!res.length) return [];
  const { columns, values } = res[0];
  const rows: Record<string, any>[] = new Array(values.length);
  for (let r = 0; r < values.length; r++) {
    const row: Record<string, any> = {};
    const vals = values[r];
    for (let c = 0; c < columns.length; c++) {
      if (vals[c] !== null) row[columns[c]] = vals[c];
    }
    rows[r] = row;
  }
  return rows;
}

export function constructCardMeta(
  id: number,
  data: CardData,
  text: CardText,
): CardMeta {
  const level = data.level ?? 0;
  data.level = level & 0xff;
  data.lscale = (level >> 24) & 0xff;
  data.rscale = (level >> 16) & 0xff;
  if ((data.type ?? 0) & TYPE_LINK) {
    data.link = data.level;
    data.linkMarkers = data.def ?? 0;
  }
  return { id, data, text };
}

interface IndexedCard {
  id: number;
  type: number | undefined;
  levelLow: number | undefined;
  lscale: number | undefined;
  atk: number | undefined;
  def: number | undefined;
  race: number | undefined;
  attribute: number | undefined;
  nameLow: string;
  fullLow: string;
  meta: CardMeta;
}

class CardDbIndex {
  private readonly datas = new Map<number, CardData>();
  private readonly texts = new Map<number, CardText>();
  private ids?: Set<number>;
  private entries?: IndexedCard[];
  private nameBigrams?: Map<string, number[]>;
  private fullBigrams?: Map<string, number[]>;

  readonly db: Database;

  constructor(SQL: SqlJsStatic, bytes: ArrayBuffer) {
    this.db = new SQL.Database(new Uint8Array(bytes));
    try {
      this.db.exec(REQUIRED_COLUMNS);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  readDisplayCard(id: number) {
    if (!this.entries && !this.datas.has(id) && !this.texts.has(id)) {
      const [data] = readTable(this.db, "datas", id);
      const [text] = readTable(this.db, "texts", id);
      if (data) this.datas.set(id, data);
      if (text) this.texts.set(id, text);
    }
    // 对局会改写卡片数值，每次读取都返回独立的资料。
    return { data: { ...this.datas.get(id) }, text: { ...this.texts.get(id) } };
  }

  hasCard(id: number) {
    if (this.entries) return this.datas.has(id);
    this.ids ??= new Set(
      this.db
        .exec("SELECT id FROM datas")[0]
        ?.values.map(([code]) => Number(code)),
    );
    return this.ids.has(id);
  }

  private loadEntries() {
    const entries: IndexedCard[] = [];
    for (const row of readTable(this.db, "datas")) {
      const id = Number(row.id);
      this.datas.set(id, row as CardData);
    }
    for (const row of readTable(this.db, "texts")) {
      const id = Number(row.id);
      const text = row as CardText;
      this.texts.set(id, text);
      const rawData = this.datas.get(id);
      if (!rawData) continue;
      const name = typeof text.name === "string" ? text.name : "";
      const desc = typeof text.desc === "string" ? text.desc : "";
      const nameLow = asciiLower(name);
      const fullLow = asciiLower(name + desc);
      const rawLevel = rawData.level;
      entries.push({
        id,
        type: rawData.type,
        levelLow: rawLevel !== undefined ? rawLevel & 0xff : undefined,
        lscale: rawLevel !== undefined ? (rawLevel >> 24) & 0xff : undefined,
        atk: rawData.atk,
        def: rawData.def,
        race: rawData.race,
        attribute: rawData.attribute,
        nameLow,
        fullLow,
        meta: constructCardMeta(
          id,
          {
            ...rawData,
            artworkBaseAlias: this.datas.get(rawData.alias ?? 0)?.alias,
          },
          text,
        ),
      });
    }
    this.ids = undefined;
    return entries;
  }

  private indexBigrams(entries: IndexedCard[], key: "nameLow" | "fullLow") {
    const index = new Map<string, number[]>();
    for (let docIdx = 0; docIdx < entries.length; docIdx++) {
      const str = entries[docIdx][key];
      for (let i = 0; i < str.length - 1; i++) {
        const bg = str.slice(i, i + 2);
        const list = index.get(bg);
        if (!list) index.set(bg, [docIdx]);
        else if (list[list.length - 1] !== docIdx) list.push(docIdx);
      }
    }
    return index;
  }

  search(params: FtsParams): CardMeta[] {
    const trimmed = params.query.trim();
    const tokens = trimmed ? trimmed.split(/ +/) : [];
    const namesOnly = !!params.namesOnly;
    const { types, levels, lscales, atk, def, races, attributes } =
      params.conditions;

    const hasAtk = atk.min !== null || atk.max !== null;
    const hasDef = def.min !== null || def.max !== null;
    const atkMin = atk.min ?? -2;
    const atkMax = atk.max ?? 9999999;
    const defMin = def.min ?? -2;
    const defMax = def.max ?? 9999999;

    // 显式通配符沿用 SQLite LIKE，包括 _ 匹配单个 Unicode 字符的规则。
    let wildcardIds: Set<number> | undefined;
    if (/[%_]/.test(trimmed)) {
      const column = namesOnly
        ? "COALESCE(name, '')"
        : "(COALESCE(name, '') || COALESCE(desc, ''))";
      const hits = this.db.exec(`SELECT id FROM texts WHERE ${column} LIKE ?`, [
        `%${tokens.join("%")}%`,
      ])[0];
      if (!hits) return [];
      wildcardIds = new Set(hits.values.map(([id]) => Number(id)));
    }
    const entries = (this.entries ??= this.loadEntries());
    const lowerTokens = wildcardIds ? [] : tokens.map(asciiLower);
    const literals = lowerTokens.filter((token) => token.length >= 2);

    // 通过 2-gram 倒排链表求交集缩窄候选集（跳过超高频词表与无用长交集）
    let candidates: number[] | undefined;
    if (literals.length > 0) {
      const bigramMap = namesOnly
        ? (this.nameBigrams ??= this.indexBigrams(entries, "nameLow"))
        : (this.fullBigrams ??= this.indexBigrams(entries, "fullLow"));
      const lists: number[][] = [];
      for (const lit of literals) {
        for (let i = 0; i < lit.length - 1; i++) {
          const list = bigramMap.get(lit.slice(i, i + 2));
          if (!list) return [];
          lists.push(list);
        }
      }
      if (lists.length > 0) {
        lists.sort((a, b) => a.length - b.length);
        const cap = Math.min(lists.length, 3);
        if (lists[0].length <= entries.length * 0.35) {
          candidates = lists[0];
          for (let i = 1; i < cap && candidates.length > 8; i++) {
            if (lists[i].length > entries.length * 0.5) break;
            candidates = intersectSorted(candidates, lists[i]);
          }
          if (candidates.length === 0) return [];
        }
      }
    }

    const allTypes = params.conditions.typeMatch === "all";
    const { mask: typeMask, slow: slowTypes } = buildRangeMask(
      types,
      allTypes ? "pow2" : "bit",
    );
    const { mask: levelMask, slow: slowLevels } = buildRangeMask(
      levels,
      "index",
    );
    const { mask: lscaleMask, slow: slowLscales } = buildRangeMask(
      lscales,
      "index",
    );
    const { mask: raceMask, slow: slowRaces } = buildRangeMask(races, "pow2");
    const { mask: attrMask, slow: slowAttrs } = buildRangeMask(
      attributes,
      "pow2",
    );

    const out: CardMeta[] = [];
    const total = candidates ? candidates.length : entries.length;
    const tokLen = lowerTokens.length;
    for (let k = 0; k < total; k++) {
      const e = entries[candidates ? candidates[k] : k];
      if (wildcardIds && !wildcardIds.has(e.id)) continue;
      if (
        types.length &&
        !matchesType(e.type, types, typeMask, slowTypes, allTypes)
      )
        continue;

      if (!matchIndexMask(e.levelLow, levels, levelMask, slowLevels)) continue;
      if (!matchIndexMask(e.lscale, lscales, lscaleMask, slowLscales)) continue;
      if (hasAtk && !inStatRange(e.type, e.atk, atkMin, atkMax)) continue;
      if (hasDef && !inStatRange(e.type, e.def, defMin, defMax)) continue;
      if (!matchPow2Mask(e.race, races, raceMask, slowRaces)) continue;
      if (!matchPow2Mask(e.attribute, attributes, attrMask, slowAttrs))
        continue;

      if (tokLen > 0) {
        const hay = namesOnly ? e.nameLow : e.fullLow;
        if (tokLen === 1) {
          if (!hay.includes(lowerTokens[0])) continue;
        } else {
          let pos = 0;
          let matched = true;
          for (let t = 0; t < tokLen; t++) {
            const idx = hay.indexOf(lowerTokens[t], pos);
            if (idx === -1) {
              matched = false;
              break;
            }
            pos = idx + lowerTokens[t].length;
          }
          if (!matched) continue;
        }
      }

      out.push(e.meta);
    }
    return out;
  }
}

function buildRangeMask(vals: number[], mode: "bit" | "index" | "pow2") {
  let mask = 0;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (
      mode === "index"
        ? v < 0 || v > 30
        : v <= 0 || v > 0x7fffffff || (mode === "pow2" && (v & (v - 1)) !== 0)
    )
      return { mask: 0, slow: true };
    mask |= mode === "index" ? 1 << v : v;
  }
  return { mask, slow: false };
}

function matchIndexMask(
  val: number | undefined,
  vals: number[],
  mask: number,
  slow: boolean,
) {
  if (!vals.length) return true;
  if (val === undefined) return false;
  if (slow) return vals.some((x) => val === x);
  return val >= 0 && val <= 30 && (mask & (1 << val)) !== 0;
}

function matchPow2Mask(
  val: number | undefined,
  vals: number[],
  mask: number,
  slow: boolean,
) {
  if (!vals.length) return true;
  if (val === undefined) return false;
  if (slow) return vals.some((x) => val === x);
  return val > 0 && (val & mask) !== 0 && (val & (val - 1)) === 0;
}

function inStatRange(
  type: number | undefined,
  stat: number | undefined,
  min: number,
  max: number,
) {
  return (
    type !== undefined &&
    (type & TYPE_MONSTER) > 0 &&
    stat !== undefined &&
    stat >= min &&
    stat <= max
  );
}

function intersectSorted(a: number[], b: number[]): number[] {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  // 当 b 远大于 a 时使用二分查找跳跃
  if (b.length > a.length * 8) {
    for (; i < a.length; i++) {
      const target = a[i];
      let lo = j;
      let hi = b.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const v = b[mid];
        if (v === target) {
          out.push(target);
          j = mid + 1;
          break;
        }
        if (v < target) lo = mid + 1;
        else hi = mid - 1;
      }
      if (lo > hi) j = lo;
      if (j >= b.length) break;
    }
    return out;
  }
  while (i < a.length && j < b.length) {
    const va = a[i];
    const vb = b[j];
    if (va === vb) {
      out.push(va);
      i++;
      j++;
    } else if (va < vb) i++;
    else j++;
  }
  return out;
}

/** 旧缓存只检查必需列；新下载的卡库还需校验文件长度与数据页。 */
export function validateCardDatabase(
  SQL: SqlJsStatic,
  bytes: ArrayBuffer,
  full = true,
) {
  const db = new SQL.Database(new Uint8Array(bytes));
  try {
    db.exec(REQUIRED_COLUMNS);
    if (!full) return;

    const [size, count] = db.exec("PRAGMA page_size; PRAGMA page_count;");
    const pageSize = Number(size?.values[0]?.[0]);
    const pageCount = Number(count?.values[0]?.[0]);
    if (pageSize * pageCount !== bytes.byteLength)
      throw new Error("卡片数据库长度不符，请重试");

    const rows = db.exec("PRAGMA quick_check(1)")[0]?.values;
    if (rows?.length !== 1 || rows[0].length !== 1 || rows[0][0] !== "ok")
      throw new Error("卡片数据库完整性校验失败，请重试");
  } finally {
    db.close();
  }
}

/** 卡库来源、读取顺序与超先行脚本需求共用同一份资源。 */
export class CardSources {
  private readonly release: CardDbIndex;
  private readonly preRelease: CardDbIndex;
  readonly resources: CardDatabaseResources;

  constructor(SQL: SqlJsStatic, resources: CardDatabaseResources) {
    this.resources = resources;
    if (!resources.release?.byteLength || !resources.preRelease?.byteLength)
      throw new Error(i18next.t("Errors:LoadBoth"));
    this.release = new CardDbIndex(SQL, resources.release);
    try {
      this.preRelease = new CardDbIndex(SQL, resources.preRelease);
    } catch (error) {
      this.release.db.close();
      throw error;
    }
  }

  readDisplayCard(code: number, superPreRelease: boolean) {
    return (superPreRelease ? this.preRelease : this.release).readDisplayCard(
      code,
    );
  }

  hasReleasedCard(code: number): boolean {
    return this.release.hasCard(code);
  }

  search<T>(query: (db: Database) => T[]): T[] {
    return [...query(this.release.db), ...query(this.preRelease.db)];
  }

  searchFts(params: FtsParams): CardMeta[] {
    return [...this.release.search(params), ...this.preRelease.search(params)];
  }

  /** 内核按首个命中读取，保留正式卡库优先的现有规则。 */
  coreBuffers() {
    return [this.resources.release, this.resources.preRelease].map(
      (bytes) => new Uint8Array(bytes),
    );
  }

  /** 展示分类来自 JSON；Lua 需求来自卡片类型，两者独立。 */
  preReleaseScriptCards(): ReadonlySet<number> {
    const ids = this.preRelease.db.exec(`
      SELECT id FROM datas WHERE (coalesce(type, 0) & 0x4000) = 0
      AND ((coalesce(type, 0) & 0x10) = 0 OR (type & 0x1000000) != 0)
    `)[0]?.values;
    return new Set(ids?.map(([id]) => Number(id)));
  }

  close() {
    this.release.db.close();
    this.preRelease.db.close();
  }
}

export {
  COLUMNAR_FORMAT_VERSION,
  COLUMNAR_IDB_NAME,
  COLUMNAR_MAGIC,
  type ColumnarCacheMeta,
  type ColumnarCoreRow,
  type ColumnarMemoryStats,
  compileCardColumnarBlob,
  compileCardColumnarFromDatabases,
  CoreColumnarView,
  type DisplayCardRecord,
  extractCoreColumnarSlice,
  fingerprintArrayBuffer,
  FullColumnarView,
  readColumnarCacheBlob,
  readColumnarCacheMeta,
  readLatestColumnarCacheBlob,
  writeColumnarCache,
} from "./cardColumnar.ts";
