import classNames from "classnames";
import { CSSProperties, SyntheticEvent, useEffect, useState } from "react";

import { getCardImgUrl } from "@/api";
import { useConfig } from "@/config";
import {
  cardImageRegistry,
  shouldUseAnonymousCrossOrigin,
} from "@/infra/cardImageRegistry";
import { getCachedThumbUrl, requestCardThumbUrl } from "@/infra/cardThumbCache";

import styles from "./index.module.scss";

const { assetsPath } = useConfig();

interface Props {
  className?: string;
  isBack?: boolean;
  backSrc?: string;
  code?: number;
  targeted?: boolean;
  disabled?: boolean;
  style?: CSSProperties;
  width?: number | string;
  loading?: "eager" | "lazy";
  /** 启用轻量硬件降采样缩略图缓存与默认懒加载（适用于组卡小网格与历史微缩图）。 */
  thumbnail?: boolean;
  onClick?: () => void;
  onLoad?: () => void;
  onError?: () => void;
}

export const YgoCard: React.FC<Props> = ({
  className,
  code = 0,
  isBack = false,
  backSrc,
  targeted = false,
  disabled = false,
  width,
  style,
  loading,
  thumbnail = false,
  onClick,
  onLoad,
  onError,
}) => {
  const showingBack = isBack || code === 0;
  const [failedBackSrc, setFailedBackSrc] = useState<string | null>(null);
  const fullSrc =
    showingBack && backSrc && failedBackSrc !== backSrc
      ? backSrc
      : getCardImgUrl(code, isBack);
  const isFullReady = cardImageRegistry.isReady(fullSrc);
  // 已在全局内存保活池解码就绪的图像零网络开销，强制 eager + sync 首帧直出避免画廊/弹窗白闪；未就绪图像严格保留 lazy 懒加载。
  const effectiveLoading = isFullReady
    ? "eager"
    : loading ?? (thumbnail ? "lazy" : "eager");

  // 记录当前原图地址的缩略图失效与高清原图预解码状态。
  const [failedThumbUrl, setFailedThumbUrl] = useState<string | null>(null);
  const [decodedFullSrc, setDecodedFullSrc] = useState<string | null>(null);

  const cachedThumb = showingBack ? undefined : getCachedThumbUrl(fullSrc);
  const usableThumb =
    cachedThumb && cachedThumb !== failedThumbUrl ? cachedThumb : undefined;

  // 详情/弹窗大图模式下：若全局强引用保活池已解码就绪，第 0 帧直接同步直出高清原图（零 blob->原图二次切换闪烁）；
  // 仅当原图尚未入池且已有缩略图缓存时才用缩略图垫底，并复用全局去重池高优解码原图。
  const shouldProgressiveUpgrade =
    !showingBack &&
    !thumbnail &&
    !isFullReady &&
    Boolean(usableThumb) &&
    decodedFullSrc !== fullSrc;

  useEffect(() => {
    if (!shouldProgressiveUpgrade) return;
    let cancelled = false;
    const commitFull = () => {
      if (!cancelled) setDecodedFullSrc(fullSrc);
    };
    cardImageRegistry
      .load(fullSrc, { priority: "high" })
      .then(commitFull, commitFull);

    return () => {
      cancelled = true;
    };
  }, [shouldProgressiveUpgrade, fullSrc]);

  // 当全局强引用保活池已拥有该高清原图时（含对局 ActionHistory 等 thumbnail 场景），
  // 直接复用已解码内存原图，彻底省去 Worker 缩略图编码与 blob 二次切换；
  // 仅当原图已滑出 360 槽保活池但仍留在 256 槽缩略图缓存时才回退使用 usableThumb。
  const imgSrc = showingBack
    ? fullSrc
    : isFullReady
    ? fullSrc
    : thumbnail
    ? usableThumb ?? fullSrc
    : shouldProgressiveUpgrade && usableThumb
    ? usableThumb
    : fullSrc;

  const handleLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const targetEl = event.currentTarget;
    const wasAlreadyReady = cardImageRegistry.isReady(fullSrc);
    if (imgSrc === fullSrc) {
      cardImageRegistry.adopt(fullSrc, targetEl);
    }
    // 组卡虚拟列表首次加载原图完成后，直接将现成 HTMLImageElement 的位图零网络移交 Worker 编码进 thumbCache 备用，
    // 绝不让 Worker 重新 fetch(url)，也不原地修改当前已在屏的 imgSrc 引起二次闪烁重绘。
    if (
      thumbnail &&
      !showingBack &&
      !wasAlreadyReady &&
      !usableThumb &&
      imgSrc === fullSrc
    ) {
      void requestCardThumbUrl(fullSrc, undefined, undefined, targetEl);
    }
    onLoad?.();
  };

  const handleError = () => {
    if (usableThumb && imgSrc === usableThumb) {
      // 缩略图 ObjectURL 失效时原地回退高清原图，避免白框。
      setFailedThumbUrl(usableThumb);
      return;
    }
    // 自定义卡背失败时只回退一次；默认卡背出错不重复切换同一地址。
    if (showingBack && backSrc && fullSrc === backSrc) {
      setFailedBackSrc(backSrc);
    }
    onError?.();
  };

  return (
    <div
      className={classNames(styles["ygo-card"], className)}
      style={{ width, ...style }}
      onClick={onClick}
    >
      <img
        key={fullSrc}
        className={classNames(styles.image, {
          [styles["back-image"]]: showingBack,
        })}
        src={imgSrc}
        crossOrigin={
          shouldUseAnonymousCrossOrigin(imgSrc) ? "anonymous" : undefined
        }
        alt=""
        loading={effectiveLoading}
        decoding={
          isFullReady && imgSrc === fullSrc && effectiveLoading === "eager"
            ? "sync"
            : "async"
        }
        draggable={false}
        onLoad={handleLoad}
        onError={handleError}
      />
      {targeted && (
        <div className={styles.targeted}>
          <img src={`${assetsPath}/targeted.png`} alt="" />
        </div>
      )}
      {disabled && (
        <div className={styles.disabled}>
          <img src={`${assetsPath}/disabled.png`} alt="" />
        </div>
      )}
    </div>
  );
};
