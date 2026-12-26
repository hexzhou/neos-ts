import { cardImageRegistry } from "./cardImageRegistry.ts";
import type {
  TextureWorkerRequest,
  TextureWorkerResponse,
} from "./textureLoader.worker";

/** 默认缩略图尺寸，匹配标准游戏王卡 59:86 比例。 */
export const DEFAULT_THUMB_WIDTH = 160;
export const DEFAULT_THUMB_HEIGHT = 232;
/** 缩略图 ObjectURL LRU 容量上限。 */
export const DEFAULT_THUMB_CACHE_CAPACITY = 256;
/** 淘汰缩略图 ObjectURL 的默认延迟回收时长（毫秒），防止在屏原生拖拽 Drag Ghost 失效。 */
export const DEFAULT_THUMB_REVOKE_DELAY_MS = 30_000;

const MAX_CONCURRENT_THUMB_JOBS = 4;
const MAX_CONCURRENT_BITMAP_JOBS = 8;
const MAX_QUEUED_THUMB_JOBS = 64;
const MAX_FAILED_CACHE_SIZE = 512;

export interface LruThumbCacheOptions {
  capacity?: number;
  revokeDelayMs?: number;
  revokeObjectURL?: (url: string) => void;
}

interface UnrefableTimer {
  unref?: () => void;
}

/**
 * 轻量缩略图 ObjectURL LRU 缓存。
 *
 * 超过容量上限时淘汰最久未使用的条目，并支持延迟调用 revokeObjectURL 释放底层内存，
 * 避免正在拖拽的 <YgoCard> Drag Ghost 因即时失效而空白；clear() 时立即清理定时器并全量回收。
 */
export class LruThumbCache {
  private readonly capacity: number;
  private readonly revokeDelayMs: number;
  private readonly revoke: (url: string) => void;
  private readonly entries = new Map<string, string>();
  private readonly pendingRevokes = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  constructor(options: LruThumbCacheOptions = {}) {
    this.capacity = Math.max(
      1,
      Math.floor(options.capacity ?? DEFAULT_THUMB_CACHE_CAPACITY),
    );
    this.revokeDelayMs = Math.max(
      0,
      Math.floor(
        options.revokeDelayMs ??
          (options.revokeObjectURL ? 0 : DEFAULT_THUMB_REVOKE_DELAY_MS),
      ),
    );
    this.revoke =
      options.revokeObjectURL ??
      ((objectUrl) => {
        if (
          typeof URL !== "undefined" &&
          typeof URL.revokeObjectURL === "function"
        ) {
          URL.revokeObjectURL(objectUrl);
        }
      });
  }

  get size(): number {
    return this.entries.size;
  }

  get pendingRevokeCount(): number {
    return this.pendingRevokes.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  /** 读取缓存并刷新该条目的最近使用顺序。 */
  get(key: string): string | undefined {
    const existing = this.entries.get(key);
    if (existing === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, existing);
    return existing;
  }

  /** 写入缓存并在超出容量时淘汰最旧条目并回收 ObjectURL。 */
  set(key: string, objectUrl: string): void {
    // 若该 ObjectURL 正处于延迟回收队列，重新启用时立即取消回收定时器
    const pendingTimer = this.pendingRevokes.get(objectUrl);
    if (pendingTimer !== undefined) {
      clearTimeout(pendingTimer);
      this.pendingRevokes.delete(objectUrl);
    }

    const previous = this.entries.get(key);
    if (previous !== undefined) {
      this.entries.delete(key);
      if (previous !== objectUrl) {
        this.scheduleRevoke(previous);
      }
    }
    this.entries.set(key, objectUrl);

    while (this.entries.size > this.capacity) {
      const oldest = this.entries.entries().next();
      if (oldest.done) break;
      const [oldestKey, oldestUrl] = oldest.value;
      this.entries.delete(oldestKey);
      this.scheduleRevoke(oldestUrl);
    }
  }

  delete(key: string): boolean {
    const existing = this.entries.get(key);
    if (existing === undefined) return false;
    this.entries.delete(key);
    this.scheduleRevoke(existing);
    return true;
  }

  clear(): void {
    for (const [pendingUrl, timer] of this.pendingRevokes) {
      clearTimeout(timer);
      this.revoke(pendingUrl);
    }
    this.pendingRevokes.clear();

    for (const objectUrl of this.entries.values()) {
      this.revoke(objectUrl);
    }
    this.entries.clear();
  }

  private scheduleRevoke(objectUrl: string): void {
    // 若仍有其他键引用同一个 ObjectURL，暂不回收
    for (const activeUrl of this.entries.values()) {
      if (activeUrl === objectUrl) return;
    }
    if (this.revokeDelayMs <= 0) {
      this.revoke(objectUrl);
      return;
    }
    if (this.pendingRevokes.has(objectUrl)) return;
    const timer = setTimeout(() => {
      this.pendingRevokes.delete(objectUrl);
      for (const activeUrl of this.entries.values()) {
        if (activeUrl === objectUrl) return;
      }
      this.revoke(objectUrl);
    }, this.revokeDelayMs);
    (timer as unknown as UnrefableTimer).unref?.();
    this.pendingRevokes.set(objectUrl, timer);
  }
}

interface PendingJob {
  id: number;
  kind: "thumbnail" | "bitmap";
  url: string;
  width: number;
  height: number;
  sourceBitmap?: ImageBitmap;
  resolve: (value: TextureWorkerResponse) => void;
}

const thumbCache = new LruThumbCache();
const failedThumbUrls = new Set<string>();
const inFlightThumbs = new Map<string, Promise<string>>();

let sharedWorker: Worker | null = null;
let sharedWorkerPromise: Promise<Worker | null> | null = null;
let workerBlobUrl: string | undefined;
let workerUnsupported = false;
let thumbUnsupported = false;
let nextRequestId = 1;
let activeThumbJobs = 0;
let activeBitmapJobs = 0;

const pendingMap = new Map<number, PendingJob>();
const highPriorityQueue: PendingJob[] = [];
const thumbQueue: PendingJob[] = [];

function recordFailedThumbUrl(url: string): void {
  if (failedThumbUrls.size >= MAX_FAILED_CACHE_SIZE) {
    const first = failedThumbUrls.values().next();
    if (!first.done) {
      failedThumbUrls.delete(first.value);
    }
  }
  failedThumbUrls.add(url);
}

function canUseThumbPipeline(): boolean {
  return (
    !workerUnsupported &&
    !thumbUnsupported &&
    typeof window !== "undefined" &&
    typeof Worker === "function" &&
    typeof URL !== "undefined" &&
    typeof URL.createObjectURL === "function" &&
    typeof createImageBitmap === "function" &&
    typeof OffscreenCanvas === "function"
  );
}

function canUseWorkerPipeline(): boolean {
  return (
    !workerUnsupported &&
    typeof window !== "undefined" &&
    typeof Worker === "function"
  );
}

function destroySharedWorker(reason: string): void {
  sharedWorkerPromise = null;
  if (sharedWorker) {
    sharedWorker.onmessage = null;
    sharedWorker.onerror = null;
    sharedWorker.terminate();
    sharedWorker = null;
  }
  if (workerBlobUrl) {
    URL.revokeObjectURL(workerBlobUrl);
    workerBlobUrl = undefined;
  }

  // 将所有在途与排队任务优雅回退，防止调用方 Promise 永久挂起。
  const failAll = [...pendingMap.values(), ...highPriorityQueue, ...thumbQueue];
  pendingMap.clear();
  highPriorityQueue.length = 0;
  thumbQueue.length = 0;
  activeThumbJobs = 0;
  activeBitmapJobs = 0;

  for (const job of failAll) {
    job.sourceBitmap?.close();
    job.sourceBitmap = undefined;
    job.resolve({
      id: job.id,
      ok: false,
      kind: job.kind,
      reason,
    });
  }
}

async function resolveTextureWorkerScriptUrl(): Promise<string> {
  // 通过 Vite ?worker&url 虚拟导入确保 TS Worker 被编译为独立 JS chunk；
  // 放在动态 import 中延迟加载，避免 Node 单元测试直接导入本模块时触发虚拟查询后缀解析失败。
  const mod = await import("./textureLoader.worker.ts?worker&url");
  return mod.default;
}

function getSharedWorker(): Promise<Worker | null> {
  if (!canUseWorkerPipeline()) return Promise.resolve(null);
  if (sharedWorker) return Promise.resolve(sharedWorker);
  if (sharedWorkerPromise) return sharedWorkerPromise;

  sharedWorkerPromise = resolveTextureWorkerScriptUrl()
    .then((scriptUrl) => {
      if (!canUseWorkerPipeline()) return null;
      const baseHref =
        typeof location !== "undefined" ? location.href : undefined;
      const workerUrl = baseHref
        ? new URL(scriptUrl, baseHref)
        : new URL(scriptUrl);
      let entry: URL | string = workerUrl;
      // CDN 跨域部署场景下，Worker 入口需通过同源 Blob 脚本加载模块。
      if (
        typeof location !== "undefined" &&
        workerUrl.origin !== location.origin &&
        typeof Blob === "function" &&
        typeof URL.createObjectURL === "function"
      ) {
        workerBlobUrl = URL.createObjectURL(
          new Blob([`import ${JSON.stringify(workerUrl.href)};`], {
            type: "text/javascript",
          }),
        );
        entry = workerBlobUrl;
      }

      const worker = new Worker(entry, { type: "module" });
      worker.onmessage = (event: MessageEvent<TextureWorkerResponse>) => {
        const response = event.data;
        const job = pendingMap.get(response.id);
        if (!job) {
          if (response.ok && response.kind === "bitmap") {
            response.bitmap.close();
          }
          return;
        }
        pendingMap.delete(response.id);
        if (job.kind === "bitmap") {
          activeBitmapJobs = Math.max(0, activeBitmapJobs - 1);
        } else {
          activeThumbJobs = Math.max(0, activeThumbJobs - 1);
        }
        if (!response.ok && response.unsupported) {
          if (response.kind === "thumbnail") {
            thumbUnsupported = true;
          } else {
            workerUnsupported = true;
          }
        }
        job.resolve(response);
        pumpQueue();
      };
      worker.onerror = () => {
        workerUnsupported = true;
        destroySharedWorker("worker-runtime-error");
      };
      sharedWorker = worker;
      return worker;
    })
    .catch(() => {
      workerUnsupported = true;
      sharedWorkerPromise = null;
      return null;
    });

  return sharedWorkerPromise;
}

function dispatchQueuedJobs(worker: Worker): void {
  // bitmap 与 thumbnail 并发配额完全隔离，防止组卡缩略图队列阻塞高优位图解码
  while (
    activeBitmapJobs < MAX_CONCURRENT_BITMAP_JOBS &&
    highPriorityQueue.length > 0
  ) {
    const nextJob = highPriorityQueue.shift();
    if (!nextJob) break;
    activeBitmapJobs += 1;
    pendingMap.set(nextJob.id, nextJob);
    const bitmap = nextJob.sourceBitmap;
    nextJob.sourceBitmap = undefined;
    const request: TextureWorkerRequest = {
      id: nextJob.id,
      kind: nextJob.kind,
      url: nextJob.url,
      width: nextJob.width,
      height: nextJob.height,
      sourceBitmap: bitmap,
    };
    if (bitmap) {
      worker.postMessage(request, [bitmap]);
    } else {
      worker.postMessage(request);
    }
  }

  while (activeThumbJobs < MAX_CONCURRENT_THUMB_JOBS && thumbQueue.length > 0) {
    const nextJob = thumbQueue.shift();
    if (!nextJob) break;
    activeThumbJobs += 1;
    pendingMap.set(nextJob.id, nextJob);
    const bitmap = nextJob.sourceBitmap;
    nextJob.sourceBitmap = undefined;
    const request: TextureWorkerRequest = {
      id: nextJob.id,
      kind: nextJob.kind,
      url: nextJob.url,
      width: nextJob.width,
      height: nextJob.height,
      sourceBitmap: bitmap,
    };
    if (bitmap) {
      worker.postMessage(request, [bitmap]);
    } else {
      worker.postMessage(request);
    }
  }
}

function pumpQueue(): void {
  if (sharedWorker) {
    dispatchQueuedJobs(sharedWorker);
    return;
  }
  if (!highPriorityQueue.length && !thumbQueue.length) return;

  void getSharedWorker().then((worker) => {
    if (!worker) {
      destroySharedWorker("worker-unavailable");
      return;
    }
    dispatchQueuedJobs(worker);
  });
}

function enqueueWorkerJob(
  kind: "thumbnail" | "bitmap",
  url: string,
  width: number,
  height: number,
  sourceBitmap?: ImageBitmap,
): Promise<TextureWorkerResponse> {
  const id = nextRequestId++;
  return new Promise<TextureWorkerResponse>((resolve) => {
    const job: PendingJob = {
      id,
      kind,
      url,
      width,
      height,
      sourceBitmap,
      resolve,
    };
    if (kind === "bitmap") {
      highPriorityQueue.push(job);
    } else {
      // 快速滑动时限制待处理缩略图队列长度，丢弃最旧未执行任务，优先服务当前视口。
      while (thumbQueue.length >= MAX_QUEUED_THUMB_JOBS) {
        const dropped = thumbQueue.shift();
        dropped?.sourceBitmap?.close();
        if (dropped) dropped.sourceBitmap = undefined;
        dropped?.resolve({
          id: dropped.id,
          ok: false,
          kind: "thumbnail",
          reason: "queue-evicted",
        });
      }
      thumbQueue.push(job);
    }
    pumpQueue();
  });
}

async function captureScaledBitmapFromElement(
  source: ImageBitmapSource,
  width: number,
  height: number,
): Promise<ImageBitmap | undefined> {
  if (typeof createImageBitmap !== "function") return undefined;
  if (width > 0 && height > 0) {
    try {
      return await createImageBitmap(source, {
        resizeWidth: Math.round(width),
        resizeHeight: Math.round(height),
        resizeQuality: "medium",
      } as ImageBitmapOptions);
    } catch {
      // 某些内核不支持 resizeWidth 或源为 SVG，继续尝试无参位图化或回退。
    }
  }
  try {
    return await createImageBitmap(source);
  } catch {
    return undefined;
  }
}

/** 同步读取已生成的缩略图 ObjectURL（O(1) 零延迟，供首帧垫底与复用）。 */
export function getCachedThumbUrl(url: string): string | undefined {
  if (!url) return undefined;
  return thumbCache.get(url);
}

/**
 * 请求某张卡图的降采样缩略图 ObjectURL。
 *
 * - 命中 LRU 缓存立即返回；
 * - 若已提供主线程刚解码完成的 `sourceImage` 或命中 `cardImageRegistry` 保活池，
 *   直接通过 `createImageBitmap` Transferable 移交 Worker 离线编码（Worker 侧 0 次 `fetch`，彻底避免穿透 302 no-store）；
 * - 任何环境不支持或 CORS/解码失败时优雅回退原 URL。
 */
export function requestCardThumbUrl(
  url: string,
  width = DEFAULT_THUMB_WIDTH,
  height = DEFAULT_THUMB_HEIGHT,
  sourceImage?: HTMLImageElement | null,
): Promise<string> {
  if (!url) return Promise.resolve(url);

  const cached = thumbCache.get(url);
  if (cached) return Promise.resolve(cached);

  if (failedThumbUrls.has(url) || !canUseThumbPipeline()) {
    return Promise.resolve(url);
  }

  const inFlight = inFlightThumbs.get(url);
  if (inFlight) return inFlight;

  const readyImg =
    (sourceImage && sourceImage.complete && sourceImage.naturalWidth > 0
      ? sourceImage
      : undefined) ?? cardImageRegistry.getReady(url);

  const task = (async () => {
    let preDecodedBitmap: ImageBitmap | undefined;
    if (readyImg) {
      preDecodedBitmap = await captureScaledBitmapFromElement(
        readyImg,
        width,
        height,
      );
      // 若主线程已有元素但无法位图化（例如测试注入的内联 SVG），直接回退原 URL，绝不再派发 Worker 重复 fetch！
      if (!preDecodedBitmap) {
        recordFailedThumbUrl(url);
        return url;
      }
    }

    const response = await enqueueWorkerJob(
      "thumbnail",
      url,
      width,
      height,
      preDecodedBitmap,
    );
    if (!response.ok || response.kind !== "thumbnail") {
      // 仅记录真实失败（非队列拥挤丢弃），避免对无法降采样的地址重复发起请求。
      if (!response.ok && response.reason !== "queue-evicted") {
        recordFailedThumbUrl(url);
      }
      return url;
    }

    const objectUrl = URL.createObjectURL(response.blob);
    thumbCache.set(url, objectUrl);
    return objectUrl;
  })()
    .catch(() => {
      recordFailedThumbUrl(url);
      return url;
    })
    .finally(() => {
      inFlightThumbs.delete(url);
    });

  inFlightThumbs.set(url, task);
  return task;
}

/**
 * 为决斗盘 Pixi/WebGL 渲染层预留的异步位图加载接口。
 *
 * 优先在 Worker 线程内完成 fetch + createImageBitmap 硬件降采样并以 Transferable 零拷贝回传；
 * 若运行环境不支持 Worker，则自动在主线程降级加载。调用方使用完毕后需自行调用 bitmap.close()。
 */
export async function loadBitmap(
  url: string,
  w = DEFAULT_THUMB_WIDTH,
  h = DEFAULT_THUMB_HEIGHT,
): Promise<ImageBitmap> {
  if (canUseWorkerPipeline()) {
    const response = await enqueueWorkerJob("bitmap", url, w, h);
    if (response.ok && response.kind === "bitmap") {
      return response.bitmap;
    }
  }

  if (typeof createImageBitmap !== "function") {
    throw new Error("当前运行环境不支持 createImageBitmap");
  }

  const response = await fetch(url, {
    mode: "cors",
    credentials: "omit",
  });
  if (!response.ok) {
    throw new Error(`加载位图失败: HTTP ${response.status}`);
  }
  const blob = await response.blob();
  if (w > 0 && h > 0) {
    try {
      return await createImageBitmap(blob, {
        resizeWidth: Math.round(w),
        resizeHeight: Math.round(h),
        resizeQuality: "medium",
      } as ImageBitmapOptions);
    } catch {
      // 忽略 resize 选项不兼容，回退原尺寸解码。
    }
  }
  return await createImageBitmap(blob);
}

/** 清空缩略图缓存并释放全部 ObjectURL（便于测试与资源清理）。 */
export function clearCardThumbCache(): void {
  thumbCache.clear();
  failedThumbUrls.clear();
}
