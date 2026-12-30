import {
  type PointerEvent as ReactPointerEvent,
  useLayoutEffect,
  useRef,
} from "react";

// Keep the thumb visible even with hundreds of options. Safari can report
// positions outside the scroll range during an elastic swipe.
export function pickerThumb(view: number, total: number, left: number) {
  if (view <= 0 || total <= view) return;
  const width = Math.max(0.08, view / total);
  const progress = Math.min(1, Math.max(0, left / (total - view)));
  return { width, offset: progress * (1 - width) };
}

// A pointer drag across the bar moves its thumb by the same distance. The
// scroll range is distributed over the part of the track the thumb can use.
export function pickerDragScroll(
  scrollLeft: number,
  deltaX: number,
  view: number,
  total: number,
  trackWidth: number,
) {
  const thumb = pickerThumb(view, total, scrollLeft);
  if (!thumb) return scrollLeft;
  const travel = trackWidth * (1 - thumb.width);
  if (travel <= 0) return scrollLeft;
  const range = total - view;
  return Math.min(range, Math.max(0, scrollLeft + (deltaX * range) / travel));
}

export function usePickerScroll(
  requestId: number | undefined,
  singlePick: number | undefined,
  fieldTapVersion: number,
) {
  const choices = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const picked = useRef<HTMLButtonElement>(null);
  const revealPick = useRef<() => void>();
  const drag = useRef<{
    pointerId: number;
    x: number;
    left: number;
    view: number;
    total: number;
    trackWidth: number;
  } | null>(null);
  useLayoutEffect(() => {
    const list = choices.current;
    const bar = track.current;
    if (!list || !bar || requestId === undefined) return;

    let thumbWidth = -1;
    let thumbOffset = -1;
    let view = 0;
    let total = 0;
    const thumbNode = bar.firstElementChild as HTMLElement;
    const indicate = (view: number, total: number, left: number) => {
      const thumb = pickerThumb(view, total, left);
      if (bar.hidden !== !thumb) bar.hidden = !thumb;
      if (!thumb) return;
      if (thumbWidth !== thumb.width || thumbOffset !== thumb.offset) {
        thumbWidth = thumb.width;
        thumbOffset = thumb.offset;
        thumbNode.style.transform =
          "translateX(" + thumbOffset * 100 + "%) scaleX(" + thumbWidth + ")";
      }
    };
    const onScroll = () => indicate(view, total, list.scrollLeft);

    // Move only on a new choice, a direct field tap or a layout change.
    // Scrolling by hand must leave the current selection alone.
    const reveal = () => {
      view = list.clientWidth;
      total = list.scrollWidth;
      const left = list.scrollLeft;
      const button = picked.current;
      let nextLeft = left;
      if (button) {
        const effects = list.querySelectorAll<HTMLButtonElement>(
          "[data-active-effect]",
        );
        const start = effects[0];
        const end = effects[effects.length - 1];
        const effectLeft = start?.offsetLeft ?? 0;
        const effectRight = end ? end.offsetLeft + end.offsetWidth : 0;
        const showEffects = start && effectRight - effectLeft <= view;
        const first = showEffects ? effectLeft : button.offsetLeft;
        const last = showEffects ? effectRight : first + button.offsetWidth;
        if (first < left || last > left + view) {
          nextLeft = Math.min(
            Math.max(0, total - view),
            Math.max(0, first - 2),
          );
        }
        const scrolledVertically = list.scrollTop !== 0;
        if (nextLeft !== left) list.scrollLeft = nextLeft;
        // Long effect captions may have scrolled the artwork out of sight.
        if (scrolledVertically) list.scrollTop = 0;
      }
      indicate(view, total, nextLeft);
    };
    // Keep horizontal trackpad gestures native. A vertical mouse wheel can
    // browse a single row when there is no long caption to read vertically.
    const wheel = (event: WheelEvent) => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.deltaX ||
        !event.deltaY
      )
        return;
      const view = list.clientWidth;
      if (list.scrollHeight > list.clientHeight || list.scrollWidth <= view)
        return;
      const unit =
        event.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
          ? view
          : 1;
      list.scrollLeft += event.deltaY * unit;
      event.preventDefault();
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    if (list.firstElementChild) observer.observe(list.firstElementChild);
    list.addEventListener("scroll", onScroll, { passive: true });
    list.addEventListener("wheel", wheel, { passive: false });
    revealPick.current = reveal;
    return () => {
      observer.disconnect();
      list.removeEventListener("scroll", onScroll);
      list.removeEventListener("wheel", wheel);
      drag.current = null;
      revealPick.current = undefined;
    };
  }, [requestId]);
  useLayoutEffect(
    () => revealPick.current?.(),
    [requestId, singlePick, fieldTapVersion],
  );

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const list = choices.current;
    const bar = track.current;
    if (!list || !bar) return;
    const total = list.scrollWidth;
    const view = list.clientWidth;
    const left = list.scrollLeft;
    const thumb = pickerThumb(view, total, left);
    if (!thumb) return;
    const trackWidth = bar.clientWidth;
    const travel = trackWidth * (1 - thumb.width);
    if (travel <= 0) return;
    drag.current = {
      pointerId: event.pointerId,
      x: event.clientX,
      left,
      view,
      total,
      trackWidth,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    event.preventDefault();
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current;
    const list = choices.current;
    if (!state || !list || state.pointerId !== event.pointerId) return;
    list.scrollLeft = pickerDragScroll(
      state.left,
      event.clientX - state.x,
      state.view,
      state.total,
      state.trackWidth,
    );
  };
  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
  };
  return {
    choices,
    picked,
    track,
    trackHandlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onLostPointerCapture: () => {
        drag.current = null;
      },
    },
  };
}
