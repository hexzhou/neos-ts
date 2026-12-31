import EventEmitter from "eventemitter3";

/** 全手势解锁事件：在捕获阶段监听，确保早于业务点击同步解锁。 */
export const AUDIO_UNLOCK_EVENTS = [
  "pointerdown",
  "touchend",
  "click",
  "keydown",
] as const;

/** iOS Safari 切后台或被来电打断后会出现非标准 interrupted 状态。 */
export type ExtendedAudioContextState = AudioContextState | "interrupted";

type EventTargetLike = Pick<
  EventTarget,
  "addEventListener" | "removeEventListener"
>;

interface DocumentLike extends EventTargetLike {
  visibilityState?: string;
  hidden?: boolean;
}

interface GlobalAudioConstructors {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
  window?: EventTargetLike;
  document?: DocumentLike;
}

/** 限制音量在合法区间 [0, 1]。 */
export function clampAudioVolume(volume: number) {
  if (!Number.isFinite(volume)) return 1;
  return Math.max(0, Math.min(1, volume));
}

function getAudioContextCtor(): typeof AudioContext | undefined {
  const g = globalThis as unknown as GlobalAudioConstructors;
  return g.AudioContext ?? g.webkitAudioContext;
}

function getGestureTarget(): EventTargetLike | undefined {
  const g = globalThis as unknown as GlobalAudioConstructors;
  if (g.window && typeof g.window.addEventListener === "function")
    return g.window;
  if (g.document && typeof g.document.addEventListener === "function")
    return g.document;
  return undefined;
}

function getDocumentTarget(): DocumentLike | undefined {
  const g = globalThis as unknown as GlobalAudioConstructors;
  if (g.document && typeof g.document.addEventListener === "function")
    return g.document;
  return undefined;
}

const EFFECT_UNLOCK_WINDOW_MS = 600;
const EFFECT_COOLDOWN_MS = 40;
const MAX_EFFECT_SOURCES = 8;

function isPausedState(state: string | undefined): boolean {
  return state === "suspended" || state === "interrupted";
}

function cloneArrayBuffer(audio: ArrayBuffer): ArrayBuffer {
  if (audio instanceof ArrayBuffer) return audio.slice(0);
  return audio;
}

/**
 * 全局共享 WebAudio 引擎单例：
 * - 惰性创建全站唯一 AudioContext，彻底避免重复创建上下文导致的爆音与内存泄漏；
 * - 独立维护 effectGainNode 与 musicGainNode，并缓存解码后的短音效 AudioBuffer；
 * - 统一托管捕获阶段全手势解锁与前后台切换自动恢复。
 */
export class SharedAudioEngine {
  private ctx?: AudioContext;
  private effectGainNode?: GainNode;
  private musicGainNode?: GainNode;
  private mediaSourceMap = new WeakMap<
    HTMLAudioElement,
    MediaElementAudioSourceNode
  >();
  private effectBufferCache = new Map<string, AudioBuffer>();
  private pendingDecodes = new Map<string, Promise<AudioBuffer>>();
  private lastEffectStart = new WeakMap<AudioBuffer, number>();
  private activeEffectSources = new Set<AudioBufferSourceNode>();
  private resumeHooks = new Map<() => void, () => boolean>();
  private unlockHolders = new Set<symbol>();
  private effectSequence = 0;
  private pendingEffect?: {
    buffer: AudioBuffer;
    requestedAt: number;
    sequence: number;
    distinct: boolean;
  };
  private effectsActive = false;
  private gestureTarget?: EventTargetLike;
  private visibilityTarget?: DocumentLike;
  private effectVolume = 1;
  private musicVolume = 1;

  /** 检查底层 AudioContext 是否已惰性创建且尚未关闭。 */
  public get initialized() {
    return this.ctx !== undefined && this.ctx.state !== "closed";
  }

  public get state(): ExtendedAudioContextState | undefined {
    return this.ctx?.state as ExtendedAudioContextState | undefined;
  }

  /** 惰性获取全局唯一 AudioContext。 */
  public getContext(): AudioContext | undefined {
    if (this.ctx && this.ctx.state !== "closed") return this.ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return undefined;
    try {
      const ctx = new Ctor();
      const effectGain = ctx.createGain();
      const musicGain = ctx.createGain();
      effectGain.gain.value = this.effectVolume;
      musicGain.gain.value = this.musicVolume;
      effectGain.connect?.(ctx.destination);
      musicGain.connect?.(ctx.destination);
      this.ctx = ctx;
      this.effectGainNode = effectGain;
      this.musicGainNode = musicGain;
      this.effectBufferCache.clear();
      this.pendingDecodes.clear();
      this.mediaSourceMap = new WeakMap();
      ctx.addEventListener?.("statechange", this.handleStateChange);
      if (isPausedState(ctx.state)) {
        this.attachUnlockListeners();
      } else if (ctx.state === "running") {
        this.pendingEffect = undefined;
      }
      this.attachVisibilityListener();
      return ctx;
    } catch (error) {
      console.warn("Unable to initialize Web Audio", error);
      return undefined;
    }
  }

  public getEffectGainNode(): GainNode | undefined {
    if (!this.getContext()) return undefined;
    return this.effectGainNode;
  }

  public getMusicGainNode(): GainNode | undefined {
    if (!this.getContext()) return undefined;
    return this.musicGainNode;
  }

  public setEffectVolume(volume: number) {
    this.effectVolume = clampAudioVolume(volume);
    if (!this.effectVolume) this.pendingEffect = undefined;
    if (this.effectGainNode) {
      this.effectGainNode.gain.value = this.effectVolume;
    }
  }

  /** 标记短音效通道是否处于开启状态，确保移动端回前台仍暂停时不误拆手势监听。 */
  public setEffectsActive(active: boolean) {
    this.effectsActive = active;
    if (active) {
      if (this.ctx && isPausedState(this.ctx.state)) {
        this.attachUnlockListeners();
      }
      if (this.ctx && this.ctx.state !== "closed") {
        this.attachVisibilityListener();
      }
    } else {
      this.pendingEffect = undefined;
      this.pruneListenersIfIdle();
    }
  }

  public setMusicVolume(volume: number) {
    this.musicVolume = clampAudioVolume(volume);
    if (this.musicGainNode) {
      this.musicGainNode.gain.value = this.musicVolume;
    }
  }

  /**
   * 将单例 HTMLAudioElement 接入全局唯一 AudioContext 的 musicGainNode。
   * 返回 true 表示音量由 musicGainNode 接管（可绕过 iOS Safari audio.volume 只读限制）；
   * 返回 false 表示环境不支持 createMediaElementSource，由调用方安全回退至 audio.volume。
   */
  public connectMediaElement(audioEl: HTMLAudioElement): boolean {
    const ctx = this.getContext();
    if (
      !ctx ||
      !this.musicGainNode ||
      typeof ctx.createMediaElementSource !== "function"
    ) {
      return false;
    }
    if (this.mediaSourceMap.has(audioEl)) {
      return true;
    }
    try {
      const source = ctx.createMediaElementSource(audioEl);
      source.connect?.(this.musicGainNode);
      this.mediaSourceMap.set(audioEl, source);
      return true;
    } catch (error) {
      console.warn("Unable to connect media element to Web Audio", error);
      return false;
    }
  }

  /**
   * 读取或解码并缓存短音效 AudioBuffer（同一路径并发请求去重）。
   */
  public async getOrDecodeEffectBuffer(
    name: string,
    loader: () => Promise<ArrayBuffer>,
  ): Promise<AudioBuffer | undefined> {
    const ctx = this.getContext();
    if (!ctx) return undefined;

    const cached = this.effectBufferCache.get(name);
    if (cached) return cached;

    const pending = this.pendingDecodes.get(name);
    if (pending) return pending;

    const task = (async () => {
      const raw = await loader();
      // loader 返回独占缓冲区，解码后可分离。
      const decoded = await ctx.decodeAudioData(raw);
      if (this.ctx === ctx && ctx.state !== "closed") {
        this.effectBufferCache.set(name, decoded);
      }
      return decoded;
    })();

    this.pendingDecodes.set(name, task);
    try {
      return await task;
    } finally {
      if (this.pendingDecodes.get(name) === task) {
        this.pendingDecodes.delete(name);
      }
    }
  }

  public cachedEffect(name: string) {
    return this.effectBufferCache.get(name);
  }

  public hasCachedEffectBuffer(name: string) {
    return this.effectBufferCache.has(name);
  }

  public clearEffectBuffers() {
    this.effectBufferCache.clear();
    this.pendingDecodes.clear();
  }

  /** 在手势栈中发起恢复，序号和有效期均从触发时算起，避免旧音效后解码先播放。 */
  public beginEffect(distinct = false) {
    const ctx = this.getContext();
    const sequence = ++this.effectSequence;
    this.pendingEffect = undefined;
    const requestedAt = Date.now();
    const paused = isPausedState(ctx?.state);
    const resume = paused ? this.resumeContext() : undefined;
    return { sequence, requestedAt, paused, resume, distinct };
  }

  public playEffectBuffer(
    buffer: AudioBuffer,
    request = this.beginEffect(),
  ): AudioBufferSourceNode | null {
    const ctx = this.ctx;
    if (!ctx || !this.effectVolume || ctx.state === "closed") return null;
    const { sequence, requestedAt, paused, resume } = request;
    if (
      (paused || isPausedState(ctx.state)) &&
      (sequence !== this.effectSequence ||
        Date.now() - requestedAt > EFFECT_UNLOCK_WINDOW_MS)
    )
      return null;
    this.effectsActive = true;
    if (isPausedState(ctx.state)) {
      this.attachUnlockListeners();
      this.pendingEffect = {
        buffer,
        requestedAt,
        sequence,
        distinct: request.distinct,
      };
      const unlocking = resume ?? this.resumeContext();
      // 恢复结束后若仍未解锁，不把这次音效留到下一次手势。
      void Promise.resolve(unlocking).then(() => {
        if (this.pendingEffect?.sequence === sequence)
          this.pendingEffect = undefined;
      });
      return null;
    }
    return this.startEffect(buffer, request.distinct);
  }

  private flushPendingEffect() {
    const pending = this.pendingEffect;
    this.pendingEffect = undefined;
    if (
      pending &&
      this.effectsActive &&
      this.effectVolume > 0 &&
      pending.sequence === this.effectSequence &&
      Date.now() - pending.requestedAt <= EFFECT_UNLOCK_WINDOW_MS
    ) {
      this.startEffect(pending.buffer, pending.distinct);
    }
  }

  private startEffect(buffer: AudioBuffer, distinct: boolean) {
    const ctx = this.ctx;
    const gain = this.effectGainNode;
    if (!ctx || ctx.state !== "running" || !gain) return null;
    if (this.activeEffectSources.size >= MAX_EFFECT_SOURCES) return null;
    // 按音频时钟限流，不受页面时钟重置或暂停的影响。独立事件错峰播，重复触发仍丢弃。
    const now = ctx.currentTime * 1000;
    const next =
      (this.lastEffectStart.get(buffer) ?? -Infinity) + EFFECT_COOLDOWN_MS;
    if (now < next && !distinct) return null;
    const startAt = Math.max(now, next);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect?.(gain);
    this.activeEffectSources.add(source);

    const handleEnded = () => {
      source.removeEventListener?.("ended", handleEnded);
      this.activeEffectSources.delete(source);
      try {
        source.disconnect?.();
      } catch {
        // 节点已断开
      }
    };
    source.addEventListener?.("ended", handleEnded);
    try {
      source.start?.(startAt / 1000);
      this.lastEffectStart.set(buffer, startAt);
    } catch (error) {
      handleEnded();
      throw error;
    }
    return source;
  }

  /** 立即停止并释放所有正在播放的短音效节点。 */
  public stopAllEffects() {
    this.effectSequence++;
    this.pendingEffect = undefined;
    for (const source of this.activeEffectSources) {
      try {
        source.stop?.();
      } catch {
        // 节点已结束或尚未启动
      }
      try {
        source.disconnect?.();
      } catch {
        // 节点已断开
      }
    }
    this.activeEffectSources.clear();
    this.lastEffectStart = new WeakMap();
  }

  /**
   * 注册需要在用户手势或前台恢复时同步唤醒的回调（例如挂起的流式 BGM play）。
   * 可选 needsGesture 用于声明当前是否仍需要捕获手势事件，避免播放成功后常驻无意义手势回调。
   */
  public registerResumeHook(
    hook: () => void,
    needsGesture: () => boolean = () => true,
  ): () => void {
    this.resumeHooks.set(hook, needsGesture);
    this.syncListeners();
    return () => {
      this.resumeHooks.delete(hook);
      this.pruneListenersIfIdle();
    };
  }

  /** 根据当前音频上下文状态与挂起播放需求动态同步手势与前后台监听。 */
  public syncListeners() {
    if (this.shouldListenForGesture()) {
      this.attachUnlockListeners();
    } else {
      this.detachUnlockListeners();
    }
    if (
      this.resumeHooks.size > 0 ||
      this.unlockHolders.size > 0 ||
      (this.ctx !== undefined && this.ctx.state !== "closed")
    ) {
      this.attachVisibilityListener();
    } else {
      this.detachVisibilityListener();
    }
  }

  /** 登记一个活跃的解锁需求方（供独立会话控制监听生命周期）。 */
  public retainUnlock(token: symbol) {
    this.unlockHolders.add(token);
    if (this.ctx && isPausedState(this.ctx.state)) {
      this.attachUnlockListeners();
    }
    this.attachVisibilityListener();
  }

  /** 释放解锁需求方；若已无待唤醒需求则解绑手势监听。 */
  public releaseUnlock(token: symbol) {
    this.unlockHolders.delete(token);
    this.pruneListenersIfIdle();
  }

  /** 同步尝试恢复全局 AudioContext（可安全在手势调用栈内直接调用）。 */
  public resumeContext(): Promise<void> | undefined {
    const ctx = this.ctx;
    if (!ctx || !isPausedState(ctx.state)) return undefined;
    try {
      const result = ctx.resume();
      if (typeof result?.then === "function") {
        return result
          .then(() => {
            if (this.ctx === ctx && ctx.state === "running") {
              this.flushPendingEffect();
            }
            this.pruneListenersIfIdle();
          })
          .catch((error) => {
            if (ctx.state !== "closed") {
              console.warn("Unable to resume audio", error);
            }
          });
      }
      if (ctx.state === "running") this.flushPendingEffect();
      this.pruneListenersIfIdle();
      return undefined;
    } catch (error) {
      if (ctx.state !== "closed") {
        console.warn("Unable to resume audio", error);
      }
      return undefined;
    }
  }

  /** 在用户手势回调中同步唤醒 AudioContext 及全部挂起的 BGM 播放。 */
  private handleGesture = () => {
    void this.resumeContext();
    for (const hook of Array.from(this.resumeHooks.keys())) {
      try {
        hook();
      } catch {
        // 单个回调失败不阻塞其余音频恢复
      }
    }
  };

  /** 切回前台时自动恢复被系统挂起（suspended/interrupted）的音频上下文与 BGM。 */
  private handleVisibilityChange = () => {
    const doc = this.visibilityTarget;
    if (!doc) return;
    const visible =
      doc.visibilityState !== undefined
        ? doc.visibilityState === "visible"
        : !doc.hidden;
    if (!visible) return;

    if (this.ctx && isPausedState(this.ctx.state)) {
      this.attachUnlockListeners();
      void this.resumeContext();
    }
    for (const hook of Array.from(this.resumeHooks.keys())) {
      try {
        hook();
      } catch {
        // 忽略单个恢复回调异常
      }
    }
  };

  /** 监听运行期状态被系统打断，自动重新挂载手势监听以便下次交互解锁。 */
  private handleStateChange = () => {
    if (this.ctx && isPausedState(this.ctx.state)) {
      this.attachUnlockListeners();
    } else {
      if (this.ctx?.state === "running") this.flushPendingEffect();
      this.pruneListenersIfIdle();
    }
  };

  private attachUnlockListeners() {
    if (this.gestureTarget) return;
    const target = getGestureTarget();
    if (!target) return;
    this.gestureTarget = target;
    for (const event of AUDIO_UNLOCK_EVENTS) {
      target.addEventListener(event, this.handleGesture, { capture: true });
    }
  }

  private detachUnlockListeners() {
    if (!this.gestureTarget) return;
    for (const event of AUDIO_UNLOCK_EVENTS) {
      this.gestureTarget.removeEventListener(event, this.handleGesture, {
        capture: true,
      });
    }
    this.gestureTarget = undefined;
  }

  private attachVisibilityListener() {
    if (this.visibilityTarget) return;
    const doc = getDocumentTarget();
    if (!doc) return;
    this.visibilityTarget = doc;
    doc.addEventListener("visibilitychange", this.handleVisibilityChange);
  }

  private detachVisibilityListener() {
    if (!this.visibilityTarget) return;
    this.visibilityTarget.removeEventListener(
      "visibilitychange",
      this.handleVisibilityChange,
    );
    this.visibilityTarget = undefined;
  }

  private shouldListenForGesture(): boolean {
    if (this.ctx !== undefined && isPausedState(this.ctx.state)) {
      if (
        this.unlockHolders.size > 0 ||
        this.resumeHooks.size > 0 ||
        this.pendingDecodes.size > 0 ||
        this.pendingEffect ||
        this.effectsActive
      ) {
        return true;
      }
    }
    for (const needsGesture of this.resumeHooks.values()) {
      if (needsGesture()) return true;
    }
    return false;
  }

  private pruneListenersIfIdle() {
    if (!this.shouldListenForGesture()) {
      this.detachUnlockListeners();
    }
    if (
      this.resumeHooks.size === 0 &&
      this.unlockHolders.size === 0 &&
      this.activeEffectSources.size === 0 &&
      !this.effectsActive &&
      (!this.ctx || this.ctx.state === "closed")
    ) {
      this.detachVisibilityListener();
    }
  }

  /** 彻底释放全局引擎资源并清理所有监听（主要用于测试隔离与销毁）。 */
  public reset() {
    this.stopAllEffects();
    this.resumeHooks.clear();
    this.unlockHolders.clear();
    this.pendingEffect = undefined;
    this.effectsActive = false;
    this.detachUnlockListeners();
    this.detachVisibilityListener();
    const ctx = this.ctx;
    this.ctx = undefined;
    this.effectGainNode = undefined;
    this.musicGainNode = undefined;
    this.effectBufferCache.clear();
    this.pendingDecodes.clear();
    this.mediaSourceMap = new WeakMap();
    this.effectVolume = 1;
    this.musicVolume = 1;
    if (ctx) {
      ctx.removeEventListener?.("statechange", this.handleStateChange);
      if (ctx.state !== "closed") {
        try {
          void ctx.close?.();
        } catch {
          // 忽略测试模拟对象的关闭异常
        }
      }
    }
  }
}

export const sharedAudioEngine = new SharedAudioEngine();

/**
 * 基于全局共享 AudioContext 的单次音频播放会话：
 * - 不再为每次播放新建 AudioContext，复用 sharedAudioEngine 的唯一上下文；
 * - 保留完整的解码前取消保护、重复 close 幂等与生命周期事件语义。
 */
export class NeosAudioContext extends EventEmitter<"ended" | "closed"> {
  private readonly engine: SharedAudioEngine;
  private readonly unlockToken = Symbol("neos-audio-session");
  private readonly gainNode?: GainNode;
  private activeSource?: AudioBufferSourceNode;
  private _isClosed = false;

  constructor(volume = 1, engine: SharedAudioEngine = sharedAudioEngine) {
    super();
    this.engine = engine;
    const ctx = engine.getContext();
    if (!ctx) {
      throw new Error("Web Audio API is unavailable");
    }
    const gain = ctx.createGain();
    gain.gain.value = clampAudioVolume(volume);
    gain.connect?.(ctx.destination);
    this.gainNode = gain;
    // 刷新后，首次交互可能早于资源加载或解码完成。
    if (isPausedState(ctx.state)) {
      engine.retainUnlock(this.unlockToken);
    }
  }

  public get state(): ExtendedAudioContextState {
    return this.engine.state ?? "closed";
  }

  public get closed() {
    return this._isClosed;
  }

  /** 播放音频数据（在全局唯一 AudioContext 上解码并创建一次性播放节点）。 */
  public async play(audio: ArrayBuffer) {
    const ctx = this.engine.getContext();
    if (!ctx || this.closed) return;
    const buffer = await ctx.decodeAudioData(cloneArrayBuffer(audio));
    if (this.closed) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    if (this.gainNode) {
      source.connect?.(this.gainNode);
    } else {
      source.connect?.(ctx.destination);
    }
    this.activeSource = source;
    const handleEnded = () => {
      source.removeEventListener?.("ended", handleEnded);
      if (this.activeSource === source) this.activeSource = undefined;
      this.emit("ended");
      this.close();
    };
    source.addEventListener?.("ended", handleEnded);
    source.start?.();
  }

  public async resume() {
    if (this.closed) return;
    await this.engine.resumeContext();
  }

  public close() {
    if (this._isClosed) return;
    this._isClosed = true;
    this.emit("closed");
    this.engine.releaseUnlock(this.unlockToken);
    if (this.activeSource) {
      try {
        this.activeSource.stop?.();
      } catch {
        // 节点已停止
      }
      try {
        this.activeSource.disconnect?.();
      } catch {
        // 节点已断开
      }
      this.activeSource = undefined;
    }
    try {
      this.gainNode?.disconnect?.();
    } catch {
      // 增益节点已断开
    }
  }

  public updateVolume(volume: number) {
    if (this.gainNode) {
      this.gainNode.gain.value = clampAudioVolume(volume);
    }
  }
}
