import type { Database, SqlJsStatic } from "sql.js";

import type { FtsConditions, FtsParams } from "../../middleware/sqlite/fts";
import { matchesType } from "../../middleware/sqlite/typeCondition.ts";
import type {
  CardData,
  CardMeta,
  CardStrRange,
  CardText,
  ReadonlyCardMeta,
} from "../cards";
import type { CardDatabaseResources } from "./cardSources";

/** 二进制列式卡库魔数 "NCDB"（Little-Endian） */
export const COLUMNAR_MAGIC = 0x4244434e;
/** 列式二进制格式版本号 */
export const COLUMNAR_FORMAT_VERSION = 3;
/** 文件头固定字节数（42 × Uint32，8 字节对齐） */
const HEADER_U32_COUNT = 42;
const HEADER_BYTE_LENGTH = HEADER_U32_COUNT * 4;

/** IndexedDB 派生列式缓存数据库名称 */
export const COLUMNAR_IDB_NAME = "neos-card-columnar-v2";
const COLUMNAR_IDB_VERSION = 1;
const STORE_META = "meta";
const STORE_BLOBS = "blobs";

/** 卡片类型常量 */
const TYPE_MONSTER = 0x1;
const TYPE_LINK = 0x4000000;
const TYPE_NORMAL = 0x10;
const TYPE_TOKEN = 0x4000;
const TYPE_PENDULUM = 0x1000000;

/** Header flags 标志位 */
const HEADER_FLAG_HAS_FULL_BIGRAMS = 1 << 0;

/** 每行字段存在掩码（精确区分 NULL/缺列 与 0/空字符串） */
const BIT_HAS_DATAS = 1 << 0;
const BIT_HAS_TEXTS = 1 << 1;
const BIT_SEARCHABLE = BIT_HAS_DATAS | BIT_HAS_TEXTS;
const BIT_OT = 1 << 2;
const BIT_ALIAS = 1 << 3;
const BIT_SETCODE = 1 << 4;
const BIT_TYPE = 1 << 5;
const BIT_ATK = 1 << 6;
const BIT_DEF = 1 << 7;
const BIT_LEVEL = 1 << 8;
const BIT_RACE = 1 << 9;
const BIT_ATTRIBUTE = 1 << 10;
const BIT_CATEGORY = 1 << 11;
const BIT_ARTWORK_BASE_ALIAS = 1 << 12;
const BIT_NAME = 1 << 13;
const BIT_DESC = 1 << 14;
const BIT_HAS_STRS = 1 << 15;

/** 热卡 LRU 缓存默认容量（槽位数） */
const HOT_CARD_CACHE_CAPACITY = 512;

/** 单条卡库核心数值记录（供本地回放引擎直接构造 CardDataEntry） */
export interface ColumnarCoreRow {
  id: number;
  ot: number;
  alias: number;
  setcode: bigint;
  type: number;
  atk: number;
  def: number;
  level: number;
  race: number;
  attribute: number;
  category: number;
}

export interface ColumnarFingerprint {
  releaseUrl?: string;
  preReleaseUrl?: string;
  releaseFingerprint: string;
  preReleaseFingerprint: string;
  preReleaseVersion?: string;
}

/** 指纹随卡库资源整体传给回放线程，不依赖上一次成功写入的缓存。 */
export interface ReplayCardDatabases extends CardDatabaseResources {
  columnarFingerprint?: ColumnarFingerprint;
}

/** 同语种的快照须同时匹配来源地址、内容指纹与超先行版本。 */
export function columnarCacheKey(
  locale: string,
  fingerprint: ColumnarFingerprint,
) {
  return JSON.stringify([
    locale,
    fingerprint.releaseUrl ?? "",
    fingerprint.preReleaseUrl ?? "",
    fingerprint.releaseFingerprint,
    fingerprint.preReleaseFingerprint,
    fingerprint.preReleaseVersion ?? "",
  ]);
}

/** IndexedDB 中保存的轻量缓存指纹元数据（与完整二进制 Blob 原子同步写入） */
export interface ColumnarCacheMeta extends ColumnarFingerprint {
  formatVersion: number;
  locale: string;
  releaseUrl: string;
  preReleaseUrl: string;
  superPreVersion?: string;
  savedAt: number;
  coreByteLength: number;
  totalByteLength: number;
}

/** 卡片展示资料浅拷贝（对应 CardSources.readDisplayCard 返回结构） */
export interface DisplayCardRecord {
  data: CardData;
  text: CardText;
}

interface CachedDisplayCard extends DisplayCardRecord {
  meta?: ReadonlyCardMeta;
}

/** 列式视图内存统计信息 */
export interface ColumnarMemoryStats {
  totalCount: number;
  releaseCount: number;
  preReleaseCount: number;
  coreByteLength: number;
  totalByteLength: number;
  utf8ArenaByteLength: number;
  nameBigramKeys: number;
  nameBigramPostings: number;
  fullBigramKeys: number;
  fullBigramPostings: number;
  hasFullBigrams: boolean;
}

interface RawRow {
  id: number;
  columnIndex: number;
  hasDatas: boolean;
  hasTexts: boolean;
  fieldMask: number;
  ot: number;
  alias: number;
  artworkBaseAlias: number;
  setcode: bigint;
  type: number;
  atk: number;
  def: number;
  level: number;
  race: number;
  attribute: number;
  category: number;
  name: string;
  desc: string;
  strPresentMask: number;
  nonEmptyStrs: Array<{ slot: number; text: string }>;
}

interface BuiltBigrams {
  keys: Uint32Array;
  offsets: Uint32Array;
  postings: Uint16Array;
}

interface LikeMatcher {
  /** 纯字面片段，全部长度 >= 2 的用于 2-gram 候选缩窄 */
  literals: string[];
  /** 每个按 % 拆分后的子段（不含 %） */
  parts: Array<
    | { kind: "literal"; text: string }
    | { kind: "regex"; regex?: RegExp; pattern: string }
  >;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8");

const STR_KEYS: readonly CardStrRange[] = [
  "str1",
  "str2",
  "str3",
  "str4",
  "str5",
  "str6",
  "str7",
  "str8",
  "str9",
  "str10",
  "str11",
  "str12",
  "str13",
  "str14",
  "str15",
  "str16",
];

/** 对齐到 2 的幂次边界 */
function alignUp(value: number, alignment: number): number {
  return (value + alignment - 1) & ~(alignment - 1);
}

/** 严格等价 SQLite 默认 LIKE：仅折叠 ASCII A-Z，非 ASCII 字符保持原样。 */
export function asciiLower(s: string): string {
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

/** 构造 CardMeta（与 CardSources.constructCardMeta 语义 100% 恒等） */
function buildCardMeta(id: number, data: CardData, text: CardText): CardMeta {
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

/** 解析 SQLite 64 位整数文本，保留完整 64 位补码表示 */
function parseSignedBigInt64(raw: unknown): bigint {
  if (typeof raw === "bigint") return BigInt.asIntN(64, raw);
  if (typeof raw === "number") {
    return Number.isFinite(raw)
      ? BigInt.asIntN(64, BigInt(Math.trunc(raw)))
      : 0n;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return 0n;
    try {
      return BigInt.asIntN(64, BigInt(trimmed));
    } catch {
      const asNum = Number(trimmed);
      return Number.isFinite(asNum)
        ? BigInt.asIntN(64, BigInt(Math.trunc(asNum)))
        : 0n;
    }
  }
  return 0n;
}

/**
 * 计算 ArrayBuffer 全量快速内容指纹（4×32 位混合哈希 + 精确字节长度）。
 * 全量扫描 13 MiB 仅需约 1.5~3 ms，零外部依赖，可检测任意单字节篡改或页损坏。
 */
export function fingerprintArrayBuffer(bytes: ArrayBuffer): string {
  const len = bytes.byteLength;
  const u8 = new Uint8Array(bytes);
  let h0 = (0x811c9dc5 ^ len) >>> 0;
  let h1 = (0x9e3779b1 ^ (len * 2654435761)) >>> 0;
  let h2 = 0x85ebca6b;
  let h3 = 0xc2b2ae35;

  const u32Len = len >>> 2;
  const u32 = new Uint32Array(bytes, 0, u32Len);
  let i = 0;
  const unrolled = u32Len & ~3;
  for (; i < unrolled; i += 4) {
    h0 = Math.imul(h0 ^ u32[i], 0x01000193) >>> 0;
    h1 = Math.imul(h1 ^ u32[i + 1], 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 ^ u32[i + 2], 0xc2b2ae35) >>> 0;
    h3 = Math.imul(h3 ^ u32[i + 3], 0x27d4eb2f) >>> 0;
    // 周期性跨通道扩散避免结构对称碰撞
    h0 = (h0 + ((h1 << 7) | (h1 >>> 25))) >>> 0;
    h2 = (h2 + ((h3 << 11) | (h3 >>> 21))) >>> 0;
  }
  for (; i < u32Len; i++) {
    h0 = Math.imul(h0 ^ u32[i], 0x01000193) >>> 0;
    h1 = (h1 ^ ((h0 << 13) | (h0 >>> 19))) >>> 0;
  }
  for (let b = u32Len << 2; b < len; b++) {
    h2 = Math.imul(h2 ^ u8[b], 0x01000193) >>> 0;
    h3 = (h3 + u8[b] + b) >>> 0;
  }

  // 终态雪崩混合
  h0 ^= h2 >>> 16;
  h1 ^= h3 >>> 16;
  h2 ^= h0 >>> 13;
  h3 ^= h1 >>> 15;
  h0 = Math.imul(h0, 0x85ebca6b) >>> 0;
  h1 = Math.imul(h1, 0xc2b2ae35) >>> 0;
  h2 = Math.imul(h2, 0x27d4eb2f) >>> 0;
  h3 = Math.imul(h3, 0x01000193) >>> 0;

  return `${len}:${h0.toString(16)}:${h1.toString(16)}:${h2.toString(
    16,
  )}:${h3.toString(16)}`;
}

/** 连续 UTF-8 字符串池动态写入器 */
class Utf8ArenaWriter {
  private buf: Uint8Array;
  length = 0;

  constructor(initialCapacity = 256 * 1024) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensureCapacity(extra: number) {
    const needed = this.length + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.length), 0);
    this.buf = next;
  }

  write(text: string): number {
    if (!text) return this.length;
    // UTF-8 单 UTF-16 码元最多占 3 字节
    this.ensureCapacity(text.length * 3);
    const { written } = utf8Encoder.encodeInto(
      text,
      this.buf.subarray(this.length),
    );
    this.length += written;
    return this.length;
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }
}

/** 从单个 SQLite 数据库读取并按 id 严格升序合并 datas 与 texts */
function extractDatabaseRows(db: Database, textRows: RawRow[]): RawRow[] {
  const datasCols = new Set<string>(
    db
      .exec("PRAGMA table_info(datas)")[0]
      ?.values.map(([, name]) => String(name)) ?? [],
  );
  const textsCols = new Set<string>(
    db
      .exec("PRAGMA table_info(texts)")[0]
      ?.values.map(([, name]) => String(name)) ?? [],
  );

  const byId = new Map<number, RawRow>();
  const aliasById = new Map<number, number>();

  const ensureRow = (id: number): RawRow => {
    let row = byId.get(id);
    if (!row) {
      row = {
        id,
        columnIndex: 0,
        hasDatas: false,
        hasTexts: false,
        fieldMask: 0,
        ot: 0,
        alias: 0,
        artworkBaseAlias: 0,
        setcode: 0n,
        type: 0,
        atk: 0,
        def: 0,
        level: 0,
        race: 0,
        attribute: 0,
        category: 0,
        name: "",
        desc: "",
        strPresentMask: 0,
        nonEmptyStrs: [],
      };
      byId.set(id, row);
    }
    return row;
  };

  // 读取 datas 表
  const dataSelectParts = ["id"];
  const optionalDataCols = [
    "ot",
    "alias",
    "setcode",
    "type",
    "atk",
    "def",
    "level",
    "race",
    "attribute",
    "category",
  ] as const;
  for (const col of optionalDataCols) {
    if (datasCols.has(col)) {
      dataSelectParts.push(
        col === "setcode" ? "CAST(setcode AS TEXT) AS setcodeExact" : col,
      );
    }
  }
  const dataRes = db.exec(`SELECT ${dataSelectParts.join(", ")} FROM datas`)[0];
  if (dataRes) {
    const colIndex = new Map<string, number>();
    dataRes.columns.forEach((col, i) => colIndex.set(col, i));
    const iId = colIndex.get("id")!;
    const iOt = colIndex.get("ot");
    const iAlias = colIndex.get("alias");
    const iSetcode = colIndex.get("setcodeExact");
    const iType = colIndex.get("type");
    const iAtk = colIndex.get("atk");
    const iDef = colIndex.get("def");
    const iLevel = colIndex.get("level");
    const iRace = colIndex.get("race");
    const iAttr = colIndex.get("attribute");
    const iCat = colIndex.get("category");

    for (let r = 0; r < dataRes.values.length; r++) {
      const vals = dataRes.values[r];
      const rawId = vals[iId];
      if (rawId === null || rawId === undefined) continue;
      const id = Number(rawId) >>> 0;
      const row = ensureRow(id);
      row.hasDatas = true;
      let mask = row.fieldMask | BIT_HAS_DATAS;

      if (iOt !== undefined && vals[iOt] !== null) {
        row.ot = Number(vals[iOt]) | 0;
        mask |= BIT_OT;
      }
      if (iAlias !== undefined && vals[iAlias] !== null) {
        row.alias = Number(vals[iAlias]) >>> 0;
        aliasById.set(id, row.alias);
        mask |= BIT_ALIAS;
      }
      if (iSetcode !== undefined && vals[iSetcode] !== null) {
        row.setcode = parseSignedBigInt64(vals[iSetcode]);
        mask |= BIT_SETCODE;
      }
      if (iType !== undefined && vals[iType] !== null) {
        row.type = Number(vals[iType]) >>> 0;
        mask |= BIT_TYPE;
      }
      if (iAtk !== undefined && vals[iAtk] !== null) {
        row.atk = Number(vals[iAtk]) | 0;
        mask |= BIT_ATK;
      }
      if (iDef !== undefined && vals[iDef] !== null) {
        row.def = Number(vals[iDef]) | 0;
        mask |= BIT_DEF;
      }
      if (iLevel !== undefined && vals[iLevel] !== null) {
        row.level = Number(vals[iLevel]) >>> 0;
        mask |= BIT_LEVEL;
      }
      if (iRace !== undefined && vals[iRace] !== null) {
        row.race = Number(vals[iRace]);
        mask |= BIT_RACE;
      }
      if (iAttr !== undefined && vals[iAttr] !== null) {
        row.attribute = Number(vals[iAttr]) >>> 0;
        mask |= BIT_ATTRIBUTE;
      }
      if (iCat !== undefined && vals[iCat] !== null) {
        row.category = Number(vals[iCat]);
        mask |= BIT_CATEGORY;
      }
      row.fieldMask = mask;
    }
  }

  // 推算异画卡的 artworkBaseAlias（严格对齐 CardSources：datas.get(rawData.alias ?? 0)?.alias）
  for (const row of byId.values()) {
    if (!row.hasDatas) continue;
    const targetAlias = (row.fieldMask & BIT_ALIAS) !== 0 ? row.alias : 0;
    const baseAlias = aliasById.get(targetAlias);
    if (baseAlias !== undefined) {
      row.artworkBaseAlias = baseAlias >>> 0;
      row.fieldMask |= BIT_ARTWORK_BASE_ALIAS;
    }
  }

  // 读取 texts 表
  const textSelectParts = ["id"];
  if (textsCols.has("name")) textSelectParts.push("name");
  if (textsCols.has("desc")) textSelectParts.push("desc");
  const presentStrSlots: number[] = [];
  for (let slot = 0; slot < STR_KEYS.length; slot++) {
    if (textsCols.has(STR_KEYS[slot])) {
      textSelectParts.push(STR_KEYS[slot]);
      presentStrSlots.push(slot);
    }
  }
  const textRes = db.exec(`SELECT ${textSelectParts.join(", ")} FROM texts`)[0];
  if (textRes) {
    const colIndex = new Map<string, number>();
    textRes.columns.forEach((col, i) => colIndex.set(col, i));
    const iId = colIndex.get("id")!;
    const iName = colIndex.get("name");
    const iDesc = colIndex.get("desc");
    const strIndices = presentStrSlots.map((slot) => ({
      slot,
      index: colIndex.get(STR_KEYS[slot])!,
    }));

    for (let r = 0; r < textRes.values.length; r++) {
      const vals = textRes.values[r];
      const rawId = vals[iId];
      if (rawId === null || rawId === undefined) continue;
      const id = Number(rawId) >>> 0;
      const row = ensureRow(id);
      row.hasTexts = true;
      if (row.hasDatas) textRows.push(row);
      let mask = row.fieldMask | BIT_HAS_TEXTS;

      if (iName !== undefined && vals[iName] !== null) {
        row.name = String(vals[iName]);
        mask |= BIT_NAME;
      }
      if (iDesc !== undefined && vals[iDesc] !== null) {
        row.desc = String(vals[iDesc]);
        mask |= BIT_DESC;
      }

      let strMask = 0;
      const nonEmptyStrs: Array<{ slot: number; text: string }> = [];
      for (let s = 0; s < strIndices.length; s++) {
        const { slot, index } = strIndices[s];
        const rawStr = vals[index];
        if (rawStr !== null && rawStr !== undefined) {
          strMask |= 1 << slot;
          const text = String(rawStr);
          if (text.length > 0) {
            nonEmptyStrs.push({ slot, text });
          }
        }
      }
      row.strPresentMask = strMask;
      row.nonEmptyStrs = nonEmptyStrs;
      if (strMask !== 0) mask |= BIT_HAS_STRS;
      row.fieldMask = mask;
    }
  }

  const rows = Array.from(byId.values());
  rows.sort((a, b) => a.id - b.id);
  return rows;
}

/** 为可搜索记录构建 CSR 静态 2-gram 倒排表（32 位无符号 UTF-16 bigram key + Uint16Array posting list） */
function buildBigramCsr(
  rows: readonly RawRow[],
  mode: "name" | "full",
): BuiltBigrams {
  const postingMap = new Map<number, number[]>();
  let totalPostings = 0;

  for (let docIdx = 0; docIdx < rows.length; docIdx++) {
    const row = rows[docIdx];
    // 严格等价 datas INNER JOIN texts：仅两表均存在的卡参与检索与倒排表构建
    if ((row.fieldMask & BIT_SEARCHABLE) !== BIT_SEARCHABLE) continue;
    const text =
      mode === "name" ? asciiLower(row.name) : asciiLower(row.name + row.desc);
    const len = text.length;
    for (let i = 0; i < len - 1; i++) {
      const key = ((text.charCodeAt(i) << 16) | text.charCodeAt(i + 1)) >>> 0;
      let list = postingMap.get(key);
      if (!list) {
        list = [docIdx];
        postingMap.set(key, list);
        totalPostings++;
      } else if (list[list.length - 1] !== docIdx) {
        list.push(docIdx);
        totalPostings++;
      }
    }
  }

  const keyCount = postingMap.size;
  const keys = new Uint32Array(keyCount);
  let k = 0;
  for (const key of postingMap.keys()) {
    keys[k++] = key;
  }
  keys.sort();

  const offsets = new Uint32Array(keyCount + 1);
  const postings = new Uint16Array(totalPostings);
  let cursor = 0;
  for (let i = 0; i < keyCount; i++) {
    offsets[i] = cursor;
    const list = postingMap.get(keys[i])!;
    for (let j = 0; j < list.length; j++) {
      postings[cursor++] = list[j];
    }
  }
  offsets[keyCount] = cursor;

  return { keys, offsets, postings };
}

/**
 * 将已打开的 release 与 preRelease SQLite 数据库编译为紧凑二进制 CardColumnarBlob。
 * 布局分区：[0, releaseCount) 严格按 release.id 升序，[releaseCount, totalCount) 严格按 preRelease.id 升序；
 * 核心切片（Header + 数值列 + UTF-8 文本池 + nameBigrams）位于前缀，尾部为 fullBigrams，支持 O(1) 前缀切分。
 */
export function compileCardColumnarFromDatabases(
  releaseDb: Database,
  preReleaseDb: Database,
): ArrayBuffer {
  // 两个倒排表都用 texts 的读出顺序编号，检索时再映射到按卡号排序的列。
  const textRows: RawRow[] = [];
  const releaseRows = extractDatabaseRows(releaseDb, textRows);
  const preReleaseRows = extractDatabaseRows(preReleaseDb, textRows);
  const releaseCount = releaseRows.length;
  const preReleaseCount = preReleaseRows.length;
  const totalCount = releaseCount + preReleaseCount;
  if (totalCount > 0xffff) {
    throw new Error(`列式卡库超出 Uint16 文档上限：${totalCount}`);
  }

  const allRows: RawRow[] = new Array(totalCount);
  for (let i = 0; i < releaseCount; i++) allRows[i] = releaseRows[i];
  for (let i = 0; i < preReleaseCount; i++) {
    allRows[releaseCount + i] = preReleaseRows[i];
  }

  // 构建连续 UTF-8 字符串池：每张卡的 name 与 desc 紧邻存放以支持零分配跨边界字节扫描，末尾存放非空 str1..16
  const arena = new Utf8ArenaWriter(Math.max(4096, totalCount * 280));
  const textOffsets = new Uint32Array(totalCount + 1);
  const descOffsets = new Uint32Array(totalCount);
  const strRowOffsets = new Uint32Array(totalCount + 1);

  let nonEmptyStrCount = 0;
  for (let i = 0; i < totalCount; i++) {
    const row = allRows[i];
    textOffsets[i] = arena.length;
    if ((row.fieldMask & BIT_NAME) !== 0 && row.name.length > 0) {
      arena.write(row.name);
    }
    descOffsets[i] = arena.length;
    if ((row.fieldMask & BIT_DESC) !== 0 && row.desc.length > 0) {
      arena.write(row.desc);
    }
    strRowOffsets[i] = nonEmptyStrCount;
    nonEmptyStrCount += row.nonEmptyStrs.length;
  }
  textOffsets[totalCount] = arena.length;
  strRowOffsets[totalCount] = nonEmptyStrCount;

  const strSlotIds = new Uint8Array(nonEmptyStrCount);
  const strTextOffsets = new Uint32Array(nonEmptyStrCount + 1);
  let strCursor = 0;
  for (let i = 0; i < totalCount; i++) {
    const list = allRows[i].nonEmptyStrs;
    for (let j = 0; j < list.length; j++) {
      strSlotIds[strCursor] = list[j].slot;
      strTextOffsets[strCursor] = arena.length;
      arena.write(list[j].text);
      strCursor++;
    }
  }
  strTextOffsets[nonEmptyStrCount] = arena.length;

  const utf8Bytes = arena.finish();
  const utf8ByteLength = utf8Bytes.byteLength;

  // 构建 nameBigrams 与 fullBigrams CSR 静态倒排表
  const nameBigrams = buildBigramCsr(textRows, "name");
  const fullBigrams = buildBigramCsr(textRows, "full");

  // 计算各段精确字节偏移（严格按 8B -> 4B -> 2B -> 1B 对齐）
  let cursor = HEADER_BYTE_LENGTH;
  const alloc = (byteLength: number, align: number): number => {
    cursor = alignUp(cursor, align);
    const offset = cursor;
    cursor += byteLength;
    return offset;
  };

  // 8 字节对齐列
  const offSetcode = alloc(totalCount * 8, 8);
  const offRace = alloc(totalCount * 8, 8);
  const offCategory = alloc(totalCount * 8, 8);

  // 4 字节对齐列
  const offIds = alloc(totalCount * 4, 4);
  const offSearchOrder = alloc(textRows.length * 4, 4);
  const offOt = alloc(totalCount * 4, 4);
  const offAlias = alloc(totalCount * 4, 4);
  const offArtworkBaseAlias = alloc(totalCount * 4, 4);
  const offType = alloc(totalCount * 4, 4);
  const offAtk = alloc(totalCount * 4, 4);
  const offDef = alloc(totalCount * 4, 4);
  const offLevel = alloc(totalCount * 4, 4);
  const offAttribute = alloc(totalCount * 4, 4);
  const offTextOffsets = alloc((totalCount + 1) * 4, 4);
  const offDescOffsets = alloc(totalCount * 4, 4);
  const offStrRowOffsets = alloc((totalCount + 1) * 4, 4);
  const offStrTextOffsets = alloc((nonEmptyStrCount + 1) * 4, 4);

  // 2 字节对齐列
  const offFieldMask = alloc(totalCount * 2, 2);
  const offStrPresentMask = alloc(totalCount * 2, 2);

  // 1 字节对齐列（稀疏 str 槽位 + UTF-8 字符串池）
  const offStrSlotIds = alloc(nonEmptyStrCount, 1);
  const offUtf8Arena = alloc(utf8ByteLength, 1);

  // nameBigrams CSR（归属 CoreColumnarSlice）
  const offNameBigramKeys = alloc(nameBigrams.keys.byteLength, 4);
  const offNameBigramOffsets = alloc(nameBigrams.offsets.byteLength, 4);
  const offNameBigramPostings = alloc(nameBigrams.postings.byteLength, 2);

  // CoreColumnarSlice 切分边界（8 字节对齐）
  const coreByteLength = alignUp(cursor, 8);
  cursor = coreByteLength;

  // fullBigrams CSR（仅完整版 FullColumnarBlob 携带）
  const offFullBigramKeys = alloc(fullBigrams.keys.byteLength, 4);
  const offFullBigramOffsets = alloc(fullBigrams.offsets.byteLength, 4);
  const offFullBigramPostings = alloc(fullBigrams.postings.byteLength, 2);

  const totalByteLength = alignUp(cursor, 8);
  const buffer = new ArrayBuffer(totalByteLength);

  // 写入 Header
  const header = new Uint32Array(buffer, 0, HEADER_U32_COUNT);
  header[0] = COLUMNAR_MAGIC;
  header[1] = COLUMNAR_FORMAT_VERSION;
  header[2] = HEADER_FLAG_HAS_FULL_BIGRAMS;
  header[3] = releaseCount;
  header[4] = preReleaseCount;
  header[5] = totalCount;
  header[6] = nonEmptyStrCount;
  header[7] = utf8ByteLength;
  header[8] = nameBigrams.keys.length;
  header[9] = nameBigrams.postings.length;
  header[10] = fullBigrams.keys.length;
  header[11] = fullBigrams.postings.length;
  header[12] = coreByteLength;
  header[13] = totalByteLength;
  header[14] = offSetcode;
  header[15] = offRace;
  header[16] = offCategory;
  header[17] = offIds;
  header[18] = offOt;
  header[19] = offAlias;
  header[20] = offArtworkBaseAlias;
  header[21] = offType;
  header[22] = offAtk;
  header[23] = offDef;
  header[24] = offLevel;
  header[25] = offAttribute;
  header[26] = offTextOffsets;
  header[27] = offDescOffsets;
  header[28] = offStrRowOffsets;
  header[29] = offStrTextOffsets;
  header[30] = offFieldMask;
  header[31] = offStrPresentMask;
  header[32] = offStrSlotIds;
  header[33] = offUtf8Arena;
  header[34] = offNameBigramKeys;
  header[35] = offNameBigramOffsets;
  header[36] = offNameBigramPostings;
  header[37] = offFullBigramKeys;
  header[38] = offFullBigramOffsets;
  header[39] = offFullBigramPostings;
  header[40] = offSearchOrder;
  header[41] = textRows.length;

  // 写入定长数值列
  const setcodeCol = new BigUint64Array(buffer, offSetcode, totalCount);
  const raceCol = new Float64Array(buffer, offRace, totalCount);
  const categoryCol = new Float64Array(buffer, offCategory, totalCount);
  const idsCol = new Uint32Array(buffer, offIds, totalCount);
  const otCol = new Int32Array(buffer, offOt, totalCount);
  const aliasCol = new Uint32Array(buffer, offAlias, totalCount);
  const artworkBaseAliasCol = new Uint32Array(
    buffer,
    offArtworkBaseAlias,
    totalCount,
  );
  const typeCol = new Uint32Array(buffer, offType, totalCount);
  const atkCol = new Int32Array(buffer, offAtk, totalCount);
  const defCol = new Int32Array(buffer, offDef, totalCount);
  const levelCol = new Uint32Array(buffer, offLevel, totalCount);
  const attrCol = new Uint32Array(buffer, offAttribute, totalCount);
  const fieldMaskCol = new Uint16Array(buffer, offFieldMask, totalCount);
  const strPresentMaskCol = new Uint16Array(
    buffer,
    offStrPresentMask,
    totalCount,
  );

  for (let i = 0; i < totalCount; i++) {
    const row = allRows[i];
    row.columnIndex = i;
    setcodeCol[i] = BigInt.asUintN(64, row.setcode);
    raceCol[i] = row.race;
    categoryCol[i] = row.category;
    idsCol[i] = row.id;
    otCol[i] = row.ot;
    aliasCol[i] = row.alias;
    artworkBaseAliasCol[i] = row.artworkBaseAlias;
    typeCol[i] = row.type;
    atkCol[i] = row.atk;
    defCol[i] = row.def;
    levelCol[i] = row.level;
    attrCol[i] = row.attribute;
    fieldMaskCol[i] = row.fieldMask;
    strPresentMaskCol[i] = row.strPresentMask;
  }

  const searchOrder = new Uint32Array(buffer, offSearchOrder, textRows.length);
  for (let i = 0; i < textRows.length; i++) {
    searchOrder[i] = textRows[i].columnIndex;
  }

  // 写入偏移表与字符串池
  new Uint32Array(buffer, offTextOffsets, totalCount + 1).set(textOffsets);
  new Uint32Array(buffer, offDescOffsets, totalCount).set(descOffsets);
  new Uint32Array(buffer, offStrRowOffsets, totalCount + 1).set(strRowOffsets);
  new Uint32Array(buffer, offStrTextOffsets, nonEmptyStrCount + 1).set(
    strTextOffsets,
  );
  new Uint8Array(buffer, offStrSlotIds, nonEmptyStrCount).set(strSlotIds);
  new Uint8Array(buffer, offUtf8Arena, utf8ByteLength).set(utf8Bytes);

  // 写入 nameBigrams 与 fullBigrams CSR
  new Uint32Array(buffer, offNameBigramKeys, nameBigrams.keys.length).set(
    nameBigrams.keys,
  );
  new Uint32Array(buffer, offNameBigramOffsets, nameBigrams.offsets.length).set(
    nameBigrams.offsets,
  );
  new Uint16Array(
    buffer,
    offNameBigramPostings,
    nameBigrams.postings.length,
  ).set(nameBigrams.postings);

  new Uint32Array(buffer, offFullBigramKeys, fullBigrams.keys.length).set(
    fullBigrams.keys,
  );
  new Uint32Array(buffer, offFullBigramOffsets, fullBigrams.offsets.length).set(
    fullBigrams.offsets,
  );
  new Uint16Array(
    buffer,
    offFullBigramPostings,
    fullBigrams.postings.length,
  ).set(fullBigrams.postings);

  return buffer;
}

/**
 * 使用临时 SQLite 实例编译 release + preRelease 两份 .cdb 为紧凑二进制 CardColumnarBlob，
 * 编译完成后立即在 finally 中关闭两份 SQL.Database 实例释放全部 WASM 堆。
 */
export function compileCardColumnarBlob(
  SQL: SqlJsStatic,
  resources: CardDatabaseResources,
): ArrayBuffer {
  if (!resources.release?.byteLength || !resources.preRelease?.byteLength) {
    throw new Error("正式和超先行卡库必须全部加载完成");
  }
  const releaseDb = new SQL.Database(new Uint8Array(resources.release));
  let preReleaseDb: Database | undefined;
  try {
    releaseDb.exec(
      "SELECT id, type FROM datas LIMIT 0; SELECT id, name, desc FROM texts LIMIT 0",
    );
    preReleaseDb = new SQL.Database(new Uint8Array(resources.preRelease));
    preReleaseDb.exec(
      "SELECT id, type FROM datas LIMIT 0; SELECT id, name, desc FROM texts LIMIT 0",
    );
    return compileCardColumnarFromDatabases(releaseDb, preReleaseDb);
  } finally {
    preReleaseDb?.close();
    releaseDb.close();
  }
}

/** 校验二进制头合法性并返回核心信息 */
function readAndValidateHeader(buffer: ArrayBuffer): Uint32Array {
  if (buffer.byteLength < HEADER_BYTE_LENGTH) {
    throw new Error("列式卡库二进制数据长度不足");
  }
  const header = new Uint32Array(buffer, 0, HEADER_U32_COUNT);
  if (header[0] !== COLUMNAR_MAGIC) {
    throw new Error("列式卡库魔数不匹配");
  }
  if (header[1] !== COLUMNAR_FORMAT_VERSION) {
    throw new Error(`不支持的列式卡库版本：${header[1]}`);
  }
  const totalByteLength = header[13];
  if (totalByteLength > buffer.byteLength) {
    throw new Error("列式卡库二进制数据已截断");
  }
  return header;
}

/**
 * 从完整版 CardColumnarBlob O(1) 前缀切分出不含 fullBigrams 的主线程精简切片 CoreColumnarSlice。
 */
export function extractCoreColumnarSlice(fullBuffer: ArrayBuffer): ArrayBuffer {
  const header = readAndValidateHeader(fullBuffer);
  const coreByteLength = header[12];
  const coreBuffer = fullBuffer.slice(0, coreByteLength);
  const coreHeader = new Uint32Array(coreBuffer, 0, HEADER_U32_COUNT);
  coreHeader[2] &= ~HEADER_FLAG_HAS_FULL_BIGRAMS;
  coreHeader[10] = 0;
  coreHeader[11] = 0;
  coreHeader[13] = coreByteLength;
  coreHeader[37] = coreByteLength;
  coreHeader[38] = coreByteLength;
  coreHeader[39] = coreByteLength;
  return coreBuffer;
}

/** 二分查找有序 Uint32Array 区间 [lo, hi) */
function binarySearchRange(
  arr: Uint32Array,
  lo: number,
  hi: number,
  target: number,
): number {
  let left = lo;
  let right = hi - 1;
  while (left <= right) {
    const mid = (left + right) >>> 1;
    const val = arr[mid];
    if (val === target) return mid;
    if (val < target) left = mid + 1;
    else right = mid - 1;
  }
  return -1;
}

/** 判断 64 位打包的 setcode（4×16 位段）是否命中目标系列编码 */
function matchPackedSetcode(packed: bigint, target: number): boolean {
  const targetLow = target & 0xfff;
  const targetHigh = target & 0xf000;
  for (let shift = 0n; shift < 64n; shift += 16n) {
    const entry = Number((packed >> shift) & 0xffffn);
    if (
      entry !== 0 &&
      (entry & 0xfff) === targetLow &&
      (entry & targetHigh) === targetHigh
    ) {
      return true;
    }
  }
  return false;
}

function buildRangeMask(vals: number[], mode: "bit" | "index" | "pow2") {
  let mask = 0;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (
      mode === "index"
        ? v < 0 || v > 30
        : v <= 0 || v > 0x7fffffff || (mode === "pow2" && (v & (v - 1)) !== 0)
    ) {
      return { mask: 0, slow: true };
    }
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

/** 对两个严格升序的文档编号数组求交集（长度悬殊时自动切换二分跳跃） */
function intersectSortedU16(a: Uint16Array, b: Uint16Array): Uint16Array {
  const out = new Uint16Array(Math.min(a.length, b.length));
  let len = 0;
  let i = 0;
  let j = 0;
  if (b.length > a.length * 8) {
    for (; i < a.length; i++) {
      const target = a[i];
      let lo = j;
      let hi = b.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const v = b[mid];
        if (v === target) {
          out[len++] = target;
          j = mid + 1;
          break;
        }
        if (v < target) lo = mid + 1;
        else hi = mid - 1;
      }
      if (lo > hi) j = lo;
      if (j >= b.length) break;
    }
    return out.subarray(0, len);
  }
  while (i < a.length && j < b.length) {
    const va = a[i];
    const vb = b[j];
    if (va === vb) {
      out[len++] = va;
      i++;
      j++;
    } else if (va < vb) i++;
    else j++;
  }
  return out.subarray(0, len);
}

/** 构造 SQLite LIKE 严格等价的无回溯分段 Unicode 匹配器（处理 % 与 _ 单码点通配符） */
function compileLikeMatcher(tokens: readonly string[]): LikeMatcher {
  const rawPattern = asciiLower(tokens.join("%"));
  const normalized = rawPattern.replace(/%+/g, "%");
  const rawParts = normalized.split("%").filter((p) => p.length > 0);
  const literals: string[] = [];
  const parts: LikeMatcher["parts"] = [];

  for (const part of rawParts) {
    if (!part.includes("_")) {
      parts.push({ kind: "literal", text: part });
      if (part.length >= 2) literals.push(part);
      continue;
    }
    // 提取 _ 切分出的纯字面子串，用于 2-gram 倒排表预剪枝
    for (const seg of part.split("_")) {
      if (seg.length >= 2) literals.push(seg);
    }
    let regexSrc = "";
    for (const ch of part) {
      if (ch === "_") {
        regexSrc += ".";
      } else {
        regexSrc += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
    }
    let regex: RegExp | undefined;
    try {
      regex = new RegExp(regexSrc, "su");
    } catch {
      regex = undefined;
    }
    parts.push({ kind: "regex", regex, pattern: part });
  }

  return { literals, parts };
}

/** 孤立代理对兜底的单段按 Unicode 码点匹配（不含 %，支持 _ 单码点通配符） */
function matchCodePointPatternFrom(
  hay: string,
  pattern: string,
  startPos: number,
): number {
  const hayCodes = Array.from(hay.slice(startPos));
  const patCodes = Array.from(pattern);
  if (patCodes.length === 0) return startPos;
  const maxStart = hayCodes.length - patCodes.length;
  let utf16Offset = startPos;
  for (let i = 0; i <= maxStart; i++) {
    let ok = true;
    let matchedUtf16 = 0;
    for (let j = 0; j < patCodes.length; j++) {
      const p = patCodes[j];
      const h = hayCodes[i + j];
      if (p !== "_" && p !== h) {
        ok = false;
        break;
      }
      matchedUtf16 += h.length;
    }
    if (ok) return utf16Offset + matchedUtf16;
    utf16Offset += hayCodes[i].length;
  }
  return -1;
}

/** 在已 asciiLower 的字符串上执行分段通配符匹配 */
function matchLike(hay: string, matcher: LikeMatcher): boolean {
  let pos = 0;
  for (let i = 0; i < matcher.parts.length; i++) {
    const part = matcher.parts[i];
    if (part.kind === "literal") {
      const idx = hay.indexOf(part.text, pos);
      if (idx === -1) return false;
      pos = idx + part.text.length;
    } else if (part.regex) {
      const slice = pos === 0 ? hay : hay.slice(pos);
      const hit = part.regex.exec(slice);
      if (!hit) return false;
      pos += hit.index + hit[0].length;
    } else {
      const nextPos = matchCodePointPatternFrom(hay, part.pattern, pos);
      if (nextPos === -1) return false;
      pos = nextPos;
    }
  }
  return true;
}

/**
 * 在连续 UTF-8 字节区间 [start, end) 内执行 ASCII 大小写不敏感子串搜索。
 * 利用 UTF-8 自同步性质：非 ASCII 字节恒 >= 0x80，绝不与 ASCII A-Z (0x41..0x5A) 冲突，
 * 因此无需 TextDecoder.decode 创建临时 JS 字符串即可实现与 asciiLower().indexOf() 100% 恒等匹配。
 */
function indexOfUtf8AsciiLower(
  hay: Uint8Array,
  start: number,
  end: number,
  needle: Uint8Array,
): number {
  const nLen = needle.length;
  if (nLen === 0) return start;
  const maxStart = end - nLen;
  if (maxStart < start) return -1;
  const first = needle[0];
  const isFirstLowerAscii = first >= 0x61 && first <= 0x7a;
  const firstUpper = isFirstLowerAscii ? first - 32 : first;

  outer: for (let i = start; i <= maxStart; i++) {
    const b0 = hay[i];
    if (b0 !== first && b0 !== firstUpper) continue;
    for (let j = 1; j < nLen; j++) {
      let hb = hay[i + j];
      if (hb >= 0x41 && hb <= 0x5a) hb += 32;
      if (hb !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * 纯二进制列式核心视图（主线程常驻约 ~6 MiB 纯 ArrayBuffer，0 个常驻卡片 JS 对象）。
 * 包含 Header + 定长数值列 + 连续 UTF-8 字符串池 + nameBigrams CSR 静态倒排表 + 512 槽位 hotCardCache。
 */
export class CoreColumnarView {
  readonly buffer: ArrayBuffer;
  readonly releaseCount: number;
  readonly preReleaseCount: number;
  readonly totalCount: number;
  readonly coreByteLength: number;
  readonly totalByteLength: number;
  readonly hasFullBigrams: boolean;

  protected readonly setcode: BigUint64Array;
  protected readonly race: Float64Array;
  protected readonly category: Float64Array;
  protected readonly ids: Uint32Array;
  private readonly searchOrder: Uint32Array;
  protected readonly ot: Int32Array;
  protected readonly alias: Uint32Array;
  protected readonly artworkBaseAlias: Uint32Array;
  protected readonly type: Uint32Array;
  protected readonly atk: Int32Array;
  protected readonly def: Int32Array;
  protected readonly level: Uint32Array;
  protected readonly attribute: Uint32Array;
  protected readonly textOffsets: Uint32Array;
  protected readonly descOffsets: Uint32Array;
  protected readonly strRowOffsets: Uint32Array;
  protected readonly strTextOffsets: Uint32Array;
  protected readonly fieldMask: Uint16Array;
  protected readonly strPresentMask: Uint16Array;
  protected readonly strSlotIds: Uint8Array;
  protected readonly utf8Arena: Uint8Array;

  protected readonly nameBigramKeys: Uint32Array;
  protected readonly nameBigramOffsets: Uint32Array;
  protected readonly nameBigramPostings: Uint16Array;

  /** 512 槽位热卡缓存（key >= 0 表示 release，key < 0 表示 preRelease） */
  private readonly hotCardCache = new Map<number, CachedDisplayCard>();
  private readonly hotCacheCapacity: number;

  constructor(buffer: ArrayBuffer, hotCacheCapacity = HOT_CARD_CACHE_CAPACITY) {
    const header = readAndValidateHeader(buffer);
    this.buffer = buffer;
    this.hotCacheCapacity = hotCacheCapacity;
    this.hasFullBigrams = (header[2] & HEADER_FLAG_HAS_FULL_BIGRAMS) !== 0;
    this.releaseCount = header[3];
    this.preReleaseCount = header[4];
    this.totalCount = header[5];
    const nonEmptyStrCount = header[6];
    const utf8ByteLength = header[7];
    const nameKeyCount = header[8];
    const namePostingCount = header[9];
    this.coreByteLength = header[12];
    this.totalByteLength = header[13];

    const N = this.totalCount;
    this.setcode = new BigUint64Array(buffer, header[14], N);
    this.race = new Float64Array(buffer, header[15], N);
    this.category = new Float64Array(buffer, header[16], N);
    this.ids = new Uint32Array(buffer, header[17], N);
    this.searchOrder = new Uint32Array(buffer, header[40], header[41]);
    this.ot = new Int32Array(buffer, header[18], N);
    this.alias = new Uint32Array(buffer, header[19], N);
    this.artworkBaseAlias = new Uint32Array(buffer, header[20], N);
    this.type = new Uint32Array(buffer, header[21], N);
    this.atk = new Int32Array(buffer, header[22], N);
    this.def = new Int32Array(buffer, header[23], N);
    this.level = new Uint32Array(buffer, header[24], N);
    this.attribute = new Uint32Array(buffer, header[25], N);
    this.textOffsets = new Uint32Array(buffer, header[26], N + 1);
    this.descOffsets = new Uint32Array(buffer, header[27], N);
    this.strRowOffsets = new Uint32Array(buffer, header[28], N + 1);
    this.strTextOffsets = new Uint32Array(
      buffer,
      header[29],
      nonEmptyStrCount + 1,
    );
    this.fieldMask = new Uint16Array(buffer, header[30], N);
    this.strPresentMask = new Uint16Array(buffer, header[31], N);
    this.strSlotIds = new Uint8Array(buffer, header[32], nonEmptyStrCount);
    this.utf8Arena = new Uint8Array(buffer, header[33], utf8ByteLength);

    this.nameBigramKeys = new Uint32Array(buffer, header[34], nameKeyCount);
    this.nameBigramOffsets = new Uint32Array(
      buffer,
      header[35],
      nameKeyCount + 1,
    );
    this.nameBigramPostings = new Uint16Array(
      buffer,
      header[36],
      namePostingCount,
    );
  }

  /** 返回当前视图持有的底层二进制缓冲 */
  getBuffer(): ArrayBuffer {
    return this.buffer;
  }

  /** 克隆紧凑核心列式切片（不含 fullBigrams），供跨 Worker 零 SQLite 内存兜底安全传输 */
  cloneCoreBuffer(): ArrayBuffer {
    if (this.hasFullBigrams || this.buffer.byteLength > this.coreByteLength) {
      return extractCoreColumnarSlice(this.buffer);
    }
    return this.buffer.slice(0);
  }

  /** 返回当前视图的紧凑二进制体积与索引统计 */
  getStats(): ColumnarMemoryStats {
    const header = new Uint32Array(this.buffer, 0, HEADER_U32_COUNT);
    return {
      totalCount: this.totalCount,
      releaseCount: this.releaseCount,
      preReleaseCount: this.preReleaseCount,
      coreByteLength: this.coreByteLength,
      totalByteLength: this.totalByteLength,
      utf8ArenaByteLength: this.utf8Arena.byteLength,
      nameBigramKeys: this.nameBigramKeys.length,
      nameBigramPostings: this.nameBigramPostings.length,
      fullBigramKeys: header[10],
      fullBigramPostings: header[11],
      hasFullBigrams: this.hasFullBigrams,
    };
  }

  /** 在指定分区对有序 ids 执行二分定位 */
  findRowIndex(id: number, superPreRelease: boolean): number {
    if (!Number.isInteger(id) || id < 0 || id > 0xffffffff) return -1;
    if (superPreRelease) {
      return binarySearchRange(
        this.ids,
        this.releaseCount,
        this.totalCount,
        id,
      );
    }
    return binarySearchRange(this.ids, 0, this.releaseCount, id);
  }

  /** 检查正式卡库 datas 表是否包含指定卡号（与 CardSources.hasReleasedCard 恒等） */
  hasReleasedCard(code: number): boolean {
    const idx = this.findRowIndex(code, false);
    return idx !== -1 && (this.fieldMask[idx] & BIT_HAS_DATAS) !== 0;
  }

  /** 返回超先行卡库中需要 Lua 脚本的卡号集合（与 CardSources.preReleaseScriptCards 恒等） */
  preReleaseScriptCards(): ReadonlySet<number> {
    const result = new Set<number>();
    for (let i = this.releaseCount; i < this.totalCount; i++) {
      const mask = this.fieldMask[i];
      if ((mask & BIT_HAS_DATAS) === 0) continue;
      const t = (mask & BIT_TYPE) !== 0 ? this.type[i] : 0;
      if (
        (t & TYPE_TOKEN) === 0 &&
        ((t & TYPE_NORMAL) === 0 || (t & TYPE_PENDULUM) !== 0)
      ) {
        result.add(this.ids[i]);
      }
    }
    return result;
  }

  /**
   * 按正式卡库优先的规则读取内核数值行（供本地 YRP 回放引擎直接构造 CardDataEntry，零 SQLite）。
   */
  readCoreRow(code: number): ColumnarCoreRow | null {
    let idx = this.findRowIndex(code, false);
    if (idx === -1 || (this.fieldMask[idx] & BIT_HAS_DATAS) === 0) {
      idx = this.findRowIndex(code, true);
      if (idx === -1 || (this.fieldMask[idx] & BIT_HAS_DATAS) === 0) {
        return null;
      }
    }
    const mask = this.fieldMask[idx];
    return {
      id: this.ids[idx],
      ot: (mask & BIT_OT) !== 0 ? this.ot[idx] : 0,
      alias: (mask & BIT_ALIAS) !== 0 ? this.alias[idx] : 0,
      setcode:
        (mask & BIT_SETCODE) !== 0 ? BigInt.asIntN(64, this.setcode[idx]) : 0n,
      type: (mask & BIT_TYPE) !== 0 ? this.type[idx] : 0,
      atk: (mask & BIT_ATK) !== 0 ? this.atk[idx] : 0,
      def: (mask & BIT_DEF) !== 0 ? this.def[idx] : 0,
      level: (mask & BIT_LEVEL) !== 0 ? this.level[idx] : 0,
      race: (mask & BIT_RACE) !== 0 ? this.race[idx] : 0,
      attribute: (mask & BIT_ATTRIBUTE) !== 0 ? this.attribute[idx] : 0,
      category: (mask & BIT_CATEGORY) !== 0 ? this.category[idx] : 0,
    };
  }

  /** 解码第 idx 行的未拆包原始 CardData（含 id / setcodeExact / artworkBaseAlias） */
  protected decodeRawData(
    idx: number,
    includeArtworkBaseAlias: boolean,
  ): CardData {
    const mask = this.fieldMask[idx];
    if ((mask & BIT_HAS_DATAS) === 0) return {};
    const data: CardData & { id?: number; category?: number } = {
      id: this.ids[idx],
    };
    if ((mask & BIT_OT) !== 0) data.ot = this.ot[idx];
    if ((mask & BIT_ALIAS) !== 0) data.alias = this.alias[idx];
    if ((mask & BIT_SETCODE) !== 0) {
      const signed = BigInt.asIntN(64, this.setcode[idx]);
      data.setcode = Number(signed);
      data.setcodeExact = signed.toString();
    }
    if ((mask & BIT_TYPE) !== 0) data.type = this.type[idx];
    if ((mask & BIT_ATK) !== 0) data.atk = this.atk[idx];
    if ((mask & BIT_DEF) !== 0) data.def = this.def[idx];
    if ((mask & BIT_LEVEL) !== 0) data.level = this.level[idx];
    if ((mask & BIT_RACE) !== 0) data.race = this.race[idx];
    if ((mask & BIT_ATTRIBUTE) !== 0) data.attribute = this.attribute[idx];
    if ((mask & BIT_CATEGORY) !== 0) data.category = this.category[idx];
    if (includeArtworkBaseAlias && (mask & BIT_ARTWORK_BASE_ALIAS) !== 0) {
      data.artworkBaseAlias = this.artworkBaseAlias[idx];
    }
    return data;
  }

  /** 解码第 idx 行的 CardText（按需单卡切片 TextDecoder.decode，并还原稀疏 str1..16） */
  protected decodeText(idx: number): CardText {
    const mask = this.fieldMask[idx];
    if ((mask & BIT_HAS_TEXTS) === 0) return {};
    const text: CardText = { id: this.ids[idx] };
    const nameStart = this.textOffsets[idx];
    const descStart = this.descOffsets[idx];
    const descEnd = this.textOffsets[idx + 1];

    if ((mask & BIT_NAME) !== 0) {
      text.name =
        descStart > nameStart
          ? utf8Decoder.decode(this.utf8Arena.subarray(nameStart, descStart))
          : "";
    }
    if ((mask & BIT_DESC) !== 0) {
      text.desc =
        descEnd > descStart
          ? utf8Decoder.decode(this.utf8Arena.subarray(descStart, descEnd))
          : "";
    }
    if ((mask & BIT_HAS_STRS) !== 0) {
      const presentMask = this.strPresentMask[idx];
      for (let slot = 0; slot < 16; slot++) {
        if ((presentMask & (1 << slot)) !== 0) {
          text[STR_KEYS[slot]] = "";
        }
      }
      const sStart = this.strRowOffsets[idx];
      const sEnd = this.strRowOffsets[idx + 1];
      for (let s = sStart; s < sEnd; s++) {
        const slot = this.strSlotIds[s];
        const bStart = this.strTextOffsets[s];
        const bEnd = this.strTextOffsets[s + 1];
        text[STR_KEYS[slot]] = utf8Decoder.decode(
          this.utf8Arena.subarray(bStart, bEnd),
        );
      }
    }
    return text;
  }

  /**
   * 读取展示卡片原始资料（与 CardSources.readDisplayCard 语义 100% 恒等）：
   * 先查 512 槽位 hotCardCache，未命中则二分定位 + 单卡切片解码填入缓存，
   * 并始终返回独立可变浅拷贝 `{ data: { ... }, text: { ... } }` 防止对局改写污染缓存。
   */
  readDisplayCard(code: number, superPreRelease = false): DisplayCardRecord {
    const { data, text } = this.getDisplayCard(code, superPreRelease, true);
    return { data: { ...data }, text: { ...text } };
  }

  private getDisplayCard(
    code: number,
    superPreRelease: boolean,
    refresh: boolean,
  ): CachedDisplayCard {
    const cacheKey = superPreRelease ? -(code + 1) : code;
    const cached = this.hotCardCache.get(cacheKey);
    if (cached) {
      if (refresh) {
        this.hotCardCache.delete(cacheKey);
        this.hotCardCache.set(cacheKey, cached);
      }
      return cached;
    }

    const idx = this.findRowIndex(code, superPreRelease);
    const record: CachedDisplayCard =
      idx < 0
        ? { data: {}, text: {} }
        : { data: this.decodeRawData(idx, true), text: this.decodeText(idx) };

    if (this.hotCacheCapacity > 0 && (idx >= 0 || (!refresh && code > 0))) {
      if (this.hotCardCache.size >= this.hotCacheCapacity) {
        const oldestKey = this.hotCardCache.keys().next().value;
        if (oldestKey !== undefined) this.hotCardCache.delete(oldestKey);
      }
      this.hotCardCache.set(cacheKey, record);
    }

    return record;
  }

  /** 便捷单卡查询（先查 hotCardCache，未命中二分定位并构造 CardMeta） */
  fetchCard(id: number, superPreRelease = false): CardMeta {
    const { data, text } = this.readDisplayCard(id, superPreRelease);
    return buildCardMeta(id, data, text);
  }

  /** 只读查询命中时不调整缓存顺序，也不复制数据和文本。 */
  fetchCardReadonly(id: number, superPreRelease = false): ReadonlyCardMeta {
    const record = this.getDisplayCard(id, superPreRelease, false);
    if (record.meta) return record.meta;

    const meta = buildCardMeta(id, { ...record.data }, record.text);
    Object.freeze(meta.data);
    Object.freeze(meta.text);
    return (record.meta = Object.freeze(meta));
  }

  /** 返回用于当前搜索范围的 CSR 倒排表；CoreColumnarView 仅提供 nameBigrams，FullColumnarView 额外提供 fullBigrams */
  protected resolveBigramTable(namesOnly: boolean): {
    keys: Uint32Array;
    offsets: Uint32Array;
    postings: Uint16Array;
  } | null {
    if (!namesOnly) return null;
    return {
      keys: this.nameBigramKeys,
      offsets: this.nameBigramOffsets,
      postings: this.nameBigramPostings,
    };
  }

  /** 通过 CSR 静态 2-gram 倒排表求交集缩窄候选集 */
  private narrowCandidates(
    literals: readonly string[],
    namesOnly: boolean,
  ): Uint16Array | null | "empty" {
    if (literals.length === 0) return null;
    const table = this.resolveBigramTable(namesOnly);
    if (!table || table.keys.length === 0) return null;

    const slices: Uint16Array[] = [];
    const seenKeys = new Set<number>();
    for (let l = 0; l < literals.length; l++) {
      const lit = literals[l];
      for (let i = 0; i < lit.length - 1; i++) {
        const key = ((lit.charCodeAt(i) << 16) | lit.charCodeAt(i + 1)) >>> 0;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const pos = binarySearchRange(table.keys, 0, table.keys.length, key);
        if (pos === -1) return "empty";
        slices.push(
          table.postings.subarray(table.offsets[pos], table.offsets[pos + 1]),
        );
      }
    }
    if (slices.length === 0) return null;

    slices.sort((a, b) => a.length - b.length);
    if (slices[0].length > this.totalCount * 0.35) return null;

    let candidates = slices[0];
    const cap = Math.min(slices.length, 3);
    for (let i = 1; i < cap && candidates.length > 8; i++) {
      if (slices[i].length > this.totalCount * 0.5) break;
      candidates = intersectSortedU16(candidates, slices[i]);
    }
    return candidates.length === 0 ? "empty" : candidates;
  }

  /**
   * 卡片多条件与全文检索（结果集与顺序 100% 恒等于 CardSources.searchFts）。
   * 支持 id/type/atk/def/level/lscale/rscale/race/attribute/setcode/ot/banlist/文本/仅卡名/通配符 % 与 _。
   */
  search(params: FtsParams): CardMeta[] {
    const trimmed = params.query.trim();
    const tokens = trimmed ? trimmed.split(/ +/) : [];
    const namesOnly = !!params.namesOnly;
    const conditions: FtsConditions = params.conditions;
    const { types, levels, lscales, atk, def, races, attributes } = conditions;
    const idFilterSet =
      conditions.ids && conditions.ids.length > 0
        ? new Set(conditions.ids)
        : undefined;
    const banlistSet = conditions.banlistIds
      ? conditions.banlistIds instanceof Set
        ? conditions.banlistIds
        : new Set(conditions.banlistIds)
      : undefined;
    const rscales = conditions.rscales ?? [];
    const setcodes = conditions.setcodes ?? [];
    const ots = conditions.ots ?? [];

    const hasAtk = atk.min !== null || atk.max !== null;
    const hasDef = def.min !== null || def.max !== null;
    const atkMin = atk.min ?? -2;
    const atkMax = atk.max ?? 9999999;
    const defMin = def.min ?? -2;
    const defMax = def.max ?? 9999999;

    const hasWildcard = /[%_]/.test(trimmed);
    const likeMatcher = hasWildcard ? compileLikeMatcher(tokens) : undefined;
    const lowerTokens = hasWildcard ? [] : tokens.map(asciiLower);
    const literals = likeMatcher
      ? likeMatcher.literals
      : lowerTokens.filter((t) => t.length >= 2);

    // 2-gram CSR 倒排表缩窄候选集
    const narrowed = this.narrowCandidates(literals, namesOnly);
    if (narrowed === "empty") return [];
    const candidates = narrowed;

    // 预编码非通配符字面量 UTF-8 字节，用于零字符串分配连续区间匹配
    const utf8Needles =
      !hasWildcard && lowerTokens.length > 0
        ? lowerTokens.map((t) => utf8Encoder.encode(t))
        : undefined;

    const allTypes = conditions.typeMatch === "all";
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
    const { mask: rscaleMask, slow: slowRscales } = buildRangeMask(
      rscales,
      "index",
    );
    const { mask: raceMask, slow: slowRaces } = buildRangeMask(races, "pow2");
    const { mask: attrMask, slow: slowAttrs } = buildRangeMask(
      attributes,
      "pow2",
    );
    const { mask: otMask, slow: slowOts } = buildRangeMask(ots, "bit");

    const out: CardMeta[] = [];
    const total = candidates ? candidates.length : this.searchOrder.length;
    const hasTypeFilter = types.length > 0;
    const hasLevelFilter = levels.length > 0;
    const hasLscaleFilter = lscales.length > 0;
    const hasRscaleFilter = rscales.length > 0;
    const hasRaceFilter = races.length > 0;
    const hasAttrFilter = attributes.length > 0;
    const hasOtFilter = ots.length > 0;
    const hasSetcodeFilter = setcodes.length > 0;

    for (let k = 0; k < total; k++) {
      const idx = this.searchOrder[candidates ? candidates[k] : k];
      const mask = this.fieldMask[idx];
      // 严格等价 INNER JOIN：只返回同时存在于 datas 和 texts 的卡
      if ((mask & BIT_SEARCHABLE) !== BIT_SEARCHABLE) continue;

      const cardId = this.ids[idx];
      if (idFilterSet && !idFilterSet.has(cardId)) continue;
      if (banlistSet && !banlistSet.has(cardId)) continue;

      const hasType = (mask & BIT_TYPE) !== 0;
      const cardType = hasType ? this.type[idx] : undefined;
      if (
        hasTypeFilter &&
        !matchesType(cardType, types, typeMask, slowTypes, allTypes)
      )
        continue;

      if (hasLevelFilter || hasLscaleFilter || hasRscaleFilter) {
        const hasLevel = (mask & BIT_LEVEL) !== 0;
        const rawLevel = hasLevel ? this.level[idx] : undefined;
        if (hasLevelFilter) {
          const levelLow = rawLevel !== undefined ? rawLevel & 0xff : undefined;
          if (!matchIndexMask(levelLow, levels, levelMask, slowLevels)) {
            continue;
          }
        }
        if (hasLscaleFilter) {
          const lscale =
            rawLevel !== undefined ? (rawLevel >>> 24) & 0xff : undefined;
          if (!matchIndexMask(lscale, lscales, lscaleMask, slowLscales)) {
            continue;
          }
        }
        if (hasRscaleFilter) {
          const rscale =
            rawLevel !== undefined ? (rawLevel >>> 16) & 0xff : undefined;
          if (!matchIndexMask(rscale, rscales, rscaleMask, slowRscales)) {
            continue;
          }
        }
      }

      if (hasAtk) {
        const cardAtk = (mask & BIT_ATK) !== 0 ? this.atk[idx] : undefined;
        if (!inStatRange(cardType, cardAtk, atkMin, atkMax)) continue;
      }
      if (hasDef) {
        const cardDef = (mask & BIT_DEF) !== 0 ? this.def[idx] : undefined;
        if (!inStatRange(cardType, cardDef, defMin, defMax)) continue;
      }
      if (hasRaceFilter) {
        const cardRace = (mask & BIT_RACE) !== 0 ? this.race[idx] : undefined;
        if (!matchPow2Mask(cardRace, races, raceMask, slowRaces)) continue;
      }
      if (hasAttrFilter) {
        const cardAttr =
          (mask & BIT_ATTRIBUTE) !== 0 ? this.attribute[idx] : undefined;
        if (!matchPow2Mask(cardAttr, attributes, attrMask, slowAttrs)) continue;
      }
      if (hasOtFilter) {
        const cardOt = (mask & BIT_OT) !== 0 ? this.ot[idx] : undefined;
        if (
          cardOt === undefined ||
          (slowOts
            ? !ots.some((o) => (cardOt & o) > 0)
            : (cardOt & otMask) === 0)
        ) {
          continue;
        }
      }
      if (hasSetcodeFilter) {
        if ((mask & BIT_SETCODE) === 0) continue;
        const packed = this.setcode[idx];
        let matchedSetcode = false;
        for (let s = 0; s < setcodes.length; s++) {
          if (matchPackedSetcode(packed, setcodes[s])) {
            matchedSetcode = true;
            break;
          }
        }
        if (!matchedSetcode) continue;
      }

      // 文本过滤：优先在连续 UTF-8 字节区间零分配匹配，含通配符时解码执行等价 Unicode 正则匹配
      if (utf8Needles) {
        const start = this.textOffsets[idx];
        const end = namesOnly
          ? this.descOffsets[idx]
          : this.textOffsets[idx + 1];
        if (utf8Needles.length === 1) {
          if (
            indexOfUtf8AsciiLower(
              this.utf8Arena,
              start,
              end,
              utf8Needles[0],
            ) === -1
          ) {
            continue;
          }
        } else {
          let pos = start;
          let matched = true;
          for (let t = 0; t < utf8Needles.length; t++) {
            const needle = utf8Needles[t];
            const hit = indexOfUtf8AsciiLower(this.utf8Arena, pos, end, needle);
            if (hit === -1) {
              matched = false;
              break;
            }
            pos = hit + needle.length;
          }
          if (!matched) continue;
        }
      } else if (likeMatcher) {
        const start = this.textOffsets[idx];
        const end = namesOnly
          ? this.descOffsets[idx]
          : this.textOffsets[idx + 1];
        const rawText =
          end > start
            ? utf8Decoder.decode(this.utf8Arena.subarray(start, end))
            : "";
        if (!matchLike(asciiLower(rawText), likeMatcher)) continue;
      }

      const data = this.decodeRawData(idx, true);
      const text = this.decodeText(idx);
      out.push(buildCardMeta(cardId, data, text));
    }

    return out;
  }
}

/**
 * 完整版列式卡库视图（运行于常驻 cardDb.worker.ts，携带 fullBigrams CSR 静态倒排表实现毫秒级全文检索）。
 */
export class FullColumnarView extends CoreColumnarView {
  private readonly fullBigramKeys: Uint32Array;
  private readonly fullBigramOffsets: Uint32Array;
  private readonly fullBigramPostings: Uint16Array;

  constructor(buffer: ArrayBuffer, hotCacheCapacity = HOT_CARD_CACHE_CAPACITY) {
    super(buffer, hotCacheCapacity);
    const header = readAndValidateHeader(buffer);
    const fullKeyCount = header[10];
    const fullPostingCount = header[11];
    this.fullBigramKeys = new Uint32Array(buffer, header[37], fullKeyCount);
    this.fullBigramOffsets = new Uint32Array(
      buffer,
      header[38],
      fullKeyCount + 1,
    );
    this.fullBigramPostings = new Uint16Array(
      buffer,
      header[39],
      fullPostingCount,
    );
  }

  protected override resolveBigramTable(namesOnly: boolean) {
    if (namesOnly) {
      return {
        keys: this.nameBigramKeys,
        offsets: this.nameBigramOffsets,
        postings: this.nameBigramPostings,
      };
    }
    if (!this.hasFullBigrams || this.fullBigramKeys.length === 0) return null;
    return {
      keys: this.fullBigramKeys,
      offsets: this.fullBigramOffsets,
      postings: this.fullBigramPostings,
    };
  }
}

// ---------------------------------------------------------------------------
// IndexedDB 派生缓存（neos-card-columnar-v2）：独立数据库，不污染 keyval-store
// ---------------------------------------------------------------------------

function openColumnarIdb(): Promise<IDBDatabase | null> {
  if (typeof globalThis.indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = globalThis.indexedDB.open(
        COLUMNAR_IDB_NAME,
        COLUMNAR_IDB_VERSION,
      );
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META);
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** 读取指定语言的轻量指纹元数据（约 200 字节，耗时 < 1 ms） */
export async function readColumnarCacheMeta(
  locale: string,
): Promise<ColumnarCacheMeta | null> {
  const db = await openColumnarIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_META, "readonly");
      const req = tx.objectStore(STORE_META).get(locale);
      req.onsuccess = () => {
        const value = req.result as ColumnarCacheMeta | undefined;
        resolve(
          value && value.formatVersion === COLUMNAR_FORMAT_VERSION
            ? value
            : null,
        );
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

/** 读取指定语言的完整 CardColumnarBlob 二进制快照 */
export async function readColumnarCacheBlob(
  locale: string,
): Promise<ArrayBuffer | null> {
  const db = await openColumnarIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_BLOBS, "readonly");
      const req = tx.objectStore(STORE_BLOBS).get(locale);
      req.onsuccess = () => {
        const value = req.result;
        resolve(value instanceof ArrayBuffer ? value : null);
      };
      req.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

/**
 * 读取完整 CardColumnarBlob（供本地回放 Worker 按需零 SQLite 加载）：
 * 若指定了 preferredLocale，优先精确匹配该语种且格式版本一致的缓存；
 * 未命中或未指定时，按 savedAt 降序回退至最近写入的有效缓存。
 */
export async function readLatestColumnarCacheBlob(
  preferredLocale?: string,
  options?: { exactLocaleOnly?: boolean; expectedKey?: string },
): Promise<{
  meta: ColumnarCacheMeta;
  blob: ArrayBuffer;
} | null> {
  const db = await openColumnarIdb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([STORE_META, STORE_BLOBS], "readonly");
      const metaStore = tx.objectStore(STORE_META);
      const blobStore = tx.objectStore(STORE_BLOBS);
      const getAllReq = metaStore.getAll();
      getAllReq.onsuccess = () => {
        const metas = (getAllReq.result as ColumnarCacheMeta[]).filter(
          (m) =>
            m &&
            m.formatVersion === COLUMNAR_FORMAT_VERSION &&
            (!options?.expectedKey ||
              columnarCacheKey(m.locale, m) === options.expectedKey),
        );
        if (metas.length === 0) {
          resolve(null);
          return;
        }
        metas.sort((a, b) => b.savedAt - a.savedAt);
        const candidates: ColumnarCacheMeta[] = [];
        if (preferredLocale) {
          const exact = metas.find((m) => m.locale === preferredLocale);
          if (exact) candidates.push(exact);
          if (options?.exactLocaleOnly && candidates.length === 0) {
            resolve(null);
            return;
          }
        }
        if (!options?.exactLocaleOnly || !preferredLocale) {
          for (const m of metas) {
            if (!preferredLocale || m.locale !== preferredLocale) {
              candidates.push(m);
            }
          }
        }

        const tryReadCandidate = (index: number) => {
          if (index >= candidates.length) {
            resolve(null);
            return;
          }
          const candidate = candidates[index];
          const blobReq = blobStore.get(candidate.locale);
          blobReq.onsuccess = () => {
            const blob = blobReq.result;
            if (
              blob instanceof ArrayBuffer &&
              blob.byteLength >= HEADER_BYTE_LENGTH
            ) {
              resolve({ meta: candidate, blob });
            } else {
              tryReadCandidate(index + 1);
            }
          };
          blobReq.onerror = () => tryReadCandidate(index + 1);
        };

        tryReadCandidate(0);
      };
      getAllReq.onerror = () => resolve(null);
      tx.oncomplete = () => db.close();
      tx.onerror = () => db.close();
      tx.onabort = () => db.close();
    } catch {
      db.close();
      resolve(null);
    }
  });
}

/** 轻量刷新指定语种列式缓存的活跃时间戳（仅改写约 200B 元数据，不重写数兆二进制快照） */
export async function touchColumnarCacheSavedAt(
  locale: string,
  savedAt = Date.now(),
): Promise<boolean> {
  const db = await openColumnarIdb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_META, "readwrite");
      const store = tx.objectStore(STORE_META);
      const getReq = store.get(locale);
      let updated = false;
      getReq.onsuccess = () => {
        const meta = getReq.result as ColumnarCacheMeta | undefined;
        if (meta && meta.formatVersion === COLUMNAR_FORMAT_VERSION) {
          store.put({ ...meta, savedAt }, locale);
          updated = true;
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve(updated);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      db.close();
      resolve(false);
    }
  });
}

/** 单事务原子写入元数据与完整二进制 CardColumnarBlob，避免指纹与数据错位 */
export async function writeColumnarCache(
  meta: ColumnarCacheMeta,
  blob: ArrayBuffer,
): Promise<boolean> {
  const db = await openColumnarIdb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([STORE_META, STORE_BLOBS], "readwrite");
      tx.objectStore(STORE_META).put(meta, meta.locale);
      tx.objectStore(STORE_BLOBS).put(blob, meta.locale);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      db.close();
      resolve(false);
    }
  });
}
