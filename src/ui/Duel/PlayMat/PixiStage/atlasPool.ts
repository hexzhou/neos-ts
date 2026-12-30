import { CanvasSource, Rectangle, type Renderer, Texture } from "pixi.js";

import { getCardImgUrl } from "@/api";
import {
  cardImageRegistry,
  shouldUseAnonymousCrossOrigin,
} from "@/infra/cardImageRegistry";

import {
  ATLAS_MAX_PAGES,
  ATLAS_PAGE_SIZE,
  ATLAS_SLOT_HEIGHT,
  ATLAS_SLOT_WIDTH,
  type AtlasSlotRecord,
  CardAtlasAllocator,
} from "./atlasAllocator";
import {
  MAT_BOARD_BASE_HEIGHT,
  MAT_BOARD_BASE_WIDTH,
  MAT_METRICS,
} from "./projection";

interface AtlasPageResource {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  source: CanvasSource;
  dirtySlots: AtlasSlotRecord[];
}

const MAX_FAILED_URLS = 512;
const MAX_FRONT_COMMITS = 3;
const FRONT_COMMIT_BUDGET_MS = 2;
const MAX_PARTIAL_UPLOADS = 8;
/** 场地魔法半场背景目标宽高比（与 Bg/index.module.scss 136% x 50% object-fit: cover 严格对齐）。 */
const FIELD_ART_TARGET_ASPECT =
  (MAT_BOARD_BASE_WIDTH * 1.36) / (MAT_BOARD_BASE_HEIGHT * 0.5);

type FieldSide = "me" | "op";

const RIM_HEIGHT = MAT_METRICS.DECK_CARD_HEIGHT * 0.96;
const RIM_WIDTH = RIM_HEIGHT * MAT_METRICS.CARD_RATIO;
const RIM_RESOLUTION = 2;
const RIM_FRAME_WIDTH = Math.ceil((RIM_WIDTH + 22) * RIM_RESOLUTION);
const RIM_FRAME_HEIGHT = Math.ceil((RIM_HEIGHT + 22) * RIM_RESOLUTION);
export const CARD_RIM_WIDTH_SCALE =
  RIM_FRAME_WIDTH / (RIM_WIDTH * RIM_RESOLUTION);
export const CARD_RIM_HEIGHT_SCALE =
  RIM_FRAME_HEIGHT / (RIM_HEIGHT * RIM_RESOLUTION);

// 缩放比例、线宽、透明度。相同的白色透明纹理可由精灵着色后合批。
const RIM_PROFILES = {
  breath: [
    [1.055, 6.8, 0.2],
    [1.026, 4.2, 0.42],
  ],
  selection: [[1, 2.1, 1]],
  handHalo: [[1.022, 3.6, 1]],
  handEdge: [[1, 2.2, 1]],
  relation: [[1, 2.5, 1]],
  flash: [[1, 2.6, 1]],
  focusOuter: [[1, 8.5, 1]],
  focusInner: [[1, 4, 1]],
} as const;
export type CardRim = keyof typeof RIM_PROFILES;

const DISABLED_RADIUS = 22;
const DISABLED_FRAME_SIZE = 50;
export const DISABLED_FALLBACK_OVERSCAN =
  DISABLED_FRAME_SIZE / (DISABLED_RADIUS * 2);

function createCardEffectsAtlas(): {
  source: CanvasSource;
  rims: Map<CardRim, Texture>;
  disabled: Texture;
} {
  const profiles = Object.keys(RIM_PROFILES) as CardRim[];
  const canvas = document.createElement("canvas");
  canvas.width = RIM_FRAME_WIDTH * 4;
  canvas.height = RIM_FRAME_HEIGHT * 2 + DISABLED_FRAME_SIZE;
  const ctx = canvas.getContext("2d");
  const source = new CanvasSource({
    resource: canvas,
    scaleMode: "linear",
    autoGenerateMipmaps: false,
  });
  const rims = new Map<CardRim, Texture>();
  for (let i = 0; i < profiles.length; i++) {
    const profile = profiles[i];
    const x = (i % 4) * RIM_FRAME_WIDTH;
    const y = Math.floor(i / 4) * RIM_FRAME_HEIGHT;
    if (ctx) {
      const soft = profile === "breath" || profile === "focusOuter";
      ctx.lineJoin = "round";
      ctx.shadowColor = soft ? "rgba(255, 255, 255, 0.24)" : "transparent";
      ctx.shadowBlur = soft ? 1.4 : 0;
      for (const [expand, width, alpha] of RIM_PROFILES[profile]) {
        const w = RIM_WIDTH * RIM_RESOLUTION * expand;
        const h = RIM_HEIGHT * RIM_RESOLUTION * expand;
        ctx.strokeStyle = `rgba(255, 255, 255, ${alpha})`;
        ctx.lineWidth = width * RIM_RESOLUTION;
        ctx.strokeRect(
          x + (RIM_FRAME_WIDTH - w) / 2,
          y + (RIM_FRAME_HEIGHT - h) / 2,
          w,
          h,
        );
      }
    }
    rims.set(
      profile,
      new Texture({
        source,
        frame: new Rectangle(x, y, RIM_FRAME_WIDTH, RIM_FRAME_HEIGHT),
      }),
    );
  }

  const disabledY = RIM_FRAME_HEIGHT * 2;
  const cx = DISABLED_FRAME_SIZE / 2;
  const cy = disabledY + cx;
  if (ctx) {
    ctx.shadowBlur = 0;
    ctx.shadowColor = "transparent";
    ctx.fillStyle = "rgba(16, 23, 34, 0.42)";
    ctx.strokeStyle = "rgba(255, 90, 95, 0.88)";
    ctx.lineWidth = 3.2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, DISABLED_RADIUS, DISABLED_RADIUS, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    const diag = DISABLED_RADIUS * 0.7;
    ctx.beginPath();
    ctx.moveTo(cx - diag, cy - diag);
    ctx.lineTo(cx + diag, cy + diag);
    ctx.stroke();
  }
  return {
    source,
    rims,
    disabled: new Texture({
      source,
      frame: new Rectangle(
        0,
        disabledY,
        DISABLED_FRAME_SIZE,
        DISABLED_FRAME_SIZE,
      ),
    }),
  };
}

function featherFieldArtwork(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  side: FieldSide,
): void {
  const opaque = "#fff";
  const transparent = "rgba(255, 255, 255, 0)";
  ctx.globalCompositeOperation = "destination-in";
  const vertical = ctx.createLinearGradient(0, 0, 0, height);
  if (side === "me") {
    vertical.addColorStop(0, transparent);
    vertical.addColorStop(0.2, opaque);
    vertical.addColorStop(1, opaque);
  } else {
    vertical.addColorStop(0, opaque);
    vertical.addColorStop(0.8, opaque);
    vertical.addColorStop(1, transparent);
  }
  ctx.fillStyle = vertical;
  ctx.fillRect(0, 0, width, height);

  const horizontal = ctx.createLinearGradient(0, 0, width, 0);
  horizontal.addColorStop(0, transparent);
  horizontal.addColorStop(0.05, opaque);
  horizontal.addColorStop(0.95, opaque);
  horizontal.addColorStop(1, transparent);
  ctx.fillStyle = horizontal;
  ctx.fillRect(0, 0, width, height);
  ctx.globalCompositeOperation = "source-over";
}

/**
 * 主线程图像加载辅助（用于场地图、UI 状态图标等非卡牌独立资源）：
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
  if (shouldUseAnonymousCrossOrigin(url)) {
    img.crossOrigin = "anonymous";
  }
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
 * - 支持 `webglcontextlost` / `webglcontextrestored` 快速清空重建与首帧程序化兜底。
 */
export class PixiCardTexturePool {
  private readonly allocator = new CardAtlasAllocator(ATLAS_MAX_PAGES);
  private readonly pages: AtlasPageResource[] = [];
  private readonly frontTextures = new Map<string, Texture>();
  // true 为可见卡面，false 为预热。解码完成后仍保持在途，直至实际提交。
  private readonly frontInFlight = new Map<string, boolean>();
  private readonly pendingFrontCommits = new Map<string, HTMLImageElement>();
  private uploadTile?: CanvasRenderingContext2D;
  private readonly failedFrontUrls = new Set<string>();

  private readonly sleeveTextures = new Map<string, Texture>();
  private readonly sleeveSources = new Map<string, CanvasSource>();
  private readonly sleeveInFlight = new Set<string>();
  private readonly failedSleeveUrls = new Set<string>();

  private readonly fieldTextures = {
    me: new Map<string, Texture>(),
    op: new Map<string, Texture>(),
  };
  private readonly fieldInFlight = new Map<
    string,
    Map<FieldSide, string | undefined>
  >();
  private readonly failedFieldUrls = new Set<string>();

  private readonly iconTextures = new Map<string, Texture>();
  private readonly iconSources = new Map<string, CanvasSource>();
  private readonly iconInFlight = new Set<string>();
  private readonly failedIconUrls = new Set<string>();

  private fallbackBack: { texture: Texture; source: CanvasSource };
  private fallbackFront: { texture: Texture; source: CanvasSource };
  private cardEffects?: ReturnType<typeof createCardEffectsAtlas>;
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

  getCardRimTexture(profile: CardRim): Texture {
    return (this.cardEffects ??= createCardEffectsAtlas()).rims.get(profile)!;
  }

  getDisabledFallbackTexture(): Texture {
    return (this.cardEffects ??= createCardEffectsAtlas()).disabled;
  }

  /** 在场景同步前分帧写入，保证本帧绘制用到的子纹理不会在提交过程中被淘汰。 */
  commitPendingFronts(getPinnedKeys: () => ReadonlySet<string>): boolean {
    const queue = this.pendingFrontCommits;
    if (!queue.size || this.disposed || this.contextLost) return false;
    const start = performance.now();
    const pinned = getPinnedKeys();
    let count = 0;
    for (const visible of [true, false]) {
      for (const [url, image] of queue) {
        if (this.frontInFlight.get(url) !== visible) continue;
        queue.delete(url);
        this.frontInFlight.delete(url);
        this.commitFrontTexture(url, image, pinned);
        if (
          ++count >= MAX_FRONT_COMMITS ||
          performance.now() - start >= FRONT_COMMIT_BUDGET_MS
        )
          return true;
      }
    }

    return count > 0;
  }

  get hasPendingFronts() {
    return this.pendingFrontCommits.size > 0;
  }

  flushUpdates(renderer?: Renderer): void {
    if (this.disposed || this.contextLost) return;
    for (const page of this.pages) {
      if (!page.dirtySlots.length) continue;
      if (!this.uploadSlots(page, renderer)) page.source.update();
      page.dirtySlots.length = 0;
    }
  }

  private uploadSlots(page: AtlasPageResource, renderer?: Renderer): boolean {
    if (
      !renderer ||
      !("gl" in renderer) ||
      page.dirtySlots.length > MAX_PARTIAL_UPLOADS
    )
      return false;
    try {
      const gl = renderer.gl;
      // Pixi v8 的 getGlSource 会隐式分配纹理。只接管已经整页初始化的 RGBA8 纹理。
      const gpu = page.source._gpuData?.[renderer.uid];
      if (
        !gl ||
        gl.isContextLost() ||
        !gpu ||
        !("texture" in gpu) ||
        !gpu.texture ||
        gpu.target !== gl.TEXTURE_2D ||
        gpu.format !== gl.RGBA ||
        gpu.type !== gl.UNSIGNED_BYTE ||
        gpu.width !== ATLAS_PAGE_SIZE ||
        gpu.height !== ATLAS_PAGE_SIZE ||
        !gl.isTexture(gpu.texture)
      )
        return false;
      if (!this.uploadTile) {
        const tile = document.createElement("canvas");
        tile.width = ATLAS_SLOT_WIDTH;
        tile.height = ATLAS_SLOT_HEIGHT;
        this.uploadTile = tile.getContext("2d") ?? undefined;
      }
      const tile = this.uploadTile;
      if (!tile || gl.getError() !== gl.NO_ERROR) return false;
      const binding = gl.getParameter(
        gl.TEXTURE_BINDING_2D,
      ) as WebGLTexture | null;
      const premultiply = gl.getParameter(
        gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
      ) as boolean;
      const flip = gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL) as boolean;
      try {
        gl.bindTexture(gl.TEXTURE_2D, gpu.texture);
        gl.pixelStorei(
          gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
          Number(page.source.alphaMode === "premultiply-alpha-on-upload"),
        );
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
        for (const { x, y, width, height } of page.dirtySlots) {
          tile.drawImage(page.canvas, x, y, width, height, 0, 0, width, height);
          gl.texSubImage2D(
            gl.TEXTURE_2D,
            0,
            x,
            y,
            gl.RGBA,
            gl.UNSIGNED_BYTE,
            tile.canvas,
          );
        }
        return gl.getError() === gl.NO_ERROR && !gl.isContextLost();
      } finally {
        gl.bindTexture(gl.TEXTURE_2D, binding);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, Number(premultiply));
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, Number(flip));
      }
    } catch {
      return false;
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

    return (
      this.sleeveTextures.get(url) ??
      this.sleeveTextures.get(defaultUrl) ??
      this.fallbackBack.texture
    );
  }

  /**
   * 提前预热正面卡图纹理（发现已知卡号的手牌/场上卡/表侧额外卡时立即调用，无需等待翻面过半）。
   */
  preloadFrontTexture(url: string): void {
    void this.getFrontTexture(url, false);
  }

  /** 可见正面优先于牌堆和背面预热。已在途的请求可在翻面时原地提级。 */
  getFrontTexture(url: string, visible = true): Texture | null {
    if (!url) return null;
    const cached = this.frontTextures.get(url);
    if (cached) {
      this.allocator.touch(url);
      return cached;
    }

    if (this.contextLost || this.disposed) return null;
    const pending = this.frontInFlight.get(url);
    if (pending !== undefined) {
      if (visible && !pending) this.frontInFlight.set(url, true);
      return null;
    }
    if (this.failedFrontUrls.has(url)) {
      if (!cardImageRegistry.isReady(url)) return null;
      this.failedFrontUrls.delete(url);
    }
    this.requestFrontTexture(url, visible);
    return null;
  }

  /** 获取已按半场方向羽化的场地图。只有主图失败才请求备用图。 */
  getFieldTexture(
    primaryUrl: string,
    fallbackUrl?: string,
    side: FieldSide = "me",
  ): Texture | null {
    const textures = this.fieldTextures[side];
    const cachedPrimary = textures.get(primaryUrl);
    if (cachedPrimary) return cachedPrimary;
    if (!this.contextLost && !this.disposed) {
      if (!this.failedFieldUrls.has(primaryUrl)) {
        this.requestFieldTexture(primaryUrl, side, fallbackUrl);
      } else if (fallbackUrl && fallbackUrl !== primaryUrl) {
        this.requestFieldTexture(fallbackUrl, side);
      }
    }
    return (
      textures.get(primaryUrl) ??
      (fallbackUrl && this.failedFieldUrls.has(primaryUrl)
        ? textures.get(fallbackUrl)
        : null) ??
      null
    );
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
    this.pendingFrontCommits.clear();
    this.sleeveInFlight.clear();
    this.fieldInFlight.clear();
    this.iconInFlight.clear();
  }

  /**
   * WebGL 上下文恢复自愈（目标 < 80ms）：
   * 立即销毁旧 GPU 纹理并重建空图集槽与程序化保底卡背/正面底板，释放首帧渲染后从全局保活池 0ms 回填场上卡图。
   */
  handleContextRestored(): void {
    this.destroyGpuResourcesOnly();
    this.allocator.reset();
    this.failedFrontUrls.clear();
    this.failedSleeveUrls.clear();
    this.failedFieldUrls.clear();
    this.failedIconUrls.clear();
    this.frontInFlight.clear();
    this.pendingFrontCommits.clear();
    this.sleeveInFlight.clear();
    this.fieldInFlight.clear();
    this.iconInFlight.clear();
    this.fallbackBack = createFallbackBackTexture();
    this.fallbackFront = createFallbackFrontTexture();
    this.contextLost = false;
    this.generation += 1;
    this.requestSleeveTexture(getCardImgUrl(0, true));
    this.onTextureReady?.();
  }

  /** 卸载舞台时彻底释放全部离屏 Canvas 与 GPU 纹理显存（保留全局 cardImageRegistry 内存保活池供后续对局与组卡复用）。 */
  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation += 1;
    this.frontInFlight.clear();
    this.pendingFrontCommits.clear();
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
      this.pages.push({ canvas, ctx, source, dirtySlots: [] });
    }
    return this.pages[pageIndex];
  }

  private commitFrontTexture(
    url: string,
    image: HTMLImageElement,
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
    const { x, y, width, height } = alloc.record;
    const scale = Math.min(
      width / image.naturalWidth,
      height / image.naturalHeight,
    );
    const w = image.naturalWidth * scale;
    const h = image.naturalHeight * scale;
    page.ctx.fillStyle = "#313746";
    page.ctx.fillRect(x, y, width, height);
    page.ctx.drawImage(image, x + (width - w) / 2, y + (height - h) / 2, w, h);
    page.dirtySlots.push(alloc.record);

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
    return subTex;
  }

  private requestFrontTexture(url: string, visible: boolean) {
    if (typeof Image !== "function") {
      this.recordFailure(this.failedFrontUrls, url);
      return;
    }
    const generation = this.generation;
    const { immediate, promise } = cardImageRegistry.acquireSyncOrLoad(url, {
      priority: "high",
    });
    this.frontInFlight.set(url, visible);
    const enqueue = (image?: HTMLImageElement) => {
      if (generation !== this.generation || this.contextLost || this.disposed)
        return;
      if (!image?.naturalWidth || !image.naturalHeight) {
        this.frontInFlight.delete(url);
        this.recordFailure(this.failedFrontUrls, url);
        return;
      }
      this.pendingFrontCommits.set(url, image);
      if (this.pendingFrontCommits.size === 1) this.onTextureReady?.();
    };
    if (immediate) enqueue(immediate);
    else promise.then(enqueue, () => enqueue());
  }

  private requestSleeveTexture(url: string): void {
    if (!url || this.sleeveInFlight.has(url) || this.sleeveTextures.has(url)) {
      return;
    }
    const reqGen = this.generation;
    const commitSleeve = (image: HTMLImageElement) => {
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
    };

    const { immediate, promise } = cardImageRegistry.acquireSyncOrLoad(url, {
      priority: "high",
    });
    if (immediate) {
      commitSleeve(immediate);
      return;
    }

    this.sleeveInFlight.add(url);
    promise.then(
      (image) => {
        this.sleeveInFlight.delete(url);
        commitSleeve(image);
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

  private requestFieldTexture(
    url: string,
    side: FieldSide,
    fallbackUrl?: string,
  ): void {
    if (
      !url ||
      this.failedFieldUrls.has(url) ||
      this.fieldTextures[side].has(url)
    )
      return;
    const existing = this.fieldInFlight.get(url);
    if (existing) {
      existing.set(side, fallbackUrl ?? existing.get(side));
      return;
    }
    const reqGen = this.generation;
    const requests = new Map([[side, fallbackUrl]]);
    this.fieldInFlight.set(url, requests);

    loadImageElement(
      url,
      (image) => {
        if (this.disposed || this.contextLost || reqGen !== this.generation) {
          return;
        }
        this.fieldInFlight.delete(url);
        const srcW = image.naturalWidth || 1024;
        const srcH = image.naturalHeight || 512;
        const canvasW = Math.min(1024, Math.max(256, srcW));
        const canvasH = Math.max(
          1,
          Math.round(canvasW / FIELD_ART_TARGET_ASPECT),
        );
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
        for (const side of requests.keys()) {
          const canvas = document.createElement("canvas");
          canvas.width = canvasW;
          canvas.height = canvasH;
          const ctx = canvas.getContext("2d");
          if (!ctx) continue;
          ctx.drawImage(image, sx, sy, sw, sh, 0, 0, canvasW, canvasH);
          featherFieldArtwork(ctx, canvasW, canvasH, side);
          const source = new CanvasSource({
            resource: canvas,
            scaleMode: "linear",
            autoGenerateMipmaps: false,
          });
          this.fieldTextures[side].set(url, new Texture({ source }));
        }
        this.onTextureReady?.();
      },
      () => {
        if (reqGen === this.generation) {
          this.fieldInFlight.delete(url);
          this.recordFailure(this.failedFieldUrls, url);
          for (const [side, fallback] of requests) {
            if (fallback && fallback !== url) {
              this.requestFieldTexture(fallback, side);
            }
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
    this.uploadTile = undefined;

    for (const tex of this.sleeveTextures.values()) {
      tex.destroy(false);
    }
    this.sleeveTextures.clear();
    for (const src of this.sleeveSources.values()) {
      src.destroy();
    }
    this.sleeveSources.clear();

    for (const textures of [this.fieldTextures.me, this.fieldTextures.op]) {
      for (const tex of textures.values()) tex.destroy(true);
      textures.clear();
    }

    if (this.cardEffects) {
      for (const rim of this.cardEffects.rims.values()) rim.destroy(false);
      this.cardEffects.disabled.destroy(false);
      this.cardEffects.source.destroy();
      this.cardEffects = undefined;
    }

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
