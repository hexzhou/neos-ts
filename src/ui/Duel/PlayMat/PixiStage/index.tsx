import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSnapshot } from "valtio";

import { replayStore } from "@/stores";
import { connectionStore } from "@/stores/connectionStore";
import { fieldInspection } from "@/stores/fieldInspection";

import { FieldRelationsProvider } from "../FieldRelationsProvider";
import matStyles from "../Mat/index.module.scss";
import { FieldControls } from "../Menu";
import { SummonEffect } from "../SummonEffect";
import { PixiDuelAnimator } from "./animator";
import { HitAnchorLayer } from "./HitAnchorLayer";
import styles from "./index.module.scss";
import { PixiDuelCanvas } from "./PixiDuelCanvas";
import type { ViewportProjectionParams } from "./projection";

export interface PixiMatStageProps {
  onFallbackToDom: () => void;
}

/**
 * PixiJS v8 单画布 2.5D 决斗舞台（通过 React.lazy 按需懒加载，保证首屏 0 字节增量）：
 * - 单块 `<canvas>` 负责全部决斗盘视觉渲染与 60/120fps 纯数值动画；
 * - 顶层同源透视投影透明 DOM 锚点层负责 100% 交互、快捷键、下拉菜单与自动化语义兼容；
 * - 保留 `finishRender` 双 rAF 确认与 `.duel-mat` 右键取消透传。
 */
export const PixiMatStage: React.FC<PixiMatStageProps> = ({
  onFallbackToDom,
}) => {
  const matRef = useRef<HTMLElement | null>(null);
  const animatorRef = useRef<PixiDuelAnimator | null>(null);
  if (!animatorRef.current) {
    animatorRef.current = new PixiDuelAnimator();
  }
  const animator = animatorRef.current;

  const { catchingUp, layoutRevision } = useSnapshot(connectionStore);
  const { rebuilding, renderPending, revision } = useSnapshot(replayStore);

  const [viewport, setViewport] = useState<ViewportProjectionParams>(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 720,
    scale: 1,
  }));

  // 挂载时立即接管 duelPresentationBus，卸载时释放全部动画与定时器。
  useLayoutEffect(() => {
    animator.attach();
    return () => {
      animator.detach();
    };
  }, [animator]);

  // 与原 Mat 保持一致的双 rAF 渲染确认机制，保证 replay seek 与快照采集严格同步。
  useEffect(() => {
    if (!renderPending) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => replayStore.finishRender(revision));
    });
    return () => cancelAnimationFrame(frame);
  }, [renderPending, revision]);

  // 只在本轮补发后的首次布局直接落位，后续新卡仍正常演出。
  const placedRevision = useRef(0);
  const placeImmediately = layoutRevision !== placedRevision.current;
  useLayoutEffect(() => {
    if (!rebuilding && !catchingUp) placedRevision.current = layoutRevision;
  }, [rebuilding, catchingUp, layoutRevision]);

  const hiddenBoard = rebuilding || catchingUp;

  return (
    <section
      ref={matRef}
      className={`${matStyles.mat} duel-mat`}
      data-renderer="webgl"
      onClick={(event) => {
        if (!(event.target as Element).closest('[data-testid="duel-card"]')) {
          fieldInspection.pinned = null;
        }
      }}
    >
      <PixiDuelCanvas
        animator={animator}
        hostRef={matRef}
        onInitError={() => onFallbackToDom()}
        onViewportChange={setViewport}
      />
      <div
        className={`${matStyles.camera} duel-mat-camera ${styles.flatCamera}`}
      >
        <div
          className={`${matStyles.plane} duel-mat-plane ${styles.flatPlane}`}
        >
          <FieldControls />
          <SummonEffect />
        </div>
      </div>
      {!hiddenBoard && (
        <FieldRelationsProvider>
          <HitAnchorLayer
            animator={animator}
            viewport={viewport}
            placeImmediately={placeImmediately}
          />
        </FieldRelationsProvider>
      )}
    </section>
  );
};

export default PixiMatStage;
