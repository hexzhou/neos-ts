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

    const drawThumb = () => {
      frame = undefined;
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
    const onScroll = () => {
      offset = viewport[scroll];
      scheduleThumb();
    };
    // Read sizes after layout, away from wheel and drag events. Observing the
    // content row also catches changes to a virtual list's estimated height.
    const observer = new ResizeObserver(() => {
      const bounds = rail.getBoundingClientRect();
      geometry = nativeScrollGeometry(
        horizontal ? viewport.clientWidth : viewport.clientHeight,
        horizontal ? viewport.scrollWidth : viewport.scrollHeight,
        horizontal ? bounds.width : bounds.height,
      );
      offset = viewport[scroll];
      const visibility = geometry ? "visible" : "hidden";
      if (rail.style.visibility !== visibility)
        rail.style.visibility = visibility;
      if (geometry) scheduleThumb();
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
    viewport.addEventListener("scroll", onScroll, { passive: true });
    thumb.addEventListener("pointerdown", onDown);
    thumb.addEventListener("pointermove", onMove);
    thumb.addEventListener("lostpointercapture", onEnd);
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", onScroll);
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
