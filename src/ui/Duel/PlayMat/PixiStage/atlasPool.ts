import { CanvasSource, Rectangle, Texture } from "pixi.js";

import { getCardImgUrl } from "@/api";
import { loadBitmap } from "@/infra/cardThumbCache";

import {
  ATLAS_MAX_PAGES,
  ATLAS_PAGE_SIZE,
  ATLAS_SLOT_HEIGHT,
  ATLAS_SLOT_WIDTH,
  CardAtlasAllocator,
} from "./atlasAllocator";

interface AtlasPageResource {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  source: CanvasSource;
}

const MAX_FAILED_URLS = 512;

/**
 * 加载为可绘制到 Canvas 2D 上下文的图像源：
 * 1. 优先复用 Wave 2 的 `loadBitmap(url, w, h)`（Worker 线程硬件降采样 + 零拷贝 ImageBitmap）；
 * 2. 若浏览器对 SVG 等格式不支持 `createImageBitmap`，自动回退至 `HTMLImageElement`。
 */
async function loadDrawableImage(
  url: string,
  width: number,
  height: number,
): Promise<{
  image: CanvasImageSource;
  cleanup: () => void;
}> {
  try {
    const bitmap = await loadBitmap(url, width, height);
    return {
      image: bitmap,
      cleanup: () => {
        try {
          bitmap.close();
        } catch {
          // 忽略已释放位图的重复关闭。
        }
      },
    };
  } catch {
    // 回退到 HTMLImageElement 以兼容测试 SVG 拦截、低版本浏览器或特殊 CORS 图像。
  }

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`加载图片失败: ${url}`));
    image.src = url;
  });

  return {
    image: img,
    cleanup: () => undefined,
  };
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
 * 决斗盘 PixiJS v8 动态纹理图集池：
 * - 正面卡图全部打包进最多 2 张 2048x2048（每槽 256x373，共 80 槽，严格 <= 32 MB 显存）LRU 图集；
 * - 卡背（最多 4 套 + 默认保底）与场地图（最多 2 张）独立缓存常驻；
 * - 支持 `webglcontextlost` / `webglcontextrestored` 快速清空重建与首帧程序化兜底。
 */
export class PixiCardTexturePool {
  private readonly allocator = new CardAtlasAllocator(ATLAS_MAX_PAGES);
  private readonly pages: AtlasPageResource[] = [];
  private readonly frontTextures = new Map<string, Texture>();
  private readonly frontInFlight = new Set<string>();
  private readonly failedFrontUrls = new Set<string>();

  private readonly sleeveTextures = new Map<string, Texture>();
  private readonly sleeveSources = new Map<string, CanvasSource>();
  private readonly sleeveInFlight = new Set<string>();
  private readonly failedSleeveUrls = new Set<string>();

  private readonly fieldTextures = new Map<string, Texture>();
  private readonly fieldSources = new Map<string, CanvasSource>();
  private readonly fieldInFlight = new Set<string>();
  private readonly failedFieldUrls = new Set<string>();

  private fallbackBack: { texture: Texture; source: CanvasSource };
  private generation = 0;
  private disposed = false;
  private contextLost = false;
  private readonly onTextureReady?: () => void;

  constructor(onTextureReady?: () => void) {
    this.onTextureReady = onTextureReady;
    this.fallbackBack = createFallbackBackTexture();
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
   * 获取正面卡图纹理：
   * - 命中 2 页 LRU 图集直接刷新活跃度并返回子纹理；
   * - 未命中则触发异步加载打包，期间返回 null（由渲染层以卡背或淡色占位兜底）。
   */
  getFrontTexture(
    url: string,
    pinnedKeys: ReadonlySet<string>,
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
      this.requestFrontTexture(url, pinnedKeys);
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

  /** 收到 WebGL 上下文丢失事件时暂停全部上传并标记失活。 */
  handleContextLost(): void {
    this.contextLost = true;
    this.generation += 1;
    this.frontInFlight.clear();
    this.sleeveInFlight.clear();
    this.fieldInFlight.clear();
  }

  /**
   * WebGL 上下文恢复自愈（目标 < 80ms）：
   * 立即销毁旧 GPU 纹理并重建空图集槽与程序化保底卡背，释放首帧渲染后异步回填场上卡图。
   */
  handleContextRestored(): void {
    this.destroyGpuResourcesOnly();
    this.allocator.reset();
    this.failedFrontUrls.clear();
    this.failedSleeveUrls.clear();
    this.failedFieldUrls.clear();
    this.frontInFlight.clear();
    this.sleeveInFlight.clear();
    this.fieldInFlight.clear();
    this.fallbackBack = createFallbackBackTexture();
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
    this.sleeveInFlight.clear();
    this.fieldInFlight.clear();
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
      this.pages.push({ canvas, ctx, source });
    }
    return this.pages[pageIndex];
  }

  private requestFrontTexture(
    url: string,
    pinnedKeys: ReadonlySet<string>,
  ): void {
    const reqGen = this.generation;
    this.frontInFlight.add(url);
    // 捕获当前钉住集合副本，避免异步回调期间外部 Set 被清空。
    const pinnedSnapshot = new Set(pinnedKeys);

    void loadDrawableImage(url, ATLAS_SLOT_WIDTH, ATLAS_SLOT_HEIGHT)
      .then(({ image, cleanup }) => {
        try {
          if (this.disposed || this.contextLost || reqGen !== this.generation) {
            return;
          }
          if (this.frontTextures.has(url)) {
            this.allocator.touch(url);
            return;
          }
          const alloc = this.allocator.allocate(url, pinnedSnapshot);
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
          page.source.update();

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
        } finally {
          cleanup();
        }
      })
      .catch(() => {
        if (reqGen === this.generation) {
          this.recordFailure(this.failedFrontUrls, url);
        }
      })
      .finally(() => {
        this.frontInFlight.delete(url);
      });
  }

  private requestSleeveTexture(url: string): void {
    if (!url || this.sleeveInFlight.has(url) || this.sleeveTextures.has(url)) {
      return;
    }
    const reqGen = this.generation;
    this.sleeveInFlight.add(url);

    void loadDrawableImage(url, ATLAS_SLOT_WIDTH, ATLAS_SLOT_HEIGHT)
      .then(({ image, cleanup }) => {
        try {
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
        } finally {
          cleanup();
        }
      })
      .catch(() => {
        if (reqGen === this.generation) {
          this.recordFailure(this.failedSleeveUrls, url);
          const defaultUrl = getCardImgUrl(0, true);
          if (url !== defaultUrl) {
            this.requestSleeveTexture(defaultUrl);
          }
        }
      })
      .finally(() => {
        this.sleeveInFlight.delete(url);
      });
  }

  private requestFieldTexture(url: string, fallbackUrl?: string): void {
    if (!url || this.fieldInFlight.has(url) || this.fieldTextures.has(url)) {
      return;
    }
    const reqGen = this.generation;
    this.fieldInFlight.add(url);

    void loadDrawableImage(url, 1024, 512)
      .then(({ image, cleanup }) => {
        try {
          if (this.disposed || this.contextLost || reqGen !== this.generation) {
            return;
          }
          if (this.fieldTextures.has(url)) return;
          const canvas = document.createElement("canvas");
          const srcW =
            "width" in image &&
            typeof image.width === "number" &&
            image.width > 0
              ? image.width
              : 1024;
          const srcH =
            "height" in image &&
            typeof image.height === "number" &&
            image.height > 0
              ? image.height
              : 512;
          const scale = Math.min(1, 1024 / Math.max(srcW, srcH));
          canvas.width = Math.max(1, Math.round(srcW * scale));
          canvas.height = Math.max(1, Math.round(srcH * scale));
          const ctx = canvas.getContext("2d");
          if (!ctx) return;
          ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
          const source = new CanvasSource({
            resource: canvas,
            scaleMode: "linear",
            autoGenerateMipmaps: false,
          });
          const texture = new Texture({ source });
          this.fieldSources.set(url, source);
          this.fieldTextures.set(url, texture);
          this.onTextureReady?.();
        } finally {
          cleanup();
        }
      })
      .catch(() => {
        if (reqGen === this.generation) {
          this.recordFailure(this.failedFieldUrls, url);
          if (fallbackUrl && fallbackUrl !== url) {
            this.requestFieldTexture(fallbackUrl);
          }
        }
      })
      .finally(() => {
        this.fieldInFlight.delete(url);
      });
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

    this.fallbackBack.texture.destroy(false);
    this.fallbackBack.source.destroy();
  }
}
