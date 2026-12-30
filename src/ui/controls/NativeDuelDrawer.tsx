import { CloseOutlined } from "@ant-design/icons";
import cx from "classnames";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useId,
  useRef,
} from "react";
import { createPortal } from "react-dom";

import { cancelOnRightClick } from "@/ui/Duel/cancelOnRightClick";
import i18next from "@/ui/I18N/resources";

import { getPortalRoot } from "./portalRoot";
import { useOverlayFocus } from "./useOverlayFocus";

interface Props {
  open: boolean;
  children: ReactNode;
  title: ReactNode;
  onClose: () => void;
  placement?: "left" | "right" | "bottom";
  width?: CSSProperties["width"];
  height?: CSSProperties["height"];
  mask?: boolean;
  autoFocus?: boolean;
  initialFocus?: RefObject<HTMLElement>;
  rootClassName?: string;
  className?: string;
  closeIcon?: ReactNode;
  "data-testid"?: string;
}

export function NativeDuelDrawer(props: Props) {
  return props.open ? <OpenDrawer {...props} /> : null;
}

function OpenDrawer({
  title,
  children,
  onClose,
  placement = "right",
  width,
  height,
  mask = false,
  autoFocus = true,
  initialFocus,
  rootClassName,
  className,
  closeIcon = <CloseOutlined />,
  "data-testid": testId,
}: Props) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  useOverlayFocus(panel, initialFocus, autoFocus);
  return createPortal(
    <div
      data-testid={testId}
      className={cx(
        "neos-drawer neos-drawer-open",
        "neos-drawer-" + placement,
        rootClassName,
      )}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      {mask && (
        <div
          className="neos-drawer-mask"
          aria-hidden
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "auto",
            background: "#01092380",
          }}
          onClick={onClose}
        />
      )}
      <div className="neos-drawer-content-wrapper" style={{ width, height }}>
        <div
          className={cx("neos-drawer-content", className)}
          ref={panel}
          role="dialog"
          aria-modal={mask}
          aria-labelledby={id}
          tabIndex={-1}
          onContextMenu={cancelOnRightClick(onClose)}
        >
          <header className="neos-drawer-header">
            <div className="neos-drawer-header-title">
              <button
                className="neos-drawer-close"
                type="button"
                aria-label={i18next.t("Controls:Close")}
                onClick={onClose}
              >
                <span aria-hidden>{closeIcon}</span>
              </button>
              <div className="neos-drawer-title" id={id}>
                {title}
              </div>
            </div>
          </header>
          <div className="neos-drawer-body">{children}</div>
        </div>
      </div>
    </div>,
    getPortalRoot(),
  );
}
