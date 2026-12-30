import cx from "classnames";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { createPortal } from "react-dom";

import { locateFastMenu } from "./fastMenuPosition";
import { getPortalRoot } from "./portalRoot";

export interface FastMenuItem {
  key: string | number;
  label: ReactNode;
  icon?: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  [attribute: `data-${string}`]: string | number | boolean | undefined;
}

export function FastMenuOverlay({
  anchor,
  getAnchorBounds,
  keyboard,
  items,
  onClose,
  className,
  arrow,
  gap,
  keepOpenOnPointerDown,
}: {
  anchor: HTMLElement;
  getAnchorBounds?: () =>
    | Pick<DOMRect, "left" | "right" | "top" | "bottom">
    | undefined;
  keyboard: boolean;
  items: readonly FastMenuItem[];
  onClose: () => void;
  className?: string;
  arrow?: boolean;
  gap?: number;
  keepOpenOnPointerDown?: (target: Element) => boolean;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const rows = useRef<(HTMLLIElement | null)[]>([]);
  const active = useRef(-1);
  const latest = useRef({ items, keepOpenOnPointerDown, getAnchorBounds });
  latest.current = { items, keepOpenOnPointerDown, getAnchorBounds };
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  function highlight(index: number, focus = false) {
    if (active.current !== index) {
      rows.current[active.current]?.classList.remove(
        "neos-dropdown-menu-item-active",
      );
      active.current = index;
      rows.current[index]?.classList.add("neos-dropdown-menu-item-active");
    }
    if (focus) rows.current[index]?.focus({ preventScroll: true });
  }

  function dismiss(restore: boolean) {
    closeRef.current();
    if (restore && anchor.isConnected) anchor.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    const node = popup.current!;
    highlight(-1);
    const visual = window.visualViewport;
    const align = () => {
      if (!anchor.isConnected) return closeRef.current();
      const trigger =
        latest.current.getAnchorBounds?.() ?? anchor.getBoundingClientRect();
      const { width, height } = node.getBoundingClientRect();
      const body = document.documentElement.hasAttribute("data-duel-landscape")
        ? document.body.getBoundingClientRect()
        : undefined;
      const offsetX = visual?.offsetLeft ?? 0;
      const offsetY = visual?.offsetTop ?? 0;
      const bounds = {
        left: Math.max(offsetX, body?.left ?? offsetX) + 4,
        top: Math.max(offsetY, body?.top ?? offsetY) + 4,
        right:
          Math.min(
            offsetX + (visual?.width ?? window.innerWidth),
            body?.right ?? Infinity,
          ) - 4,
        bottom:
          Math.min(
            offsetY + (visual?.height ?? window.innerHeight),
            body?.bottom ?? Infinity,
          ) - 4,
      };
      const { left, top, above, arrowX } = locateFastMenu(
        trigger,
        width,
        height,
        bounds,
        gap,
      );
      node.style.transform =
        "translate3d(" +
        (left - (body?.left ?? 0)) +
        "px, " +
        (top - (body?.top ?? 0)) +
        "px, 0)";
      node.style.setProperty("--fast-menu-arrow-x", arrowX + "px");
      node.classList.toggle("neos-dropdown-placement-top", above);
      node.classList.toggle("neos-dropdown-placement-bottom", !above);
      node.style.visibility = "visible";
    };
    align();
    // 首次回调只记录初始尺寸，后续仅在菜单内容重排时再对齐。
    let previousSize: ResizeObserverSize | undefined;
    const observer = new ResizeObserver(([entry]) => {
      const size = entry.borderBoxSize?.[0];
      if (!size) return;
      if (
        previousSize &&
        (previousSize.inlineSize !== size.inlineSize ||
          previousSize.blockSize !== size.blockSize)
      )
        align();
      previousSize = size;
    });
    observer.observe(node);
    const first = latest.current.items.findIndex((item) => !item.disabled);
    const focusFrame =
      keyboard && first !== -1
        ? requestAnimationFrame(() => {
            if (node.isConnected && !node.contains(document.activeElement))
              highlight(first, true);
          })
        : undefined;
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !node.contains(event.target) &&
        !anchor.contains(event.target) &&
        !(
          event.target instanceof Element &&
          latest.current.keepOpenOnPointerDown?.(event.target)
        )
      )
        dismiss(false);
    };
    const keys = (event: KeyboardEvent) => {
      const { items } = latest.current;
      const focused = document.activeElement;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        dismiss(node.contains(focused) || keyboard);
        return;
      }
      if (
        focused !== document.body &&
        !anchor.contains(focused) &&
        !node.contains(focused)
      )
        return;
      if (event.key === "Tab") {
        dismiss(node.contains(focused));
        return;
      }
      if (
        !["ArrowDown", "ArrowUp", "Home", "End", "Enter", " "].includes(
          event.key,
        ) ||
        !items.length
      )
        return;
      const from = active.current;
      const enter = event.key === "Enter" || event.key === " ";
      if (enter && !node.contains(focused)) return;
      event.preventDefault();
      event.stopPropagation();
      if (enter) {
        if (from >= 0) rows.current[from]?.click();
        return;
      }
      const backwards = event.key === "ArrowUp" || event.key === "End";
      let next =
        event.key === "Home"
          ? -1
          : event.key === "End" || (backwards && from < 0)
          ? 0
          : from;
      for (let i = 0; i < items.length; i++) {
        next = (next + (backwards ? -1 : 1) + items.length) % items.length;
        if (!items[next].disabled) return highlight(next, true);
      }
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", keys, true);
    window.addEventListener("resize", align);
    visual?.addEventListener("resize", align);
    return () => {
      observer.disconnect();
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", keys, true);
      window.removeEventListener("resize", align);
      visual?.removeEventListener("resize", align);
    };
  }, [anchor, gap, keyboard]);

  return createPortal(
    <div
      ref={popup}
      className={cx("neos-dropdown", "neos-fast-menu", className)}
      onClick={(event) => event.stopPropagation()}
    >
      {arrow && <span className="neos-dropdown-arrow" aria-hidden />}
      <ul
        className="neos-dropdown-menu"
        role="menu"
        aria-label={anchor.getAttribute("aria-label") ?? undefined}
      >
        {items.map(
          ({ key, label, icon, onClick, disabled, ...data }, index) => (
            <li
              {...data}
              key={key}
              ref={(element) => {
                rows.current[index] = element;
              }}
              className={cx(
                "neos-dropdown-menu-item",
                disabled && "neos-dropdown-menu-item-disabled",
              )}
              role="menuitem"
              tabIndex={-1}
              aria-disabled={disabled || undefined}
              onMouseEnter={() => {
                if (!disabled) highlight(index);
              }}
              onFocus={() => {
                if (!disabled) highlight(index);
              }}
              onClick={() => {
                if (disabled) return;
                dismiss(
                  keyboard ||
                    popup.current?.contains(document.activeElement) === true,
                );
                onClick();
              }}
            >
              {icon && <span aria-hidden>{icon}</span>}
              <span>{label}</span>
            </li>
          ),
        )}
      </ul>
    </div>,
    getPortalRoot(),
  );
}
