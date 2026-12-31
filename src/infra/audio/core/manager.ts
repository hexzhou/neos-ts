import { createStore, get } from "idb-keyval";

import { AudioActionType } from "../type";
import {
  clampAudioVolume,
  SharedAudioEngine,
  sharedAudioEngine,
} from "./context";
import {
  getAudioUrl,
  getEffectName,
  getMusicName,
  loadAudio,
  removeAudio,
} from "./resource";

// 与短音效共用已有音频缓存；流式播放失败时只读缓存，避免再次发起网络请求。
const cachedAudio = createStore("audio", "sources");

/** 判断音频地址是否跨域；同源资源不设置 crossOrigin，跨域时启用匿名 CORS 供 WebAudio 接管。 */
function isCrossOriginUrl(url: string): boolean {
  if (typeof location === "undefined" || !location.href) return false;
  try {
    const resolved = new URL(url, location.href);
    return resolved.origin !== location.origin;
  } catch {
    return false;
  }
}

/** 惰性创建脱离 DOM 的单例隐藏 HTMLAudioElement。 */
function createAudioElement(): HTMLAudioElement | undefined {
  if (typeof Audio === "function") {
    return new Audio();
  }
  if (
    typeof document !== "undefined" &&
    typeof document.createElement === "function"
  ) {
    return document.createElement("audio");
  }
  return undefined;
}

function setElementVolumeSafely(audioEl: HTMLAudioElement, volume: number) {
  try {
    audioEl.volume = clampAudioVolume(volume);
  } catch {
    // iOS Safari 等环境对 audio.volume 可能受限，忽略异常
  }
}

export interface AudioManagerDependencies {
  engine?: SharedAudioEngine;
  createAudioElement?: () => HTMLAudioElement | undefined;
  loadEffectResource?: (name: string) => Promise<ArrayBuffer>;
  removeEffectResource?: (name: string) => Promise<void>;
  getUrl?: (name: string) => string;
}

export class AudioManager {
  private readonly engine: SharedAudioEngine;
  private readonly createAudioEl: () => HTMLAudioElement | undefined;
  private readonly loadEffectResource: (name: string) => Promise<ArrayBuffer>;
  private readonly removeEffectResource: (name: string) => Promise<void>;
  private readonly getUrl: (name: string) => string;

  private musicElement?: HTMLAudioElement;
  private musicConnectedToWebAudio = false;
  private musicResumeUnregister?: () => void;
  private currentMusicPath?: string;
  private scene?: AudioActionType;
  private musicVolume = 1;
  private musicEnabled = false;
  private musicPendingPlay = false;
  private musicGeneration = 0;
  private musicFallbackAttempted = false;
  private musicObjectUrl?: string;

  private effectsEnabled = true;
  private effectVolume = 1;
  private effectGeneration = 0;

  constructor(deps: AudioManagerDependencies = {}) {
    this.engine = deps.engine ?? sharedAudioEngine;
    this.createAudioEl = deps.createAudioElement ?? createAudioElement;
    this.loadEffectResource = deps.loadEffectResource ?? loadAudio;
    this.removeEffectResource = deps.removeEffectResource ?? removeAudio;
    this.getUrl = deps.getUrl ?? getAudioUrl;
  }

  public changeScene(scene: AudioActionType, followEnvironment: boolean) {
    if (this.scene === scene) return;
    // 首次选曲和静音期间记录场景不受自动切歌开关限制。
    if (this.musicEnabled && this.scene !== undefined && !followEnvironment)
      return;
    this.scene = scene;
    if (this.musicEnabled) void this.playMusic();
  }

  public setMusicEnabled(enabled: boolean) {
    if (this.musicEnabled === enabled) return;
    this.musicEnabled = enabled;
    if (enabled) {
      void this.playMusic();
    } else {
      this.stopMusic();
    }
  }

  public updateMusicVolume(volume: number) {
    this.musicVolume = clampAudioVolume(volume);
    this.engine.setMusicVolume(this.musicVolume);
    if (this.musicElement && !this.musicConnectedToWebAudio) {
      setElementVolumeSafely(this.musicElement, this.musicVolume);
    }
  }

  private ensureMusicElement(): HTMLAudioElement | undefined {
    if (!this.musicElement) {
      const audioEl = this.createAudioEl();
      if (!audioEl) return undefined;
      audioEl.preload = "none";
      audioEl.loop = false;
      audioEl.addEventListener?.("ended", this.handleMusicEnded);
      audioEl.addEventListener?.("error", this.handleMusicError);
      this.musicElement = audioEl;
    }

    if (!this.musicConnectedToWebAudio) {
      this.musicConnectedToWebAudio = this.engine.connectMediaElement(
        this.musicElement,
      );
      if (this.musicConnectedToWebAudio) {
        this.engine.setMusicVolume(this.musicVolume);
        // 音量已交由 musicGainNode 控制，元素本体保持满幅避免双重衰减。
        setElementVolumeSafely(this.musicElement, 1);
      } else {
        // 环境不支持 createMediaElementSource 时安全回退至 audio.volume。
        setElementVolumeSafely(this.musicElement, this.musicVolume);
      }
    }

    return this.musicElement;
  }

  private handleMusicEnded = () => {
    if (!this.musicEnabled) return;
    void this.playMusic();
  };

  private handleMusicError = () => {
    if (!this.musicEnabled || !this.currentMusicPath || !this.musicElement)
      return;
    this.musicPendingPlay = false;
    this.engine.syncListeners();
    if (this.musicFallbackAttempted) return;
    this.musicFallbackAttempted = true;
    void this.playCachedMusic(
      this.musicElement,
      this.currentMusicPath,
      this.musicGeneration,
    );
  };

  private async playCachedMusic(
    audioEl: HTMLAudioElement,
    name: string,
    generation: number,
  ) {
    try {
      const cached =
        (await get<ArrayBuffer | Blob>(name, cachedAudio)) ??
        (await get<ArrayBuffer | Blob>(this.getUrl(name), cachedAudio));
      if (!cached || !this.musicEnabled || generation !== this.musicGeneration)
        return;
      const blob =
        cached instanceof Blob
          ? cached
          : new Blob([cached], { type: "audio/mpeg" });
      if (!blob.size) return;
      this.musicObjectUrl = URL.createObjectURL(blob);
      // 切换来源后忽略原先流式播放的异步回调。
      const nextGeneration = ++this.musicGeneration;
      audioEl.src = this.musicObjectUrl;
      this.triggerMusicPlay(audioEl, nextGeneration);
    } catch (error) {
      if (generation === this.musicGeneration)
        console.warn("无法读取音乐缓存", name, error);
    }
  }

  private releaseMusicObjectUrl() {
    if (this.musicObjectUrl) URL.revokeObjectURL(this.musicObjectUrl);
    this.musicObjectUrl = undefined;
  }

  /** 手势解锁或页面切回前台时同步尝试续播挂起的 BGM。 */
  private handleMusicResume = () => {
    if (!this.musicEnabled || !this.musicElement) return;
    if (!this.musicPendingPlay && !this.musicElement.paused) return;
    this.triggerMusicPlay(this.musicElement, this.musicGeneration);
  };

  private triggerMusicPlay(audioEl: HTMLAudioElement, generation: number) {
    this.musicPendingPlay = true;
    this.engine.syncListeners();
    void this.engine.resumeContext();
    const onFailure = (error: unknown) => {
      if (generation !== this.musicGeneration || !this.musicEnabled) return;
      const name = (error as { name?: string } | null)?.name;
      // 换曲中断无需重试，自动播放受限则等待下次手势。
      if (name === "AbortError" || name === "NotAllowedError") return;
      this.handleMusicError();
    };
    try {
      void Promise.resolve(audioEl.play()).then(() => {
        if (generation === this.musicGeneration && this.musicEnabled) {
          this.musicPendingPlay = false;
          this.engine.syncListeners();
        }
      }, onFailure);
    } catch (error) {
      onFailure(error);
    }
  }

  private async playMusic() {
    if (this.scene === undefined || !this.musicEnabled) return;
    const name = getMusicName(this.scene, this.currentMusicPath);
    if (!name) return;

    const audioEl = this.ensureMusicElement();
    if (!audioEl) return;

    const generation = ++this.musicGeneration;
    this.musicFallbackAttempted = false;
    this.currentMusicPath = name;
    const url = this.getUrl(name);

    // 必须在赋值 src 之前配置 crossOrigin，保证跨域流式音频可被 WebAudio 读取。
    if (isCrossOriginUrl(url)) {
      audioEl.crossOrigin = "anonymous";
    } else {
      audioEl.removeAttribute?.("crossorigin");
      audioEl.crossOrigin = null;
    }

    audioEl.pause?.();
    this.releaseMusicObjectUrl();
    audioEl.src = url;
    if (!this.musicResumeUnregister) {
      this.musicResumeUnregister = this.engine.registerResumeHook(
        this.handleMusicResume,
        () => this.musicPendingPlay,
      );
    }

    this.triggerMusicPlay(audioEl, generation);
  }

  private stopMusic() {
    this.musicGeneration++;
    this.musicPendingPlay = false;
    this.musicResumeUnregister?.();
    this.musicResumeUnregister = undefined;
    this.releaseMusicObjectUrl();
    if (!this.musicElement) return;
    this.musicElement.pause?.();
    // 使用 removeAttribute("src") + load() 释放媒体缓冲，避免赋值空串触发错误请求。
    if (typeof this.musicElement.removeAttribute === "function") {
      this.musicElement.removeAttribute("src");
      this.musicElement.load?.();
    } else {
      this.musicElement.src = "";
    }
  }

  public updateEffects(enabled: boolean, volume: number) {
    this.effectsEnabled = enabled;
    this.effectVolume = clampAudioVolume(volume);
    this.engine.setEffectsActive(enabled);
    this.engine.setEffectVolume(enabled ? this.effectVolume : 0);
    if (!enabled || !this.effectVolume) {
      this.effectGeneration++;
      this.engine.stopAllEffects();
    }
  }

  public async warmEffect(effect: AudioActionType) {
    const name = getEffectName(effect);
    if (
      !name ||
      !this.effectsEnabled ||
      !this.effectVolume ||
      (typeof navigator !== "undefined" && navigator.onLine === false) ||
      this.engine.hasCachedEffectBuffer(name)
    )
      return;
    try {
      await this.engine.getOrDecodeEffectBuffer(name, () =>
        this.loadEffectResource(name),
      );
    } catch {
      // 预热失败时由首次实际播放重试。
    }
  }

  public playEffect(
    effect: AudioActionType,
    volume: number,
  ): Promise<void> | undefined {
    const name = getEffectName(effect);
    if (!name || !this.effectsEnabled) return;
    const next = clampAudioVolume(volume);
    if (!next) {
      if (this.effectVolume) this.updateEffects(true, 0);
      return;
    }
    const ctx = this.engine.getContext();
    if (!ctx) return;
    if (this.effectVolume !== next) {
      this.effectVolume = next;
      this.engine.setEffectVolume(next);
    }
    // 双方抽卡和多段伤害、回复来自独立协议消息，不能按重复触发丢弃。
    const distinct =
      effect === AudioActionType.SOUND_DRAW ||
      effect === AudioActionType.SOUND_DAMAGE ||
      effect === AudioActionType.SOUND_RECOVER;
    const cached = this.engine.cachedEffect(name);
    if (ctx.state === "running" && cached) {
      this.engine.playEffectBuffer(cached, this.engine.beginEffect(distinct));
      return;
    }
    this.engine.setEffectsActive(true);
    const request = this.engine.beginEffect(distinct);
    return this.loadAndPlayEffect(name, request);
  }

  private async loadAndPlayEffect(
    name: string,
    request: ReturnType<SharedAudioEngine["beginEffect"]>,
  ) {
    const generation = this.effectGeneration;
    let buffer: AudioBuffer | undefined;
    try {
      buffer = await this.engine.getOrDecodeEffectBuffer(name, () =>
        this.loadEffectResource(name),
      );
    } catch (error) {
      if (generation !== this.effectGeneration || !this.effectsEnabled) return;
      console.warn("Unable to play audio", name, error);
      void this.removeEffectResource(name);
      return;
    }

    // 加载和解码期间若音效已被静音或关闭，立即中止播放。
    if (!buffer || generation !== this.effectGeneration || !this.effectsEnabled)
      return;
    this.engine.playEffectBuffer(buffer, request);
  }

  /** 释放管理器与关联资源（主要用于单元测试隔离）。 */
  public dispose() {
    this.stopMusic();
    this.effectsEnabled = false;
    this.effectGeneration++;
    this.engine.stopAllEffects();
    this.engine.setEffectsActive(false);
    if (this.musicElement) {
      this.musicElement.removeEventListener?.("ended", this.handleMusicEnded);
      this.musicElement.removeEventListener?.("error", this.handleMusicError);
      this.musicElement = undefined;
    }
    this.musicConnectedToWebAudio = false;
    this.currentMusicPath = undefined;
    this.scene = undefined;
  }
}

export const audioManager = new AudioManager();
