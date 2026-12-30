import cx from "classnames";
import { type KeyboardEvent, useId, useRef } from "react";
import { createPortal } from "react-dom";

import type { ModalProps } from "./Panels";
import { getPortalRoot } from "./portalRoot";
import { useOverlayFocus } from "./useOverlayFocus";

/** Phase selection is a short modal with no entrance or exit lifecycle. */
export function NativePhaseDialog(props: ModalProps) {
  return props.open ? <MountedPhaseDialog {...props} /> : null;
}

function MountedPhaseDialog({
  title,
  children,
  className,
  rootClassName,
  wrapClassName,
  wrapProps,
  onCancel,
  width,
}: ModalProps) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  useOverlayFocus(panel);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel?.();
    } else if (event.key === "Tab" && panel.current) {
      const controls =
        panel.current.querySelectorAll<HTMLButtonElement>("button:enabled");
      if (!controls.length) return;
      const first = controls[0];
      const last = controls[controls.length - 1];
      const focused = document.activeElement;
      if (
        focused === panel.current ||
        focused === (event.shiftKey ? first : last)
      ) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus({ preventScroll: true });
      }
    }
  };
  return createPortal(
    <div className={cx("neos-modal-root", rootClassName)}>
      <div className="neos-modal-mask" aria-hidden="true" />
      <div
        {...wrapProps}
        className={cx("neos-modal-wrap neos-modal-center", wrapClassName)}
        onKeyDown={onKeyDown}
        onClick={(event) => {
          if (event.target === event.currentTarget) onCancel?.();
        }}
      >
        <div
          ref={panel}
          className={cx("neos-modal", className)}
          style={{ width }}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          tabIndex={-1}
        >
          <div className="neos-modal-content">
            <div className="neos-modal-header">
              <div className="neos-modal-title" id={titleId}>
                {title}
              </div>
            </div>
            <div className="neos-modal-body">{children}</div>
          </div>
        </div>
      </div>
    </div>,
    getPortalRoot(),
  );
}
