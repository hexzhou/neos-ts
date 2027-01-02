import { useLayoutEffect } from "react";

import {
  fitViewport,
  FULL_HAND_DESIGN_HEIGHT,
  PORTRAIT_STACKED_SPACE,
  type ViewportLayout,
} from "./viewportScale";

const DESIGN_WIDTH = 1000;
const DESIGN_HEIGHT = 620;
const MIN_SCALE = 0.3;
const viewportListeners = new Set<() => void>();

export function subscribeAdaptiveViewport(listener: () => void) {
  viewportListeners.add(listener);
  return () => {
    viewportListeners.delete(listener);
  };
}

export interface AdaptiveViewportScaleOptions {
  designWidth?: number;
  designHeight?: number;
  minScale?: number;
  duel?: boolean;
}

const setViewportScale = ({
  designWidth = DESIGN_WIDTH,
  designHeight = DESIGN_HEIGHT,
  minScale = MIN_SCALE,
  layout,
  duelStage,
}: Pick<
  AdaptiveViewportScaleOptions,
  "designWidth" | "designHeight" | "minScale"
> & {
  layout: ViewportLayout;
  duelStage: boolean;
}) => {
  const landscapeDuel = layout === "landscapeDuel";
  const root = document.documentElement;
  root.toggleAttribute("data-duel-stage", duelStage);
  root.toggleAttribute("data-duel-desktop", layout === "desktopDuel");
  root.toggleAttribute("data-duel-landscape", landscapeDuel);
  root.toggleAttribute("data-duel-portrait", layout === "portraitDuel");
  const visual = window.visualViewport;
  const visibleHeight = visual?.height ?? window.innerHeight;
  root.toggleAttribute("data-duel-short-viewport", visibleHeight <= 360);
  if (landscapeDuel) {
    root.style.setProperty("--duel-visible-height", `${visibleHeight}px`);
    root.style.setProperty(
      "--duel-visible-width",
      `${visual?.width ?? window.innerWidth}px`,
    );
    root.style.setProperty("--duel-offset-x", `${visual?.offsetLeft ?? 0}px`);
    root.style.setProperty("--duel-offset-y", `${visual?.offsetTop ?? 0}px`);
  }
  const viewportWidth = Math.max(
    landscapeDuel ? document.body.clientWidth : window.innerWidth,
    1,
  );
  const viewportHeight = Math.max(
    landscapeDuel ? document.body.clientHeight : window.innerHeight,
    1,
  );
  const bottomInset =
    layout === "portraitDuel"
      ? parseFloat(
          getComputedStyle(root).getPropertyValue("--duel-bottom-inset"),
        ) || 0
      : 0;
  const { rail, scale, uiScale, offsetY } = fitViewport(
    viewportWidth,
    viewportHeight,
    designWidth,
    designHeight,
    minScale,
    layout,
    bottomInset,
  );
  // Larger menus such as replay can use a separate chain row.
  const lowerSpace =
    (viewportHeight - FULL_HAND_DESIGN_HEIGHT * scale) / 2 -
    offsetY -
    Math.max(8, bottomInset);
  root.toggleAttribute(
    "data-duel-compact-tools",
    layout === "portraitDuel" && lowerSpace < PORTRAIT_STACKED_SPACE,
  );
  if (layout === "portraitDuel") {
    root.style.setProperty("--duel-board-offset-y", `${offsetY}px`);
    root.style.setProperty(
      "--duel-scaled-height",
      `${FULL_HAND_DESIGN_HEIGHT * scale}px`,
    );
  }
  if (landscapeDuel) {
    // A height-limited board leaves additional room to either side.
    const free = (viewportWidth - designWidth * scale) / 2 - 4;
    root.style.setProperty(
      "--duel-rail",
      `${Math.max(rail, Math.min(300, free))}px`,
    );
  }

  // 触屏电脑或高分屏平板（duelStage 下的 default 布局）在超过 1536×864 时同样按比例放大决斗浮层。
  const effectiveUiScale =
    duelStage && layout === "default"
      ? Math.max(1, Math.min(viewportWidth / 1536, viewportHeight / 864))
      : uiScale;
  root.style.setProperty("--duel-ui-scale", String(effectiveUiScale));
  root.style.setProperty("--neos-adaptive-scale", `${scale}`);
  // 决斗页不逆向撑大 #root，直接采用真实视口尺寸，由 .duel-mat-plane 内部承担等比 3D 缩放。
  root.style.setProperty(
    "--neos-adaptive-width",
    `${duelStage ? viewportWidth : viewportWidth / scale}px`,
  );
  root.style.setProperty(
    "--neos-adaptive-height",
    `${duelStage ? viewportHeight : viewportHeight / scale}px`,
  );
  for (const listener of viewportListeners) listener();
};

export const useAdaptiveViewportScale = (
  options?: AdaptiveViewportScaleOptions,
) => {
  const designWidth = options?.designWidth;
  const designHeight = options?.designHeight;
  const minScale = options?.minScale;
  const duel = options?.duel;

  useLayoutEffect(() => {
    document.documentElement.toggleAttribute("data-duel", !!duel);
    const touch = window.matchMedia("(any-pointer: coarse)");
    const landscape = window.matchMedia(
      "(orientation: landscape) and (any-pointer: coarse)",
    );
    const portrait = window.matchMedia(
      "(max-width: 600px) and (orientation: portrait) and (any-pointer: coarse)",
    );
    const update = () => {
      let layout: ViewportLayout = "default";
      if (duel && !touch.matches) layout = "desktopDuel";
      if (duel && portrait.matches) layout = "portraitDuel";
      if (
        duel &&
        landscape.matches &&
        (window.visualViewport?.height ?? window.innerHeight) <= 600
      )
        layout = "landscapeDuel";
      setViewportScale({
        designWidth,
        designHeight,
        minScale,
        layout,
        duelStage: Boolean(duel),
      });
    };
    let frame = 0;
    const scheduleUpdate = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };

    update();
    touch.addEventListener("change", scheduleUpdate);
    portrait.addEventListener("change", scheduleUpdate);
    landscape.addEventListener("change", scheduleUpdate);
    const observer = new ResizeObserver(scheduleUpdate);
    if (duel) observer.observe(document.body);
    window.visualViewport?.addEventListener("scroll", scheduleUpdate);
    window.addEventListener("resize", scheduleUpdate);
    window.visualViewport?.addEventListener("resize", scheduleUpdate);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.documentElement.style.removeProperty("--duel-ui-scale");
      document.documentElement.style.removeProperty("--duel-board-offset-y");
      touch.removeEventListener("change", scheduleUpdate);
      portrait.removeEventListener("change", scheduleUpdate);
      landscape.removeEventListener("change", scheduleUpdate);
      document.documentElement.style.removeProperty("--duel-scaled-height");
      document.documentElement.removeAttribute("data-duel-stage");
      document.documentElement.removeAttribute("data-duel");
      document.documentElement.removeAttribute("data-duel-reader");
      document.documentElement.removeAttribute("data-duel-desktop");
      document.documentElement.removeAttribute("data-duel-landscape");
      document.documentElement.removeAttribute("data-duel-portrait");
      document.documentElement.removeAttribute("data-duel-short-viewport");
      document.documentElement.removeAttribute("data-duel-compact-tools");
      window.visualViewport?.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      window.visualViewport?.removeEventListener("resize", scheduleUpdate);
    };
  }, [designWidth, designHeight, minScale, duel]);
};
