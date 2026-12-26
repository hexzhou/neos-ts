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
    if (!this.musicEnabled) return;
    this.musicPendingPlay = false;
    console.warn("Unable to stream music", this.currentMusicPath);
  };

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
    try {
      const playResult = audioEl.play?.();
      if (playResult && typeof playResult.then === "function") {
        void playResult
          .then(() => {
            if (generation === this.musicGeneration && this.musicEnabled) {
              this.musicPendingPlay = false;
              this.engine.syncListeners();
            }
          })
          .catch((error: unknown) => {
            if (generation !== this.musicGeneration || !this.musicEnabled)
              return;
            const errName =
              error instanceof Error
                ? error.name
                : (error as { name?: string } | null)?.name;
            // 快速切歌导致的中断属于正常竞态，直接忽略。
            if (errName === "AbortError") return;
            // 自动播放受限，保留挂起状态并在下次手势同步唤醒。
            if (errName === "NotAllowedError") {
              this.musicPendingPlay = true;
              this.engine.syncListeners();
              return;
            }
            this.musicPendingPlay = false;
            this.engine.syncListeners();
            console.warn("Unable to play music", this.currentMusicPath, error);
          });
      } else {
        this.musicPendingPlay = false;
        this.engine.syncListeners();
      }
    } catch (error) {
      if (generation === this.musicGeneration && this.musicEnabled) {
        console.warn("Unable to play music", this.currentMusicPath, error);
      }
    }
  }

  private async playMusic() {
    if (this.scene === undefined || !this.musicEnabled) return;
    const name = getMusicName(this.scene, this.currentMusicPath);
    if (!name) return;

    const audioEl = this.ensureMusicElement();
    if (!audioEl) return;

    const generation = ++this.musicGeneration;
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
    if (!enabled) {
      this.effectGeneration++;
      this.engine.stopAllEffects();
    }
  }

  public async playEffect(effect: AudioActionType, volume: number) {
    const name = getEffectName(effect);
    if (!name) return;

    this.effectsEnabled = true;
    this.effectVolume = clampAudioVolume(volume);
    const ctx = this.engine.getContext();
    if (!ctx) return;
    this.engine.setEffectsActive(true);
    this.engine.setEffectVolume(this.effectVolume);
    // 在同步手势调用栈内立即尝试唤醒 AudioContext，避免 await 解码返回后脱离手势栈被 WebKit 拦截。
    if (ctx.state !== "running" && ctx.state !== "closed") {
      void this.engine.resumeContext();
    }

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
    this.engine.playEffectBuffer(buffer);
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
