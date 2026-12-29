import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  applyGlassTier,
  GLASS_TIER_STORAGE_KEY,
  type GlassEnvironment,
  type GlassTierPreference,
  initGlassTier,
  isGlassTierPreference,
  readGlassTierPreference,
  resolveAutoGlassTier,
  resolveEffectiveGlassTier,
  setGlassTierPreference,
  subscribeGlassTier,
  writeGlassTierPreference,
} from "../../src/infra/glassTier.ts";
import {
  createNativeOverlayInstance,
  mapOverflowBehavior,
} from "../../src/ui/Shared/Scrollbar/nativeAdapter.ts";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.map.set(key, value);
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
}

test("纯触屏手机、极低配桌面、减少透明或不支持 backdrop-filter 自动命中 baked 档", () => {
  const standardDesktop: GlassEnvironment = {
    coarsePointer: false,
    finePointer: true,
    reducedTransparency: false,
    deviceMemory: 8,
    hardwareConcurrency: 8,
    supportsBackdropFilter: true,
  };

  assert.equal(resolveAutoGlassTier(standardDesktop), "full");
  // 纯触屏移动设备（coarsePointer 为 true 且 finePointer 为 false 或未提供）
  assert.equal(
    resolveAutoGlassTier({
      ...standardDesktop,
      coarsePointer: true,
      finePointer: false,
    }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: true,
      reducedTransparency: false,
      deviceMemory: 8,
      hardwareConcurrency: 8,
      supportsBackdropFilter: true,
    }),
    "baked",
  );
  // 开启系统减少透明度或浏览器不支持 backdrop-filter
  assert.equal(
    resolveAutoGlassTier({ ...standardDesktop, reducedTransparency: true }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({ ...standardDesktop, supportsBackdropFilter: false }),
    "baked",
  );
  // 明确极低配桌面（内存 <= 2GB 或核心数 <= 2 核）
  assert.equal(
    resolveAutoGlassTier({ ...standardDesktop, deviceMemory: 2 }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({ ...standardDesktop, deviceMemory: 1 }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({ ...standardDesktop, hardwareConcurrency: 2 }),
    "baked",
  );
});

test("明确双低配桌面命中 lite 档，带触控屏笔记本与常规桌面默认保持 full 档", () => {
  // 明确双低配（deviceMemory <= 4 且 hardwareConcurrency <= 4，均高于极低配阈值 2）
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: false,
      finePointer: true,
      reducedTransparency: false,
      deviceMemory: 4,
      hardwareConcurrency: 4,
      supportsBackdropFilter: true,
    }),
    "lite",
  );
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: true,
      finePointer: true,
      reducedTransparency: false,
      deviceMemory: 4,
      hardwareConcurrency: 4,
      supportsBackdropFilter: true,
    }),
    "lite",
  );

  // 带触控屏笔记本 / 随航 / 数位板（coarsePointer: true 且 finePointer: true）保持 full
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: true,
      finePointer: true,
      reducedTransparency: false,
      deviceMemory: 8,
      hardwareConcurrency: 8,
      supportsBackdropFilter: true,
    }),
    "full",
  );
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: true,
      finePointer: true,
      reducedTransparency: false,
      deviceMemory: undefined,
      hardwareConcurrency: 8,
      supportsBackdropFilter: true,
    }),
    "full",
  );

  // Chrome 指纹保护常见的 4GB / 8 核常规桌面与 8GB / 4 核桌面均保持 full
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: false,
      finePointer: true,
      reducedTransparency: false,
      deviceMemory: 4,
      hardwareConcurrency: 8,
      supportsBackdropFilter: true,
    }),
    "full",
  );
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: false,
      finePointer: true,
      reducedTransparency: false,
      deviceMemory: 8,
      hardwareConcurrency: 4,
      supportsBackdropFilter: true,
    }),
    "full",
  );

  // 6 核 Mac/PC 桌面与未暴露 deviceMemory 的 Safari/Firefox 桌面均保持 full
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: false,
      finePointer: true,
      reducedTransparency: false,
      deviceMemory: 8,
      hardwareConcurrency: 6,
      supportsBackdropFilter: true,
    }),
    "full",
  );
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: false,
      finePointer: true,
      reducedTransparency: false,
      deviceMemory: undefined,
      hardwareConcurrency: 4,
      supportsBackdropFilter: true,
    }),
    "full",
  );
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: false,
      reducedTransparency: false,
      deviceMemory: undefined,
      hardwareConcurrency: undefined,
      supportsBackdropFilter: true,
    }),
    "full",
  );
});

test("用户手动覆写偏好优先于硬件自动探测", () => {
  const mobileEnv: GlassEnvironment = {
    coarsePointer: true,
    reducedTransparency: false,
    deviceMemory: 4,
    hardwareConcurrency: 4,
    supportsBackdropFilter: true,
  };

  assert.equal(resolveEffectiveGlassTier("auto", mobileEnv), "baked");
  assert.equal(resolveEffectiveGlassTier("lite", mobileEnv), "lite");
  assert.equal(resolveEffectiveGlassTier("full", mobileEnv), "full");
  assert.equal(resolveEffectiveGlassTier("baked", mobileEnv), "baked");
});

test("偏好读写会校验合法值并在切回 auto 时清理存储键", () => {
  const storage = new MemoryStorage();
  assert.equal(readGlassTierPreference(storage), "auto");

  storage.setItem(GLASS_TIER_STORAGE_KEY, "invalid-tier");
  assert.equal(isGlassTierPreference("invalid-tier"), false);
  assert.equal(readGlassTierPreference(storage), "auto");

  for (const pref of ["baked", "lite", "full"] as GlassTierPreference[]) {
    writeGlassTierPreference(pref, storage);
    assert.equal(storage.getItem(GLASS_TIER_STORAGE_KEY), pref);
    assert.equal(readGlassTierPreference(storage), pref);
  }

  writeGlassTierPreference("auto", storage);
  assert.equal(storage.getItem(GLASS_TIER_STORAGE_KEY), null);
  assert.equal(readGlassTierPreference(storage), "auto");
});

test("applyGlassTier 正确写入 data-neos-glass 属性与三张预烘焙模糊背景图变量", () => {
  const props = new Map<string, string>();
  const fakeRoot = {
    dataset: {} as Record<string, string>,
    style: {
      setProperty(name: string, value: string) {
        props.set(name, value);
      },
    },
  } as unknown as HTMLElement;

  applyGlassTier("baked", "/cdn/neos-assets/", fakeRoot);
  assert.equal(fakeRoot.dataset.neosGlass, "baked");
  assert.equal(
    props.get("--arena-art-baked"),
    'url("/cdn/neos-assets/baked-blur/duel-academy.webp")',
  );
  assert.equal(
    props.get("--duel-arena-baked"),
    'url("/cdn/neos-assets/baked-blur/duel-arena.webp")',
  );
  assert.equal(
    props.get("--neos-arrival-baked"),
    'url("/cdn/neos-assets/baked-blur/neos-arrival.webp")',
  );
});

test("initGlassTier 与 setGlassTierPreference 在 DOM 环境中联动更新并触发订阅通知", (t) => {
  const storage = new MemoryStorage();
  const props = new Map<string, string>();
  const fakeRoot = {
    dataset: {} as Record<string, string>,
    style: {
      setProperty(name: string, value: string) {
        props.set(name, value);
      },
    },
  };
  let coarseMatches = true;
  let fineMatches = false;
  const mediaListeners = new Map<string, Set<() => void>>();

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origLocalStorage = globalThis.localStorage;
  const origNavigator = globalThis.navigator;

  t.after(() => {
    setGlassTierPreference("auto");
    if (origWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else
      Object.defineProperty(globalThis, "window", {
        value: origWindow,
        configurable: true,
      });
    if (origDocument === undefined)
      Reflect.deleteProperty(globalThis, "document");
    else
      Object.defineProperty(globalThis, "document", {
        value: origDocument,
        configurable: true,
      });
    if (origLocalStorage === undefined)
      Reflect.deleteProperty(globalThis, "localStorage");
    else
      Object.defineProperty(globalThis, "localStorage", {
        value: origLocalStorage,
        configurable: true,
      });
    if (origNavigator === undefined)
      Reflect.deleteProperty(globalThis, "navigator");
    else
      Object.defineProperty(globalThis, "navigator", {
        value: origNavigator,
        configurable: true,
      });
  });

  Object.defineProperty(globalThis, "navigator", {
    value: { deviceMemory: 8, hardwareConcurrency: 8 },
    configurable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: { documentElement: fakeRoot },
    configurable: true,
  });
  Object.defineProperty(globalThis, "window", {
    value: {
      matchMedia(query: string) {
        let listeners = mediaListeners.get(query);
        if (!listeners) {
          listeners = new Set();
          mediaListeners.set(query, listeners);
        }
        return {
          get matches() {
            if (query === "(any-pointer: coarse)") return coarseMatches;
            if (query === "(pointer: fine)") return fineMatches;
            return false;
          },
          addEventListener(_type: string, cb: () => void) {
            listeners?.add(cb);
          },
          removeEventListener(_type: string, cb: () => void) {
            listeners?.delete(cb);
          },
        };
      },
    },
    configurable: true,
  });

  let notifications = 0;
  const unsubscribe = subscribeGlassTier(() => {
    notifications += 1;
  });
  t.after(unsubscribe);

  // 纯触屏设备（coarse=true, fine=false）初始自动命中 baked
  const initial = initGlassTier({ assetsPath: "/neos-assets" });
  assert.equal(initial, "baked");
  assert.equal(fakeRoot.dataset.neosGlass, "baked");

  // 接入鼠标/触控板变为混合指针设备（coarse=true, fine=true）时自动升级为 full
  fineMatches = true;
  for (const listener of mediaListeners.get("(pointer: fine)") ?? []) {
    listener();
  }
  assert.equal(fakeRoot.dataset.neosGlass, "full");

  const forced = setGlassTierPreference("lite");
  assert.equal(forced, "lite");
  assert.equal(fakeRoot.dataset.neosGlass, "lite");
  assert.equal(storage.getItem(GLASS_TIER_STORAGE_KEY), "lite");
  assert.ok(notifications >= 2);

  coarseMatches = false;
  setGlassTierPreference("auto");
  assert.equal(fakeRoot.dataset.neosGlass, "full");
  assert.equal(storage.getItem(GLASS_TIER_STORAGE_KEY), null);
});

test("移动端原生滚动条适配器保持 overflow 映射与 OverlayScrollbars 实例 API 等价", () => {
  assert.equal(mapOverflowBehavior("hidden"), "hidden");
  assert.equal(mapOverflowBehavior("scroll"), "auto");
  assert.equal(mapOverflowBehavior("visible-scroll"), "auto");
  assert.equal(mapOverflowBehavior("visible"), "visible");
  assert.equal(mapOverflowBehavior(undefined), "auto");

  const viewport = {
    scrollTop: 0,
    scrollHeight: 600,
    clientHeight: 200,
    scrollWidth: 300,
    clientWidth: 300,
  } as unknown as HTMLDivElement;
  const content = {} as HTMLDivElement;

  const instance = createNativeOverlayInstance(viewport, content);
  assert.equal(instance.update(), false);
  assert.equal(instance.elements().viewport, viewport);
  assert.equal(instance.elements().content, content);
  assert.equal(instance.state().hasOverflow.y, true);
  assert.equal(instance.state().hasOverflow.x, false);

  instance.elements().viewport.scrollTop =
    instance.elements().viewport.scrollHeight;
  assert.equal(viewport.scrollTop, 600);
});

function readWebpDimensions(filePath: string): {
  width: number;
  height: number;
} {
  const data = readFileSync(filePath);
  assert.equal(data.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(data.subarray(8, 12).toString("ascii"), "WEBP");
  const chunk = data.subarray(12, 16).toString("ascii");
  if (chunk === "VP8X") {
    return {
      width: 1 + data.readUIntLE(24, 3),
      height: 1 + data.readUIntLE(27, 3),
    };
  }
  if (chunk === "VP8 ") {
    return {
      width: data.readUInt16LE(26) & 0x3fff,
      height: data.readUInt16LE(28) & 0x3fff,
    };
  }
  if (chunk === "VP8L") {
    const bits = data.readUInt32LE(21);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }
  throw new Error(`未知 WebP 块类型: ${chunk}`);
}

test("预烘焙模糊背景图全部存在且体积小于 3KB，所有卡套均不超 256×373 上限", () => {
  const root = process.cwd();
  const bakedDir = path.join(root, "neos-assets", "baked-blur");
  for (const file of [
    "duel-academy.webp",
    "duel-arena.webp",
    "neos-arrival.webp",
  ]) {
    const fullPath = path.join(bakedDir, file);
    const size = statSync(fullPath).size;
    const dims = readWebpDimensions(fullPath);
    assert.ok(size > 0 && size < 3072, `${file} 体积超标: ${size}B`);
    assert.deepEqual(dims, { width: 160, height: 90 });
  }

  const sleevesDir = path.join(root, "neos-assets", "sleeves");
  const sleeves = readdirSync(sleevesDir).filter((name) =>
    name.endsWith(".webp"),
  );
  assert.ok(sleeves.length >= 256);
  for (const name of sleeves) {
    const dims = readWebpDimensions(path.join(sleevesDir, name));
    assert.ok(
      dims.width <= 256 && dims.height <= 373,
      `卡套 ${name} 尺寸超标: ${dims.width}x${dims.height}`,
    );
  }
});

test("controls.scss 保持 baked 与 lite 分离且 Scrollbar 区分主指针 fine", () => {
  const root = process.cwd();
  const controlsScss = readFileSync(
    path.join(root, "src", "styles", "controls.scss"),
    "utf8",
  );
  assert.doesNotMatch(
    controlsScss,
    /html\[data-neos-glass="baked"\],\s*html\[data-neos-glass="lite"\]/,
  );
  const liteBlockMatch = controlsScss.match(
    /html\[data-neos-glass="lite"\]\s*\{[\s\S]*$/,
  );
  assert.ok(liteBlockMatch, '应定义独立的 html[data-neos-glass="lite"] 样式块');
  assert.match(liteBlockMatch[0], /--neos-pane-backdrop:\s*blur\(8px\)/);
  assert.doesNotMatch(liteBlockMatch[0], /saturate\(/);

  const scrollbarTsx = readFileSync(
    path.join(root, "src", "ui", "Shared", "Scrollbar", "index.tsx"),
    "utf8",
  );
  assert.match(scrollbarTsx, /\(any-pointer:\s*coarse\)/);
  assert.match(scrollbarTsx, /\(pointer:\s*fine\)/);
  assert.match(scrollbarTsx, /coarsePointer\s*&&\s*!finePointer/);
});
