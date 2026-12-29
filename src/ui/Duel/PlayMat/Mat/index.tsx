import React, {
  Component,
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSnapshot } from "valtio";

import { ygopro } from "@/api";
import { notifyDuelStageMounted } from "@/infra/duelPresentationBus";
import { cardStore, replayStore } from "@/stores";
import { connectionStore } from "@/stores/connectionStore";
import { fieldInspection } from "@/stores/fieldInspection";

import { AttackDeclaration } from "../AttackDeclaration";
import { Bg } from "../Bg";
import { Card, registerDomDuelPresentation } from "../Card";
import { FieldConnections } from "../FieldConnections";
import {
  FieldRelationsProvider,
  useFieldActiveCards,
} from "../FieldRelationsProvider";
import { FieldControls } from "../Menu";
import { resolveMatRendererMode } from "../PixiStage/rendererMode";
import { SummonEffect } from "../SummonEffect";
import { ZoneCounts } from "../ZoneCounts";
import { computeBoardStackMetrics } from "../ZoneCounts/perfHelpers";
import styles from "./index.module.scss";

// PixiJS v8 舞台独立懒加载，保证首屏入口 index-*.js 零字节增量。
const LazyPixiMatStage = lazy(() => import("../PixiStage"));

interface PixiErrorBoundaryProps {
  onError: () => void;
  children: ReactNode;
}

interface PixiErrorBoundaryState {
  failed: boolean;
}

class PixiErrorBoundary extends Component<
  PixiErrorBoundaryProps,
  PixiErrorBoundaryState
> {
  override state: PixiErrorBoundaryState = { failed: false };

  static getDerivedStateFromError(): PixiErrorBoundaryState {
    return { failed: true };
  }

  override componentDidCatch(error: unknown): void {
    console.warn("PixiJS 决斗舞台运行异常，自动降级为 DOM 模式", error);
    this.props.onError();
  }

  override render(): ReactNode {
    if (this.state.failed) return null;
    return this.props.children;
  }
}

// 后面再改名
export const Mat: React.FC = () => {
  const [fallbackToDom, setFallbackToDom] = useState(false);
  const mode = useMemo(
    () => (fallbackToDom ? "dom" : resolveMatRendererMode()),
    [fallbackToDom],
  );
  const handleFallback = useCallback(() => {
    setFallbackToDom(true);
  }, []);

  if (mode === "webgl") {
    return (
      <PixiErrorBoundary onError={handleFallback}>
        <Suspense
          fallback={
            <section
              className={`${styles.mat} duel-mat`}
              data-renderer="webgl-loading"
            />
          }
        >
          <LazyPixiMatStage onFallbackToDom={handleFallback} />
        </Suspense>
      </PixiErrorBoundary>
    );
  }

  return <DomMat />;
};

/** Wave 3 优化版 DOM 决斗盘（用于 `?renderer=dom` 灰度切换及无 WebGL 环境自动兜底）。 */
const DomMat: React.FC = () => {
  useLayoutEffect(() => {
    registerDomDuelPresentation();
    notifyDuelStageMounted(true);
    return () => {
      notifyDuelStageMounted(false);
    };
  }, []);

  return (
    <section
      className={`${styles.mat} duel-mat`}
      data-renderer="dom"
      onClick={(event) => {
        if (!(event.target as Element).closest('[data-testid="duel-card"]'))
          fieldInspection.pinned = null;
      }}
    >
      <div className={`${styles.camera} duel-mat-camera`}>
        <div className={`${styles.plane} duel-mat-plane`}>
          <Bg />
          <FieldRelationsProvider>
            <div className={`${styles.container} duel-mat-card-container`}>
              <Cards />
            </div>
            <FieldConnections />
            <AttackDeclaration />
            <SummonEffect />
          </FieldRelationsProvider>
          <FieldControls />
          <ZoneCounts />
        </div>
      </div>
    </section>
  );
};

const Cards: React.FC = () => {
  const { catchingUp, layoutRevision } = useSnapshot(connectionStore);
  const { inner } = useSnapshot(cardStore);
  const activeCards = useFieldActiveCards();
  const { rebuilding, renderPending, revision } = useSnapshot(replayStore);
  useEffect(() => {
    if (!renderPending) return;
    // 两次动画帧等待卡片挂载、初始定位和 spring 的 DOM 写入，随后才完成定位。
    // 传回本次 revision，已取消定位留下的回调不能确认新一轮渲染。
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
  // 单遍预计算各堆叠区大小与额外卡组显示索引，消除渲染循环内的 O(N²) 扫描。
  const { stackSizes, extraStackIndices } = useBoardStackMetrics(inner);
  if (rebuilding || catchingUp) return null;
  const { DECK, EXTRA, GRAVE, REMOVED, TZONE } = ygopro.CardZone;
  return (
    <>
      {inner.map((card, i) => {
        const { zone, controller, sequence, is_overlay } = card.location;
        const extraStackIndex = extraStackIndices.get(card.uuid);
        // 顶部三张保留完整内容，下层用轻量表面绘制连续的牌堆边缘。
        const visible =
          !is_overlay &&
          zone !== TZONE &&
          ((zone !== DECK &&
            zone !== EXTRA &&
            zone !== GRAVE &&
            zone !== REMOVED) ||
            (extraStackIndex ?? sequence) >=
              (stackSizes.get(`${controller}-${zone}`) ?? 0) - 3);
        return (
          <Card
            key={`${layoutRevision}-${card.uuid}`}
            card={cardStore.inner[i]}
            placeImmediately={placeImmediately}
            relationActive={activeCards.has(card.uuid)}
            visible={visible}
            extraStackIndex={extraStackIndex}
          />
        );
      })}
    </>
  );
};

function useBoardStackMetrics(
  cards: Parameters<typeof computeBoardStackMetrics>[0],
) {
  return useMemo(() => computeBoardStackMetrics(cards), [cards]);
}
