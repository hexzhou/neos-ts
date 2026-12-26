import type { SqlJsStatic } from "sql.js";

import { pfetch } from "@/infra/pfetch";
import type { FtsParams } from "@/middleware/sqlite/fts";

import type { CardMeta } from "../cards";
import {
  COLUMNAR_FORMAT_VERSION,
  type ColumnarCacheMeta,
  type ColumnarMemoryStats,
  compileCardColumnarBlob,
  extractCoreColumnarSlice,
  FullColumnarView,
  readColumnarCacheBlob,
  readColumnarCacheMeta,
  touchColumnarCacheSavedAt,
  writeColumnarCache,
} from "./cardColumnar";
import { validateCardDatabase } from "./cardSources";

export type CardDbWorkerRequest =
  | { id: number; type: "READ_META"; locale: string }
  | { id: number; type: "RESET_SQL_ERROR" }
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
  | { id: number; type: "SEARCH"; params: FtsParams };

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

let activeView: FullColumnarView | undefined;
let sqlPromise: Promise<SqlJsStatic> | undefined;
let sqlFailureMessage: string | undefined;

class DeferredSqlError extends Error {}

function postProgress(value: number) {
  self.postMessage({
    type: "SQL_PROGRESS",
    value,
  } satisfies CardDbWorkerResponse);
}

/** 释放临时加载的 sql.js WASM 实例与引用，彻底归还 15+ MiB WASM 线性内存 */
function releaseSqlEngine() {
  sqlPromise = undefined;
}

/** 按需临时加载 sql.js（99% 二次打开缓存命中时绝不调用） */
function loadSql(wasmUrl: string): Promise<SqlJsStatic> {
  if (sqlFailureMessage !== undefined) {
    return Promise.reject(new DeferredSqlError(sqlFailureMessage));
  }
  if (!sqlPromise) {
    sqlPromise = pfetch(wasmUrl, {
      progressCallback: (value) => postProgress(value * 0.95),
    })
      .then((response) => response.arrayBuffer())
      .then(async (wasmBinary) => {
        if (
          typeof WebAssembly?.validate === "function" &&
          !WebAssembly.validate(wasmBinary)
        ) {
          throw new Error("数据库引擎文件不完整，请重试");
        }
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
      throw new Error("卡片数据库内容无效，请重试");
    }
  } finally {
    db.close();
  }
}

function checkSqliteHeader(bytes: ArrayBuffer) {
  const header = new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength));
  if (new TextDecoder().decode(header) !== SQLITE_HEADER) {
    throw new Error("卡片数据库格式无效，请重试");
  }
}

function isMatchingMeta(
  meta: ColumnarCacheMeta | null,
  expected: {
    locale: string;
    releaseUrl: string;
    preReleaseUrl: string;
    releaseFingerprint: string;
    preReleaseFingerprint: string;
    preReleaseVersion?: string;
  },
): boolean {
  if (!meta) return false;
  return (
    meta.formatVersion === COLUMNAR_FORMAT_VERSION &&
    meta.locale === expected.locale &&
    meta.releaseUrl === expected.releaseUrl &&
    meta.preReleaseUrl === expected.preReleaseUrl &&
    meta.releaseFingerprint === expected.releaseFingerprint &&
    meta.preReleaseFingerprint === expected.preReleaseFingerprint &&
    (meta.preReleaseVersion ?? "") === (expected.preReleaseVersion ?? "")
  );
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
      const meta = await readColumnarCacheMeta(message.locale);
      if (!isMatchingMeta(meta, message)) {
        self.postMessage({
          id: message.id,
          ok: true,
          hit: false,
        } satisfies CardDbWorkerResponse);
        return;
      }
      const blob = await readColumnarCacheBlob(message.locale);
      if (!blob) {
        self.postMessage({
          id: message.id,
          ok: true,
          hit: false,
        } satisfies CardDbWorkerResponse);
        return;
      }
      try {
        const view = new FullColumnarView(blob);
        const coreBuffer = extractCoreColumnarSlice(blob);
        activeView = view;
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
        // 编译结束后立刻释放所有 sql.js WASM 实例引用
        releaseSqlEngine();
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

      activeView = view;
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
      const results = activeView ? activeView.search(message.params) : [];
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
