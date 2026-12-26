/**
 * 全局唯一卡图与卡套内存强引用保活及去重加载中心（零路径别名依赖，支持 Node 单测直接导入）：
 *
 * 1. 强引用保活（LRU Capacity = 360）：
 *    线上卡图网关首跳 302 携带 `Cache-Control: no-store`，一旦临时 `HTMLImageElement` 被 V8 GC 回收，
 *    Chromium Blink `MemoryCache` 会立即驱逐已解码的 `ImageResource`，导致后续打开弹窗重新发起网络请求并闪烁。
 *    本中心统一持有已解码离屏 `HTMLImageElement` 强引用，使决斗盘 WebGL 各方位与全部 DOM 弹窗 100% 共享同一套内存位图。
 * 2. 全局在途去重与 CORS 分区统一：
 *    非 `blob:/data:` 地址一律设置 `crossOrigin = "anonymous"`，同一 URL 全生命周期只发 1 次请求。
 * 3. 双通道优先级隔离与动态提权：
 *    - 高优通道（12 并发）：服务决斗盘在屏渲染与刚打开的对局弹窗；可将已在低优队列排队的任务原地提权至高优；
 *    - 低优通道（4 并发，高优繁忙时自动让路）：服务等待室、训练模式、换副卡组及进入 `/duel` 后不断流的整卡组后台预热。
 */

export type CardImagePriority = "high" | "low";

export const DEFAULT_CARD_IMAGE_REGISTRY_CAPACITY = 360;
export const DEFAULT_HIGH_IMAGE_CONCURRENCY = 12;
export const DEFAULT_LOW_IMAGE_CONCURRENCY = 2;
/** 当高优在途任务达到该阈值时，暂停派发新的低优后台预热请求，全力保障在屏渲染与当前弹窗。 */
const HIGH_BUSY_YIELD_THRESHOLD = 4;

/** 判断图片 URL 是否应启用 `crossOrigin="anonymous"`，确保 Canvas 与所有 DOM `<img>` 命中同一 CORS 缓存分区。 */
export function shouldUseAnonymousCrossOrigin(url: string): boolean {
  return Boolean(url) && !/^(?:blob|data):/i.test(url);
}

export interface ManagedImageElement {
  src: string;
  crossOrigin: string | null;
  decoding?: "sync" | "async" | "auto";
  fetchPriority?: "high" | "low" | "auto";
  readonly complete: boolean;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
  onload: ((ev: Event) => unknown) | null;
  onerror: ((ev: Event | string) => unknown) | null;
  decode?: () => Promise<void>;
  removeAttribute(qualifiedName: string): void;
}

export type CardImageFactory = () => ManagedImageElement | null;

export interface CardImageRegistryOptions {
  capacity?: number;
  maxHighConcurrency?: number;
  maxLowConcurrency?: number;
  createImage?: CardImageFactory;
}

export interface CardImageLoadOptions {
  priority?: CardImagePriority;
  sessionTag?: string;
}

interface InFlightEntry {
  url: string;
  priority: CardImagePriority;
  sessionTag?: string;
  started: boolean;
  cancelled: boolean;
  countedBucket: CardImagePriority | null;
  image: ManagedImageElement | null;
  promise: Promise<HTMLImageElement>;
  resolve: (image: HTMLImageElement) => void;
  reject: (error: Error) => void;
}

function defaultCreateImage(): ManagedImageElement | null {
  if (typeof Image !== "function") return null;
  return new Image();
}

function isImageDecodedReady(
  img:
    | Pick<ManagedImageElement, "complete" | "naturalWidth">
    | null
    | undefined,
): boolean {
  return Boolean(img && img.complete && img.naturalWidth > 0);
}

export class CardImageRegistry {
  private readonly capacity: number;
  private readonly maxHighConcurrency: number;
  private readonly maxLowConcurrency: number;
  private readonly createImage: CardImageFactory;

  private readonly readyImages = new Map<string, HTMLImageElement>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly highQueue: InFlightEntry[] = [];
  private readonly lowQueue: InFlightEntry[] = [];
  private readonly pinnedProviders = new Set<() => ReadonlySet<string>>();

  private activeHighCount = 0;
  private activeLowCount = 0;

  constructor(options: CardImageRegistryOptions = {}) {
    this.capacity = Math.max(
      1,
      Math.floor(options.capacity ?? DEFAULT_CARD_IMAGE_REGISTRY_CAPACITY),
    );
    this.maxHighConcurrency = Math.max(
      1,
      Math.floor(options.maxHighConcurrency ?? DEFAULT_HIGH_IMAGE_CONCURRENCY),
    );
    this.maxLowConcurrency = Math.max(
      1,
      Math.floor(options.maxLowConcurrency ?? DEFAULT_LOW_IMAGE_CONCURRENCY),
    );
    this.createImage = options.createImage ?? defaultCreateImage;
  }

  /** 当前已解码并驻留强引用池的图片数量。 */
  get size(): number {
    return this.readyImages.size;
  }

  /** 当前正在加载或排队中的唯一 URL 数量。 */
  get inFlightCount(): number {
    return this.inFlight.size;
  }

  /** 注册在屏钉住 URL 提供者（LRU 淘汰时优先保护当前决斗盘在屏卡图）。 */
  registerPinnedUrlsProvider(provider: () => ReadonlySet<string>): () => void {
    this.pinnedProviders.add(provider);
    return () => {
      this.pinnedProviders.delete(provider);
    };
  }

  /** O(1) 判断指定 URL 是否已在内存保活池中完成解码（零网络请求副作用）。 */
  isReady(url: string): boolean {
    if (!url) return false;
    return this.readyImages.has(url);
  }

  /** O(1) 获取已解码保活的 `HTMLImageElement` 并刷新其 LRU 顺序；未就绪时返回 `undefined`。 */
  getReady(url: string): HTMLImageElement | undefined {
    if (!url) return undefined;
    const cached = this.readyImages.get(url);
    if (!cached) return undefined;
    this.readyImages.delete(url);
    this.readyImages.set(url, cached);
    return cached;
  }

  /**
   * 同步优先获取或启动高优异步加载（专供 `PixiCardTexturePool` 等渲染热路径调用）：
   * - 若已在 `readyImages` 或命中浏览器同步 `MemoryCache`（`complete && naturalWidth > 0`），
   *   第 0 毫秒立即返回 `HTMLImageElement` 并登记保活；
   * - 否则复用/排入全局去重异步加载通道并返回 `{ immediate: undefined, promise }`。
   */
  acquireSyncOrLoad(
    url: string,
    options: CardImageLoadOptions = { priority: "high" },
  ): {
    immediate?: HTMLImageElement;
    promise: Promise<HTMLImageElement>;
  } {
    const ready = this.getReady(url);
    if (ready) {
      return { immediate: ready, promise: Promise.resolve(ready) };
    }
    const promise = this.load(url, options);
    // load() 内部若同步命中浏览器 MemoryCache，此刻已写入 readyImages
    const syncHit = this.getReady(url);
    if (syncHit) {
      return { immediate: syncHit, promise: Promise.resolve(syncHit) };
    }
    return { promise };
  }

  /**
   * 请求并保活指定 URL 的图片：
   * - 命中保活池立即 resolve；
   * - 命中在途请求直接合并复用同一 Promise，并在需要时自动将低优预热提权为高优；
   * - 完成后永久驻留 LRU 强引用池，供全应用所有方位与弹窗 0ms 共享。
   */
  load(
    url: string,
    options: CardImageLoadOptions = {},
  ): Promise<HTMLImageElement> {
    if (!url) {
      return Promise.reject(new Error("图片 URL 不能为空"));
    }

    const ready = this.getReady(url);
    if (ready) {
      return Promise.resolve(ready);
    }

    const requestedPriority: CardImagePriority = options.priority ?? "high";
    const existing = this.inFlight.get(url);
    if (existing) {
      if (requestedPriority === "high" && existing.priority === "low") {
        this.promoteEntryToHigh(existing);
      }
      return existing.promise;
    }

    let resolveFn!: (img: HTMLImageElement) => void;
    let rejectFn!: (err: Error) => void;
    const promise = new Promise<HTMLImageElement>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const entry: InFlightEntry = {
      url,
      priority: requestedPriority,
      sessionTag: requestedPriority === "low" ? options.sessionTag : undefined,
      started: false,
      cancelled: false,
      countedBucket: null,
      image: null,
      promise,
      resolve: resolveFn,
      reject: rejectFn,
    };

    this.inFlight.set(url, entry);

    if (
      requestedPriority === "high" &&
      this.activeHighCount < this.maxHighConcurrency
    ) {
      this.startEntry(entry);
    } else {
      if (requestedPriority === "high") {
        this.highQueue.push(entry);
      } else {
        this.lowQueue.push(entry);
      }
      this.pump();
    }

    return entry.promise;
  }

  /**
   * 批量去重预热一组 URL（内部自动吞掉单张失败，避免未捕获拒绝）：
   * 返回函数用于取消尚未发出的低优排队项。
   */
  preloadUrls(
    urls: Iterable<string>,
    options: CardImageLoadOptions = { priority: "low" },
  ): () => void {
    const priority = options.priority ?? "low";
    const queuedUrls: string[] = [];
    for (const url of urls) {
      if (!url || this.readyImages.has(url)) continue;
      queuedUrls.push(url);
      void this.load(url, {
        priority,
        sessionTag: options.sessionTag,
      }).catch(() => {
        // 预热单张失败静默忽略，真实展示组件将各自按 onError 回退处理
      });
    }
    return () => {
      if (priority !== "low") return;
      for (const url of queuedUrls) {
        const active = this.inFlight.get(url);
        if (active && active.priority === "low" && !active.started) {
          this.cancelEntry(active, "预热已取消");
        }
      }
    };
  }

  /**
   * 直接收编外部离屏预热器（如 `preloadDeckImages`）已加载完成的离屏 `HTMLImageElement`，
   * 零新建节点直接驻留强引用保活池。
   */
  retainPreloadedImage(
    url: string,
    image: ManagedImageElement | null | undefined,
  ): void {
    if (!url || /^(?:blob|data):/i.test(url) || !image) return;
    if (this.readyImages.has(url)) {
      this.getReady(url);
      return;
    }
    // 兼容真实浏览器 HTMLImageElement 与轻量测试替身
    if (image.naturalWidth > 0 || image.complete) {
      this.storeReadyImage(url, image as unknown as HTMLImageElement);
    }
  }

  /**
   * 当页面上已挂载的 DOM `<img>`（如 `<YgoCard>`、`PositionModal`、大厅卡组架）自身完成原图加载时，
   * 创建一个轻量离屏保活副本（立即命中当前帧活跃 Blink `MemoryCache`，0 额外网络请求），
   * 避免直接持有页面 DOM 节点阻碍 React 树卸载，同时确保弹窗关闭后位图不被 GC 驱逐。
   */
  adopt(
    url: string,
    domImage?: Pick<ManagedImageElement, "complete" | "naturalWidth"> | null,
  ): void {
    if (!url || /^(?:blob|data):/i.test(url)) return;
    if (this.readyImages.has(url)) {
      this.getReady(url);
      return;
    }
    if (this.inFlight.has(url)) return;
    if (domImage && !isImageDecodedReady(domImage)) return;

    const keeper = this.createImage();
    if (!keeper) return;
    if (shouldUseAnonymousCrossOrigin(url)) {
      keeper.crossOrigin = "anonymous";
    }
    keeper.decoding = "async";
    keeper.src = url;
    if (isImageDecodedReady(keeper)) {
      this.storeReadyImage(url, keeper as unknown as HTMLImageElement);
      return;
    }
    keeper.onload = () => {
      keeper.onload = null;
      keeper.onerror = null;
      if (keeper.naturalWidth > 0) {
        this.storeReadyImage(url, keeper as unknown as HTMLImageElement);
      }
    };
    keeper.onerror = () => {
      keeper.onload = null;
      keeper.onerror = null;
    };
  }

  /** 撤销尚未发出的低优任务，并释放已脱离该会话标签的挂起低优请求占用的并发名额。 */
  cancelLowPriorityQueue(sessionTag?: string): void {
    for (let i = this.lowQueue.length - 1; i >= 0; i--) {
      const entry = this.lowQueue[i];
      if (!sessionTag || entry.sessionTag === sessionTag) {
        this.cancelEntry(entry, "低优预热队列已清理");
      }
    }
    if (sessionTag) {
      for (const entry of this.inFlight.values()) {
        if (
          entry.started &&
          !entry.cancelled &&
          entry.priority === "low" &&
          entry.sessionTag === sessionTag
        ) {
          entry.sessionTag = undefined;
          if (entry.countedBucket === "low") {
            this.activeLowCount = Math.max(0, this.activeLowCount - 1);
            entry.countedBucket = null;
          }
        }
      }
    }
    this.pump();
  }

  /** 清空全部在途任务与强引用池（主要供测试重置使用）。 */
  clear(): void {
    this.highQueue.length = 0;
    this.lowQueue.length = 0;
    for (const entry of Array.from(this.inFlight.values())) {
      this.cancelEntry(entry, "缓存池已重置");
    }
    this.inFlight.clear();
    this.readyImages.clear();
    this.activeHighCount = 0;
    this.activeLowCount = 0;
  }

  private promoteEntryToHigh(entry: InFlightEntry): void {
    entry.priority = "high";
    entry.sessionTag = undefined;
    if (!entry.started) {
      const idx = this.lowQueue.indexOf(entry);
      if (idx >= 0) {
        this.lowQueue.splice(idx, 1);
      }
      if (!this.highQueue.includes(entry)) {
        this.highQueue.unshift(entry);
      }
      this.pump();
    } else if (entry.image) {
      entry.image.fetchPriority = "high";
    }
  }

  private pump(): void {
    while (
      this.activeHighCount < this.maxHighConcurrency &&
      this.highQueue.length > 0
    ) {
      const next = this.highQueue.shift();
      if (!next || next.cancelled || next.started) continue;
      this.startEntry(next);
    }

    // 高优通道空闲或低负载时才派发低优后台预热，杜绝后台整卡组预热阻塞在屏抽卡与弹窗图片
    if (
      this.highQueue.length > 0 ||
      this.activeHighCount >= HIGH_BUSY_YIELD_THRESHOLD
    ) {
      return;
    }

    while (
      this.activeLowCount < this.maxLowConcurrency &&
      this.lowQueue.length > 0 &&
      this.activeHighCount < HIGH_BUSY_YIELD_THRESHOLD
    ) {
      const next = this.lowQueue.shift();
      if (!next || next.cancelled || next.started) continue;
      this.startEntry(next);
    }
  }

  private startEntry(entry: InFlightEntry): void {
    if (entry.started || entry.cancelled) return;
    entry.started = true;

    const cached = this.getReady(entry.url);
    if (cached) {
      this.inFlight.delete(entry.url);
      entry.resolve(cached);
      this.pump();
      return;
    }

    const img = this.createImage();
    if (!img) {
      this.inFlight.delete(entry.url);
      entry.reject(new Error("当前运行环境不支持 HTMLImageElement"));
      this.pump();
      return;
    }

    entry.image = img;
    const bucket = entry.priority;
    entry.countedBucket = bucket;
    if (bucket === "high") {
      this.activeHighCount += 1;
    } else {
      this.activeLowCount += 1;
    }

    if (shouldUseAnonymousCrossOrigin(entry.url)) {
      img.crossOrigin = "anonymous";
    }
    img.decoding = "async";
    img.fetchPriority = entry.priority === "low" ? "low" : "high";

    let settled = false;
    const releaseSlot = () => {
      if (entry.countedBucket === "high") {
        this.activeHighCount = Math.max(0, this.activeHighCount - 1);
      } else if (entry.countedBucket === "low") {
        this.activeLowCount = Math.max(0, this.activeLowCount - 1);
      }
      entry.countedBucket = null;
    };

    const finishSuccess = () => {
      if (settled || entry.cancelled) return;
      settled = true;
      img.onload = null;
      img.onerror = null;
      releaseSlot();
      this.inFlight.delete(entry.url);
      const htmlImg = img as unknown as HTMLImageElement;
      this.storeReadyImage(entry.url, htmlImg);
      entry.resolve(htmlImg);
      this.pump();
    };

    const finishFailure = (reason: string) => {
      if (settled || entry.cancelled) return;
      settled = true;
      img.onload = null;
      img.onerror = null;
      releaseSlot();
      this.inFlight.delete(entry.url);
      entry.reject(new Error(reason));
      this.pump();
    };

    img.onload = () => {
      if (entry.cancelled || settled) return;
      if (typeof img.decode === "function") {
        img.decode().then(
          () => {
            if (img.naturalWidth > 0) {
              finishSuccess();
            } else {
              finishFailure(`图片解码后尺寸无效: ${entry.url}`);
            }
          },
          () => {
            if (isImageDecodedReady(img)) {
              finishSuccess();
            } else {
              finishFailure(`图片解码失败: ${entry.url}`);
            }
          },
        );
      } else if (img.naturalWidth > 0) {
        finishSuccess();
      } else {
        finishFailure(`图片加载后尺寸无效: ${entry.url}`);
      }
    };

    img.onerror = () => {
      finishFailure(`图片加载失败: ${entry.url}`);
    };

    img.src = entry.url;

    // 同步命中浏览器 MemoryCache 时立即完成，无需等待下一事件循环
    if (isImageDecodedReady(img)) {
      finishSuccess();
    }
  }

  private cancelEntry(entry: InFlightEntry, reason: string): void {
    if (entry.cancelled) return;
    entry.cancelled = true;
    this.inFlight.delete(entry.url);

    const highIdx = this.highQueue.indexOf(entry);
    if (highIdx >= 0) this.highQueue.splice(highIdx, 1);
    const lowIdx = this.lowQueue.indexOf(entry);
    if (lowIdx >= 0) this.lowQueue.splice(lowIdx, 1);

    if (entry.countedBucket === "high") {
      this.activeHighCount = Math.max(0, this.activeHighCount - 1);
    } else if (entry.countedBucket === "low") {
      this.activeLowCount = Math.max(0, this.activeLowCount - 1);
    }
    entry.countedBucket = null;

    if (entry.image) {
      entry.image.onload = null;
      entry.image.onerror = null;
      entry.image.removeAttribute("src");
      entry.image = null;
    }

    entry.reject(new Error(reason));
  }

  private collectPinnedUrls(): Set<string> | null {
    if (this.pinnedProviders.size === 0) return null;
    const merged = new Set<string>();
    for (const provider of this.pinnedProviders) {
      for (const key of provider()) {
        merged.add(key);
      }
    }
    return merged.size > 0 ? merged : null;
  }

  private storeReadyImage(url: string, image: HTMLImageElement): void {
    if (this.readyImages.has(url)) {
      this.readyImages.delete(url);
    }
    this.readyImages.set(url, image);

    if (this.readyImages.size <= this.capacity) return;

    const pinned = this.collectPinnedUrls();
    while (this.readyImages.size > this.capacity) {
      let evictedKey: string | undefined;
      if (pinned) {
        for (const candidate of this.readyImages.keys()) {
          if (!pinned.has(candidate)) {
            evictedKey = candidate;
            break;
          }
        }
      }
      if (evictedKey === undefined) {
        const oldest = this.readyImages.keys().next();
        if (oldest.done) break;
        evictedKey = oldest.value;
      }
      this.readyImages.delete(evictedKey);
    }
  }
}

/** 全应用共享的全局唯一卡图强引用保活与去重加载中心实例。 */
export const cardImageRegistry = new CardImageRegistry();
