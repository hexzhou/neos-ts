import { inflateSync } from "fflate";
import type { ScriptReaderFn } from "koishipro-core.js";

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_DIR_HEADER_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const ZIP64_EXTRA_FIELD_ID = 0x0001;

const EOCD_MIN_SIZE = 22;
const EOCD_MAX_COMMENT = 0xffff;
const ZIP64_LOCATOR_SIZE = 20;
const ZIP64_EOCD_MIN_SIZE = 56;
const CENTRAL_DIR_HEADER_MIN_SIZE = 46;
const LOCAL_FILE_HEADER_MIN_SIZE = 30;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const DEFAULT_LRU_CAPACITY = 128;
/** 单脚本预分配上限（16 MiB），防止损坏目录头伪造超大长度触发 OOM。 */
const MAX_PREALLOC_SIZE = 16 * 1024 * 1024;
const SCRIPT_PREFIX = "./script/";

const utf8Decoder = new TextDecoder("utf-8");

/** 校验字节流前两字节是否为标准 ZIP 魔数 ("PK")。 */
export function hasZipMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
}

export interface ZipEntryMeta {
  /** Local File Header 在压缩包中的字节偏移。 */
  offset: number;
  /** 压缩后数据字节长度（取自 Central Directory，兼容数据描述符）。 */
  compSize: number;
  /** 解压后原始字节长度。 */
  uncompSize: number;
  /** 压缩方法：0 为 STORE，8 为 DEFLATE。 */
  method: number;
}

export interface LazyZipReaderOptions {
  /** 解压后脚本的 LRU 缓存槽位数，默认 128。 */
  maxCacheEntries?: number;
  /** 可选钩子：用于测试观测真实触发解压的次数。 */
  onDecompress?: (entry: ZipEntryMeta, path: string) => void;
}

interface ZipArchiveIndex {
  bytes: Uint8Array;
  view: DataView;
  exactEntries: Map<string, ZipEntryMeta>;
  lowerEntries: Map<string, ZipEntryMeta>;
}

function toUint8Array(input: ArrayBuffer | Uint8Array): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

function readUint64(view: DataView, offset: number): number {
  const low = view.getUint32(offset, true);
  const high = view.getUint32(offset + 4, true);
  const value = high * 0x100000000 + low;
  if (!Number.isSafeInteger(value)) {
    throw new Error("ZIP64 偏移量超出安全整数范围");
  }
  return value;
}

/** 从文件末尾逆向定位 End of Central Directory Record (EOCD)。 */
function findEocdOffset(view: DataView, byteLength: number): number {
  if (byteLength < EOCD_MIN_SIZE) {
    throw new Error("ZIP 文件长度不足，缺少 EOCD 记录");
  }
  const minOffset = Math.max(0, byteLength - EOCD_MIN_SIZE - EOCD_MAX_COMMENT);
  for (let offset = byteLength - EOCD_MIN_SIZE; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) !== EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + EOCD_MIN_SIZE + commentLength === byteLength) {
      return offset;
    }
  }
  throw new Error("未找到合法的 ZIP EOCD 记录");
}

function readCentralDirectoryBounds(view: DataView, byteLength: number) {
  const eocdOffset = findEocdOffset(view, byteLength);
  let totalEntries = view.getUint16(eocdOffset + 10, true);
  let cdSize = view.getUint32(eocdOffset + 12, true);
  let cdOffset = view.getUint32(eocdOffset + 16, true);

  const needsZip64 =
    totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;
  const locatorOffset = eocdOffset - ZIP64_LOCATOR_SIZE;
  if (
    needsZip64 ||
    (locatorOffset >= 0 &&
      view.getUint32(locatorOffset, true) === ZIP64_EOCD_LOCATOR_SIGNATURE)
  ) {
    if (
      locatorOffset < 0 ||
      view.getUint32(locatorOffset, true) !== ZIP64_EOCD_LOCATOR_SIGNATURE
    ) {
      throw new Error("缺少 ZIP64 EOCD Locator");
    }
    const zip64EocdOffset = readUint64(view, locatorOffset + 8);
    if (
      zip64EocdOffset + ZIP64_EOCD_MIN_SIZE > byteLength ||
      view.getUint32(zip64EocdOffset, true) !== ZIP64_EOCD_SIGNATURE
    ) {
      throw new Error("ZIP64 EOCD 记录无效");
    }
    totalEntries = readUint64(view, zip64EocdOffset + 32);
    cdSize = readUint64(view, zip64EocdOffset + 40);
    cdOffset = readUint64(view, zip64EocdOffset + 48);
  }

  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > byteLength) {
    throw new Error("ZIP Central Directory 范围越界");
  }
  return { totalEntries, cdSize, cdOffset };
}

/** 解析 Central Directory 条目扩展区中的 ZIP64 字段（0x0001）。 */
function parseZip64ExtraField(
  view: DataView,
  extraStart: number,
  extraEnd: number,
  uncompSize: number,
  compSize: number,
  localHeaderOffset: number,
) {
  let pos = extraStart;
  while (pos + 4 <= extraEnd) {
    const headerId = view.getUint16(pos, true);
    const dataSize = view.getUint16(pos + 2, true);
    const fieldStart = pos + 4;
    const fieldEnd = fieldStart + dataSize;
    if (fieldEnd > extraEnd) break;
    if (headerId === ZIP64_EXTRA_FIELD_ID) {
      let cursor = fieldStart;
      if (uncompSize === 0xffffffff && cursor + 8 <= fieldEnd) {
        uncompSize = readUint64(view, cursor);
        cursor += 8;
      }
      if (compSize === 0xffffffff && cursor + 8 <= fieldEnd) {
        compSize = readUint64(view, cursor);
        cursor += 8;
      }
      if (localHeaderOffset === 0xffffffff && cursor + 8 <= fieldEnd) {
        localHeaderOffset = readUint64(view, cursor);
      }
      break;
    }
    pos = fieldEnd;
  }
  return { uncompSize, compSize, localHeaderOffset };
}

function normalizeZipEntryKeys(rawName: string): string[] {
  const normalized = rawName.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
  if (!normalized) return [];
  const keys = [normalized];
  if (normalized.toLowerCase().startsWith("script/")) {
    const stripped = normalized.slice("script/".length);
    if (stripped) keys.push(stripped);
  }
  return keys;
}

/** 仅扫描 ZIP 末尾 Central Directory 构建 Lua 脚本偏移索引，绝不解压文件内容。 */
export function indexZipScripts(
  input: ArrayBuffer | Uint8Array,
): ZipArchiveIndex {
  const bytes = toUint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const { totalEntries, cdSize, cdOffset } = readCentralDirectoryBounds(
    view,
    bytes.byteLength,
  );

  const exactEntries = new Map<string, ZipEntryMeta>();
  const lowerEntries = new Map<string, ZipEntryMeta>();

  const cdEnd = cdOffset + cdSize;
  let pos = cdOffset;
  let count = 0;

  while (pos < cdEnd && count < totalEntries) {
    if (pos + CENTRAL_DIR_HEADER_MIN_SIZE > cdEnd) {
      throw new Error("ZIP Central Directory 条目被截断");
    }
    if (view.getUint32(pos, true) !== CENTRAL_DIR_HEADER_SIGNATURE) {
      throw new Error("ZIP Central Directory 条目签名无效");
    }
    const method = view.getUint16(pos + 10, true);
    let compSize = view.getUint32(pos + 20, true);
    let uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    let localHeaderOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + CENTRAL_DIR_HEADER_MIN_SIZE;
    const extraStart = nameStart + nameLen;
    const extraEnd = extraStart + extraLen;
    const nextPos = extraEnd + commentLen;
    if (nextPos > cdEnd) {
      throw new Error("ZIP Central Directory 条目长度越界");
    }

    const rawName = utf8Decoder.decode(bytes.subarray(nameStart, extraStart));
    pos = nextPos;
    count++;

    if (rawName.endsWith("/") || !rawName.toLowerCase().endsWith(".lua")) {
      continue;
    }

    if (
      uncompSize === 0xffffffff ||
      compSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      ({ uncompSize, compSize, localHeaderOffset } = parseZip64ExtraField(
        view,
        extraStart,
        extraEnd,
        uncompSize,
        compSize,
        localHeaderOffset,
      ));
    }

    const entry: ZipEntryMeta = {
      offset: localHeaderOffset,
      compSize,
      uncompSize,
      method,
    };

    for (const key of normalizeZipEntryKeys(rawName)) {
      exactEntries.set(key, entry);
      lowerEntries.set(key.toLowerCase(), entry);
    }
  }

  return { bytes, view, exactEntries, lowerEntries };
}

/** 生成与 koishipro-core.js ZipScriptReader 等价且兼容大小写/前缀的候选查找路径。 */
function buildLookupCandidates(input: string): string[] {
  let filename = input.replace(/\\/g, "/");
  if (filename.toLowerCase().startsWith(SCRIPT_PREFIX)) {
    filename = filename.slice(SCRIPT_PREFIX.length);
  }
  if (!filename.toLowerCase().endsWith(".lua")) {
    return [];
  }

  const stripped = filename.replace(/^(?:\.\/|\/)+/, "");
  const bases = [filename];
  if (stripped && stripped !== filename) {
    bases.push(stripped);
  }
  if (stripped.toLowerCase().startsWith("script/")) {
    const withoutScript = stripped.slice("script/".length);
    if (withoutScript) bases.push(withoutScript);
  }

  const seen = new Set<string>();
  const candidates: string[] = [];
  const push = (value: string) => {
    const normalized = value.replace(/^(?:\.\/|\/)+/, "");
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    candidates.push(normalized);
  };

  for (const base of bases) {
    push(base);
    push(`specials/${base}`);
    push(`expansions/script/${base}`);
    push(`script/${base}`);
  }
  return candidates;
}

/** 按 Local File Header 精确定位压缩字节切片并同步解压单文件。 */
function extractEntrySync(
  archive: ZipArchiveIndex,
  entry: ZipEntryMeta,
): Uint8Array {
  const { bytes, view } = archive;
  if (entry.offset + LOCAL_FILE_HEADER_MIN_SIZE > bytes.byteLength) {
    throw new Error("ZIP Local File Header 偏移越界");
  }
  if (view.getUint32(entry.offset, true) !== LOCAL_FILE_HEADER_SIGNATURE) {
    throw new Error("ZIP Local File Header 签名无效");
  }

  const lfhNameLen = view.getUint16(entry.offset + 26, true);
  const lfhExtraLen = view.getUint16(entry.offset + 28, true);
  const dataStart =
    entry.offset + LOCAL_FILE_HEADER_MIN_SIZE + lfhNameLen + lfhExtraLen;
  const dataEnd = dataStart + entry.compSize;
  if (dataEnd > bytes.byteLength) {
    throw new Error("ZIP 条目压缩数据区越界");
  }

  const compressed = bytes.subarray(dataStart, dataEnd);
  if (entry.method === METHOD_STORE) {
    if (entry.compSize !== entry.uncompSize) {
      throw new Error("ZIP STORE 条目压缩与未压缩长度不一致");
    }
    return compressed;
  }

  if (entry.method === METHOD_DEFLATE) {
    if (entry.compSize === 0 && entry.uncompSize === 0) {
      return new Uint8Array(0);
    }
    const out =
      entry.uncompSize > 0 && entry.uncompSize <= MAX_PREALLOC_SIZE
        ? new Uint8Array(entry.uncompSize)
        : undefined;
    const inflated = out
      ? inflateSync(compressed, { out })
      : inflateSync(compressed);
    if (entry.uncompSize > 0 && inflated.byteLength !== entry.uncompSize) {
      throw new Error("ZIP DEFLATE 解压长度与目录头不一致");
    }
    return inflated;
  }

  throw new Error(`不支持的 ZIP 压缩方式: ${entry.method}`);
}

/**
 * 创建带可配置选项的按需同步 ZIP 脚本读取器：
 * - 构造阶段仅解析 Central Directory 建立路径偏移字典；
 * - 读取阶段完全同步（兼容 koishipro-core.js C 同步回调），命中 128 槽位 LRU 直接返回，
 *   未命中时原地同步解压单个文件，避免全量解压 14,000+ Lua 文件导致 RSS 暴涨。
 */
export function createLazyZipScriptReader(
  inputs: ReadonlyArray<ArrayBuffer | Uint8Array>,
  options: LazyZipReaderOptions = {},
): ScriptReaderFn {
  const archives = inputs.map(indexZipScripts);
  const maxCacheEntries = Math.max(
    0,
    options.maxCacheEntries ?? DEFAULT_LRU_CAPACITY,
  );
  const lruCache = new Map<string, Uint8Array>();

  const lookup = (
    candidates: string[],
  ): { archiveIndex: number; entry: ZipEntryMeta } | null => {
    // 优先精确大小写匹配，顺序对齐 koishipro-core.js 的多包优先级。
    for (const candidate of candidates) {
      for (let i = 0; i < archives.length; i++) {
        const entry = archives[i].exactEntries.get(candidate);
        if (entry) return { archiveIndex: i, entry };
      }
    }
    // 未命中时回退大小写不敏感匹配。
    for (const candidate of candidates) {
      const lower = candidate.toLowerCase();
      for (let i = 0; i < archives.length; i++) {
        const entry = archives[i].lowerEntries.get(lower);
        if (entry) return { archiveIndex: i, entry };
      }
    }
    return null;
  };

  return (path: string) => {
    if (archives.length === 0) return null;
    const candidates = buildLookupCandidates(path);
    if (candidates.length === 0) return null;

    const hit = lookup(candidates);
    if (!hit) return null;

    const cacheKey = `${hit.archiveIndex}:${hit.entry.offset}`;
    if (maxCacheEntries > 0) {
      const cached = lruCache.get(cacheKey);
      if (cached !== undefined) {
        lruCache.delete(cacheKey);
        lruCache.set(cacheKey, cached);
        return cached;
      }
    }

    const content = extractEntrySync(archives[hit.archiveIndex], hit.entry);
    options.onDecompress?.(hit.entry, path);

    if (maxCacheEntries > 0) {
      if (lruCache.size >= maxCacheEntries) {
        const oldestKey = lruCache.keys().next().value;
        if (oldestKey !== undefined) lruCache.delete(oldestKey);
      }
      lruCache.set(cacheKey, content);
    }
    return content;
  };
}

/** 兼容 ZipScriptReader(...inputs) 参表的便捷入口（同步返回 ScriptReaderFn）。 */
export function LazyZipScriptReader(
  ...inputs: Array<ArrayBuffer | Uint8Array>
): ScriptReaderFn {
  return createLazyZipScriptReader(inputs);
}
