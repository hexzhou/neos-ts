import { type RefObject, useLayoutEffect } from "react";

/** Focus a mounted portal without scrolling, and return focus if it still owns it. */
export function useOverlayFocus(
  panel: RefObject<HTMLElement>,
  initialFocus?: RefObject<HTMLElement>,
) {
  useLayoutEffect(() => {
    const opener = document.activeElement;
    let closed = false;
    queueMicrotask(() => {
      if (!closed && document.activeElement === opener)
        (initialFocus?.current ?? panel.current)?.focus({
          preventScroll: true,
        });
    });
    return () => {
      closed = true;
      if (opener instanceof HTMLElement && opener !== document.body) {
        queueMicrotask(() => {
          if (document.activeElement === document.body && opener.isConnected)
            opener.focus({ preventScroll: true });
        });
      }
    };
  }, [initialFocus, panel]);
}
