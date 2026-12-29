import { get, update } from "idb-keyval";
import { v4 as uuid } from "uuid";

import { fetchCdnResource, headCdnResource } from "./cdnProxy";
import i18next from "./i18n.ts";
import {
  type CardResourceFetcher,
  identityContentLength,
  pfetch,
  ResourceHttpError,
  ResourceVersionError,
} from "./pfetch";

interface ResourceMetadata {
  url?: string;
  version?: string;
  etag?: string;
  lastModified?: string;
}

interface CachedResource extends ResourceMetadata {
  bytes: ArrayBuffer | null;
  savedAt: number;
}

const UNREAD_RECORD = Symbol("unread");
type PersistedSnapshot = CachedResource | undefined | typeof UNREAD_RECORD;

interface PendingDownload extends ResourceMetadata {
  bytes: ArrayBuffer;
  source: "download" | "recovery";
  persisted: PersistedSnapshot;
}

const MAX_AGE = 24 * 60 * 60 * 1000;
const revalidations = new Set<string>();
const pendingDownloads = new Map<string, PendingDownload>();

/** 校验依赖未就绪，不能据此判断文件损坏。 */
export class ValidationDeferredError extends Error {}

export type CardDatabase = "release" | "prerelease";

export class DatabaseVersionError extends ResourceVersionError {
  readonly kind: `cdb_${CardDatabase}_${ResourceVersionError["field"]}`;

  constructor(database: CardDatabase, mismatch: ResourceVersionError) {
    super(mismatch.field);
    this.name = "DatabaseVersionError";
    this.kind = `cdb_${database}_${mismatch.field}`;
  }
}

interface CachedBinaryOptions {
  /** 所有构建共用一个脚本缓存位，只能用相同 URL 的内容。 */
  cacheSlot?: "replay-scripts";
  signal?: AbortSignal;
  database?: CardDatabase;
  download?: CardResourceFetcher;
  progress?: (progress: number) => void;
  validate?: (
    bytes: ArrayBuffer,
    source: "cache" | "download" | "recovery",
  ) => void | Promise<void>;
  chunkSize?: number;
  staleWhileRevalidate?: boolean;
  /** 版本变化时刷新，下载失败仍保留旧版本供下次重试。 */
  version?: string;
  /** 缓存可选脚本的 404；其他 HTTP 错误仍按失败处理。 */
  allowNotFound?: boolean;
}

function assertNotAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new Error(i18next.t("Errors:CancelLoad"));
}

function validators(headers: Headers) {
  return {
    etag: headers.get("etag") || undefined,
    lastModified: headers.get("last-modified") || undefined,
  };
}

/** 只读取响应头，在本地比较版本，避免跨域条件请求触发预检。 */
async function checkUnchanged(
  url: string,
  cached: CachedResource,
  signal?: AbortSignal,
) {
  if (!cached.bytes || (!cached.etag && !cached.lastModified)) return;
  try {
    const response = await headCdnResource(url, signal);
    if (!response.ok || signal?.aborted) return;
    const length =
      response.headers.get("x-uncompressed-content-length") ??
      identityContentLength(response.headers);
    if (
      !length ||
      !/^[0-9]+$/.test(length) ||
      Number(length) !== cached.bytes.byteLength
    )
      return;

    const remote = validators(response.headers);
    if (remote.etag) return remote.etag === cached.etag ? remote : undefined;
    if (cached.lastModified && cached.lastModified === remote.lastModified)
      return remote;
  } catch {
    // 不支持 HEAD 或校验超时时退回 GET，外部取消由调用方处理。
  }
  return undefined;
}

function samePersistedRecord(
  current: CachedResource | undefined,
  expected: CachedResource | undefined,
) {
  if (!expected) return current === undefined;
  return (
    current !== undefined &&
    current.savedAt === expected.savedAt &&
    current.url === expected.url &&
    current.version === expected.version &&
    current.etag === expected.etag &&
    current.lastModified === expected.lastModified &&
    (current.bytes === null) === (expected.bytes === null)
  );
}

/** HEAD 返回前，其他页面可能已经写入了新版本。只续期本次检查的记录。 */
async function renew(
  key: string,
  stale: CachedResource,
  remote: ResourceMetadata,
) {
  await update<CachedResource | undefined>(key, (current) => {
    if (!current?.bytes || !samePersistedRecord(current, stale)) return current;
    return {
      ...current,
      savedAt: Date.now(),
      etag: remote.etag ?? current.etag,
      lastModified: remote.lastModified ?? current.lastModified,
    };
  });
}

/** 仅当存储记录尚未被更新的并发加载替换时写入，避免迟到下载覆盖新缓存。 */
async function save(
  key: string,
  resource: CachedResource,
  expected: PersistedSnapshot,
) {
  try {
    await update<CachedResource | undefined>(key, (current) => {
      if (expected !== UNREAD_RECORD && !samePersistedRecord(current, expected))
        return current;
      return resource;
    });
  } catch {
    // 存储不可用时，前台仍可使用通过校验的资源。
  }
}

async function retryPendingDownload(
  key: string,
  downloadKey: string,
  { signal, validate }: CachedBinaryOptions,
) {
  const pending = pendingDownloads.get(downloadKey);
  if (!pending || !validate) return;
  try {
    await validate(pending.bytes, pending.source);
  } catch (error) {
    assertNotAborted(signal);
    if (error instanceof ValidationDeferredError) throw error;
    // 依赖已恢复，但暂存文件确实损坏，重新按正常流程加载。
    pendingDownloads.delete(downloadKey);
    return;
  }
  assertNotAborted(signal);
  const { source: _source, persisted, ...record } = pending;
  await save(key, { ...record, savedAt: Date.now() }, persisted);
  pendingDownloads.delete(downloadKey);
  assertNotAborted(signal);
  return pending.bytes;
}

export function cachedBinary(
  url: string,
  options?: CachedBinaryOptions & { allowNotFound?: false },
): Promise<ArrayBuffer>;
export function cachedBinary(
  url: string,
  options: CachedBinaryOptions & { allowNotFound: boolean },
): Promise<ArrayBuffer | null>;
/** 缓存完整下载的资源；更新失败时允许使用上一份完整缓存。 */
export async function cachedBinary(
  url: string,
  options: CachedBinaryOptions = {},
): Promise<ArrayBuffer | null> {
  const { signal, version, chunkSize, validate, progress, database } = options;
  assertNotAborted(signal);
  const key = `neos-replay-resource-v1:${options.cacheSlot ?? url}`;
  const downloadKey = JSON.stringify([
    key,
    options.cacheSlot ? url : "",
    version,
  ]);
  const slotMeta = options.cacheSlot ? { url } : {};
  if (pendingDownloads.has(downloadKey)) {
    const bytes = await retryPendingDownload(key, downloadKey, options);
    if (bytes) {
      progress?.(1);
      return bytes;
    }
  }

  let persisted: PersistedSnapshot = UNREAD_RECORD;
  let cached: CachedResource | undefined;
  try {
    cached = await get<CachedResource>(key);
    persisted = cached;
    if (options.cacheSlot && cached?.url !== url) cached = undefined;
    if (cached?.bytes === null && !options.allowNotFound) cached = undefined;
    if (cached?.bytes) await validate?.(cached.bytes, "cache");
  } catch (error) {
    assertNotAborted(signal);
    if (error instanceof ValidationDeferredError) throw error;
    cached = undefined;
  }
  assertNotAborted(signal);
  const matchesVersion = version === undefined || cached?.version === version;
  if (cached && matchesVersion) {
    const age = Date.now() - cached.savedAt;
    if (Number.isFinite(cached.savedAt) && age >= 0 && age < MAX_AGE) {
      progress?.(1);
      return cached.bytes;
    }
  }

  const stale = matchesVersion && cached?.bytes ? cached : undefined;
  const refresh = async (
    requestSignal?: AbortSignal,
    report?: (value: number) => void,
  ) => {
    let requestUrl = url;
    if (version !== undefined) {
      const versioned = new URL(url, globalThis.location?.href);
      versioned.searchParams.set("v", version);
      requestUrl = versioned.href;
    }
    if (stale?.bytes) {
      const remote = await checkUnchanged(requestUrl, stale, requestSignal);
      assertNotAborted(requestSignal);
      if (remote) {
        await renew(key, stale, remote);
        assertNotAborted(requestSignal);
        report?.(1);
        return stale.bytes;
      }
    }
    const cacheMode: RequestCache | undefined = database
      ? "no-store"
      : stale || version !== undefined
      ? "no-cache"
      : undefined;
    const init: RequestInit = {
      signal: requestSignal,
      // WebKit 可分别缓存版本不一致的 206 响应。卡库只复用 IndexedDB 中的完整文件。
      cache: cacheMode,
    };
    let response: Response;
    let source: "download" | "recovery" = "download";
    try {
      const download = options.download ?? fetchCdnResource;
      response = await download(requestUrl, {
        chunkSize,
        init,
        progressCallback: report,
      });
    } catch (error) {
      if (
        database !== "release" ||
        !validate ||
        !(error instanceof ResourceVersionError) ||
        requestSignal?.aborted
      )
        throw error;

      // 原地址可能持续返回冲突的分段。只尝试一次直连新地址整包，不经过代理剥离 retry 参数。
      const fresh = new URL(requestUrl, globalThis.location?.href);
      fresh.searchParams.append("retry", uuid());
      try {
        const full = await pfetch(fresh.href, { init });
        if (full.status !== 200 || full.headers.has("content-range"))
          throw new Error(i18next.t("Errors:PartialDatabase"));
        const recovered = await full.arrayBuffer();
        if (!recovered.byteLength)
          throw new Error(i18next.t("Errors:EmptyDatabase"));
        const download = {
          ...slotMeta,
          bytes: recovered,
          version,
          ...validators(full.headers),
        };
        try {
          await validate(recovered, "recovery");
        } catch (validationError) {
          assertNotAborted(requestSignal);
          if (validationError instanceof ValidationDeferredError)
            pendingDownloads.set(downloadKey, {
              ...download,
              source: "recovery",
              persisted,
            });
          throw validationError;
        }
        assertNotAborted(requestSignal);
        await save(key, { ...download, savedAt: Date.now() }, persisted);
        assertNotAborted(requestSignal);
        report?.(1);
        return recovered;
      } catch (failure) {
        if (requestSignal?.aborted) {
          assertNotAborted(requestSignal);
        }
        if (failure instanceof ValidationDeferredError) throw failure;
        // 保留最初冲突的字段，供初始化失败诊断使用。
        throw error;
      }
    }
    // 正常分段已经合并为 200，代理即使配置了分段大小也只应返回完整文件。
    if (response.status === 206 || response.headers.has("content-range"))
      throw new Error(i18next.t("Errors:PartialResponse"));
    const bytes = await response.arrayBuffer();
    const download = {
      ...slotMeta,
      bytes,
      version,
      ...validators(response.headers),
    };
    try {
      await validate?.(bytes, source);
    } catch (error) {
      assertNotAborted(requestSignal);
      if (error instanceof ValidationDeferredError)
        pendingDownloads.set(downloadKey, {
          ...download,
          source,
          persisted,
        });
      throw error;
    }
    assertNotAborted(requestSignal);
    await save(key, { ...download, savedAt: Date.now() }, persisted);
    assertNotAborted(requestSignal);
    return bytes;
  };

  if (stale && options.staleWhileRevalidate) {
    progress?.(1);
    const refreshKey = JSON.stringify([key, version ?? "", chunkSize ?? ""]);
    if (!revalidations.has(refreshKey)) {
      revalidations.add(refreshKey);
      // 后台请求与单个调用方的进度和取消信号无关，结果仅供下次加载使用。
      void refresh()
        .catch(() => {
          // 保留旧缓存，下次加载时重试。
        })
        .finally(() => revalidations.delete(refreshKey));
    }
    return stale.bytes;
  }

  try {
    return await refresh(signal, progress);
  } catch (error) {
    assertNotAborted(signal);
    if (error instanceof ValidationDeferredError) throw error;
    if (
      options.allowNotFound &&
      error instanceof ResourceHttpError &&
      error.status === 404
    ) {
      if (cached?.bytes) return cached.bytes;
      await save(
        key,
        {
          ...slotMeta,
          bytes: null,
          savedAt: Date.now(),
          version,
        },
        persisted,
      );
      assertNotAborted(signal);
      return null;
    }
    if (cached) return cached.bytes;
    if (database && error instanceof ResourceVersionError)
      throw new DatabaseVersionError(database, error);
    throw error;
  }
}
