/*
 * Sqlite中间件
 *
 * 用于获取卡牌数据（浏览器环境下由常驻 cardDb.worker.ts 管理列式二进制缓存与按需 SQLite 编译，
 * 主线程仅常驻 ~6 MiB CoreColumnarView + 512 槽位 hotCardCache，彻底释放 sql.js WASM 堆）
 *
 * */

import type { SqlJsStatic } from "sql.js";

import { isSuperReleaseCard } from "@/api";
import type { CardMeta } from "@/api/cards";
import {
  columnarCacheKey,
  type ColumnarFingerprint,
} from "@/api/ocgcore/cardColumnar";
import {
  type ColumnarMemoryStats,
  compileCardColumnarBlob,
  constructCardMeta,
  CoreColumnarView,
  fingerprintArrayBuffer,
  FullColumnarView,
  validateCardDatabase,
} from "@/api/ocgcore/cardSources";
import { fetchCardResource } from "@/infra/cardResource";
import i18next from "@/infra/i18n";
import { getCardResourceLocale } from "@/infra/language";
import { pfetch } from "@/infra/pfetch";
import {
  cachedBinary,
  type CardDatabase,
  ValidationDeferredError,
} from "@/infra/resourceCache";

import type { FtsParams } from "./fts";
import { createWeightedProgress } from "./progress";
import { cardDbWorkerClient, CardDbWorkerError } from "./workerClient";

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

/** 仅在无 Worker 的回退环境（如 Node 单测）中使用的本地 SQLite 加载状态 */
let sqlPromise: Promise<SqlJsStatic> | undefined;
let sqlWasmUrlPromise: Promise<string> | undefined;
let sqlWasm: ArrayBuffer | undefined;
let sqlFailure: ValidationDeferredError | undefined;
let sqlProgress = 0;
const sqlListeners = new Set<(value: number) => void>();

let initGeneration = 0;
let activeInitAbort: AbortController | undefined;

/** 主线程常驻的紧凑二进制列式卡库视图（约 6 MiB 纯 ArrayBuffer，0 个常驻卡片 JS 对象） */
let coreView: CoreColumnarView | undefined;
/** 当前主线程已挂载列式视图对应的卡库语种 */
let activeCoreLocale: string | undefined;
/** 标记常驻 cardDb.worker.ts 是否已挂载完整 FullColumnarView */
let workerReady = false;
let activeFingerprint: ColumnarFingerprint | undefined;
cardDbWorkerClient.onDispose = () => {
  workerReady = false;
};
/** 仅在无 Worker 的主线程回退模式下保留原始回放资源，浏览器 Worker 模式下始终为 undefined */
let fallbackReplayResources:
  | {
      sqlWasm: ArrayBuffer;
      databases: { release: ArrayBuffer; preRelease: ArrayBuffer };
    }
  | undefined;

export function isCardDatabaseReady(): boolean {
  return coreView !== undefined;
}

export function hasReleasedCard(code: number): boolean {
  return coreView?.hasReleasedCard(code) ?? false;
}

/** 获取当前主线程列式卡库内存统计（用于诊断与基准校验） */
export function getCardDatabaseStats(): ColumnarMemoryStats | undefined {
  return coreView?.getStats();
}

/**
 * 克隆当前主线程常驻 CoreColumnarView 的紧凑二进制切片（约 6 MiB），
 * 供本地 .yrp 回放在无 IndexedDB / 隐私受限环境下完成零 SQLite 内存兜底。
 */
export function getCoreColumnarBuffer(
  fingerprint?: ColumnarFingerprint,
): ArrayBuffer | undefined {
  if (fingerprint && fingerprint !== activeFingerprint) return;
  return coreView?.cloneCoreBuffer();
}

export function getReplaySqlResources() {
  if (!coreView) throw new Error(i18next.t("Errors:Database"));
  if (fallbackReplayResources) return fallbackReplayResources;
  // 浏览器零 SQLite 模式下主线程不再常驻 15+ MiB 原始 .cdb 与 sql.js WASM；
  // 默认由 replayYrp.worker.ts 按当前会话语种直读 IndexedDB 列式缓存，
  // 若运行环境缺失 IndexedDB，则直接附带主线程 CoreColumnarView 二进制副本兜底。
  const locale = activeCoreLocale ?? getCardResourceLocale();
  const columnarBuffer =
    typeof globalThis.indexedDB === "undefined"
      ? coreView.cloneCoreBuffer()
      : undefined;
  return {
    locale,
    ...(columnarBuffer ? { columnarBuffer } : {}),
    sqlWasm: new ArrayBuffer(0),
    databases: {
      columnarFingerprint: activeFingerprint,
      release: new ArrayBuffer(0),
      preRelease: new ArrayBuffer(0),
    },
  };
}

/** 异步零阻塞卡片搜索：优先走常驻 cardDb.worker.ts 的 FullColumnarView，无 Worker 时自动回退主线程 CoreColumnarView */
export async function searchCardAsync(params: FtsParams): Promise<CardMeta[]> {
  const view = coreView;
  if (!view) {
    console.warn("ygo db not init or query not provied!");
    return [];
  }
  if (
    workerReady &&
    activeCoreLocale &&
    activeFingerprint &&
    cardDbWorkerClient.isAvailable()
  ) {
    try {
      const key = columnarCacheKey(activeCoreLocale, activeFingerprint);
      const results = await cardDbWorkerClient.search(params, key);
      if (coreView === view && workerReady) return results;
    } catch {
      // Worker 异常时使用主线程列式视图。
    }
  }
  return coreView?.search(params) ?? [];
}

function reportSqlProgress(value: number) {
  sqlProgress = value;
  for (const listener of sqlListeners) listener(value);
}

/** 按需动态获取 sql-wasm.wasm 资源地址，彻底避免首屏静态预加载 sql.js */
function loadSqlWasmUrl(): Promise<string> {
  sqlWasmUrlPromise ??= import("sql.js/dist/sql-wasm.wasm?url")
    .then((mod) =>
      typeof mod === "string" ? mod : (mod as { default: string }).default,
    )
    .catch((error) => {
      sqlWasmUrlPromise = undefined;
      throw error;
    });
  return sqlWasmUrlPromise;
}

// 多个初始化共用 WASM 加载（仅用于无 Worker 回退路径），失败时清除缓存，让重新加载资源能够再次请求。
function loadSqlFallback(onProgress?: (progress: number) => void) {
  if (sqlFailure) return Promise.reject(sqlFailure);
  if (onProgress) {
    onProgress(sqlProgress);
    if (!sqlWasm) sqlListeners.add(onProgress);
  }
  if (!sqlPromise) {
    sqlPromise = Promise.all([
      loadSqlWasmUrl(),
      import("sql.js").then((mod) => mod.default ?? mod),
    ])
      .then(([rawWasmUrl, initSqlJs]) =>
        pfetch(rawWasmUrl, {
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
          }),
      )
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
      throw new Error(i18next.t("Errors:Contents"));
  } finally {
    db.close();
  }
}

function checkSqliteHeader(bytes: ArrayBuffer) {
  const header = new Uint8Array(bytes, 0, Math.min(16, bytes.byteLength));
  if (new TextDecoder().decode(header) !== "SQLite format 3\0")
    throw new Error(i18next.t("Errors:Format"));
}

async function resolveAbsoluteWasmUrl(): Promise<string> {
  const rawWasmUrl = await loadSqlWasmUrl();
  const base = globalThis.location?.href;
  return base ? new URL(rawWasmUrl, base).href : rawWasmUrl;
}

export default function <T extends sqliteCmd>(
  action: sqliteAction<T>,
): T extends sqliteCmd.INIT ? Promise<void> : sqliteResult {
  return helper(action) as any;
}

async function validateFallback(
  bytes: ArrayBuffer,
  source: "cache" | "download" | "recovery",
) {
  checkSqliteHeader(bytes);
  // 每次都取当前的加载任务，重试不能继续等待上一轮已失败的任务。
  const SQL = await loadSqlFallback();
  if (source === "recovery") {
    validateRecoveredDatabase(SQL, bytes);
    return;
  }
  validateCardDatabase(SQL, bytes, source === "download");
}

/** 浏览器常驻 Worker 初始化：命中 IndexedDB 列式指纹时完全不下载/不加载 sql-wasm.wasm */
async function initializeWithWorker(
  info: InitInfo,
  generation: number,
  locale: string,
  releaseDbUrl: string,
  preReleaseDbUrl: string,
  controller: AbortController,
) {
  let loading = true;
  const progress = createWeightedProgress((value) => {
    if (loading && generation === initGeneration)
      info.progressCallback?.(value);
  });
  const progressListener = (value: number) => progress("sql", value);
  cardDbWorkerClient.clearProgressListeners();
  cardDbWorkerClient.addProgressListener(progressListener);

  // 与卡库缓存读取和网络分段下载并行启动 Worker 元数据查询，确保第 0 微任务立即打开 idb-keyval。
  const cachedMetaPromise = (async () => {
    await cardDbWorkerClient.resetSqlError(i18next.language);
    const meta = await cardDbWorkerClient.readMeta(locale);
    return meta?.releaseUrl === releaseDbUrl &&
      meta.preReleaseUrl === preReleaseDbUrl
      ? meta
      : undefined;
  })();
  // 防止在 cachedBinary 尚未进入 validate 前 Worker 同步抛错触发瞬态 unhandledRejection；实际异常仍由下方 await 传播。
  cachedMetaPromise.catch(() => undefined);

  const makeValidator =
    (database: CardDatabase) =>
    async (bytes: ArrayBuffer, source: "cache" | "download" | "recovery") => {
      checkSqliteHeader(bytes);
      const cachedMeta = await cachedMetaPromise;
      if (controller.signal.aborted || generation !== initGeneration)
        throw new Error("资源初始化已被新请求替代");
      // 缓存命中且精确内容指纹与已编译的列式快照一致：免加载 sql-wasm.wasm，零 WASM 开销直接通过
      if (source === "cache" && cachedMeta) {
        const expectedFp =
          database === "release"
            ? cachedMeta.releaseFingerprint
            : cachedMeta.preReleaseFingerprint;
        if (fingerprintArrayBuffer(bytes) === expectedFp) {
          return;
        }
      }
      // 后台 SWR 刷新触发时（前台已结束初始化），先重置可能过期的错误状态，校验完立刻释放临时 sql.js
      const isBackgroundRefresh = !loading;
      if (isBackgroundRefresh) {
        await cardDbWorkerClient.resetSqlError(i18next.language);
      }
      try {
        const wasmUrl = await resolveAbsoluteWasmUrl();
        await cardDbWorkerClient.validate(bytes, source, wasmUrl);
      } finally {
        if (isBackgroundRefresh) {
          void cardDbWorkerClient.releaseSql();
        }
      }
    };

  let resolvedPreReleaseVersion: string | undefined;
  const releasePromise = cachedBinary(releaseDbUrl, {
    database: "release" satisfies CardDatabase,
    download: fetchCardResource,
    chunkSize: 5_000_000,
    staleWhileRevalidate: true,
    signal: controller.signal,
    progress: (value) => progress("release", value),
    validate: makeValidator("release"),
  });
  const preReleasePromise = Promise.resolve(info.preReleaseDbVersion).then(
    (version) => {
      resolvedPreReleaseVersion = version;
      if (controller.signal.aborted || generation !== initGeneration)
        throw new Error("资源初始化已被新请求替代");
      return cachedBinary(preReleaseDbUrl, {
        database: "prerelease" satisfies CardDatabase,
        download: fetchCardResource,
        version,
        signal: controller.signal,
        progress: (value) => progress("preRelease", value),
        validate: makeValidator("prerelease"),
      });
    },
  );
  const inputs = [
    releasePromise,
    preReleasePromise,
    cachedMetaPromise,
  ] as const;

  try {
    const [release, preRelease] = await Promise.all(inputs);
    if (generation !== initGeneration)
      throw new Error("资源初始化已被新请求替代");

    const releaseFingerprint = fingerprintArrayBuffer(release);
    const preReleaseFingerprint = fingerprintArrayBuffer(preRelease);

    // 优先尝试从 IndexedDB neos-card-columnar-v2 直接映射快照（不加载 sql-wasm.wasm）
    const cachedResult = await cardDbWorkerClient.loadCached({
      locale,
      releaseUrl: releaseDbUrl,
      preReleaseUrl: preReleaseDbUrl,
      releaseFingerprint,
      preReleaseFingerprint,
      preReleaseVersion: resolvedPreReleaseVersion,
    });
    if (generation !== initGeneration)
      throw new Error("资源初始化已被新请求替代");

    let coreBuffer: ArrayBuffer;
    if (cachedResult.hit && cachedResult.coreBuffer) {
      progress("sql", 1);
      coreBuffer = cachedResult.coreBuffer;
    } else {
      const wasmUrl = await resolveAbsoluteWasmUrl();
      const compiled = await cardDbWorkerClient.compile({
        locale,
        releaseUrl: releaseDbUrl,
        preReleaseUrl: preReleaseDbUrl,
        releaseBytes: release,
        preReleaseBytes: preRelease,
        releaseFingerprint,
        preReleaseFingerprint,
        preReleaseVersion: resolvedPreReleaseVersion,
        wasmUrl,
      });
      if (generation !== initGeneration)
        throw new Error("资源初始化已被新请求替代");
      progress("sql", 1);
      coreBuffer = compiled.coreBuffer;
    }

    // 主线程只映射 ~6 MiB CoreColumnarSlice，彻底不持有 sql.js WASM 与原始 .cdb 引用
    coreView = new CoreColumnarView(coreBuffer);
    activeCoreLocale = locale;
    activeFingerprint = {
      releaseUrl: releaseDbUrl,
      preReleaseUrl: preReleaseDbUrl,
      releaseFingerprint,
      preReleaseFingerprint,
      preReleaseVersion: resolvedPreReleaseVersion,
    };
    workerReady = cardDbWorkerClient.isAvailable();
    fallbackReplayResources = undefined;
  } catch (error) {
    // 等待其余下载停止写入进度和缓存，再允许下一轮初始化。
    await Promise.allSettled(inputs);
    void cardDbWorkerClient.releaseSql();
    if (generation !== initGeneration)
      throw new Error("资源初始化已被新请求替代");
    throw error;
  } finally {
    loading = false;
    if (generation === initGeneration)
      cardDbWorkerClient.clearProgressListeners();
  }
}

/** 无 Worker 环境回退路径（Node 单元测试与不支持 Worker 的运行环境） */
async function initializeFallback(
  info: InitInfo,
  generation: number,
  locale: string,
  releaseDbUrl: string,
  preReleaseDbUrl: string,
  controller: AbortController,
) {
  let loading = true;
  const progress = createWeightedProgress((value) => {
    if (loading && generation === initGeneration)
      info.progressCallback?.(value);
  });
  sqlFailure = undefined;
  const sql = loadSqlFallback((value) => progress("sql", value));
  const releasePromise = cachedBinary(releaseDbUrl, {
    database: "release" satisfies CardDatabase,
    download: fetchCardResource,
    chunkSize: 5_000_000,
    staleWhileRevalidate: true,
    signal: controller.signal,
    progress: (value) => progress("release", value),
    validate: validateFallback,
  });
  const preReleasePromise = Promise.resolve(info.preReleaseDbVersion).then(
    (version) => {
      if (controller.signal.aborted || generation !== initGeneration)
        throw new Error("资源初始化已被新请求替代");
      return cachedBinary(preReleaseDbUrl, {
        database: "prerelease" satisfies CardDatabase,
        download: fetchCardResource,
        version,
        signal: controller.signal,
        progress: (value) => progress("preRelease", value),
        validate: validateFallback,
      });
    },
  );
  const inputs = [sql, releasePromise, preReleasePromise] as const;

  try {
    const [SQL, release, preRelease] = await Promise.all(inputs);
    if (generation !== initGeneration)
      throw new Error("资源初始化已被新请求替代");
    // 立即编译为列式快照并释放两个 SQL.Database 实例
    const fullBuffer = compileCardColumnarBlob(SQL, { release, preRelease });
    coreView = new FullColumnarView(fullBuffer);
    activeCoreLocale = locale;
    activeFingerprint = undefined;
    workerReady = false;
    fallbackReplayResources = sqlWasm
      ? { sqlWasm, databases: { release, preRelease } }
      : undefined;
  } catch (error) {
    // 等待其余下载停止写入进度和缓存，再允许下一轮初始化。
    await Promise.allSettled(inputs);
    if (generation !== initGeneration)
      throw new Error("资源初始化已被新请求替代");
    throw error;
  } finally {
    loading = false;
  }
}

async function initializeDatabases(info: InitInfo, generation: number) {
  activeInitAbort?.abort();
  const controller = new AbortController();
  activeInitAbort = controller;
  const locale = getCardResourceLocale();
  const releaseDbUrl = info.releaseDbUrl.replace("zh-CN", locale);
  const preReleaseDbUrl = info.preReleaseDbUrl.replace("zh-CN", locale);

  const args = [
    info,
    generation,
    locale,
    releaseDbUrl,
    preReleaseDbUrl,
    controller,
  ] as const;
  workerReady = false;
  try {
    if (cardDbWorkerClient.isAvailable()) {
      try {
        await initializeWithWorker(...args);
        return;
      } catch (error) {
        // 仅线程启动或通信异常需要切换执行环境，下载或卡库校验失败交给原有重试流程。
        if (
          !(error instanceof CardDbWorkerError) ||
          controller.signal.aborted ||
          generation !== initGeneration
        )
          throw error;
      }
    }
    await initializeFallback(...args);
  } finally {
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
      if (coreView && action.payload && action.payload.id) {
        const code = action.payload.id;

        const { data, text } = coreView.readDisplayCard(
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
      if (coreView && action.payload && action.payload.ftsParams) {
        const params = action.payload.ftsParams;
        const metas = coreView.search(params);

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
