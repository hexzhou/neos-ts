/*
 * Sqlite中间件
 *
 * 用于获取卡牌数据
 *
 * */

import initSqlJs, { type SqlJsStatic } from "sql.js";
import sqlWasmUrl from "sql.js/dist/sql-wasm.wasm?url";

import { isSuperReleaseCard } from "@/api";
import type { CardMeta } from "@/api/cards";
import {
  CardSources,
  constructCardMeta,
  validateCardDatabase,
} from "@/api/ocgcore/cardSources";
import { getCardResourceLocale } from "@/infra/language";
import { pfetch } from "@/infra/pfetch";
import {
  cachedBinary,
  type CardDatabase,
  ValidationDeferredError,
} from "@/infra/resourceCache";

import type { FtsParams } from "./fts";
import { createWeightedProgress } from "./progress";

export enum sqliteCmd {
  // 初始化
  INIT,
  // 读取操作
  SELECT,
  // 全文搜索
  FTS,
}

interface InitInfo {
  releaseDbUrl: string;
  preReleaseDbUrl: string;
  preReleaseDbVersion?: string | Promise<string | undefined>;
  progressCallback?: (progress: number) => void;
}

export interface sqliteAction<T extends sqliteCmd> {
  cmd: T;
  initInfo?: InitInfo;
  payload?: {
    id?: number; // 卡牌ID
    ftsParams?: FtsParams; // 用于全文检索的参数
  };
}

export interface sqliteResult {
  selectResult?: CardMeta;
  ftsResult?: CardMeta[];
}

let sqlPromise: ReturnType<typeof initSqlJs> | undefined;
let sqlWasm: ArrayBuffer | undefined;
let sqlFailure: ValidationDeferredError | undefined;
let sqlProgress = 0;
const sqlListeners = new Set<(value: number) => void>();
let initGeneration = 0;
let activeInitAbort: AbortController | undefined;
let cardSources: CardSources | undefined;

export function isCardDatabaseReady(): boolean {
  return cardSources !== undefined;
}

export function hasReleasedCard(code: number): boolean {
  return cardSources?.hasReleasedCard(code) ?? false;
}

export function getReplaySqlResources() {
  if (!sqlWasm || !cardSources) throw new Error("卡片数据库尚未加载完成");
  return { sqlWasm, databases: cardSources.resources };
}

function reportSqlProgress(value: number) {
  sqlProgress = value;
  for (const listener of sqlListeners) listener(value);
}

// 多个初始化共用 WASM 加载，失败时清除缓存，让重新加载资源能够再次请求。
function loadSql(onProgress?: (progress: number) => void) {
  if (sqlFailure) return Promise.reject(sqlFailure);
  if (onProgress) {
    onProgress(sqlProgress);
    if (!sqlWasm) sqlListeners.add(onProgress);
  }
  if (!sqlPromise) {
    sqlPromise = pfetch(sqlWasmUrl, {
      progressCallback: (value) => reportSqlProgress(value * 0.95),
    })
      .then((response) => response.arrayBuffer())
      .then(async (wasmBinary) => {
        if (
          typeof WebAssembly?.validate === "function" &&
          !WebAssembly.validate(wasmBinary)
        )
          throw new Error("数据库引擎文件不完整，请重试");
        const SQL = await initSqlJs({ wasmBinary });
        sqlWasm = wasmBinary;
        reportSqlProgress(1);
        return SQL;
      })
      .catch((error) => {
        sqlProgress = 0;
        sqlWasm = undefined;
        sqlPromise = undefined;
        // 迟到的卡库校验仍属于本轮失败，只有新的初始化才能发起重试。
        sqlFailure = new ValidationDeferredError(
          error instanceof Error ? error.message : String(error),
        );
        throw sqlFailure;
      })
      .finally(() => sqlListeners.clear());
  }
  return sqlPromise;
}

// 整包没有可信的分段总长度。写入缓存前确认页数、完整性和正式卡片表。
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
    )
      throw new Error("卡片数据库内容无效，请重试");
  } finally {
    db.close();
  }
}

export default function <T extends sqliteCmd>(
  action: sqliteAction<T>,
): T extends sqliteCmd.INIT ? Promise<void> : sqliteResult {
  return helper(action) as any;
}

async function validate(
  bytes: ArrayBuffer,
  source: "cache" | "download" | "recovery",
) {
  const header = new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength));
  if (new TextDecoder().decode(header) !== "SQLite format 3\0")
    throw new Error("卡片数据库格式无效，请重试");
  // 每次都取当前的加载任务，重试不能继续等待上一轮已失败的任务。
  const SQL = await loadSql();
  if (source === "recovery") {
    validateRecoveredDatabase(SQL, bytes);
    return;
  }
  validateCardDatabase(SQL, bytes, source === "download");
}

async function initializeDatabases(info: InitInfo, generation: number) {
  activeInitAbort?.abort();
  const controller = new AbortController();
  activeInitAbort = controller;
  const locale = getCardResourceLocale();
  const releaseDbUrl = info.releaseDbUrl.replace("zh-CN", locale);
  const preReleaseDbUrl = info.preReleaseDbUrl.replace("zh-CN", locale);
  let loading = true;
  const progress = createWeightedProgress((value) => {
    if (loading && generation === initGeneration)
      info.progressCallback?.(value);
  });
  sqlFailure = undefined;
  const sql = loadSql((value) => progress("sql", value));
  const releasePromise = cachedBinary(releaseDbUrl, {
    database: "release" satisfies CardDatabase,
    chunkSize: 5_000_000,
    staleWhileRevalidate: true,
    signal: controller.signal,
    progress: (value) => progress("release", value),
    validate,
  });
  const preReleasePromise = Promise.resolve(info.preReleaseDbVersion).then(
    (version) => {
      if (controller.signal.aborted || generation !== initGeneration)
        throw new Error("资源初始化已被新请求替代");
      return cachedBinary(preReleaseDbUrl, {
        database: "prerelease" satisfies CardDatabase,
        version,
        signal: controller.signal,
        progress: (value) => progress("preRelease", value),
        validate,
      });
    },
  );
  const inputs = [sql, releasePromise, preReleasePromise] as const;

  try {
    const [SQL, release, preRelease] = await Promise.all(inputs);
    if (generation !== initGeneration)
      throw new Error("资源初始化已被新请求替代");
    const previous = cardSources;
    cardSources = new CardSources(SQL, { release, preRelease });
    previous?.close();
  } catch (error) {
    // 等待其余下载停止写入进度和缓存，再允许下一轮初始化。
    await Promise.allSettled(inputs);
    if (generation !== initGeneration)
      throw new Error("资源初始化已被新请求替代");
    throw error;
  } finally {
    loading = false;
    if (activeInitAbort === controller) activeInitAbort = undefined;
  }
}

function helper<T extends sqliteCmd>(action: sqliteAction<T>) {
  switch (action.cmd) {
    case sqliteCmd.INIT: {
      if (!action.initInfo) {
        console.warn("init YGODB action without initInfo");
        return {};
      }
      return initializeDatabases(action.initInfo, ++initGeneration);
    }
    case sqliteCmd.SELECT: {
      if (cardSources && action.payload && action.payload.id) {
        const code = action.payload.id;

        const { data, text } = cardSources.readDisplayCard(
          code,
          isSuperReleaseCard(code),
        );

        return {
          selectResult: constructCardMeta(code, data, text),
        };
      } else {
        if (action.payload?.id !== 0) {
          // 0是无效的卡片ID，不需要报错，返回空即可
          console.warn("ygo db not init or id not provied!");
        }
      }

      return {};
    }
    case sqliteCmd.FTS: {
      if (cardSources && action.payload && action.payload.ftsParams) {
        const params = action.payload.ftsParams;
        const metas = cardSources.searchFts(params);

        return { ftsResult: metas };
      } else {
        console.warn("ygo db not init or query not provied!");
      }

      return {};
    }
    default: {
      console.warn(`Unhandled sqlite command: ${action.cmd}`);

      return {};
    }
  }
}
