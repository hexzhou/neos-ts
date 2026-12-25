import type { OverflowBehavior, OverlayScrollbars } from "overlayscrollbars";
import type { CSSProperties } from "react";

/** 将 OverlayScrollbars 的 overflow 枚举映射为原生 CSS overflow 属性。 */
export function mapOverflowBehavior(
  behavior: OverflowBehavior | undefined,
): CSSProperties["overflowX"] {
  switch (behavior) {
    case "hidden":
      return "hidden";
    case "visible":
    case "visible-hidden":
      return "visible";
    case "scroll":
    case "visible-scroll":
    default:
      return "auto";
  }
}

/**
 * 为触屏原生滚动容器构造与 OverlayScrollbars 实例 API 等价的轻量适配对象，
 * 确保全仓调用 `osInstance()?.elements().viewport` 与 `osInstance()?.update()` 100% 兼容。
 */
export function createNativeOverlayInstance(
  viewport: HTMLDivElement,
  content: HTMLDivElement | null,
): OverlayScrollbars {
  const resolvedContent = content ?? viewport;
  const scrollbarElements = {
    scrollbar: viewport,
    track: viewport,
    handle: viewport,
  };
  const elements = {
    target: viewport,
    host: viewport,
    padding: viewport,
    viewport,
    content: resolvedContent,
    scrollOffsetElement: viewport,
    scrollEventElement: viewport,
    scrollbarHorizontal: scrollbarElements,
    scrollbarVertical: scrollbarElements,
  };

  return {
    elements: () => elements,
    update: () => false,
    options: () => ({}),
    state: () => ({
      overflowEdge: { x: 0, y: 0 },
      overflowAmount: { x: 0, y: 0 },
      overflowStyle: { x: "hidden", y: "scroll" },
      hasOverflow: {
        x: viewport.scrollWidth > viewport.clientWidth,
        y: viewport.scrollHeight > viewport.clientHeight,
      },
      padding: { t: 0, r: 0, b: 0, l: 0 },
      paddingAbsolute: false,
      directionRTL: false,
      sleeping: false,
      destroyed: false,
    }),
    on: () => () => undefined,
    off: () => undefined,
    destroy: () => undefined,
  } as unknown as OverlayScrollbars;
}
