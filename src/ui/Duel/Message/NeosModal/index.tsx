import { MinusOutlined, UpOutlined } from "@ant-design/icons";
import classNames from "classnames";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

import i18next from "@/ui/I18N/resources";
import { LobbyDialog } from "@/ui/Shared/LobbyDialog";

import { cancelOnRightClick, isSecondaryClick } from "../../cancelOnRightClick";
import { useDuelOverlayFlag } from "../../duelOverlayFlags";
import { isTouchDuel, useTouchDuelLayout } from "../../useDecisionPriority";
import { usePanelBounds } from "../../usePanelBounds";
import styles from "./index.module.scss";

interface Offset {
  x: number;
  y: number;
}

const origin: Offset = { x: 0, y: 0 };
const translate = ({ x, y }: Offset) => `translate(${x}px, ${y}px)`;

function readDragBounds(surface: HTMLDivElement, offset: Offset) {
  const rect = surface.getBoundingClientRect();
  const bounds = document.body.getBoundingClientRect();
  const scale =
    Number(getComputedStyle(surface).getPropertyValue("--duel-ui-scale")) || 1;
  const margin = 8;
  // 弹窗超过窗口高度时，仍保持标题区域可见。
  const height = Math.min(rect.height, bounds.height - margin * 2);
  return {
    scale,
    minX: offset.x + (bounds.left + margin - rect.left) / scale,
    maxX: offset.x + (bounds.right - margin - rect.right) / scale,
    minY: offset.y + (bounds.top + margin - rect.top) / scale,
    maxY: offset.y + (bounds.bottom - margin - rect.top - height) / scale,
  };
}

function moveWithinBounds(
  offset: Offset,
  x: number,
  y: number,
  { scale, minX, maxX, minY, maxY }: ReturnType<typeof readDragBounds>,
) {
  return {
    x: Math.max(minX, Math.min(offset.x + x / scale, maxX)),
    y: Math.max(minY, Math.min(offset.y + y / scale, maxY)),
  };
}

export const NeosModal: React.FC<
  React.ComponentProps<typeof LobbyDialog> & {
    dock?: boolean;
    movable?: boolean;
    cardPrompt?: "choice" | "confirm";
    onRightClickCancel?: () => void;
  }
> = ({
  dock = false,
  movable = false,
  cardPrompt,
  onRightClickCancel,
  ...props
}) => {
  const [mini, setMini] = useState(false);
  const [offset, setOffset] = useState(origin);
  const [surface, setSurface] = useState<HTMLDivElement | null>(null);
  const touch = useTouchDuelLayout() !== null;
  useDuelOverlayFlag("data-duel-dock-open", touch && dock && !!props.open);
  useDuelOverlayFlag(
    cardPrompt === "choice"
      ? "data-duel-choice-mask"
      : cardPrompt === "confirm"
      ? "data-duel-confirm-mask"
      : undefined,
    !!props.open && (props.mask ?? !mini),
  );
  usePanelBounds(dock && props.open ? surface : null, "--duel-prompt-height");
  const drag = useRef<{
    pointerId: number;
    x: number;
    y: number;
    offset: Offset;
    bounds: ReturnType<typeof readDragBounds>;
  } | null>(null);

  const moveBy = (x: number, y: number) => {
    if (!surface || drag.current) return;
    setOffset(moveWithinBounds(offset, x, y, readDragBounds(surface, offset)));
  };

  const resetPosition = useCallback(() => {
    if (surface && drag.current) surface.style.transform = translate(origin);
    drag.current = null;
    setOffset(origin);
  }, [surface]);

  const finishDrag = (pointerId: number) => {
    const current = drag.current;
    if (!current || current.pointerId !== pointerId) return;
    drag.current = null;
    setOffset(current.offset);
  };

  useEffect(() => {
    if (!props.open) setMini(false);
    resetPosition();
  }, [props.open, resetPosition]);

  useEffect(() => {
    if (!movable || !props.open) return;
    window.addEventListener("resize", resetPosition);
    window.visualViewport?.addEventListener("resize", resetPosition);
    return () => {
      window.removeEventListener("resize", resetPosition);
      window.visualViewport?.removeEventListener("resize", resetPosition);
    };
  }, [movable, props.open, resetPosition]);

  // rc-dialog always sets aria-modal. A touch dock leaves the rest of the
  // duel available, including when rotating into or out of a tablet layout.
  useLayoutEffect(() => {
    if (!dock || !surface || !props.open) return;
    const dialog = surface.closest('[role="dialog"]');
    if (!dialog) return;
    dialog.setAttribute("aria-modal", String(!touch));
    return () => {
      dialog.setAttribute("aria-modal", "true");
    };
  }, [dock, surface, props.open, touch]);

  const cancel =
    props.open && !props.cancelButtonProps?.disabled
      ? onRightClickCancel
      : undefined;
  useEffect(() => {
    if (!dock || mini || !cancel || !surface) return;
    // The touch dock lets the board receive pointer events. A mouse on the
    // same device should still cancel a visible request from the field.
    const board = document.querySelector<HTMLElement>(".duel-mat");
    const onBoardContextMenu = (event: MouseEvent) => {
      if (
        !isTouchDuel() ||
        !isSecondaryClick(event) ||
        (event.target instanceof Element &&
          event.target.closest("button, [role=button]")) ||
        getComputedStyle(surface).visibility !== "visible"
      )
        return;
      // main.tsx prevents the browser menu during capture on every route.
      // Handled controls stop propagation, so defaultPrevented is not a guard.
      event.preventDefault();
      cancel();
    };
    board?.addEventListener("contextmenu", onBoardContextMenu);
    return () => board?.removeEventListener("contextmenu", onBoardContextMenu);
  }, [dock, mini, cancel, surface]);

  return (
    <LobbyDialog
      centered
      transitionName=""
      maskTransitionName=""
      // 选卡时打开的详情抽屉不应挡住后续点选。
      zIndex={movable ? 1100 : undefined}
      maskClosable={!movable}
      onCancel={() => setMini(!mini)}
      closeIcon={mini ? <UpOutlined /> : <MinusOutlined />}
      style={{ padding: "10px 0" }}
      mask={!mini}
      wrapClassName={classNames({ [styles.wrap]: mini })}
      closable={true}
      {...props}
      rootClassName={classNames(props.rootClassName, {
        "duel-docked": dock && props.open,
        [styles.closingDock]: dock && !props.open,
      })}
      wrapProps={{
        ...props.wrapProps,
        onContextMenu: cancelOnRightClick(cancel),
      }}
      className={classNames(styles.modal, props.className, {
        [styles.mini]: mini,
        [styles.movable]: movable,
      })}
      maskStyle={
        movable
          ? { backgroundColor: "rgba(0, 0, 0, 0.12)", ...props.maskStyle }
          : props.maskStyle
      }
      title={
        movable ? (
          <div
            className={styles["drag-handle"]}
            data-testid="duel-selection-drag-handle"
            role="button"
            tabIndex={0}
            aria-label={i18next.t("Controls:Move")}
            title={i18next.t("Controls:Drag")}
            onDoubleClick={resetPosition}
            onKeyDown={(event) => {
              const steps: Record<string, [number, number]> = {
                ArrowLeft: [-16, 0],
                ArrowRight: [16, 0],
                ArrowUp: [0, -16],
                ArrowDown: [0, 16],
              };
              const step = steps[event.key];
              if (step) {
                event.preventDefault();
                moveBy(...step);
              }
            }}
            onPointerDown={(event) => {
              if (mini || event.button !== 0 || !surface || drag.current)
                return;
              // A vertical swipe on the question reads the rest of a long prompt.
              if (
                event.pointerType === "touch" &&
                !(
                  event.target instanceof Element &&
                  event.target.closest("[data-drag-grip]")
                )
              )
                return;
              drag.current = {
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                offset,
                bounds: readDragBounds(surface, offset),
              };
              event.currentTarget.setPointerCapture(event.pointerId);
              event.preventDefault();
            }}
            onPointerMove={(event) => {
              const current = drag.current;
              if (!surface || !current || current.pointerId !== event.pointerId)
                return;
              const next = moveWithinBounds(
                current.offset,
                event.clientX - current.x,
                event.clientY - current.y,
                current.bounds,
              );
              if (next.x !== current.offset.x || next.y !== current.offset.y) {
                surface.style.transform = translate(next);
                current.offset = next;
              }
              current.x = event.clientX;
              current.y = event.clientY;
            }}
            onPointerUp={(event) => {
              finishDrag(event.pointerId);
              if (event.currentTarget.hasPointerCapture(event.pointerId))
                event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onPointerCancel={(event) => finishDrag(event.pointerId)}
            onLostPointerCapture={(event) => finishDrag(event.pointerId)}
          >
            <span className={styles.grip} data-drag-grip aria-hidden="true">
              ⠿
            </span>
            <span className={styles.prompt} data-testid="duel-selection-prompt">
              {props.title}
            </span>
          </div>
        ) : (
          props.title
        )
      }
      modalRender={
        movable
          ? (node) => (
              <div
                ref={setSurface}
                data-testid="duel-movable-selection"
                style={{
                  transform: translate(mini ? origin : offset),
                }}
              >
                {props.modalRender ? props.modalRender(node) : node}
              </div>
            )
          : props.modalRender
      }
      open={props.open}
    />
  );
};
