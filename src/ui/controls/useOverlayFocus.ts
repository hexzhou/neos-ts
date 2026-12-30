import { type RefObject, useLayoutEffect } from "react";

/** Focus a mounted portal without scrolling, and return focus if it still owns it. */
export function useOverlayFocus(
  panel: RefObject<HTMLElement>,
  initialFocus?: RefObject<HTMLElement>,
  enabled = true,
  restore = true,
) {
  useLayoutEffect(() => {
    if (!enabled) return;
    const opener = document.activeElement;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === opener)
        (initialFocus?.current ?? panel.current)?.focus({
          preventScroll: true,
        });
    });
    return () => {
      cancelAnimationFrame(frame);
      if (
        restore &&
        opener instanceof HTMLElement &&
        opener !== document.body
      ) {
        queueMicrotask(() => {
          if (document.activeElement === document.body && opener.isConnected)
            opener.focus({ preventScroll: true });
        });
      }
    };
  }, [enabled, initialFocus, panel, restore]);
}
