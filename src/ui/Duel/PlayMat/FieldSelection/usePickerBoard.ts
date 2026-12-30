import { useLayoutEffect, useState } from "react";

import { ygopro } from "@/api";
import { fitTargetRows, FULL_HAND_DESIGN_HEIGHT } from "@/hook/viewportScale";
import { isMe } from "@/stores";

import { matConfig } from "../css";
import { fieldPoint } from "../fieldGeometry";

type Slot = Pick<ygopro.CardLocation, "zone" | "controller" | "sequence">;

// Include every bound slot, even while its choice is temporarily disabled.
// Toggling a card must not move the next tap target.
function targetRow(slot: Slot) {
  if (slot.zone === ygopro.CardZone.HAND) {
    const edge = FULL_HAND_DESIGN_HEIGHT / 2;
    // The center card is the closest point on the hand arc to the field.
    const inner =
      matConfig.BLOCK_HEIGHT_M +
      matConfig.BLOCK_HEIGHT_S +
      2 * matConfig.ROW_GAP +
      matConfig.HAND_MAT_OFFSET_Y -
      matConfig.HAND_CARD_HEIGHT / 2;
    return isMe(slot.controller) ? [inner, edge] : [-edge, -inner];
  }
  const { y } = fieldPoint(slot);
  const radius = matConfig.BLOCK_HEIGHT_M / 2;
  return [y - radius, y + radius];
}

export function usePickerBoard(
  picker: HTMLDivElement | null,
  slots: readonly Slot[],
  folded: boolean,
  touch: boolean,
) {
  const [crowded, setCrowded] = useState(false);
  // Moving the opponent's back row or hand below the picker would push
  // our hand behind the toolbar. Let those rows flank the picker instead.
  const centered = slots.some(
    ({ controller, zone }) =>
      !isMe(controller) &&
      (zone === ygopro.CardZone.SZONE || zone === ygopro.CardZone.HAND),
  );
  const rows = touch ? slots.flatMap(targetRow) : [];
  const first = Math.min(...rows);
  const last = Math.max(...rows);
  useLayoutEffect(() => {
    if (!touch || !picker || folded) return;
    const rail = picker?.parentElement;
    const board = document.getElementById("root");
    if (!rail || !board) return;
    const root = document.documentElement;
    const clear = () => {
      board.style.removeProperty("--picker-offset");
      board.style.removeProperty("--picker-zoom");
    };
    const reset = () => {
      if (board.style.getPropertyValue("--picker-offset") !== "0 0px")
        board.style.setProperty("--picker-offset", "0 0px");
      if (board.style.getPropertyValue("--picker-zoom"))
        board.style.removeProperty("--picker-zoom");
    };
    if (first >= last || centered) {
      reset();
      return clear;
    }
    const resize = () => {
      const surface = document.body.getBoundingClientRect();
      const center = surface.top + surface.height / 2;
      const bottom = root.hasAttribute("data-duel-portrait")
        ? rail.getBoundingClientRect().top
        : surface.bottom;
      const scale =
        Number(root.style.getPropertyValue("--neos-adaptive-scale")) || 1;
      const fit = fitTargetRows(
        first,
        last,
        picker.getBoundingClientRect().bottom - center + 4,
        bottom - center - 4,
        scale,
      );
      setCrowded(!fit);
      if (!fit) return reset();
      const { zoom, offset } = fit;
      // The duel root has no transform, so the mat translation uses CSS pixels.
      const offsetValue = "0 " + offset * scale + "px";
      const zoomValue = String(zoom);
      if (board.style.getPropertyValue("--picker-offset") !== offsetValue)
        board.style.setProperty("--picker-offset", offsetValue);
      if (board.style.getPropertyValue("--picker-zoom") !== zoomValue)
        board.style.setProperty("--picker-zoom", zoomValue);
    };
    // An orientation change can update the board scale after the body resizes.
    const observer = new ResizeObserver(resize);
    observer.observe(picker);
    observer.observe(rail);
    observer.observe(document.body);
    observer.observe(board);
    resize();
    return () => {
      observer.disconnect();
      clear();
    };
  }, [picker, first, last, folded, centered, touch]);
  return { crowded: crowded || centered, centered };
}
