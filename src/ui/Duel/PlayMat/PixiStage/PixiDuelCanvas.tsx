import React, { useEffect, useRef } from "react";

import { type PixiDuelAnimator } from "./animator";
import styles from "./index.module.scss";
import { PixiDuelStageRenderer } from "./stageRenderer";

export interface PixiDuelCanvasProps {
  animator: PixiDuelAnimator;
  hostRef: React.RefObject<HTMLElement>;
  onInitError: (error: unknown) => void;
  onViewportChange?: (viewport: {
    width: number;
    height: number;
    scale: number;
  }) => void;
}

function readAdaptiveScale(): number {
  if (typeof document === "undefined") return 1;
  const raw = parseFloat(
    getComputedStyle(document.documentElement).getPropertyValue(
      "--neos-adaptive-scale",
    ),
  );
  return Number.isFinite(raw) && raw > 0 ? raw : 1;
}

/**
 * 单画布 PixiJS v8 决斗舞台包装组件：
 * - 响应容器尺寸与 `--neos-adaptive-scale` 变化，实时同步同源透视投影参数；
 * - 任何 WebGL/Pixi 初始化异常都会立刻触发 `onInitError` 平滑回退至 DOM 决斗盘。
 */
export const PixiDuelCanvas: React.FC<PixiDuelCanvasProps> = ({
  animator,
  hostRef,
  onInitError,
  onViewportChange,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<PixiDuelStageRenderer | null>(null);
  const onInitErrorRef = useRef(onInitError);
  const onViewportChangeRef = useRef(onViewportChange);
  onInitErrorRef.current = onInitError;
  onViewportChangeRef.current = onViewportChange;

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) return;

    let disposed = false;

    const measureAndSync = () => {
      const rect = host.getBoundingClientRect();
      const width = Math.max(
        1,
        Math.round(rect.width || window.innerWidth || 1280),
      );
      const height = Math.max(
        1,
        Math.round(rect.height || window.innerHeight || 720),
      );
      const scale = readAdaptiveScale();
      const nextViewport = { width, height, scale };
      animator.setViewport(nextViewport);
      rendererRef.current?.resize(width, height);
      rendererRef.current?.requestRedraw();
      onViewportChangeRef.current?.(nextViewport);
      return nextViewport;
    };

    const initial = measureAndSync();

    const renderer = new PixiDuelStageRenderer({
      canvas,
      animator,
    });
    rendererRef.current = renderer;

    void renderer.init(initial.width, initial.height).catch((error) => {
      if (disposed) return;
      animator.setRenderingAvailable(false);
      console.warn("PixiJS 决斗舞台初始化失败，自动降级为 DOM 模式", error);
      renderer.destroy();
      rendererRef.current = null;
      onInitErrorRef.current(error);
    });

    const resizeObserver = new ResizeObserver(() => {
      if (!disposed) measureAndSync();
    });
    resizeObserver.observe(host);

    // 监听根元素 style 与 portrait/landscape 属性变更，捕获 --neos-adaptive-scale 实时变化。
    const attrObserver = new MutationObserver(() => {
      if (!disposed) measureAndSync();
    });
    attrObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        "style",
        "data-duel-portrait",
        "data-duel-landscape",
        "data-duel-stage",
      ],
    });

    const onWindowResize = () => {
      if (!disposed) measureAndSync();
    };
    window.addEventListener("resize", onWindowResize);
    window.visualViewport?.addEventListener("resize", onWindowResize);

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      attrObserver.disconnect();
      window.removeEventListener("resize", onWindowResize);
      window.visualViewport?.removeEventListener("resize", onWindowResize);
      renderer.destroy();
      if (rendererRef.current === renderer) {
        rendererRef.current = null;
      }
    };
  }, [animator, hostRef]);

  return (
    <canvas
      ref={canvasRef}
      className={styles.canvas}
      data-testid="duel-pixi-canvas"
      aria-hidden="true"
    />
  );
};
