import type { CardMeta } from "@/api/cards";
import type {
  CardDbWorkerRequest,
  CardDbWorkerResponse,
} from "@/api/ocgcore/cardDb.worker";
import type {
  ColumnarCacheMeta,
  ColumnarMemoryStats,
} from "@/api/ocgcore/cardSources";
import { ValidationDeferredError } from "@/infra/resourceCache";

import type { FtsParams } from "./fts";

/** 分配式 Omit，保留 CardDbWorkerRequest 判别联合的各个分支字段 */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;
type WorkerRequestPayload = DistributiveOmit<CardDbWorkerRequest, "id">;

interface PendingRequest {
  type: WorkerRequestPayload["type"];
  resolve: (response: CardDbWorkerResponse) => void;
  reject: (error: Error) => void;
}

/** 通信中断不代表卡库损坏，资源缓存应保留已下载的数据。 */
export class CardDbWorkerError extends ValidationDeferredError {}

/**
 * 常驻卡库 Worker 通信客户端。
 * 兼容同源部署、跨域 CDN 部署（Blob 同源引导）与无 Worker 的 Node 单测环境自动回退。
 */
class CardDbWorkerClient {
  private worker?: Worker;
  private blobUrl?: string;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly progressListeners = new Set<(value: number) => void>();
  private failed = false;
  onDispose?: () => void;

  isAvailable(): boolean {
    return !this.failed && typeof globalThis.Worker === "function";
  }

  addProgressListener(listener: (value: number) => void) {
    this.progressListeners.add(listener);
  }

  clearProgressListeners() {
    this.progressListeners.clear();
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    if (this.failed) throw new CardDbWorkerError("卡库线程不可用");
    const NativeWorker = globalThis.Worker;
    let createdBlobUrl: string | undefined;
    // 局部命名为 Worker 以触发 Vite 原生 workerImportMetaUrlPlugin 静态识别，
    // 并在跨域 CDN 部署下自动包装为同源 Blob 模块引导；同时不引入 esbuild 无法解析的 ?worker&url。
    const Worker = function SameOriginWorker(
      url: URL,
      options?: WorkerOptions,
    ): Worker {
      const base = globalThis.location?.href;
      const resolved = base ? new URL(url.href, base) : url;
      if (base && resolved.origin !== globalThis.location.origin) {
        createdBlobUrl = URL.createObjectURL(
          new Blob([`import ${JSON.stringify(resolved.href)};`], {
            type: "text/javascript",
          }),
        );
        return new NativeWorker(createdBlobUrl, options);
      }
      return new NativeWorker(resolved, options);
    } as unknown as typeof globalThis.Worker;

    let worker: Worker;
    try {
      worker = new Worker(
        new URL("../../api/ocgcore/cardDb.worker.ts", import.meta.url),
        { type: "module" },
      );
    } catch (error) {
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
      throw this.fail(error);
    }

    this.worker = worker;
    this.blobUrl = createdBlobUrl;

    worker.onmessage = (event: MessageEvent<CardDbWorkerResponse>) => {
      const response = event.data;
      if (!response || typeof response !== "object") {
        this.fail("卡库线程返回的消息无效");
        return;
      }
      if ("type" in response && response.type === "SQL_PROGRESS") {
        for (const listener of this.progressListeners) {
          listener(response.value);
        }
        return;
      }
      if (!("id" in response) || typeof response.ok !== "boolean") {
        this.fail("卡库线程返回的消息无效");
        return;
      }
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      if (!response.ok) {
        // 这些请求不解析用户下载的卡库，失败表示线程自身无法就绪。
        if (
          entry.type === "RESET_SQL_ERROR" ||
          entry.type === "READ_META" ||
          entry.type === "LOAD_CACHED"
        ) {
          entry.reject(this.fail(response.error));
          return;
        }
        entry.reject(
          response.deferred
            ? new ValidationDeferredError(response.error)
            : new Error(response.error),
        );
      } else {
        entry.resolve(response);
      }
    };

    worker.onerror = (event) => {
      this.fail(event.message || "卡库后台 Worker 异常");
    };
    worker.onmessageerror = () => {
      this.fail("无法读取卡库线程消息");
    };

    return worker;
  }

  private fail(reason: unknown) {
    const error = new CardDbWorkerError(String(reason));
    this.failed = true;
    this.dispose();
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
    return error;
  }

  private send<T extends CardDbWorkerResponse>(
    payload: WorkerRequestPayload,
    transfer?: Transferable[],
  ): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    const message = { ...payload, id } as CardDbWorkerRequest;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        type: payload.type,
        resolve: resolve as (response: CardDbWorkerResponse) => void,
        reject,
      });
      try {
        if (transfer && transfer.length > 0) {
          worker.postMessage(message, transfer);
        } else {
          worker.postMessage(message);
        }
      } catch (error) {
        this.fail(error);
      }
    });
  }

  async readMeta(locale: string): Promise<ColumnarCacheMeta | null> {
    const res = await this.send<
      Extract<CardDbWorkerResponse, { meta: ColumnarCacheMeta | null }>
    >({
      type: "READ_META",
      locale,
    });
    return res.meta;
  }

  async resetSqlError(language: string): Promise<void> {
    // 首次模块加载被拦截时，部分浏览器可能既不回包也不触发错误事件。
    const timer = this.worker
      ? undefined
      : setTimeout(() => this.fail("卡库线程启动超时"), 10000);
    try {
      await this.send({ type: "RESET_SQL_ERROR", language });
    } finally {
      clearTimeout(timer);
    }
  }

  async releaseSql(): Promise<void> {
    if (!this.worker) return;
    await this.send({ type: "RELEASE_SQL" }).catch(() => {});
  }

  async validate(
    bytes: ArrayBuffer,
    source: "cache" | "download" | "recovery",
    wasmUrl: string,
  ): Promise<void> {
    await this.send({
      type: "VALIDATE",
      bytes,
      source,
      wasmUrl,
    });
  }

  async loadCached(params: {
    locale: string;
    releaseUrl: string;
    preReleaseUrl: string;
    releaseFingerprint: string;
    preReleaseFingerprint: string;
    preReleaseVersion?: string;
  }): Promise<{
    hit: boolean;
    coreBuffer?: ArrayBuffer;
    stats?: ColumnarMemoryStats;
  }> {
    const res = await this.send<
      Extract<CardDbWorkerResponse, { hit: boolean }>
    >({
      type: "LOAD_CACHED",
      ...params,
    });
    return { hit: res.hit, coreBuffer: res.coreBuffer, stats: res.stats };
  }

  async compile(params: {
    locale: string;
    releaseUrl: string;
    preReleaseUrl: string;
    releaseBytes: ArrayBuffer;
    preReleaseBytes: ArrayBuffer;
    releaseFingerprint: string;
    preReleaseFingerprint: string;
    preReleaseVersion?: string;
    wasmUrl: string;
  }): Promise<{ coreBuffer: ArrayBuffer; stats: ColumnarMemoryStats }> {
    const res = await this.send<
      Extract<
        CardDbWorkerResponse,
        { coreBuffer: ArrayBuffer; stats: ColumnarMemoryStats }
      >
    >({
      type: "COMPILE",
      ...params,
    });
    return { coreBuffer: res.coreBuffer, stats: res.stats };
  }

  async search(params: FtsParams, cacheKey: string): Promise<CardMeta[]> {
    const res = await this.send<
      Extract<CardDbWorkerResponse, { results: CardMeta[] }>
    >({
      type: "SEARCH",
      params,
      cacheKey,
    });
    return res.results;
  }

  private dispose() {
    this.onDispose?.();
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
      this.worker.onmessageerror = null;
      this.worker.terminate();
      this.worker = undefined;
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = undefined;
    }
  }
}

export const cardDbWorkerClient = new CardDbWorkerClient();
