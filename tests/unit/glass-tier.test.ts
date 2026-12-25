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

test("触屏、低内存、低核数、减少透明或不支持 backdrop-filter 自动命中 baked 档", () => {
  const highEndDesktop: GlassEnvironment = {
    coarsePointer: false,
    reducedTransparency: false,
    deviceMemory: 8,
    hardwareConcurrency: 12,
    supportsBackdropFilter: true,
  };

  assert.equal(resolveAutoGlassTier(highEndDesktop), "full");
  assert.equal(
    resolveAutoGlassTier({ ...highEndDesktop, coarsePointer: true }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({ ...highEndDesktop, reducedTransparency: true }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({ ...highEndDesktop, deviceMemory: 4 }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({ ...highEndDesktop, deviceMemory: 2 }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({ ...highEndDesktop, hardwareConcurrency: 4 }),
    "baked",
  );
  assert.equal(
    resolveAutoGlassTier({ ...highEndDesktop, supportsBackdropFilter: false }),
    "baked",
  );
});

test("中配桌面自动命中 lite 均衡档，高配桌面与未知内存环境保留 full 档", () => {
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: false,
      reducedTransparency: false,
      deviceMemory: 8,
      hardwareConcurrency: 6,
      supportsBackdropFilter: true,
    }),
    "lite",
  );
  assert.equal(
    resolveAutoGlassTier({
      coarsePointer: false,
      reducedTransparency: false,
      deviceMemory: undefined,
      hardwareConcurrency: 8,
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
  const mediaListeners = new Map<string, Set<() => void>>();

  const origWindow = globalThis.window;
  const origDocument = globalThis.document;
  const origLocalStorage = globalThis.localStorage;

  t.after(() => {
    setGlassTierPreference("auto");
    if (origWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true });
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
            return query === "(any-pointer: coarse)" ? coarseMatches : false;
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

  const initial = initGlassTier({ assetsPath: "/neos-assets" });
  assert.equal(initial, "baked");
  assert.equal(fakeRoot.dataset.neosGlass, "baked");

  const forced = setGlassTierPreference("lite");
  assert.equal(forced, "lite");
  assert.equal(fakeRoot.dataset.neosGlass, "lite");
  assert.equal(storage.getItem(GLASS_TIER_STORAGE_KEY), "lite");
  assert.ok(notifications >= 1);

  coarseMatches = false;
  setGlassTierPreference("auto");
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

  instance.elements().viewport.scrollTop = instance.elements().viewport.scrollHeight;
  assert.equal(viewport.scrollTop, 600);
});

function readWebpDimensions(filePath: string): { width: number; height: number } {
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
