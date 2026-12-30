interface Edges {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export function locateFastMenu(
  anchor: Edges,
  width: number,
  height: number,
  viewport: Edges,
  gap = 6,
) {
  const center = (anchor.left + anchor.right) / 2;
  const left = Math.max(
    viewport.left,
    Math.min(viewport.right - width, center - width / 2),
  );
  const aboveY = anchor.top - height - gap;
  const belowY = anchor.bottom + gap;
  const above =
    aboveY >= viewport.top ||
    anchor.top - viewport.top >= viewport.bottom - anchor.bottom;
  const top = Math.max(
    viewport.top,
    Math.min(viewport.bottom - height, above ? aboveY : belowY),
  );
  return {
    left,
    top,
    above,
    arrowX: Math.max(7, Math.min(width - 7, center - left)),
  };
}
