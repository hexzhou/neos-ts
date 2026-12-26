import classNames from "classnames";
import { CSSProperties, useEffect, useState } from "react";

import { getCardImgUrl } from "@/api";
import { useConfig } from "@/config";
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
  const effectiveLoading = loading ?? (thumbnail ? "lazy" : "eager");

  // 记录当前原图地址对应的异步缩略图结果与高清原图预解码状态。
  const [thumbEntry, setThumbEntry] = useState<{
    source: string;
    url: string;
  } | null>(null);
  const [failedThumbUrl, setFailedThumbUrl] = useState<string | null>(null);
  const [decodedFullSrc, setDecodedFullSrc] = useState<string | null>(null);

  const cachedThumb = showingBack ? undefined : getCachedThumbUrl(fullSrc);
  const resolvedThumb =
    cachedThumb ??
    (thumbEntry?.source === fullSrc ? thumbEntry.url : undefined);
  const usableThumb =
    resolvedThumb && resolvedThumb !== failedThumbUrl
      ? resolvedThumb
      : undefined;

  // 详情大图模式下：若已有缩略图缓存则第 0 毫秒垫底，后台 img.decode() 高清图完毕后原子无缝替换。
  const shouldProgressiveUpgrade =
    !showingBack &&
    !thumbnail &&
    Boolean(usableThumb) &&
    decodedFullSrc !== fullSrc;

  useEffect(() => {
    if (!shouldProgressiveUpgrade) return;
    let cancelled = false;
    const preloader = new Image();
    if (!/^(?:blob|data):/i.test(fullSrc)) {
      preloader.crossOrigin = "anonymous";
    }
    preloader.decoding = "async";
    preloader.src = fullSrc;

    const commitFull = () => {
      if (!cancelled) setDecodedFullSrc(fullSrc);
    };

    if (typeof preloader.decode === "function") {
      preloader.decode().then(commitFull, () => {
        // decode() 失败时仍切回 fullSrc，让主 <img> 正常走显示或 onError 回退流程。
        commitFull();
      });
    } else {
      preloader.onload = commitFull;
      preloader.onerror = commitFull;
    }

    return () => {
      cancelled = true;
    };
  }, [shouldProgressiveUpgrade, fullSrc]);

  const imgSrc = showingBack
    ? fullSrc
    : thumbnail
    ? usableThumb ?? fullSrc
    : shouldProgressiveUpgrade && usableThumb
    ? usableThumb
    : fullSrc;

  const handleLoad = () => {
    // 缩略图模式下仅在原图真实进入视口加载完成后，才复用 HTTP 磁盘缓存后台降采样，确保 0 额外网络请求。
    if (thumbnail && !showingBack && !usableThumb && imgSrc === fullSrc) {
      const targetSrc = fullSrc;
      void requestCardThumbUrl(targetSrc).then((nextUrl) => {
        if (nextUrl && nextUrl !== targetSrc) {
          setThumbEntry({ source: targetSrc, url: nextUrl });
        }
      });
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
        className={classNames(styles.image, {
          [styles["back-image"]]: showingBack,
        })}
        src={imgSrc}
        crossOrigin={/^(?:blob|data):/i.test(imgSrc) ? undefined : "anonymous"}
        alt=""
        loading={effectiveLoading}
        decoding="async"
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
