/** 磨砂画质实际生效档位：baked（零实时模糊）/ lite（仅顶层弹窗菜单）/ full（桌面完整实时模糊）。 */
export type GlassTier = "baked" | "lite" | "full";

/** 用户可选的磨砂画质偏好：auto 表示按设备硬件能力自动判定。 */
export type GlassTierPreference = "auto" | GlassTier;

/** 硬件与浏览器显示能力快照，供纯函数探测与单元测试注入。 */
export interface GlassEnvironment {
  coarsePointer: boolean;
  reducedTransparency: boolean;
  deviceMemory?: number;
  hardwareConcurrency?: number;
  supportsBackdropFilter?: boolean;
}

export interface GlassTierSnapshot {
  preference: GlassTierPreference;
  effective: GlassTier;
  autoTier: GlassTier;
}

export interface InitGlassTierOptions {
  assetsPath?: string;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const GLASS_TIER_STORAGE_KEY = "__neos_glass_tier__";
export const DEFAULT_ASSETS_PATH = "/neos-assets";

const VALID_PREFERENCES: ReadonlySet<GlassTierPreference> = new Set([
  "auto",
  "baked",
  "lite",
  "full",
]);

const COARSE_POINTER_QUERY = "(any-pointer: coarse)";
const REDUCED_TRANSPARENCY_QUERY = "(prefers-reduced-transparency: reduce)";

export function isGlassTierPreference(
  value: unknown,
): value is GlassTierPreference {
  return (
    typeof value === "string" &&
    VALID_PREFERENCES.has(value as GlassTierPreference)
  );
}

/**
 * 按设备指针类型、系统减透明偏好与内存/核心数判定默认磨砂档位。
 *
 * - 触屏设备、低内存（<= 4GB）、低核数（<= 4 核）、系统开启减少透明度或不支持 backdrop-filter：
 *   统一走 baked 零实时模糊档，避免移动端 GPU 逐帧全屏回读重采样。
 * - 桌面中配（5~6 核或 4~6GB 内存）：走 lite 均衡档，仅顶层弹窗/菜单启用轻量模糊。
 * - 桌面高配（其余非触屏桌面环境）：走 full 完整实时磨砂档。
 */
export function resolveAutoGlassTier(env: GlassEnvironment): GlassTier {
  if (env.supportsBackdropFilter === false) return "baked";
  if (env.coarsePointer || env.reducedTransparency) return "baked";
  if (
    typeof env.deviceMemory === "number" &&
    Number.isFinite(env.deviceMemory) &&
    env.deviceMemory > 0 &&
    env.deviceMemory <= 4
  ) {
    return "baked";
  }
  if (
    typeof env.hardwareConcurrency === "number" &&
    Number.isFinite(env.hardwareConcurrency) &&
    env.hardwareConcurrency > 0 &&
    env.hardwareConcurrency <= 4
  ) {
    return "baked";
  }
  if (
    (typeof env.deviceMemory === "number" &&
      Number.isFinite(env.deviceMemory) &&
      env.deviceMemory > 4 &&
      env.deviceMemory <= 6) ||
    (typeof env.hardwareConcurrency === "number" &&
      Number.isFinite(env.hardwareConcurrency) &&
      env.hardwareConcurrency > 4 &&
      env.hardwareConcurrency <= 6)
  ) {
    return "lite";
  }
  return "full";
}

/** 结合用户覆写偏好与硬件探测结果，解析最终生效档位。 */
export function resolveEffectiveGlassTier(
  preference: GlassTierPreference,
  env: GlassEnvironment,
): GlassTier {
  return preference === "auto" ? resolveAutoGlassTier(env) : preference;
}

function getDefaultStorage(): StorageLike | undefined {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
}

export function readGlassTierPreference(
  storage: StorageLike | undefined = getDefaultStorage(),
): GlassTierPreference {
  if (!storage) return "auto";
  try {
    const raw = storage.getItem(GLASS_TIER_STORAGE_KEY);
    return isGlassTierPreference(raw) ? raw : "auto";
  } catch {
    return "auto";
  }
}

export function writeGlassTierPreference(
  preference: GlassTierPreference,
  storage: StorageLike | undefined = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    if (preference === "auto") {
      storage.removeItem(GLASS_TIER_STORAGE_KEY);
    } else {
      storage.setItem(GLASS_TIER_STORAGE_KEY, preference);
    }
  } catch {
    // 隐私模式或存储受限时忽略持久化异常，保证当前会话仍生效。
  }
}

function safeMatchMedia(query: string): MediaQueryList | undefined {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return undefined;
  }
  try {
    return window.matchMedia(query);
  } catch {
    return undefined;
  }
}

/** 读取当前浏览器运行时的硬件与媒体查询能力。 */
export function detectGlassEnvironment(): GlassEnvironment {
  const nav =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { deviceMemory?: number })
      : undefined;
  const supportsBackdropFilter =
    typeof CSS !== "undefined" && typeof CSS.supports === "function"
      ? CSS.supports("backdrop-filter", "blur(1px)") ||
        CSS.supports("-webkit-backdrop-filter", "blur(1px)")
      : true;

  return {
    coarsePointer: safeMatchMedia(COARSE_POINTER_QUERY)?.matches ?? false,
    reducedTransparency:
      safeMatchMedia(REDUCED_TRANSPARENCY_QUERY)?.matches ?? false,
    deviceMemory: nav?.deviceMemory,
    hardwareConcurrency: nav?.hardwareConcurrency,
    supportsBackdropFilter,
  };
}

/** 将生效档位与预烘焙模糊背景图变量同步写入根元素。 */
export function applyGlassTier(
  tier: GlassTier,
  assetsPath: string = DEFAULT_ASSETS_PATH,
  rootElement: HTMLElement | undefined = typeof document !== "undefined"
    ? document.documentElement
    : undefined,
): void {
  if (!rootElement) return;
  rootElement.dataset.neosGlass = tier;
  const base = assetsPath.replace(/\/+$/, "");
  rootElement.style.setProperty(
    "--arena-art-baked",
    `url("${base}/baked-blur/duel-academy.webp")`,
  );
  rootElement.style.setProperty(
    "--duel-arena-baked",
    `url("${base}/baked-blur/duel-arena.webp")`,
  );
  rootElement.style.setProperty(
    "--neos-arrival-baked",
    `url("${base}/baked-blur/neos-arrival.webp")`,
  );
}

const listeners = new Set<() => void>();
let initialized = false;
let configuredAssetsPath = DEFAULT_ASSETS_PATH;
let currentSnapshot: GlassTierSnapshot = {
  preference: "auto",
  effective: "full",
  autoTier: "full",
};

function notifyListeners() {
  for (const listener of listeners) listener();
}

function syncGlassTier(preferenceOverride?: GlassTierPreference): GlassTier {
  const env = detectGlassEnvironment();
  const autoTier = resolveAutoGlassTier(env);
  const preference = preferenceOverride ?? readGlassTierPreference();
  const effective = resolveEffectiveGlassTier(preference, env);
  const changed =
    currentSnapshot.preference !== preference ||
    currentSnapshot.effective !== effective ||
    currentSnapshot.autoTier !== autoTier;

  if (changed) {
    currentSnapshot = { preference, effective, autoTier };
  }
  applyGlassTier(effective, configuredAssetsPath);
  if (changed) notifyListeners();
  return effective;
}

/**
 * 初始化全局磨砂画质分级，并监听触屏与减透明偏好变化。
 * 可重复调用，媒体查询监听只注册一次。
 */
export function initGlassTier(options?: InitGlassTierOptions): GlassTier {
  if (options?.assetsPath) {
    configuredAssetsPath = options.assetsPath;
  }
  const effective = syncGlassTier();
  if (!initialized) {
    initialized = true;
    const onMediaChange = () => {
      syncGlassTier();
    };
    const coarse = safeMatchMedia(COARSE_POINTER_QUERY);
    const reduced = safeMatchMedia(REDUCED_TRANSPARENCY_QUERY);
    coarse?.addEventListener?.("change", onMediaChange);
    reduced?.addEventListener?.("change", onMediaChange);
  }
  return effective;
}

/** 获取当前磨砂画质状态快照（可直接配合 React useSyncExternalStore）。 */
export function getGlassTierSnapshot(): GlassTierSnapshot {
  return currentSnapshot;
}

/** 更新用户磨砂画质偏好并立即应用到页面。 */
export function setGlassTierPreference(
  preference: GlassTierPreference,
): GlassTier {
  writeGlassTierPreference(preference);
  return syncGlassTier(preference);
}

/** 订阅磨砂画质状态变化。 */
export function subscribeGlassTier(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
