import { CloseOutlined, RightOutlined } from "@ant-design/icons";
import cx from "classnames";
import Dialog from "rc-dialog";
import RcDrawer from "rc-drawer";
import RcDropdown from "rc-dropdown";
import Menu from "rc-menu";
import RcTooltip from "rc-tooltip";
import React, {
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import i18next from "@/ui/I18N/resources";

import { Button, type ButtonProps } from "./Fields";
import { getPortalRoot } from "./portalRoot";

function decorativeIcon(icon: ReactNode) {
  return React.isValidElement<React.AriaAttributes>(icon)
    ? React.cloneElement(icon, { "aria-hidden": true })
    : icon;
}

export interface ModalProps
  extends Omit<ComponentProps<typeof Dialog>, "visible" | "onClose"> {
  open?: boolean;
  centered?: boolean;
  onCancel?: () => void;
  onOk?: () => void;
  okText?: ReactNode;
  cancelText?: ReactNode;
  confirmLoading?: boolean;
  okButtonProps?: ButtonProps;
  cancelButtonProps?: ButtonProps;
}
export function Modal({
  open,
  centered = true,
  destroyOnClose = true,
  getContainer = getPortalRoot,
  onCancel,
  onOk,
  footer,
  okText,
  cancelText,
  confirmLoading,
  okButtonProps,
  cancelButtonProps,
  wrapClassName,
  maskStyle,
  styles,
  classNames,
  className,
  closeIcon = <CloseOutlined />,
  width = 520,
  ...props
}: ModalProps) {
  return (
    <Dialog
      prefixCls="neos-modal"
      className={className ?? "neos-modal-basic"}
      width={width}
      {...props}
      destroyOnClose={destroyOnClose}
      getContainer={getContainer}
      styles={{ ...styles, mask: maskStyle ?? styles?.mask }}
      classNames={{
        ...classNames,
        wrapper: cx(
          classNames?.wrapper,
          wrapClassName,
          centered && "neos-modal-center",
        ),
      }}
      visible={open}
      closable={
        props.closable === false
          ? false
          : {
              closeIcon: decorativeIcon(closeIcon),
              "aria-label": i18next.t("Controls:Close"),
              ...(typeof props.closable === "object" ? props.closable : {}),
            }
      }
      onClose={onCancel}
      footer={
        footer === undefined ? (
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
        )
      }
    />
  );
}

interface DrawerProps extends ComponentProps<typeof RcDrawer> {
  title?: ReactNode;
  closeIcon?: ReactNode;
  deferFocus?: boolean;
}
export function Drawer({
  children,
  title,
  onClose,
  closeIcon = <CloseOutlined />,
  getContainer = getPortalRoot,
  deferFocus = false,
  autoFocus,
  ...props
}: DrawerProps) {
  const id = useId();
  const header = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!deferFocus || autoFocus === false || !props.open) return;
    const trigger = document.activeElement;
    const frame = requestAnimationFrame(() => {
      if (document.activeElement === trigger) {
        header.current
          ?.closest<HTMLElement>(".neos-drawer")
          ?.focus({ preventScroll: true });
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      if (trigger instanceof HTMLElement && trigger !== document.body) {
        queueMicrotask(() => {
          if (document.activeElement === document.body && trigger.isConnected)
            trigger.focus({ preventScroll: true });
        });
      }
    };
  }, [autoFocus, deferFocus, props.open]);
  return (
    <RcDrawer
      prefixCls="neos-drawer"
      aria-labelledby={id}
      height={378}
      {...props}
      autoFocus={deferFocus ? false : autoFocus}
      getContainer={getContainer}
      onClose={onClose}
    >
      <header ref={header} className="neos-drawer-header">
        <div className="neos-drawer-header-title">
          <button
            className="neos-drawer-close"
            type="button"
            aria-label={i18next.t("Controls:Close")}
            onClick={onClose}
          >
            {decorativeIcon(closeIcon)}
          </button>
          <div id={id} className="neos-drawer-title">
            {title}
          </div>
        </div>
      </header>
      <div className="neos-drawer-body">{children}</div>
    </RcDrawer>
  );
}

interface MenuAction {
  key: React.Key;
  label: ReactNode;
  children?: MenuAction[];
  disabled?: boolean;
  danger?: boolean;
  icon?: ReactNode;
  onClick?: () => void;
  [key: `data-${string}`]: unknown;
}
export interface MenuProps {
  items: MenuAction[];
  onClick?: (info: { key: string }) => void;
}
export interface DropdownProps extends ComponentProps<typeof RcDropdown> {
  disabled?: boolean;
  menu: MenuProps;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  title?: string;
}
function actions(items: MenuAction[]): ReactElement[] {
  return items.map(({ key, icon, label, children, danger, ...props }) => {
    const content = (
      <>
        {decorativeIcon(icon)}
        <span>{label}</span>
      </>
    );
    return children ? (
      <Menu.SubMenu key={key} {...props} title={content}>
        {actions(children)}
      </Menu.SubMenu>
    ) : (
      <Menu.Item
        key={key}
        {...props}
        className={danger ? "neos-danger" : undefined}
      >
        {content}
      </Menu.Item>
    );
  });
}
export function Dropdown({
  menu,
  open,
  disabled,
  onOpenChange,
  trigger,
  title,
  children,
  getPopupContainer = getPortalRoot,
  ...props
}: DropdownProps) {
  const [visible, setVisible] = useState(false);
  const dropdown = useRef<{ nativeElement?: HTMLElement }>(null);
  const changeOpen = (next: boolean) => {
    if (open === undefined) setVisible(next);
    onOpenChange?.(next);
  };
  return (
    <RcDropdown
      prefixCls="neos-dropdown"
      align={{
        overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true },
      }}
      {...props}
      ref={dropdown}
      getPopupContainer={getPopupContainer}
      visible={!disabled && (open ?? visible)}
      onVisibleChange={changeOpen}
      // Touch devices synthesize a hover before the click, which would close the menu again.
      trigger={
        disabled
          ? []
          : trigger?.includes("click") &&
            !window.matchMedia("(hover: hover)").matches
          ? ["click"]
          : trigger
      }
      alignPoint={trigger?.includes("contextMenu")}
      overlay={
        <Menu
          prefixCls="neos-dropdown-menu"
          getPopupContainer={getPopupContainer}
          selectable={false}
          mode="vertical"
          expandIcon={<RightOutlined aria-hidden />}
          onKeyDownCapture={(event) => {
            if (event.key !== "Enter" || !(event.target instanceof Element))
              return;
            // Tab can focus a row, while arrow navigation can focus its link.
            // Activate the same anchor once before rc-menu treats Enter as an action.
            const link = event.target
              .closest('[role="menuitem"]:not([aria-disabled="true"])')
              ?.querySelector<HTMLAnchorElement>("a[href]");
            if (!link) return;
            event.preventDefault();
            event.stopPropagation();
            dropdown.current?.nativeElement?.focus({ preventScroll: true });
            link.click();
          }}
          onClick={(info) => {
            // Keyboard selection does not bubble a click to the dropdown.
            // Restore focus before a dialog opened by the action takes it.
            changeOpen(false);
            if (info.domEvent.type === "keydown") {
              // Prevent Enter from clicking the newly focused trigger again.
              info.domEvent.preventDefault();
              dropdown.current?.nativeElement?.focus({ preventScroll: true });
            }
            menu.onClick?.(info);
          }}
        >
          {title && <Menu.ItemGroup title={title} />}
          {actions(menu.items)}
        </Menu>
      }
    >
      {children}
    </RcDropdown>
  );
}

// Text inputs and restored focus can both match :focus-visible. Only Tab navigation
// should open a reader tooltip without a hover.
function ToolbarTooltip({
  children,
  overlay,
  overlayClassName,
  placement = "top",
  getTooltipContainer,
}: ComponentProps<typeof RcTooltip> & {
  children: ReactElement<React.HTMLAttributes<HTMLElement>>;
}) {
  const tabbing = useRef(false);
  const anchorRef = useRef<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState(false);
  const [hovered, setHovered] = useState(false);
  const open = hovered || focused;
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      tabbing.current = event.type === "keydown" && event.key === "Tab";
    };
    document.addEventListener("keydown", key, true);
    document.addEventListener("keyup", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("keyup", key, true);
    };
  }, []);
  useLayoutEffect(() => {
    if (!open) return;
    const anchor = anchorRef.current;
    const tip = tipRef.current;
    if (!anchor || !tip) return;
    const rect = anchor.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const margin = 8;
    const maxX = Math.max(margin, window.innerWidth - tipRect.width - margin);
    const x = Math.min(
      Math.max(margin, rect.left + (rect.width - tipRect.width) / 2),
      maxX,
    );
    const above = rect.top - tipRect.height - 6;
    const y =
      placement === "bottom" || above < margin
        ? Math.min(
            window.innerHeight - tipRect.height - margin,
            rect.bottom + 6,
          )
        : above;
    tip.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(
      y,
    )}px, 0)`;
    tip.style.visibility = "visible";
  }, [open, overlay, placement]);
  const content = typeof overlay === "function" ? overlay() : overlay;
  const container =
    open && anchorRef.current
      ? getTooltipContainer?.(anchorRef.current) ?? getPortalRoot()
      : open
      ? getPortalRoot()
      : null;
  return (
    <>
      {React.cloneElement(children, {
        onMouseEnter(event: React.MouseEvent<HTMLElement>) {
          anchorRef.current = event.currentTarget;
          setHovered(true);
          children.props.onMouseEnter?.(event);
        },
        onMouseLeave(event: React.MouseEvent<HTMLElement>) {
          setHovered(false);
          children.props.onMouseLeave?.(event);
        },
        onFocus(event: React.FocusEvent<HTMLElement>) {
          anchorRef.current = event.currentTarget;
          setFocused(
            tabbing.current && event.currentTarget.matches(":focus-visible"),
          );
          children.props.onFocus?.(event);
        },
        onBlur(event: React.FocusEvent<HTMLElement>) {
          setFocused(false);
          children.props.onBlur?.(event);
        },
        onClick(event: React.MouseEvent<HTMLElement>) {
          setFocused(false);
          setHovered(false);
          children.props.onClick?.(event);
        },
      })}
      {open &&
        container &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            className={cx(
              "neos-tooltip",
              `neos-tooltip-placement-${placement}`,
              overlayClassName,
            )}
            style={{
              position: "fixed",
              left: 0,
              top: 0,
              visibility: "hidden",
            }}
          >
            <div className="neos-tooltip-content">
              <div className="neos-tooltip-inner">{content}</div>
            </div>
          </div>,
          container,
        )}
    </>
  );
}

export function Tooltip({
  toolbar,
  rootClassName,
  title,
  children,
  placement = "top",
  destroyOnHide,
  getPopupContainer = getPortalRoot,
}: {
  toolbar?: boolean;
  title?: ReactNode;
  rootClassName?: string;
  children: ReactElement;
  placement?: string;
  destroyOnHide?: boolean;
  getPopupContainer?: ComponentProps<typeof RcTooltip>["getTooltipContainer"];
}) {
  if (!title) return children;
  const Trigger = toolbar ? ToolbarTooltip : RcTooltip;
  return (
    <Trigger
      prefixCls="neos-tooltip"
      overlayClassName={rootClassName}
      placement={placement}
      overlay={title}
      getTooltipContainer={getPopupContainer}
      destroyTooltipOnHide={destroyOnHide}
      trigger={["hover", "focus"]}
      mouseEnterDelay={0.35}
    >
      {children}
    </Trigger>
  );
}

export function Popover({
  open,
  children,
  content,
  getPopupContainer = getPortalRoot,
}: {
  open: boolean;
  children: ReactNode;
  content: ReactNode;
  getPopupContainer?: ComponentProps<typeof RcTooltip>["getTooltipContainer"];
}) {
  return (
    <RcTooltip
      prefixCls="neos-popover"
      placement="bottomRight"
      visible={open}
      trigger={[]}
      overlay={content}
      getTooltipContainer={getPopupContainer}
    >
      {React.Children.only(children) as ReactElement}
    </RcTooltip>
  );
}
