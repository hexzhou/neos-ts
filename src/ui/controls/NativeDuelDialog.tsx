import { CloseOutlined } from "@ant-design/icons";
import cx from "classnames";
import { type KeyboardEvent, type RefObject, useId, useRef } from "react";
import { createPortal } from "react-dom";

import i18next from "@/ui/I18N/resources";

import { Button } from "./Fields";
import type { ModalProps } from "./Panels";
import { getPortalRoot } from "./portalRoot";
import { useOverlayFocus } from "./useOverlayFocus";

interface Props extends ModalProps {
  docked?: boolean;
  initialFocus?: RefObject<HTMLElement>;
}

export function NativeDuelDialog(props: Props) {
  return props.open ? <OpenDialog {...props} /> : null;
}

function OpenDialog({
  title,
  children,
  className,
  rootClassName,
  wrapClassName,
  wrapProps,
  onCancel,
  width,
  style,
  zIndex,
  mask = true,
  maskStyle,
  maskClosable = true,
  keyboard = true,
  closable = true,
  closeIcon = <CloseOutlined />,
  centered = true,
  docked = false,
  modalRender,
  footer,
  onOk,
  okText,
  cancelText,
  confirmLoading,
  okButtonProps,
  cancelButtonProps,
  initialFocus,
  focusTriggerAfterClose,
}: Props) {
  const titleId = useId();
  const panel = useRef<HTMLDivElement>(null);
  const modal = !!mask && !docked;
  useOverlayFocus(panel, initialFocus, true, focusTriggerAfterClose !== false);
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape" && keyboard) {
      event.preventDefault();
      event.stopPropagation();
      onCancel?.();
    } else if (modal && event.key === "Tab" && panel.current) {
      const controls = Array.from(
        panel.current.querySelectorAll<HTMLElement>(
          'button:enabled,input:enabled,textarea:enabled,select:enabled,a[href],[tabindex="0"]',
        ),
      ).filter(
        (el) =>
          el.tabIndex >= 0 &&
          !el.closest('[inert],[aria-hidden="true"]') &&
          el.getClientRects().length,
      );
      event.preventDefault();
      if (!controls.length) return;
      const current = controls.indexOf(document.activeElement as HTMLElement);
      const next = event.shiftKey
        ? current > 0
          ? current - 1
          : controls.length - 1
        : (current + 1) % controls.length;
      controls[next].focus();
    }
  };
  const content = (
    <div className="neos-modal-content">
      {closable && (
        <button
          className="neos-modal-close"
          type="button"
          aria-label={i18next.t("Controls:Close")}
          onClick={onCancel}
        >
          <span aria-hidden>{closeIcon}</span>
        </button>
      )}
      <div className="neos-modal-header">
        <div className="neos-modal-title" id={titleId}>
          {title}
        </div>
      </div>
      <div className="neos-modal-body">{children}</div>
      {footer !== null && (
        <div className="neos-modal-footer">
          {footer === undefined ? (
            <>
              <Button {...cancelButtonProps} onClick={onCancel}>
                {cancelText ?? i18next.t("Controls:Cancel")}
              </Button>
              <Button
                type="primary"
                {...okButtonProps}
                loading={confirmLoading}
                onClick={onOk}
              >
                {okText ?? i18next.t("Controls:OK")}
              </Button>
            </>
          ) : (
            footer
          )}
        </div>
      )}
    </div>
  );
  return createPortal(
    <div className={cx("neos-modal-root", rootClassName)}>
      {mask && (
        <div
          className="neos-modal-mask"
          style={{ zIndex, ...maskStyle }}
          aria-hidden="true"
        />
      )}
      <div
        {...wrapProps}
        className={cx(
          "neos-modal-wrap",
          centered && "neos-modal-centered",
          wrapClassName,
        )}
        style={{ zIndex }}
        onKeyDown={onKeyDown}
        onClick={(event) => {
          if (mask && maskClosable && event.target === event.currentTarget)
            onCancel?.();
        }}
      >
        <div
          ref={panel}
          className={cx("neos-modal", className)}
          style={{ width, ...style }}
          role="dialog"
          aria-modal={modal}
          aria-labelledby={titleId}
          tabIndex={-1}
        >
          {modalRender ? modalRender(content) : content}
        </div>
      </div>
    </div>,
    getPortalRoot(),
  );
}
