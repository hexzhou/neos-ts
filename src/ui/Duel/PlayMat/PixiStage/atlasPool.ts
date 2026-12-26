import { CanvasSource, Rectangle, Texture } from "pixi.js";

import { getCardImgUrl } from "@/api";

import {
  ATLAS_MAX_PAGES,
  ATLAS_PAGE_SIZE,
  ATLAS_SLOT_HEIGHT,
  ATLAS_SLOT_WIDTH,
  CardAtlasAllocator,
} from "./atlasAllocator";
import { MAT_BOARD_BASE_HEIGHT, MAT_BOARD_BASE_WIDTH } from "./projection";

interface AtlasPageResource {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  source: CanvasSource;
  dirty: boolean;
}

interface QueuedFastFrontLoad {
  url: string;
  reqGen: number;
  getPinnedKeys: () => ReadonlySet<string>;
}

const MAX_FAILED_URLS = 512;
/** 决斗盘正面卡图主线程异步解码高并发上限（彻底隔离于组卡缩略图 4 并发队列）。 */
const MAX_FAST_IMAGE_CONCURRENCY = 12;
/** 场地魔法半场背景目标宽高比（与 Bg/index.module.scss 136% x 50% object-fit: cover 严格对齐）。 */
const FIELD_ART_TARGET_ASPECT =
  (MAT_BOARD_BASE_WIDTH * 1.36) / (MAT_BOARD_BASE_HEIGHT * 0.5);

/**
 * 主线程图像加载辅助（用于卡背、场地图、UI 状态图标等低频资源）：
 * 命中浏览器内存缓存时 0ms 同步返回，否则走 decoding="async" 异步解码。
 */
function loadImageElement(
  url: string,
  onLoaded: (img: HTMLImageElement) => void,
  onFailed: () => void,
): void {
  if (typeof Image !== "function") {
    onFailed();
    return;
  }
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.decoding = "async";
  img.src = url;
  if (img.complete && img.naturalWidth > 0) {
    onLoaded(img);
    return;
  }

  let settled = false;
  const finishOk = () => {
    if (settled) return;
    settled = true;
    img.onload = null;
    img.onerror = null;
    if (img.naturalWidth > 0) {
      onLoaded(img);
    } else {
      onFailed();
    }
  };
  const finishErr = () => {
    if (settled) return;
    settled = true;
    img.onload = null;
    img.onerror = null;
    onFailed();
  };

  img.onload = () => {
    if (typeof img.decode === "function") {
      img.decode().then(finishOk, () => {
        if (img.complete && img.naturalWidth > 0) {
          finishOk();
        } else {
          finishErr();
        }
      });
    } else {
      finishOk();
    }
  };
  img.onerror = finishErr;

  if (img.complete && img.naturalWidth > 0) {
    finishOk();
  }
}

/** 同步生成常驻程序化兜底卡背（< 1ms），保证首帧与 WebGL 上下文恢复瞬间零黑屏。 */
function createFallbackBackTexture(): {
  texture: Texture;
  source: CanvasSource;
} {
  const canvas = document.createElement("canvas");
  canvas.width = ATLAS_SLOT_WIDTH;
  canvas.height = ATLAS_SLOT_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    // 外框浅褐边
    ctx.fillStyle = "#b88a52";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    // 内部经典深褐底
    const pad = 10;
    const grad = ctx.createRadialGradient(
      canvas.width / 2,
      canvas.height / 2,
      16,
      canvas.width / 2,
      canvas.height / 2,
      canvas.height * 0.56,
    );
    grad.addColorStop(0, "#120907");
    grad.addColorStop(0.55, "#4c2512");
    grad.addColorStop(1, "#7c421e");
    ctx.fillStyle = grad;
    ctx.fillRect(pad, pad, canvas.width - pad * 2, canvas.height - pad * 2);

    // 中心椭圆暗纹
    ctx.strokeStyle = "#cf9d58";
    ctx.lineWidth = 4;
    ctx.strokeRect(
      pad + 4,
      pad + 4,
      canvas.width - (pad + 4) * 2,
      canvas.height - (pad + 4) * 2,
    );
    ctx.beginPath();
    ctx.ellipse(
      canvas.width / 2,
      canvas.height / 2,
      canvas.width * 0.28,
      canvas.height * 0.34,
      0,
      0,
      Math.PI * 2,
    );
    ctx.fillStyle = "#160d0a";
    ctx.fill();
    ctx.strokeStyle = "#9c6230";
    ctx.lineWidth = 5;
    ctx.stroke();
  }
  const source = new CanvasSource({
    resource: canvas,
    scaleMode: "linear",
    autoGenerateMipmaps: false,
  });
  return {
    source,
    texture: new Texture({ source }),
  };
}

/**
 * 同步生成与原版 `<YgoCard>` 深灰蓝背景（#313746）一致的正面加载占位底板，
 * 避免已知正面手牌/场上卡在网络加载的那几毫秒内先被画成反面卡背误导玩家。
 */
function createFallbackFrontTexture(): {
  texture: Texture;
  source: CanvasSource;
} {
  const canvas = document.createElement("canvas");
  canvas.width = ATLAS_SLOT_WIDTH;
  canvas.height = ATLAS_SLOT_HEIGHT;
  const ctx = canvas.getContext("2d");
  if (ctx) {
    ctx.fillStyle = "#313746";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 柔和外缘与卡图框线暗纹
    ctx.strokeStyle = "rgba(163, 182, 210, 0.34)";
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, canvas.width - 8, canvas.height - 8);

    ctx.fillStyle = "rgba(24, 30, 42, 0.38)";
    ctx.fillRect(24, 52, canvas.width - 48, canvas.width - 48);
    ctx.strokeStyle = "rgba(148, 168, 196, 0.2)";
    ctx.lineWidth = 2;
    ctx.strokeRect(24, 52, canvas.width - 48, canvas.width - 48);

    ctx.fillStyle = "rgba(24, 30, 42, 0.28)";
    ctx.fillRect(18, canvas.height - 96, canvas.width - 36, 74);
  }
  const source = new CanvasSource({
    resource: canvas,
    scaleMode: "linear",
    autoGenerateMipmaps: false,
  });
  return {
    source,
    texture: new Texture({ source }),
  };
}

/**
 * 决斗盘 PixiJS v8 动态纹理图集池：
 * - 正面卡图全部打包进最多 2 张 2048x2048（每槽 256x373，共 80 槽，严格 <= 32 MB 显存）LRU 图集；
 * - 命中浏览器内存缓存时 0ms 同步直通写入图集，未命中走 12 并发主线程解码快车道；
 * - 图集页 `page.source.update()` 按帧合并（`flushUpdates()` 每帧每页至多上传 1 次）；
 * - 支持 `webglcontextlost` / `webglcontextrestored` 快速清空重建与首帧程序化兜底。
 */
export class PixiCardTexturePool {
  private readonly allocator = new CardAtlasAllocator(ATLAS_MAX_PAGES);
  private readonly pages: AtlasPageResource[] = [];
  private readonly frontTextures = new Map<string, Texture>();
  private readonly frontInFlight = new Set<string>();
  private readonly failedFrontUrls = new Set<string>();
  private readonly fastLoadQueue: QueuedFastFrontLoad[] = [];
  private activeFastLoads = 0;

  private readonly sleeveTextures = new Map<string, Texture>();
  private readonly sleeveSources = new Map<string, CanvasSource>();
  private readonly sleeveInFlight = new Set<string>();
  private readonly failedSleeveUrls = new Set<string>();

  private readonly fieldTextures = new Map<string, Texture>();
  private readonly fieldSources = new Map<string, CanvasSource>();
  private readonly fieldInFlight = new Set<string>();
  private readonly failedFieldUrls = new Set<string>();

  private readonly iconTextures = new Map<string, Texture>();
  private readonly iconSources = new Map<string, CanvasSource>();
  private readonly iconInFlight = new Set<string>();
  private readonly failedIconUrls = new Set<string>();

  private fallbackBack: { texture: Texture; source: CanvasSource };
  private fallbackFront: { texture: Texture; source: CanvasSource };
  private generation = 0;
  private disposed = false;
  private contextLost = false;
  private readonly onTextureReady?: () => void;

  constructor(onTextureReady?: () => void) {
    this.onTextureReady = onTextureReady;
    this.fallbackBack = createFallbackBackTexture();
    this.fallbackFront = createFallbackFrontTexture();
  }

  get allocatedPageCount(): number {
    return this.allocator.allocatedPageCount;
  }

  get atlasVramBytes(): number {
    return this.allocator.vramBytes;
  }

  /** 获取程序化常驻兜底卡背纹理（永不为 null）。 */
  getFallbackBackTexture(): Texture {
    return this.fallbackBack.texture;
  }

  /** 获取与 `<YgoCard>` 一致的深灰蓝正面加载占位纹理（永不为 null）。 */
  getFallbackFrontTexture(): Texture {
    return this.fallbackFront.texture;
  }

  /**
   * 按帧统一将本帧所有脏图集页上传至 GPU（每张 dirty 图集页每帧至多调用 1 次 `page.source.update()`）。
   */
  flushUpdates(): void {
    if (this.disposed || this.contextLost) return;
    for (let i = 0; i < this.pages.length; i++) {
      const page = this.pages[i];
      if (page.dirty) {
        page.dirty = false;
        page.source.update();
      }
    }
  }

  /**
   * 获取指定卡背 URL 的纹理；未就绪时立刻返回默认卡背或程序化兜底，同时后台异步加载。
   */
  getSleeveTexture(url: string): Texture {
    const defaultUrl = getCardImgUrl(0, true);
    const cached = this.sleeveTextures.get(url);
    if (cached) return cached;

    if (!this.contextLost && !this.disposed) {
      if (!this.failedSleeveUrls.has(url)) {
        this.requestSleeveTexture(url);
      } else if (url !== defaultUrl && !this.failedSleeveUrls.has(defaultUrl)) {
        this.requestSleeveTexture(defaultUrl);
      }
    }

    return this.sleeveTextures.get(defaultUrl) ?? this.fallbackBack.texture;
  }

  /**
   * 提前预热正面卡图纹理（发现已知卡号的手牌/场上卡/表侧额外卡时立即调用，无需等待翻面过半）。
   */
  preloadFrontTexture(
    url: string,
    getPinnedKeys: () => ReadonlySet<string>,
  ): void {
    void this.getFrontTexture(url, getPinnedKeys);
  }

  /**
   * 获取正面卡图纹理：
   * - 命中 2 页 LRU 图集直接刷新活跃度并返回子纹理；
   * - 未命中但命中浏览器内存缓存时 0ms 同步写入图集并立即返回真实子纹理；
   * - 否则触发 12 路高并发异步解码打包，期间返回 null（由渲染层以深灰蓝正面底板兜底）。
   */
  getFrontTexture(
    url: string,
    getPinnedKeys: () => ReadonlySet<string>,
  ): Texture | null {
    if (!url) return null;
    const cached = this.frontTextures.get(url);
    if (cached) {
      this.allocator.touch(url);
      return cached;
    }

    if (
      !this.contextLost &&
      !this.disposed &&
      !this.frontInFlight.has(url) &&
      !this.failedFrontUrls.has(url)
    ) {
      return this.requestFrontTexture(url, getPinnedKeys);
    }

    return null;
  }

  /** 获取场地魔法艺术图纹理（支持本地 WebP 失败时回退远端 JPG）。 */
  getFieldTexture(primaryUrl: string, fallbackUrl?: string): Texture | null {
    const cachedPrimary = this.fieldTextures.get(primaryUrl);
    if (cachedPrimary) return cachedPrimary;
    if (fallbackUrl) {
      const cachedFallback = this.fieldTextures.get(fallbackUrl);
      if (cachedFallback) return cachedFallback;
    }

    if (!this.contextLost && !this.disposed) {
      if (
        !this.fieldInFlight.has(primaryUrl) &&
        !this.failedFieldUrls.has(primaryUrl)
      ) {
        this.requestFieldTexture(primaryUrl, fallbackUrl);
      } else if (
        fallbackUrl &&
        fallbackUrl !== primaryUrl &&
        !this.fieldInFlight.has(fallbackUrl) &&
        !this.failedFieldUrls.has(fallbackUrl)
      ) {
        this.requestFieldTexture(fallbackUrl);
      }
    }
    return null;
  }

  /** 获取轻量常驻 UI 状态图标纹理（例如原版无效卡 `disabled.png` 叠加标志）。 */
  getUiIconTexture(url: string): Texture | null {
    if (!url) return null;
    const cached = this.iconTextures.get(url);
    if (cached) return cached;

    if (
      !this.contextLost &&
      !this.disposed &&
      !this.iconInFlight.has(url) &&
      !this.failedIconUrls.has(url)
    ) {
      this.requestUiIconTexture(url);
    }
    return this.iconTextures.get(url) ?? null;
  }

  /** 收到 WebGL 上下文丢失事件时暂停全部上传并标记失活。 */
  handleContextLost(): void {
    this.contextLost = true;
    this.generation += 1;
    this.frontInFlight.clear();
    this.fastLoadQueue.length = 0;
    this.activeFastLoads = 0;
    this.sleeveInFlight.clear();
    this.fieldInFlight.clear();
    this.iconInFlight.clear();
  }

  /**
   * WebGL 上下文恢复自愈（目标 < 80ms）：
   * 立即销毁旧 GPU 纹理并重建空图集槽与程序化保底卡背/正面底板，释放首帧渲染后回填场上卡图。
   */
  handleContextRestored(): void {
    this.destroyGpuResourcesOnly();
    this.allocator.reset();
    this.failedFrontUrls.clear();
    this.failedSleeveUrls.clear();
    this.failedFieldUrls.clear();
    this.failedIconUrls.clear();
    this.frontInFlight.clear();
    this.fastLoadQueue.length = 0;
    this.activeFastLoads = 0;
    this.sleeveInFlight.clear();
    this.fieldInFlight.clear();
    this.iconInFlight.clear();
    this.fallbackBack = createFallbackBackTexture();
    this.fallbackFront = createFallbackFrontTexture();
    this.contextLost = false;
    this.generation += 1;
    // 预加载默认卡背，场上正面卡图随下一帧渲染按需自动回填。
    this.requestSleeveTexture(getCardImgUrl(0, true));
    this.onTextureReady?.();
  }

  /** 卸载舞台时彻底释放全部离屏 Canvas 与 GPU 纹理显存。 */
  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.frontInFlight.clear();
    this.fastLoadQueue.length = 0;
    this.activeFastLoads = 0;
    this.sleeveInFlight.clear();
    this.fieldInFlight.clear();
    this.iconInFlight.clear();
    this.destroyGpuResourcesOnly();
    this.allocator.reset();
  }

  private ensureAtlasPage(pageIndex: number): AtlasPageResource {
    while (this.pages.length <= pageIndex) {
      const canvas = document.createElement("canvas");
      canvas.width = ATLAS_PAGE_SIZE;
      canvas.height = ATLAS_PAGE_SIZE;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        throw new Error("无法创建 2D Canvas 上下文用于动态图集打包");
      }
      const source = new CanvasSource({
        resource: canvas,
        scaleMode: "linear",
        autoGenerateMipmaps: false,
      });
      this.pages.push({ canvas, ctx, source, dirty: false });
    }
    return this.pages[pageIndex];
  }

  private commitFrontTexture(
    url: string,
    image: CanvasImageSource,
    pinnedKeys: ReadonlySet<string>,
  ): Texture {
    const existing = this.frontTextures.get(url);
    if (existing) {
      this.allocator.touch(url);
      return existing;
    }

    const alloc = this.allocator.allocate(url, pinnedKeys);
    if (alloc.evictedKey) {
      const evictedTex = this.frontTextures.get(alloc.evictedKey);
      if (evictedTex) {
        // 仅销毁子纹理视图，保留底层共享图集页 CanvasSource。
        evictedTex.destroy(false);
        this.frontTextures.delete(alloc.evictedKey);
      }
    }

    const page = this.ensureAtlasPage(alloc.record.pageIndex);
    page.ctx.clearRect(
      alloc.record.x,
      alloc.record.y,
      alloc.record.width,
      alloc.record.height,
    );
    page.ctx.drawImage(
      image,
      alloc.record.x,
      alloc.record.y,
      alloc.record.width,
      alloc.record.height,
    );
    // 仅标记图集页为 dirty，交由每帧 flushUpdates() 合并上传，杜绝连环 16MB 同步纹理重传卡顿。
    page.dirty = true;

    const subTex = new Texture({
      source: page.source,
      frame: new Rectangle(
        alloc.record.x,
        alloc.record.y,
        alloc.record.width,
        alloc.record.height,
      ),
    });
    this.frontTextures.set(url, subTex);
    this.onTextureReady?.();
    return subTex;
  }

  private requestFrontTexture(
    url: string,
    getPinnedKeys: () => ReadonlySet<string>,
  ): Texture | null {
    if (typeof Image !== "function") {
      this.recordFailure(this.failedFrontUrls, url);
      return null;
    }

    const reqGen = this.generation;
    const probe = new Image();
    probe.crossOrigin = "anonymous";
    probe.decoding = "async";
    probe.src = url;

    // 1. 命中浏览器内存缓存：0ms 同步直通写入图集槽位并立即返回纹理！
    if (probe.complete && probe.naturalWidth > 0) {
      return this.commitFrontTexture(url, probe, getPinnedKeys());
    }

    // 2. 未同步命中：进入高并发（最多 12 路并行）异步快车道
    this.frontInFlight.add(url);
    if (this.activeFastLoads < MAX_FAST_IMAGE_CONCURRENCY) {
      this.startFastImageLoad(url, probe, reqGen, getPinnedKeys);
    } else {
      probe.src = "";
      this.fastLoadQueue.push({ url, reqGen, getPinnedKeys });
    }
    return null;
  }

  private startFastImageLoad(
    url: string,
    img: HTMLImageElement,
    reqGen: number,
    getPinnedKeys: () => ReadonlySet<string>,
  ): void {
    this.activeFastLoads += 1;
    let settled = false;

    const finalize = () => {
      if (settled) return;
      settled = true;
      img.onload = null;
      img.onerror = null;
      this.activeFastLoads = Math.max(0, this.activeFastLoads - 1);
      this.frontInFlight.delete(url);
      this.pumpFastLoadQueue();
    };

    const handleReady = () => {
      if (this.disposed || this.contextLost || reqGen !== this.generation) {
        finalize();
        return;
      }
      if (img.naturalWidth > 0) {
        // 异步解码完成瞬间实时读取当前帧钉住集合，绝不使用发起请求时的陈旧快照
        this.commitFrontTexture(url, img, getPinnedKeys());
      } else {
        this.recordFailure(this.failedFrontUrls, url);
      }
      finalize();
    };

    const handleError = () => {
      if (reqGen === this.generation) {
        this.recordFailure(this.failedFrontUrls, url);
      }
      finalize();
    };

    img.onload = () => {
      if (typeof img.decode === "function") {
        img.decode().then(handleReady, () => {
          if (img.complete && img.naturalWidth > 0) {
            handleReady();
          } else {
            handleError();
          }
        });
      } else {
        handleReady();
      }
    };
    img.onerror = handleError;

    if (img.complete && img.naturalWidth > 0) {
      handleReady();
    }
  }

  private pumpFastLoadQueue(): void {
    if (this.disposed || this.contextLost) {
      this.fastLoadQueue.length = 0;
      return;
    }
    while (
      this.activeFastLoads < MAX_FAST_IMAGE_CONCURRENCY &&
      this.fastLoadQueue.length > 0
    ) {
      const next = this.fastLoadQueue.shift();
      if (!next) break;
      if (next.reqGen !== this.generation) {
        this.frontInFlight.delete(next.url);
        continue;
      }
      if (this.frontTextures.has(next.url)) {
        this.frontInFlight.delete(next.url);
        continue;
      }
      const img = new Image();
      img.crossOrigin = "anonymous";
      img.decoding = "async";
      img.src = next.url;
      if (img.complete && img.naturalWidth > 0) {
        this.frontInFlight.delete(next.url);
        this.commitFrontTexture(next.url, img, next.getPinnedKeys());
        continue;
      }
      this.startFastImageLoad(next.url, img, next.reqGen, next.getPinnedKeys);
    }
  }

  private requestSleeveTexture(url: string): void {
    if (!url || this.sleeveInFlight.has(url) || this.sleeveTextures.has(url)) {
      return;
    }
    const reqGen = this.generation;
    this.sleeveInFlight.add(url);

    loadImageElement(
      url,
      (image) => {
        this.sleeveInFlight.delete(url);
        if (this.disposed || this.contextLost || reqGen !== this.generation) {
          return;
        }
        if (this.sleeveTextures.has(url)) return;
        const canvas = document.createElement("canvas");
        canvas.width = ATLAS_SLOT_WIDTH;
        canvas.height = ATLAS_SLOT_HEIGHT;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
        const source = new CanvasSource({
          resource: canvas,
          scaleMode: "linear",
          autoGenerateMipmaps: false,
        });
        const texture = new Texture({ source });
        this.sleeveSources.set(url, source);
        this.sleeveTextures.set(url, texture);
        this.onTextureReady?.();
      },
      () => {
        this.sleeveInFlight.delete(url);
        if (reqGen === this.generation) {
          this.recordFailure(this.failedSleeveUrls, url);
          const defaultUrl = getCardImgUrl(0, true);
          if (url !== defaultUrl) {
            this.requestSleeveTexture(defaultUrl);
          }
        }
      },
    );
  }

  private requestFieldTexture(url: string, fallbackUrl?: string): void {
    if (!url || this.fieldInFlight.has(url) || this.fieldTextures.has(url)) {
      return;
    }
    const reqGen = this.generation;
    this.fieldInFlight.add(url);

    loadImageElement(
      url,
      (image) => {
        this.fieldInFlight.delete(url);
        if (this.disposed || this.contextLost || reqGen !== this.generation) {
          return;
        }
        if (this.fieldTextures.has(url)) return;
        const srcW = image.naturalWidth || 1024;
        const srcH = image.naturalHeight || 512;
        const canvasW = Math.min(1024, Math.max(256, srcW));
        const canvasH = Math.max(
          1,
          Math.round(canvasW / FIELD_ART_TARGET_ASPECT),
        );
        const canvas = document.createElement("canvas");
        canvas.width = canvasW;
        canvas.height = canvasH;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        // 严格对齐 Bg/index.module.scss 的 object-fit: cover 居中裁剪，消除横向压扁变形
        const srcAspect = srcW / Math.max(1, srcH);
        let sx = 0;
        let sy = 0;
        let sw = srcW;
        let sh = srcH;
        if (srcAspect > FIELD_ART_TARGET_ASPECT) {
          sw = srcH * FIELD_ART_TARGET_ASPECT;
          sx = (srcW - sw) / 2;
        } else {
          sh = srcW / FIELD_ART_TARGET_ASPECT;
          sy = (srcH - sh) / 2;
        }
        ctx.drawImage(image, sx, sy, sw, sh, 0, 0, canvasW, canvasH);

        const source = new CanvasSource({
          resource: canvas,
          scaleMode: "linear",
          autoGenerateMipmaps: false,
        });
        const texture = new Texture({ source });
        this.fieldSources.set(url, source);
        this.fieldTextures.set(url, texture);
        this.onTextureReady?.();
      },
      () => {
        this.fieldInFlight.delete(url);
        if (reqGen === this.generation) {
          this.recordFailure(this.failedFieldUrls, url);
          if (fallbackUrl && fallbackUrl !== url) {
            this.requestFieldTexture(fallbackUrl);
          }
        }
      },
    );
  }

  private requestUiIconTexture(url: string): void {
    if (!url || this.iconInFlight.has(url) || this.iconTextures.has(url)) {
      return;
    }
    const reqGen = this.generation;
    this.iconInFlight.add(url);

    loadImageElement(
      url,
      (image) => {
        this.iconInFlight.delete(url);
        if (this.disposed || this.contextLost || reqGen !== this.generation) {
          return;
        }
        if (this.iconTextures.has(url)) return;
        const w = Math.min(256, Math.max(1, image.naturalWidth || 128));
        const h = Math.min(256, Math.max(1, image.naturalHeight || 128));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        ctx.drawImage(image, 0, 0, w, h);
        const source = new CanvasSource({
          resource: canvas,
          scaleMode: "linear",
          autoGenerateMipmaps: false,
        });
        const texture = new Texture({ source });
        this.iconSources.set(url, source);
        this.iconTextures.set(url, texture);
        this.onTextureReady?.();
      },
      () => {
        this.iconInFlight.delete(url);
        if (reqGen === this.generation) {
          this.recordFailure(this.failedIconUrls, url);
        }
      },
    );
  }

  private recordFailure(set: Set<string>, url: string): void {
    if (set.size >= MAX_FAILED_URLS) {
      const oldest = set.values().next();
      if (!oldest.done) set.delete(oldest.value);
    }
    set.add(url);
  }

  private destroyGpuResourcesOnly(): void {
    for (const tex of this.frontTextures.values()) {
      tex.destroy(false);
    }
    this.frontTextures.clear();

    for (const page of this.pages) {
      page.source.destroy();
      page.canvas.width = 0;
      page.canvas.height = 0;
    }
    this.pages.length = 0;

    for (const tex of this.sleeveTextures.values()) {
      tex.destroy(false);
    }
    this.sleeveTextures.clear();
    for (const src of this.sleeveSources.values()) {
      src.destroy();
    }
    this.sleeveSources.clear();

    for (const tex of this.fieldTextures.values()) {
      tex.destroy(false);
    }
    this.fieldTextures.clear();
    for (const src of this.fieldSources.values()) {
      src.destroy();
    }
    this.fieldSources.clear();

    for (const tex of this.iconTextures.values()) {
      tex.destroy(false);
    }
    this.iconTextures.clear();
    for (const src of this.iconSources.values()) {
      src.destroy();
    }
    this.iconSources.clear();

    this.fallbackBack.texture.destroy(false);
    this.fallbackBack.source.destroy();
    this.fallbackFront.texture.destroy(false);
    this.fallbackFront.source.destroy();
  }
}
