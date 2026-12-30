import React, { useEffect, useRef } from "react";

import { subscribeAdaptiveViewport } from "@/hook/useAdaptiveViewportScale";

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
    document.documentElement.style.getPropertyValue("--neos-adaptive-scale"),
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
    let measureFrame: number | undefined;
    let viewport: { width: number; height: number; scale: number } | undefined;

    const measureAndSync = () => {
      // Canvas and hit anchors both use mat-local coordinates. The mat's
      // CSS transform moves and scales them together to clear the picker.
      const width = Math.max(1, host.clientWidth || window.innerWidth || 1280);
      const height = Math.max(
        1,
        host.clientHeight || window.innerHeight || 720,
      );
      const scale = readAdaptiveScale();
      animator.cacheStageFrame(host.getBoundingClientRect(), width, height);
      if (
        viewport?.width === width &&
        viewport.height === height &&
        viewport.scale === scale
      )
        return viewport;
      const nextViewport = { width, height, scale };
      viewport = nextViewport;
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

    const scheduleMeasure = () => {
      if (disposed || measureFrame !== undefined) return;
      measureFrame = requestAnimationFrame(() => {
        measureFrame = undefined;
        measureAndSync();
      });
    };
    const resizeObserver = new ResizeObserver(() => {
      if (disposed) return;
      if (measureFrame !== undefined) cancelAnimationFrame(measureFrame);
      measureFrame = undefined;
      measureAndSync();
    });
    resizeObserver.observe(host);
    const onTransitionEnd = (event: TransitionEvent) => {
      if (
        event.target === host &&
        (event.propertyName === "transform" ||
          event.propertyName === "translate")
      )
        scheduleMeasure();
    };
    host.addEventListener("transitionend", onTransitionEnd);

    const unsubscribeViewport = subscribeAdaptiveViewport(() => {
      scheduleMeasure();
    });

    window.addEventListener("resize", scheduleMeasure);
    window.visualViewport?.addEventListener("resize", scheduleMeasure);

    return () => {
      disposed = true;
      if (measureFrame !== undefined) cancelAnimationFrame(measureFrame);
      resizeObserver.disconnect();
      host.removeEventListener("transitionend", onTransitionEnd);
      unsubscribeViewport();
      window.removeEventListener("resize", scheduleMeasure);
      window.visualViewport?.removeEventListener("resize", scheduleMeasure);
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
