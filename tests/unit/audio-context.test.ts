import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { compileFunction } from "node:vm";

import { build } from "esbuild";

import * as contextModule from "../../src/infra/audio/core/context.ts";

const {
  AUDIO_UNLOCK_EVENTS,
  NeosAudioContext,
  SharedAudioEngine,
  sharedAudioEngine,
} = contextModule;

// 打包含 enum 与 @/config 别名的 manager/type 模块，同时复用原生导入的 context 模块。
const { outputFiles } = await build({
  stdin: {
    contents: `
      export { AudioManager } from "./core/manager.ts";
      export { AudioActionType } from "./type.ts";
    `,
    resolveDir: fileURLToPath(
      new URL("../../src/infra/audio/", import.meta.url),
    ),
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  write: false,
  external: ["./context", "idb-keyval", "@/config"],
});

let testAssetsPath = "/neos-assets";
const bundledAudioModule = {
  exports: {} as {
    AudioManager: typeof import("../../src/infra/audio/core/manager.ts").AudioManager;
    AudioActionType: typeof import("../../src/infra/audio/type.ts").AudioActionType;
  },
};

compileFunction(outputFiles[0].text, ["module", "require"])(
  bundledAudioModule,
  (id: string) => {
    if (id === "./context") return contextModule;
    if (id === "idb-keyval") {
      return {
        createStore: () => ({}),
        get: async () => undefined,
        set: async () => {},
        del: async () => {},
        clear: async () => {},
      };
    }
    if (id === "@/config") {
      return {
        useConfig: () => ({ assetsPath: testAssetsPath }),
      };
    }
    throw new Error(`Unexpected external import: ${id}`);
  },
);

const { AudioManager, AudioActionType } = bundledAudioModule.exports;

interface MockGainNode {
  gain: { value: number };
  connect: ReturnType<TestContext["mock"]["fn"]>;
  disconnect: ReturnType<TestContext["mock"]["fn"]>;
}

interface MockBufferSourceNode extends EventTarget {
  buffer: unknown;
  connect: ReturnType<TestContext["mock"]["fn"]>;
  disconnect: ReturnType<TestContext["mock"]["fn"]>;
  start: ReturnType<TestContext["mock"]["fn"]>;
  stop: ReturnType<TestContext["mock"]["fn"]>;
}

class FakeAudioElement extends EventTarget {
  public preload = "";
  public loop = false;
  public src = "";
  public crossOrigin: string | null = null;
  public paused = true;
  public readonly playCalls: string[] = [];
  public readonly pauseCalls: number[] = [];
  public loadCalls = 0;
  private _volume = 1;
  private readonly volumeReadOnly: boolean;
  private playImpl?: (src: string) => Promise<void> | void;

  constructor(options?: {
    volumeReadOnly?: boolean;
    playImpl?: (src: string) => Promise<void> | void;
  }) {
    super();
    this.volumeReadOnly = options?.volumeReadOnly ?? false;
    this.playImpl = options?.playImpl;
  }

  public get volume() {
    return this._volume;
  }

  public set volume(value: number) {
    // 模拟 iOS Safari 下 HTMLMediaElement.volume 只读锁定为 1 的行为。
    if (this.volumeReadOnly) return;
    this._volume = value;
  }

  public play() {
    this.playCalls.push(this.src);
    if (this.playImpl) {
      const result = this.playImpl(this.src);
      if (result && typeof result.then === "function") {
        return result.then(() => {
          this.paused = false;
        });
      }
      this.paused = false;
      return Promise.resolve();
    }
    this.paused = false;
    return Promise.resolve();
  }

  public pause() {
    this.paused = true;
    this.pauseCalls.push(Date.now());
  }

  public load() {
    this.loadCalls++;
  }

  public removeAttribute(name: string) {
    if (name === "crossorigin") this.crossOrigin = null;
    if (name === "src") this.src = "";
  }
}

function setupAudioEnv(
  t: TestContext,
  options: {
    initialState?: "suspended" | "running" | "interrupted";
    autoRunOnResume?: boolean;
    supportMediaElementSource?: boolean;
    withWindow?: boolean;
    locationHref?: string;
  } = {},
) {
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible",
    hidden: false,
  });
  const win = options.withWindow === false ? undefined : new EventTarget();
  const createdContexts: FakeAudioContext[] = [];
  const createdSources: MockBufferSourceNode[] = [];
  const createdGains: MockGainNode[] = [];
  const resume = t.mock.fn(async function (this: FakeAudioContext) {
    if (options.autoRunOnResume) {
      this.state = "running";
    }
  });
  const decodeAudioData = t.mock.fn(async (buf: ArrayBuffer) => ({
    byteLength: buf.byteLength,
  }));
  const createMediaElementSource = t.mock.fn((_el: HTMLAudioElement) => ({
    connect: t.mock.fn(),
    disconnect: t.mock.fn(),
  }));

  class FakeAudioContext extends EventTarget {
    public state: string = options.initialState ?? "suspended";
    public readonly destination = { id: "destination" };
    public readonly resume = resume.bind(this);
    public readonly decodeAudioData = decodeAudioData;
    public createMediaElementSource?: typeof createMediaElementSource;

    constructor() {
      super();
      if (options.supportMediaElementSource !== false) {
        this.createMediaElementSource = createMediaElementSource;
      }
      createdContexts.push(this);
    }

    public createGain = () => {
      const node: MockGainNode = {
        gain: { value: 1 },
        connect: t.mock.fn(),
        disconnect: t.mock.fn(),
      };
      createdGains.push(node);
      return node;
    };

    public createBufferSource = () => {
      const node = Object.assign(new EventTarget(), {
        buffer: null as unknown,
        connect: t.mock.fn(),
        disconnect: t.mock.fn(),
        start: t.mock.fn(),
        stop: t.mock.fn(),
      });
      createdSources.push(node);
      return node;
    };

    public close = () => {
      this.state = "closed";
      return Promise.resolve();
    };
  }

  const prevWindow = (globalThis as Record<string, unknown>).window;
  const prevDocument = (globalThis as Record<string, unknown>).document;
  const prevLocation = (globalThis as Record<string, unknown>).location;
  const prevAudioContext = (globalThis as Record<string, unknown>).AudioContext;

  t.after(() => {
    sharedAudioEngine.reset();
    testAssetsPath = "/neos-assets";
    if (prevAudioContext === undefined)
      Reflect.deleteProperty(globalThis, "AudioContext");
    else Object.assign(globalThis, { AudioContext: prevAudioContext });
    if (prevDocument === undefined)
      Reflect.deleteProperty(globalThis, "document");
    else Object.assign(globalThis, { document: prevDocument });
    if (prevWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else Object.assign(globalThis, { window: prevWindow });
    if (prevLocation === undefined)
      Reflect.deleteProperty(globalThis, "location");
    else Object.assign(globalThis, { location: prevLocation });
  });

  Object.assign(globalThis, {
    AudioContext: FakeAudioContext,
    document: doc,
    location: new URL(options.locationHref ?? "https://neos.example.test/duel"),
  });
  if (win) {
    Object.assign(globalThis, { window: win });
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }

  return {
    doc,
    win,
    gestureTarget: win ?? doc,
    createdContexts,
    createdSources,
    createdGains,
    resume,
    decodeAudioData,
    createMediaElementSource,
  };
}

test("a gesture can unlock saved music before loading finishes", (t) => {
  const { gestureTarget, resume } = setupAudioEnv(t, {
    initialState: "suspended",
    withWindow: false,
  });
  const context = new NeosAudioContext();
  gestureTarget.dispatchEvent(new Event("click"));
  assert.equal(resume.mock.callCount(), 1);
  context.close();
  for (const event of AUDIO_UNLOCK_EVENTS) {
    assert.equal(getEventListeners(gestureTarget, event).length, 0);
  }
});

test("a decode finishing after music is disabled cannot create a source", async (t) => {
  const { createdSources } = setupAudioEnv(t, { initialState: "suspended" });
  const context = new NeosAudioContext();
  const playback = context.play(new ArrayBuffer(4));
  context.close();
  await playback;
  assert.equal(createdSources.length, 0);
});

test("a context reports closure once even when cleanup overlaps", (t) => {
  setupAudioEnv(t, { initialState: "suspended" });
  const context = new NeosAudioContext();
  const closed = t.mock.fn();
  context.on("closed", closed);
  context.close();
  context.close();
  assert.equal(closed.mock.callCount(), 1);
});

test("effects reuse a single lazy AudioContext, cache AudioBuffers, and respond to volume/mute immediately", async (t) => {
  const env = setupAudioEnv(t, { initialState: "running" });
  const engine = new SharedAudioEngine();
  t.after(() => engine.reset());

  const loadEffectResource = t.mock.fn(async (_name: string) => {
    return new Uint8Array([1, 2, 3, 4]).buffer;
  });
  const manager = new AudioManager({
    engine,
    loadEffectResource,
    removeEffectResource: async () => {},
  });
  t.after(() => manager.dispose());

  // 尚未播放任何声音前，绝不提前创建 AudioContext。
  assert.equal(env.createdContexts.length, 0);

  await manager.playEffect(AudioActionType.SOUND_SUMMON, 0.8);
  await manager.playEffect(AudioActionType.SOUND_SUMMON, 0.8);
  await manager.playEffect(AudioActionType.SOUND_DRAW, 0.6);

  // 全局唯一 AudioContext；同音效二次播放命中 AudioBuffer 缓存，仅解码一次。
  assert.equal(env.createdContexts.length, 1);
  assert.equal(loadEffectResource.mock.callCount(), 2);
  assert.equal(env.decodeAudioData.mock.callCount(), 2);
  assert.equal(env.createdSources.length, 3);
  assert.equal(engine.getEffectGainNode()?.gain.value, 0.6);

  // 实时调节音量直接作用在共享 effectGainNode，影响所有活跃节点。
  manager.updateEffects(true, 0.25);
  assert.equal(engine.getEffectGainNode()?.gain.value, 0.25);

  // 关闭音效立即停止所有活跃节点并将增益归零。
  manager.updateEffects(false, 0.25);
  assert.equal(engine.getEffectGainNode()?.gain.value, 0);
  for (const source of env.createdSources) {
    assert.equal(source.stop.mock.callCount(), 1);
  }
});

test("in-flight effect decode does not start playback after effects are disabled", async (t) => {
  const env = setupAudioEnv(t, { initialState: "running" });
  const engine = new SharedAudioEngine();
  t.after(() => engine.reset());

  let releaseLoad!: (bytes: ArrayBuffer) => void;
  const manager = new AudioManager({
    engine,
    loadEffectResource: () =>
      new Promise<ArrayBuffer>((resolve) => {
        releaseLoad = resolve;
      }),
    removeEffectResource: async () => {},
  });
  t.after(() => manager.dispose());

  const playing = manager.playEffect(AudioActionType.SOUND_ATTACK, 0.7);
  manager.updateEffects(false, 0.7);
  releaseLoad(new ArrayBuffer(8));
  await playing;

  assert.equal(env.createdSources.length, 0);
  assert.equal(engine.hasCachedEffectBuffer("attack.wav"), true);
});

test("streaming BGM routes through WebAudio musicGainNode, handles CORS, auto-advances on ended, and bypasses readonly volume", async (t) => {
  const env = setupAudioEnv(t, {
    initialState: "running",
    locationHref: "https://neos.example.test/match",
  });
  const engine = new SharedAudioEngine();
  t.after(() => engine.reset());

  const audioEl = new FakeAudioElement({ volumeReadOnly: true });
  const manager = new AudioManager({
    engine,
    createAudioElement: () => audioEl as unknown as HTMLAudioElement,
  });
  t.after(() => manager.dispose());

  manager.updateMusicVolume(0.35);
  manager.changeScene(AudioActionType.BGM_DECK, true);
  manager.setMusicEnabled(true);

  assert.equal(audioEl.preload, "none");
  assert.equal(audioEl.crossOrigin, null);
  assert.match(audioEl.src, /^\/neos-assets\/sound\/BGM\/deck\//);
  assert.equal(env.createdContexts.length, 1);
  assert.equal(env.createMediaElementSource.mock.callCount(), 1);
  assert.equal(engine.getMusicGainNode()?.gain.value, 0.35);
  // iOS Safari 下 audioEl.volume 始终只读锁定为 1，但 musicGainNode 实时响应滑块调整。
  assert.equal(audioEl.volume, 1);
  manager.updateMusicVolume(0.72);
  assert.equal(engine.getMusicGainNode()?.gain.value, 0.72);

  // ended 事件自动切换同场景下一首，且不重复调用 createMediaElementSource。
  const firstSrc = audioEl.src;
  audioEl.dispatchEvent(new Event("ended"));
  assert.equal(audioEl.playCalls.length, 2);
  assert.notEqual(audioEl.src, firstSrc);
  assert.equal(env.createMediaElementSource.mock.callCount(), 1);

  // 切到跨域 CDN 资源时自动设置 crossOrigin = "anonymous"。
  testAssetsPath = "https://cdn.example.net/neos-assets";
  manager.changeScene(AudioActionType.BGM_WIN, true);
  assert.equal(audioEl.crossOrigin, "anonymous");
  assert.equal(
    audioEl.src,
    "https://cdn.example.net/neos-assets/sound/BGM/win/bgm_result.mp3",
  );

  // 关闭音乐立即暂停并清空 src，后续 ended 不再触发播放。
  manager.setMusicEnabled(false);
  assert.equal(audioEl.paused, true);
  assert.equal(audioEl.src, "");
  const playsBefore = audioEl.playCalls.length;
  audioEl.dispatchEvent(new Event("ended"));
  assert.equal(audioEl.playCalls.length, playsBefore);
});

test("streaming BGM falls back to HTMLAudioElement.volume when createMediaElementSource is unavailable", (t) => {
  setupAudioEnv(t, {
    initialState: "running",
    supportMediaElementSource: false,
  });
  const engine = new SharedAudioEngine();
  t.after(() => engine.reset());

  const audioEl = new FakeAudioElement();
  const manager = new AudioManager({
    engine,
    createAudioElement: () => audioEl as unknown as HTMLAudioElement,
  });
  t.after(() => manager.dispose());

  manager.updateMusicVolume(0.45);
  manager.changeScene(AudioActionType.BGM_WIN, true);
  manager.setMusicEnabled(true);
  assert.equal(audioEl.volume, 0.45);

  manager.updateMusicVolume(0.15);
  assert.equal(audioEl.volume, 0.15);
});

test("capture-phase gestures and visibilitychange synchronously unlock suspended/interrupted context and pending BGM", async (t) => {
  const env = setupAudioEnv(t, {
    initialState: "suspended",
    autoRunOnResume: true,
    withWindow: true,
  });
  const engine = new SharedAudioEngine();
  t.after(() => engine.reset());

  let blocked = true;
  const audioEl = new FakeAudioElement({
    playImpl: () => {
      if (blocked) {
        const err = new Error("Autoplay blocked");
        err.name = "NotAllowedError";
        return Promise.reject(err);
      }
      return Promise.resolve();
    },
  });

  const manager = new AudioManager({
    engine,
    createAudioElement: () => audioEl as unknown as HTMLAudioElement,
  });
  t.after(() => manager.dispose());

  manager.changeScene(AudioActionType.BGM_WIN, true);
  manager.setMusicEnabled(true);
  await Promise.resolve();

  // 自动播放被拦截后，window 捕获阶段应已注册全手势解锁监听。
  for (const event of AUDIO_UNLOCK_EVENTS) {
    assert.equal(getEventListeners(env.win!, event).length, 1);
  }
  assert.equal(audioEl.playCalls.length, 1);

  // 触发 pointerdown 同步调用 ctx.resume() 与挂起的 BGM play()。
  blocked = false;
  env.win!.dispatchEvent(new Event("pointerdown"));
  await Promise.resolve();
  assert.equal(env.createdContexts[0].state, "running");
  assert.equal(audioEl.playCalls.length, 2);
  assert.equal(audioEl.paused, false);

  // 模拟 iOS 切后台导致音频上下文进入 interrupted 且元素暂停，切回前台自动恢复。
  env.createdContexts[0].state = "interrupted";
  audioEl.paused = true;
  env.doc.visibilityState = "visible";
  env.doc.dispatchEvent(new Event("visibilitychange"));
  await Promise.resolve();

  assert.equal(env.createdContexts[0].state, "running");
  assert.equal(audioEl.playCalls.length, 3);
  assert.equal(audioEl.paused, false);
});
