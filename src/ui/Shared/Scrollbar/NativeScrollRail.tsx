import { type RefObject, useLayoutEffect, useRef } from "react";

import {
  nativeDragOffset,
  nativeScrollGeometry,
  nativeThumbOffset,
} from "./nativeScrollGeometry";

interface Props {
  axis: "x" | "y";
  viewportRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
}

/** An optional always-visible handle for a native viewport. */
export function NativeScrollRail({ axis, viewportRef, contentRef }: Props) {
  const railRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    const rail = railRef.current;
    const thumb = thumbRef.current;
    if (!viewport || !content || !rail || !thumb) return;
    const horizontal = axis === "x";
    const scroll = horizontal ? "scrollLeft" : "scrollTop";
    const coordinate = horizontal ? "clientX" : "clientY";
    let geometry: ReturnType<typeof nativeScrollGeometry>;
    let offset = 0;
    let frame: number | undefined;
    let drag: { id: number; coordinate: number; offset: number } | undefined;

    let viewSize = 0;
    let trackSize = 0;
    let needsMeasure = true;
    const drawThumb = () => {
      frame = undefined;
      offset = viewport[scroll];
      if (needsMeasure) {
        needsMeasure = false;
        geometry = nativeScrollGeometry(
          viewSize,
          horizontal ? viewport.scrollWidth : viewport.scrollHeight,
          trackSize,
        );
        const visibility = geometry ? "visible" : "hidden";
        if (rail.style.visibility !== visibility)
          rail.style.visibility = visibility;
      }
      if (!geometry) return;
      const start =
        nativeThumbOffset(offset, geometry.range, geometry.thumb) * 100;
      thumb.style.transform = horizontal
        ? "translateX(" + start + "%) scaleX(" + geometry.thumb + ")"
        : "translateY(" + start + "%) scaleY(" + geometry.thumb + ")";
    };
    const scheduleThumb = () => {
      if (frame === undefined) frame = requestAnimationFrame(drawThumb);
    };
    // The observer supplies layout dimensions. CSS zoom converts thumb travel
    // to the same screen-pixel units as pointer events, without reading a rect.
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === rail) {
          const size = entry.borderBoxSize?.[0];
          const length = horizontal
            ? size?.inlineSize ?? rail.clientWidth
            : size?.blockSize ?? rail.clientHeight;
          const zoom =
            rail.currentCSSZoom ??
            (Number(
              document.documentElement.style.getPropertyValue(
                "--duel-ui-scale",
              ),
            ) ||
              1);
          trackSize = length * zoom;
        } else if (entry.target === viewport) {
          const size = entry.contentBoxSize?.[0];
          viewSize = horizontal
            ? size?.inlineSize ?? viewport.clientWidth
            : size?.blockSize ?? viewport.clientHeight;
        }
      }
      needsMeasure = true;
      scheduleThumb();
    });
    observer.observe(viewport);
    observer.observe(rail);
    observer.observe(content.firstElementChild ?? content);

    const onDown = (event: PointerEvent) => {
      if (event.button !== 0 || !geometry?.travel) return;
      drag = { id: event.pointerId, coordinate: event[coordinate], offset };
      thumb.setPointerCapture(event.pointerId);
      event.preventDefault();
    };
    const onMove = (event: PointerEvent) => {
      if (event.pointerId !== drag?.id || !geometry) return;
      viewport[scroll] = nativeDragOffset(
        drag.offset,
        event[coordinate] - drag.coordinate,
        geometry.range,
        geometry.travel,
      );
    };
    const onEnd = (event: PointerEvent) => {
      if (event.pointerId === drag?.id) drag = undefined;
    };
    viewport.addEventListener("scroll", scheduleThumb, { passive: true });
    thumb.addEventListener("pointerdown", onDown);
    thumb.addEventListener("pointermove", onMove);
    thumb.addEventListener("lostpointercapture", onEnd);
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", scheduleThumb);
      thumb.removeEventListener("pointerdown", onDown);
      thumb.removeEventListener("pointermove", onMove);
      thumb.removeEventListener("lostpointercapture", onEnd);
    };
  }, [axis, contentRef, viewportRef]);

  return (
    <div
      ref={railRef}
      className={
        axis === "x" ? "os-scrollbar-horizontal" : "os-scrollbar-vertical"
      }
      data-neos-native-scroll-rail
      data-axis={axis}
      aria-hidden="true"
    >
      <div
        ref={thumbRef}
        className="os-scrollbar-handle"
        data-native-rail-thumb
      />
    </div>
  );
}
