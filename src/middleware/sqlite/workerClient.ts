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
  resolve: (response: CardDbWorkerResponse) => void;
  reject: (error: Error) => void;
}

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
      this.failed = true;
      if (createdBlobUrl) URL.revokeObjectURL(createdBlobUrl);
      throw error;
    }

    this.worker = worker;
    this.blobUrl = createdBlobUrl;

    worker.onmessage = (event: MessageEvent<CardDbWorkerResponse>) => {
      const response = event.data;
      if ("type" in response && response.type === "SQL_PROGRESS") {
        for (const listener of this.progressListeners) {
          listener(response.value);
        }
        return;
      }
      if (!("id" in response)) return;
      const entry = this.pending.get(response.id);
      if (!entry) return;
      this.pending.delete(response.id);
      if (!response.ok) {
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
      const error = new Error(event.message || "卡库后台 Worker 异常");
      this.rejectAll(error);
      this.dispose();
    };

    return worker;
  }

  private rejectAll(error: Error) {
    for (const entry of this.pending.values()) {
      entry.reject(error);
    }
    this.pending.clear();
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
        resolve: resolve as (response: CardDbWorkerResponse) => void,
        reject,
      });
      if (transfer && transfer.length > 0) {
        worker.postMessage(message, transfer);
      } else {
        worker.postMessage(message);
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

  async resetSqlError(): Promise<void> {
    await this.send({ type: "RESET_SQL_ERROR" });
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

  async search(params: FtsParams): Promise<CardMeta[]> {
    const res = await this.send<
      Extract<CardDbWorkerResponse, { results: CardMeta[] }>
    >({
      type: "SEARCH",
      params,
    });
    return res.results;
  }

  dispose() {
    if (this.worker) {
      this.worker.onmessage = null;
      this.worker.onerror = null;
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
