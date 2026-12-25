export type MatRendererMode = "webgl" | "dom";

/** 本地存储中覆盖决斗盘渲染模式的键名。 */
export const MAT_RENDERER_STORAGE_KEY = "__neos_mat_renderer__";

export interface ResolveMatRendererOptions {
  search?: string;
  storage?: Pick<Storage, "getItem"> | null;
  hasWebGL?: () => boolean;
}

let cachedWebGLSupport: boolean | null = null;

/** 规范化用户通过 URL 参数或 localStorage 传入的渲染器名称。 */
export function normalizeMatRendererMode(
  raw: string | null | undefined,
): MatRendererMode | null {
  if (!raw) return null;
  const value = raw.trim().toLowerCase();
  if (value === "webgl" || value === "pixi") return "webgl";
  if (value === "dom") return "dom";
  return null;
}

/**
 * 解析显式指定的渲染器覆盖值：
 * 1. 优先读取 URL 查询参数 `?renderer=webgl|dom`；
 * 2. 其次读取 `localStorage` 中的 `__neos_mat_renderer__`。
 */
export function parseMatRendererOverride(
  search?: string,
  storage?: Pick<Storage, "getItem"> | null,
): MatRendererMode | null {
  const queryString =
    search !== undefined
      ? search
      : typeof window !== "undefined"
      ? window.location.search
      : "";
  if (queryString) {
    try {
      const params = new URLSearchParams(queryString);
      const fromQuery = normalizeMatRendererMode(params.get("renderer"));
      if (fromQuery) return fromQuery;
    } catch {
      // 忽略异常查询串，继续尝试本地存储。
    }
  }

  const targetStorage =
    storage !== undefined
      ? storage
      : typeof window !== "undefined"
      ? window.localStorage
      : null;
  if (targetStorage) {
    try {
      const fromStorage = normalizeMatRendererMode(
        targetStorage.getItem(MAT_RENDERER_STORAGE_KEY),
      );
      if (fromStorage) return fromStorage;
    } catch {
      // 隐私模式下读取 localStorage 可能抛异常，静默忽略。
    }
  }

  return null;
}

/** 检测当前浏览器环境是否支持 WebGL2 或 WebGL1 上下文，并释放探针上下文避免占用槽位。 */
export function detectWebGLSupport(): boolean {
  if (cachedWebGLSupport !== null) return cachedWebGLSupport;
  if (typeof document === "undefined") return false;
  try {
    const canvas = document.createElement("canvas");
    const attrs: WebGLContextAttributes = {
      alpha: true,
      antialias: true,
      failIfMajorPerformanceCaveat: false,
    };
    const gl =
      canvas.getContext("webgl2", attrs) ??
      canvas.getContext("webgl", attrs) ??
      canvas.getContext("experimental-webgl", attrs);
    if (!gl) {
      cachedWebGLSupport = false;
      return false;
    }
    const loseExt = (
      gl as WebGLRenderingContext | WebGL2RenderingContext
    ).getExtension?.("WEBGL_lose_context");
    loseExt?.loseContext();
    cachedWebGLSupport = true;
    return true;
  } catch {
    cachedWebGLSupport = false;
    return false;
  }
}

/**
 * 解析当前决斗盘最终生效的渲染模式：
 * - 显式指定 `dom` 时直接使用 DOM 模式；
 * - 默认优先 `webgl`，若环境不支持 WebGL 则平滑自动降级至 `dom`。
 */
export function resolveMatRendererMode(
  options: ResolveMatRendererOptions = {},
): MatRendererMode {
  const override = parseMatRendererOverride(options.search, options.storage);
  if (override === "dom") return "dom";
  const checkWebGL = options.hasWebGL ?? detectWebGLSupport;
  return checkWebGL() ? "webgl" : "dom";
}

/** 仅供测试清理缓存的辅助方法。 */
export function resetWebGLSupportCache(): void {
  cachedWebGLSupport = null;
}
