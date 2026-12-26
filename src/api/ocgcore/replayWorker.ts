import {
  isCdnProxyUnavailable,
  setCdnProxyUnavailable,
} from "@/infra/cdnProxy";

import i18next from "../../infra/i18n.ts";
import {
  getReleasedCardCodeMap,
  loadReleasedCardCodes,
  type ReleasedCardCodeMap,
} from "../releasedCardCode";
import type { CardDatabaseResources } from "./cardSources";
import type { ReplayChainSources, ReplayShuffleUpdates } from "./replay";
import type { ReplayDeck } from "./replayDecks";
import replayWorkerUrl from "./replayYrp.worker.ts?worker&url";

export interface ReplayResources {
  scripts: ArrayBuffer[];
  preReleaseScriptsUrl?: string;
  preReleaseVersionUrl?: string;
  databases: CardDatabaseResources;
  sqlWasm: ArrayBuffer;
  releasedCardCodes?: ReleasedCardCodeMap;
  /** 当前会话期望匹配的卡库语种（用于多语言缓存精确命中） */
  locale?: string;
  /** 无 IndexedDB 或隐私受限环境下的主线程 CoreColumnarView 二进制兜底缓冲 */
  columnarBuffer?: ArrayBuffer;
}

export interface ReplayWorkerResourceKeys {
  scriptsKey?: string;
  sqlWasmKey?: string;
  releaseDbKey?: string;
  preReleaseDbKey?: string;
  columnarKey?: string;
}

export interface ReplayWorkerResourcesPayload {
  scripts?: ArrayBuffer[];
  preReleaseScriptsUrl?: string;
  preReleaseVersionUrl?: string;
  databases?: CardDatabaseResources;
  sqlWasm?: ArrayBuffer;
  releasedCardCodes?: ReleasedCardCodeMap;
  locale?: string;
  columnarBuffer?: ArrayBuffer;
}

export interface ReplayWorkerResult {
  decks: ReplayDeck[];
  replay?: ArrayBuffer;
  chainSources?: ReplayChainSources;
  shuffleUpdates?: ReplayShuffleUpdates;
}

export class ReplayWorkerCacheMissError extends Error {
  constructor() {
    super("录像 Worker 缓存已失效");
    this.name = "ReplayWorkerCacheMissError";
  }
}

interface ManagedWorker {
  worker: Worker;
  blobUrl?: string;
  idleTimer?: ReturnType<typeof setTimeout>;
  cachedKeys: ReplayWorkerResourceKeys;
}

/** 空闲 Worker 保留 60 秒以复用已构建的 ZIP 偏移索引与 SQLite 实例。 */
const IDLE_WORKER_TTL_MS = 60_000;

const bufferIds = new WeakMap<ArrayBuffer, number>();
let nextBufferId = 1;
let idleWorker: ManagedWorker | undefined;

function getBufferKey(buffer: ArrayBuffer): string {
  let id = bufferIds.get(buffer);
  if (id === undefined) {
    id = nextBufferId++;
    bufferIds.set(buffer, id);
  }
  return `buf:${id}`;
}

function resolveResourceKeys(
  resources: ReplayResources,
  scriptsCacheKey?: string,
): ReplayWorkerResourceKeys {
  const scriptsKey = scriptsCacheKey
    ? `url:${scriptsCacheKey}`
    : resources.scripts.length > 0
    ? resources.scripts.map(getBufferKey).join(",")
    : undefined;
  return {
    scriptsKey,
    sqlWasmKey:
      resources.sqlWasm.byteLength > 0
        ? getBufferKey(resources.sqlWasm)
        : undefined,
    releaseDbKey:
      resources.databases.release.byteLength > 0
        ? getBufferKey(resources.databases.release)
        : undefined,
    preReleaseDbKey:
      resources.databases.preRelease.byteLength > 0
        ? getBufferKey(resources.databases.preRelease)
        : undefined,
    columnarKey:
      resources.columnarBuffer && resources.columnarBuffer.byteLength > 0
        ? getBufferKey(resources.columnarBuffer)
        : undefined,
  };
}

function destroyManagedWorker(managed: ManagedWorker) {
  if (managed.idleTimer !== undefined) {
    clearTimeout(managed.idleTimer);
    managed.idleTimer = undefined;
  }
  managed.worker.onmessage = null;
  managed.worker.onerror = null;
  managed.worker.terminate();
  if (managed.blobUrl) {
    URL.revokeObjectURL(managed.blobUrl);
    managed.blobUrl = undefined;
  }
}

function acquireWorker(): ManagedWorker {
  if (idleWorker) {
    const reused = idleWorker;
    idleWorker = undefined;
    if (reused.idleTimer !== undefined) {
      clearTimeout(reused.idleTimer);
      reused.idleTimer = undefined;
    }
    return reused;
  }
  let blobUrl: string | undefined;
  const url = new URL(replayWorkerUrl, location.href);
  if (url.origin !== location.origin) {
    // Worker 入口必须同源；Blob 引导后由模块加载器读取 CDN 资源。
    blobUrl = URL.createObjectURL(
      new Blob([`import ${JSON.stringify(url.href)};`], {
        type: "text/javascript",
      }),
    );
  }
  const worker = new Worker(blobUrl ?? url, { type: "module" });
  return { worker, blobUrl, cachedKeys: {} };
}

function releaseIdleWorker(managed: ManagedWorker) {
  managed.worker.onmessage = null;
  managed.worker.onerror = null;
  if (idleWorker) {
    destroyManagedWorker(managed);
    return;
  }
  idleWorker = managed;
  const timer = setTimeout(() => {
    if (idleWorker === managed) {
      idleWorker = undefined;
      destroyManagedWorker(managed);
    }
  }, IDLE_WORKER_TTL_MS);
  // Node 测试环境下避免空闲回收定时器阻塞事件循环退出。
  (timer as unknown as { unref?: () => void }).unref?.();
  managed.idleTimer = timer;
}

/** 查询当前空闲复用 Worker 是否已缓存指定脚本包 URL，避免重复读取 IndexedDB 与传输克隆。 */
export function hasCachedReplayScripts(scriptsCacheKey: string): boolean {
  return idleWorker?.cachedKeys.scriptsKey === `url:${scriptsCacheKey}`;
}

/** 主动销毁空闲录像 Worker（主要用于测试隔离）。 */
export function disposeIdleReplayWorker() {
  if (!idleWorker) return;
  const current = idleWorker;
  idleWorker = undefined;
  destroyManagedWorker(current);
}

export function runReplayWorker(
  data: ArrayBuffer,
  options: {
    game?: number;
    resources?: ReplayResources;
    /** 不可变脚本包标识（如带内容 hash 的 URL），用于跨重放复用 Worker 内脚本索引。 */
    scriptsCacheKey?: string;
    /** 仅当 resources.scripts 为本次独占一次性缓冲时设为 true，启用零拷贝 Transferable 移交。 */
    transferScripts?: boolean;
    /** Worker 读取 IndexedDB 列式缓存未命中时按需获取主线程 CoreColumnarView 二进制副本。 */
    getFallbackColumnarBuffer?: () => ArrayBuffer | undefined;
    signal?: AbortSignal;
    onProgress?: (text: string) => void;
  } = {},
): Promise<ReplayWorkerResult> {
  return new Promise((resolve, reject) => {
    let managed: ManagedWorker | undefined;
    let finished = false;
    let retriedFullResources = false;
    const timeout = setTimeout(
      () =>
        finish(
          new Error(
            options.resources
              ? i18next.t("Errors:ReplayTimeout")
              : i18next.t("Errors:ExtractTimeout"),
          ),
          undefined,
          true,
        ),
      options.resources ? 120_000 : 15_000,
    );
    const abort = () =>
      finish(new Error(i18next.t("Errors:Cancelled")), undefined, true);
    const finish = (
      error?: Error,
      result?: ReplayWorkerResult,
      terminate = Boolean(error),
    ) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
      if (managed) {
        if (terminate) {
          destroyManagedWorker(managed);
        } else {
          releaseIdleWorker(managed);
        }
        managed = undefined;
      }
      if (error) reject(error);
      else resolve(result!);
    };
    if (options.signal?.aborted) return abort();

    const dispatchRequest = (
      target: ManagedWorker,
      forceFullResources: boolean,
    ) => {
      let resourcesPayload: ReplayWorkerResourcesPayload | undefined;
      let resourceKeys: ReplayWorkerResourceKeys | undefined;
      let transfer: Transferable[] | undefined;

      if (options.resources) {
        const res = options.resources;
        const keys = resolveResourceKeys(res, options.scriptsCacheKey);
        resourceKeys = keys;

        const workerHasScripts =
          Boolean(keys.scriptsKey) &&
          target.cachedKeys.scriptsKey === keys.scriptsKey;
        const hasLiveScripts =
          res.scripts.length > 0 &&
          res.scripts.every((buf) => buf.byteLength > 0);
        // 若首次已将 scripts 零拷贝移交至 Worker（主线程 buffer 已 detached），重试时继续复用 Worker 端已缓存的 scripts
        const reuseScripts =
          (!forceFullResources && workerHasScripts) ||
          (forceFullResources && !hasLiveScripts && workerHasScripts);
        const reuseSql =
          !forceFullResources &&
          Boolean(keys.sqlWasmKey) &&
          target.cachedKeys.sqlWasmKey === keys.sqlWasmKey;
        const reuseDatabases =
          reuseSql &&
          Boolean(keys.releaseDbKey) &&
          Boolean(keys.preReleaseDbKey) &&
          target.cachedKeys.releaseDbKey === keys.releaseDbKey &&
          target.cachedKeys.preReleaseDbKey === keys.preReleaseDbKey;
        const reuseColumnar =
          !forceFullResources &&
          Boolean(keys.columnarKey) &&
          target.cachedKeys.columnarKey === keys.columnarKey;

        resourcesPayload = {
          preReleaseScriptsUrl: res.preReleaseScriptsUrl,
          preReleaseVersionUrl: res.preReleaseVersionUrl,
          releasedCardCodes: res.releasedCardCodes,
          locale: res.locale,
        };
        if (!reuseScripts) {
          if (res.scripts.length > 0 && !hasLiveScripts) {
            throw new ReplayWorkerCacheMissError();
          }
          resourcesPayload.scripts = res.scripts;
          if (options.transferScripts && res.scripts.length > 0) {
            const transferable = res.scripts.filter(
              (buf) => buf.byteLength > 0,
            );
            if (transferable.length > 0) {
              transfer = transferable;
            }
          }
        }
        if (!reuseSql) {
          resourcesPayload.sqlWasm = res.sqlWasm;
        }
        if (!reuseDatabases) {
          resourcesPayload.databases = res.databases;
        }
        if (
          !reuseColumnar &&
          res.columnarBuffer &&
          res.columnarBuffer.byteLength > 0
        ) {
          resourcesPayload.columnarBuffer = res.columnarBuffer;
        }
      }

      // 保留原文件，提取卡组与重新播放都可能再次使用。
      const cdnProxyOrigin =
        location.protocol === "http:" || location.protocol === "https:"
          ? location.origin
          : undefined;
      const message = {
        data,
        game: options.game ?? 1,
        language: i18next.language,
        resources: resourcesPayload,
        resourceKeys,
        cdnProxyUnavailable: isCdnProxyUnavailable(),
        cdnProxyOrigin,
      };
      if (transfer?.length) {
        target.worker.postMessage(message, transfer);
      } else {
        target.worker.postMessage(message);
      }
    };

    try {
      managed = acquireWorker();
      options.signal?.addEventListener("abort", abort, { once: true });
      managed.worker.onerror = () =>
        finish(new Error(i18next.t("Errors:Worker")), undefined, true);
      managed.worker.onmessage = ({ data: response }) => {
        if (finished || !managed) return;
        try {
          // 并发录像返回较早的可用状态时，不覆盖本页已经停用代理的决定。
          if (response.cdnProxyUnavailable) setCdnProxyUnavailable(true);
          if (response.progress) options.onProgress?.(response.progress);
          else if (response.requestReleasedCardCodes) {
            void loadReleasedCardCodes().then(() => {
              if (!finished)
                managed?.worker.postMessage({
                  releasedCardCodes: getReleasedCardCodeMap(),
                });
            });
          } else if (response.requestColumnarBuffer) {
            const fallback =
              options.getFallbackColumnarBuffer?.() ??
              (options.resources?.columnarBuffer &&
              options.resources.columnarBuffer.byteLength > 0
                ? options.resources.columnarBuffer.slice(0)
                : undefined);
            if (fallback && fallback.byteLength > 0) {
              managed.worker.postMessage({ columnarBuffer: fallback }, [
                fallback,
              ]);
            } else {
              managed.worker.postMessage({ columnarBuffer: null });
            }
          } else if (response.cacheMiss) {
            managed.cachedKeys = response.cachedKeys ?? {};
            const res = options.resources;
            const keys = res
              ? resolveResourceKeys(res, options.scriptsCacheKey)
              : undefined;
            const scriptsAvailableForRetry =
              Boolean(res) &&
              ((!options.scriptsCacheKey && res!.scripts.length === 0) ||
                (res!.scripts.length > 0 &&
                  res!.scripts.every((buf) => buf.byteLength > 0)) ||
                (Boolean(keys?.scriptsKey) &&
                  managed.cachedKeys.scriptsKey === keys?.scriptsKey));
            const canRetryFull =
              !retriedFullResources && Boolean(res) && scriptsAvailableForRetry;
            if (canRetryFull) {
              retriedFullResources = true;
              dispatchRequest(managed, true);
            } else {
              finish(new ReplayWorkerCacheMissError(), undefined, true);
            }
          } else if (response.error) {
            finish(new Error(response.error), undefined, true);
          } else {
            if (response.cachedKeys) {
              managed.cachedKeys = response.cachedKeys;
            }
            finish(undefined, response.result, false);
          }
        } catch (error) {
          finish(
            error instanceof Error ? error : new Error(String(error)),
            undefined,
            true,
          );
        }
      };
      dispatchRequest(managed, false);
    } catch (error) {
      finish(
        error instanceof Error ? error : new Error(String(error)),
        undefined,
        true,
      );
    }
  });
}
