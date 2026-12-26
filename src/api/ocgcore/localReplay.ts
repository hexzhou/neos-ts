import { useConfig } from "@/config";
import { getCardResourceLocale } from "@/infra/language";
import { cachedBinary } from "@/infra/resourceCache";
import {
  getCoreColumnarBuffer,
  getReplaySqlResources,
} from "@/middleware/sqlite";

import { hasZipMagic } from "./lazyZipScriptReader";
import {
  hasCachedReplayScripts,
  ReplayWorkerCacheMissError,
  runReplayWorker,
} from "./replayWorker";

function loadReplayScripts(
  url: string,
  options: {
    signal?: AbortSignal;
    onProgress?: (text: string) => void;
  },
) {
  return cachedBinary(url, {
    cacheSlot: "replay-scripts",
    chunkSize: 5_000_000,
    signal: options.signal,
    progress: (progress) =>
      options.onProgress?.(`正在加载录像脚本：${Math.round(progress * 100)}%`),
    validate: (bytes) => {
      const view = new Uint8Array(bytes);
      if (view.length > 64 * 1024 * 1024 || !hasZipMagic(view))
        throw new Error("录像脚本包格式无效");
    },
  });
}

function resolveSafeCardLocale(
  sqlResources: ReturnType<typeof getReplaySqlResources>,
): string | undefined {
  if ("locale" in sqlResources && typeof sqlResources.locale === "string") {
    return sqlResources.locale;
  }
  try {
    return getCardResourceLocale();
  } catch {
    return undefined;
  }
}

export async function renderLocalReplay(
  data: ArrayBuffer,
  options: {
    signal?: AbortSignal;
    onProgress?: (text: string) => void;
  } = {},
) {
  const { preReleaseResource } = useConfig();
  const url = import.meta.env.BASE_URL + import.meta.env.NEOS_REPLAY_SCRIPT;
  const sqlResources = getReplaySqlResources();
  const locale = resolveSafeCardLocale(sqlResources);
  const getFallbackColumnarBuffer = () => getCoreColumnarBuffer?.();

  // 若空闲复用 Worker 已持有同 URL 的脚本索引，跳过重复读取 15MB IndexedDB 与主线程拷贝。
  if (hasCachedReplayScripts?.(url)) {
    options.onProgress?.("正在准备本地对局内核");
    try {
      return await runReplayWorker(data, {
        ...options,
        scriptsCacheKey: url,
        getFallbackColumnarBuffer,
        resources: {
          ...sqlResources,
          locale,
          scripts: [],
          preReleaseScriptsUrl: preReleaseResource.scripts,
          preReleaseVersionUrl: preReleaseResource.version,
        },
      });
    } catch (error) {
      if (
        typeof ReplayWorkerCacheMissError !== "function" ||
        !(error instanceof ReplayWorkerCacheMissError)
      )
        throw error;
    }
  }

  const scripts = await loadReplayScripts(url, options);
  options.onProgress?.("正在准备本地对局内核");
  return runReplayWorker(data, {
    ...options,
    scriptsCacheKey: url,
    // scripts 为本次从缓存/网络独占获取的一次性缓冲，可直接零拷贝移交至 Worker。
    transferScripts: true,
    getFallbackColumnarBuffer,
    resources: {
      ...sqlResources,
      locale,
      scripts: [scripts],
      preReleaseScriptsUrl: preReleaseResource.scripts,
      preReleaseVersionUrl: preReleaseResource.version,
    },
  });
}
