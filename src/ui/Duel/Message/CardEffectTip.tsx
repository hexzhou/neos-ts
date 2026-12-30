import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { getPortalRoot } from "@/ui/controls/portalRoot";

// 只为当前悬浮或聚焦的一张效果卡挂载提示，候选按钮本身不持有弹层状态。
export function CardEffectTip({ panel }: { panel: RefObject<HTMLElement> }) {
  const [active, setActive] = useState<HTMLElement>();
  useLayoutEffect(() => {
    const root = panel.current;
    if (!root) return;
    let current: HTMLElement | undefined;
    const show = (anchor?: HTMLElement) => {
      if (current === anchor) return;
      current = anchor;
      setActive(anchor);
    };
    const enter = (event: Event) => {
      if (!(event.target instanceof Element)) return;
      const anchor = event.target.closest<HTMLElement>(
        "button[data-card-effect]",
      );
      if (anchor?.dataset.cardEffect && root.contains(anchor)) show(anchor);
    };
    const leave = (event: PointerEvent | FocusEvent) => {
      if (
        !current ||
        !(event.target instanceof Node) ||
        !current.contains(event.target)
      )
        return;
      if (
        event.relatedTarget instanceof Node &&
        current.contains(event.relatedTarget)
      )
        return;
      show();
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !current) return;
      event.preventDefault();
      show();
    };
    // 在实际选项容器捕获事件，卡图与文字之间的切换不重建提示。
    root.addEventListener("pointerover", enter, true);
    root.addEventListener("pointerout", leave, true);
    root.addEventListener("focusin", enter, true);
    root.addEventListener("focusout", leave, true);
    root.addEventListener("keydown", escape);
    return () => {
      root.removeEventListener("pointerover", enter, true);
      root.removeEventListener("pointerout", leave, true);
      root.removeEventListener("focusin", enter, true);
      root.removeEventListener("focusout", leave, true);
      root.removeEventListener("keydown", escape);
    };
  }, [panel]);
  return active ? <HoverTip anchor={active} /> : null;
}

function HoverTip({ anchor }: { anchor: HTMLElement }) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const tip = popup.current;
    if (!tip) return;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const { width, height } = tip.getBoundingClientRect();
      const left = Math.max(
        4,
        Math.min(innerWidth - width - 4, rect.left + (rect.width - width) / 2),
      );
      const top =
        rect.bottom + height + 6 <= innerHeight
          ? rect.bottom + 6
          : Math.max(4, rect.top - height - 6);
      tip.style.transform = "translate(" + left + "px," + top + "px)";
    };
    position();
    window.addEventListener("resize", position);
    return () => window.removeEventListener("resize", position);
  }, [anchor]);
  return createPortal(
    <div
      ref={popup}
      className="neos-tooltip neos-tooltip-placement-bottom"
      role="tooltip"
      aria-label={anchor.dataset.cardEffect}
      style={{
        position: "fixed",
        inset: "0 auto auto 0",
        width: "max-content",
        zIndex: 1200,
        pointerEvents: "none",
      }}
    >
      <div className="neos-tooltip-inner">{anchor.dataset.cardEffect}</div>
    </div>,
    getPortalRoot(),
  );
}
