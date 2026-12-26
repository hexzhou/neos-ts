import type { SqlJsStatic } from "sql.js";

import i18next from "@/infra/i18n";
import { pfetch } from "@/infra/pfetch";
import type { FtsParams } from "@/middleware/sqlite/fts";

import type { CardMeta } from "../cards";
import {
  COLUMNAR_FORMAT_VERSION,
  columnarCacheKey,
  type ColumnarCacheMeta,
  type ColumnarMemoryStats,
  compileCardColumnarBlob,
  extractCoreColumnarSlice,
  FullColumnarView,
  readColumnarCacheMeta,
  readLatestColumnarCacheBlob,
  touchColumnarCacheSavedAt,
  writeColumnarCache,
} from "./cardColumnar";
import { validateCardDatabase } from "./cardSources";

export type CardDbWorkerRequest =
  | { id: number; type: "READ_META"; locale: string }
  | { id: number; type: "RESET_SQL_ERROR"; language: string }
  | {
      id: number;
      type: "VALIDATE";
      bytes: ArrayBuffer;
      source: "cache" | "download" | "recovery";
      wasmUrl: string;
    }
  | {
      id: number;
      type: "LOAD_CACHED";
      locale: string;
      releaseUrl: string;
      preReleaseUrl: string;
      releaseFingerprint: string;
      preReleaseFingerprint: string;
      preReleaseVersion?: string;
    }
  | {
      id: number;
      type: "COMPILE";
      locale: string;
      releaseUrl: string;
      preReleaseUrl: string;
      releaseBytes: ArrayBuffer;
      preReleaseBytes: ArrayBuffer;
      releaseFingerprint: string;
      preReleaseFingerprint: string;
      preReleaseVersion?: string;
      wasmUrl: string;
    }
  | { id: number; type: "RELEASE_SQL" }
  | { id: number; type: "SEARCH"; params: FtsParams; cacheKey: string };

export type CardDbWorkerResponse =
  | { type: "SQL_PROGRESS"; value: number }
  | { id: number; ok: true; meta: ColumnarCacheMeta | null }
  | { id: number; ok: true; validated: true }
  | { id: number; ok: true; released: true }
  | { id: number; ok: true; reset: true }
  | {
      id: number;
      ok: true;
      hit: boolean;
      coreBuffer?: ArrayBuffer;
      stats?: ColumnarMemoryStats;
    }
  | {
      id: number;
      ok: true;
      coreBuffer: ArrayBuffer;
      stats: ColumnarMemoryStats;
    }
  | { id: number; ok: true; results: CardMeta[] }
  | { id: number; ok: false; error: string; deferred?: boolean };

const SQLITE_HEADER = "SQLite format 3\0";

let active: { cacheKey: string; view: FullColumnarView } | undefined;
let sqlPromise: Promise<SqlJsStatic> | undefined;
let cachedWasmBinary: ArrayBuffer | undefined;
let sqlFailureMessage: string | undefined;

class DeferredSqlError extends Error {}

function postProgress(value: number) {
  self.postMessage({
    type: "SQL_PROGRESS",
    value,
  } satisfies CardDbWorkerResponse);
}

/** 释放临时加载的 sql.js WASM 实例与引用，彻底归还 15+ MiB WASM 线性内存 */
function releaseSqlEngine(dropBinary = false) {
  sqlPromise = undefined;
  if (dropBinary) {
    cachedWasmBinary = undefined;
  }
}

/** 按需临时加载 sql.js（99% 二次打开缓存命中时绝不调用；失败后同会话重试复用已下载的 wasmBinary） */
function loadSql(wasmUrl: string): Promise<SqlJsStatic> {
  if (sqlFailureMessage !== undefined) {
    return Promise.reject(new DeferredSqlError(sqlFailureMessage));
  }
  if (!sqlPromise) {
    const binaryPromise = cachedWasmBinary
      ? Promise.resolve(cachedWasmBinary)
      : pfetch(wasmUrl, {
          progressCallback: (value) => postProgress(value * 0.95),
        })
          .then((response) => response.arrayBuffer())
          .then((wasmBinary) => {
            if (
              typeof WebAssembly?.validate === "function" &&
              !WebAssembly.validate(wasmBinary)
            ) {
              throw new Error("数据库引擎文件不完整，请重试");
            }
            cachedWasmBinary = wasmBinary;
            return wasmBinary;
          });
    sqlPromise = binaryPromise
      .then(async (wasmBinary) => {
        const { default: initSqlJs } = await import("sql.js");
        const SQL = await initSqlJs({ wasmBinary });
        postProgress(1);
        return SQL;
      })
      .catch((error) => {
        sqlPromise = undefined;
        const message = error instanceof Error ? error.message : String(error);
        sqlFailureMessage = message;
        throw new DeferredSqlError(message);
      });
  }
  return sqlPromise;
}

/** 整包恢复文件校验：确认页数、完整性与可检索卡片表 */
function validateRecoveredDatabase(SQL: SqlJsStatic, bytes: ArrayBuffer) {
  const db = new SQL.Database(new Uint8Array(bytes));
  try {
    const [size, count] = db.exec("PRAGMA page_size; PRAGMA page_count;");
    if (
      Number(size.values[0][0]) * Number(count.values[0][0]) !==
        bytes.byteLength ||
      db.exec("PRAGMA quick_check(1)")[0]?.values[0][0] !== "ok" ||
      !db.exec(
        `SELECT datas.id, datas.type, datas.alias, datas.setcode, texts.name, texts.desc
         FROM datas JOIN texts USING(id) LIMIT 1`,
      ).length
    ) {
      throw new Error(i18next.t("Errors:Contents"));
    }
  } finally {
    db.close();
  }
}

function checkSqliteHeader(bytes: ArrayBuffer) {
  const header = new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength));
  if (new TextDecoder().decode(header) !== SQLITE_HEADER) {
    throw new Error(i18next.t("Errors:Format"));
  }
}

async function handleMessage(message: CardDbWorkerRequest) {
  switch (message.type) {
    case "READ_META": {
      const meta = await readColumnarCacheMeta(message.locale);
      self.postMessage({
        id: message.id,
        ok: true,
        meta,
      } satisfies CardDbWorkerResponse);
      return;
    }

    case "RESET_SQL_ERROR": {
      await i18next.changeLanguage(message.language);
      sqlFailureMessage = undefined;
      self.postMessage({
        id: message.id,
        ok: true,
        reset: true,
      } satisfies CardDbWorkerResponse);
      return;
    }

    case "RELEASE_SQL": {
      releaseSqlEngine();
      self.postMessage({
        id: message.id,
        ok: true,
        released: true,
      } satisfies CardDbWorkerResponse);
      return;
    }

    case "VALIDATE": {
      checkSqliteHeader(message.bytes);
      const SQL = await loadSql(message.wasmUrl);
      if (message.source === "recovery") {
        validateRecoveredDatabase(SQL, message.bytes);
      } else {
        validateCardDatabase(SQL, message.bytes, message.source === "download");
      }
      self.postMessage({
        id: message.id,
        ok: true,
        validated: true,
      } satisfies CardDbWorkerResponse);
      return;
    }

    case "LOAD_CACHED": {
      // 在同一只读事务中核对指纹并读取快照，避免其他标签页在两次读取间更新卡库。
      const cacheKey = columnarCacheKey(message.locale, message);
      const cached = await readLatestColumnarCacheBlob(message.locale, {
        exactLocaleOnly: true,
        expectedKey: cacheKey,
      });
      if (!cached) {
        self.postMessage({
          id: message.id,
          ok: true,
          hit: false,
        } satisfies CardDbWorkerResponse);
        return;
      }
      try {
        const { blob } = cached;
        const view = new FullColumnarView(blob);
        const coreBuffer = extractCoreColumnarSlice(blob);
        active = { cacheKey, view };
        // 命中缓存时异步刷新当前语种的活跃时间戳，失败不阻塞前台可用
        void touchColumnarCacheSavedAt(message.locale);
        postProgress(1);
        self.postMessage(
          {
            id: message.id,
            ok: true,
            hit: true,
            coreBuffer,
            stats: view.getStats(),
          } satisfies CardDbWorkerResponse,
          { transfer: [coreBuffer] },
        );
      } catch {
        // 缓存二进制损坏时回退至重新编译
        self.postMessage({
          id: message.id,
          ok: true,
          hit: false,
        } satisfies CardDbWorkerResponse);
      }
      return;
    }

    case "COMPILE": {
      let fullBuffer: ArrayBuffer;
      try {
        const SQL = await loadSql(message.wasmUrl);
        fullBuffer = compileCardColumnarBlob(SQL, {
          release: message.releaseBytes,
          preRelease: message.preReleaseBytes,
        });
      } finally {
        // 编译结束后立刻释放所有 sql.js WASM 实例与二进制缓冲引用
        releaseSqlEngine(true);
      }

      const view = new FullColumnarView(fullBuffer);
      const stats = view.getStats();
      const meta: ColumnarCacheMeta = {
        formatVersion: COLUMNAR_FORMAT_VERSION,
        locale: message.locale,
        releaseUrl: message.releaseUrl,
        preReleaseUrl: message.preReleaseUrl,
        releaseFingerprint: message.releaseFingerprint,
        preReleaseFingerprint: message.preReleaseFingerprint,
        preReleaseVersion: message.preReleaseVersion,
        savedAt: Date.now(),
        coreByteLength: stats.coreByteLength,
        totalByteLength: stats.totalByteLength,
      };
      // 原子写入 IndexedDB 派生缓存（失败不阻塞前台可用）
      await writeColumnarCache(meta, fullBuffer);

      active = { cacheKey: columnarCacheKey(meta.locale, meta), view };
      const coreBuffer = extractCoreColumnarSlice(fullBuffer);
      self.postMessage(
        {
          id: message.id,
          ok: true,
          coreBuffer,
          stats,
        } satisfies CardDbWorkerResponse,
        { transfer: [coreBuffer] },
      );
      return;
    }

    case "SEARCH": {
      // A late compilation may belong to a previous language or database.
      if (active?.cacheKey !== message.cacheKey)
        throw new Error(i18next.t("Errors:Database"));
      const results = active.view.search(message.params);
      self.postMessage({
        id: message.id,
        ok: true,
        results,
      } satisfies CardDbWorkerResponse);
      return;
    }
  }
}

self.onmessage = (event: MessageEvent<CardDbWorkerRequest>) => {
  const message = event.data;
  void handleMessage(message).catch((error) => {
    const deferred = error instanceof DeferredSqlError;
    self.postMessage({
      id: message.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      deferred,
    } satisfies CardDbWorkerResponse);
  });
};
