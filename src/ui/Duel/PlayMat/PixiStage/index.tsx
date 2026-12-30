import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSnapshot } from "valtio";

import {
  notifyDuelStageMounted,
  registerReplayLayoutOwner,
} from "@/infra/duelPresentationBus";
import { replayStore } from "@/stores";
import { connectionStore } from "@/stores/connectionStore";
import { fieldInspection } from "@/stores/fieldInspection";

import matStyles from "../Mat/index.module.scss";
import { FieldControls } from "../Menu";
import { SummonEffect } from "../SummonEffect";
import { ZoneCounts } from "../ZoneCounts";
import { isRestoringReplayBoard } from "./anchorBoard";
import { PixiDuelAnimator } from "./animator";
import { FieldArtworkMarkers } from "./FieldArtworkMarkers";
import { HitAnchorLayer } from "./HitAnchorLayer";
import styles from "./index.module.scss";
import { PixiDuelCanvas } from "./PixiDuelCanvas";
import type { ViewportProjectionParams } from "./projection";

export interface PixiMatStageProps {
  onFallbackToDom: () => void;
}

/**
 * PixiJS v8 单画布 2.5D 决斗舞台（通过 React.lazy 按需懒加载，保证首屏 0 字节增量）：
 * - 单块 `<canvas>` 负责底层棋盘/卡片/粒子视觉渲染与单循环按需休眠驱动；
 * - 顶层同源透视投影透明 DOM 锚点层复用原版 `<FieldCardInfo>`、`<LinkArrows>`、`<CardChainMarkers>` 与 `<ZoneCounts>`；
 * - 保留 `finishRender` 双 rAF 确认与 `.duel-mat` 右键取消透传。
 */
export const PixiMatStage: React.FC<PixiMatStageProps> = ({
  onFallbackToDom,
}) => {
  const matRef = useRef<HTMLElement | null>(null);
  const animatorRef = useRef<PixiDuelAnimator | null>(null);
  if (!animatorRef.current) {
    animatorRef.current = new PixiDuelAnimator(isRestoringReplayBoard);
  }
  const animator = animatorRef.current;

  const { catchingUp, layoutRevision } = useSnapshot(connectionStore);
  const { rebuilding } = useSnapshot(replayStore);

  const [viewport, setViewport] = useState<ViewportProjectionParams>(() => ({
    width: typeof window !== "undefined" ? window.innerWidth : 1280,
    height: typeof window !== "undefined" ? window.innerHeight : 720,
    scale: 1,
  }));

  // 挂载时立即接管 duelPresentationBus 并通知录像流舞台已就绪，卸载时释放全部动画与定时器。
  useLayoutEffect(() => {
    animator.attach();
    const unregisterLayoutSync = registerReplayLayoutOwner((revision) =>
      animator.snapAllToResting(revision),
    );
    notifyDuelStageMounted(true);
    return () => {
      unregisterLayoutSync();
      notifyDuelStageMounted(false);
      animator.detach();
    };
  }, [animator]);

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
          <FieldArtworkMarkers />
          <FieldControls />
          <ZoneCounts />
          <SummonEffect />
        </div>
      </div>
      {!hiddenBoard && (
        <HitAnchorLayer
          animator={animator}
          viewport={viewport}
          placeImmediately={placeImmediately}
        />
      )}
      <ReplayRenderConfirmation />
    </section>
  );
};

/** 渲染确认独立订阅，避免仅令牌变化就重新提交整张舞台。 */
const ReplayRenderConfirmation = React.memo(() => {
  const { renderPending, revision } = useSnapshot(replayStore);
  useEffect(() => {
    if (!renderPending) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => replayStore.finishRender(revision));
    });
    return () => cancelAnimationFrame(frame);
  }, [renderPending, revision]);
  return null;
});

export default PixiMatStage;
