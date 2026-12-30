export function nativeScrollGeometry(
  view: number,
  content: number,
  trackLength: number,
) {
  const range = content - view;
  if (range <= 0 || view <= 0 || trackLength <= 0) return;
  const thumb = Math.min(1, Math.max(view / content, 20 / trackLength));
  return { range, thumb, travel: trackLength * (1 - thumb) };
}

export function nativeThumbOffset(
  offset: number,
  range: number,
  thumb: number,
) {
  return (1 - thumb) * Math.max(0, Math.min(1, offset / range));
}

export function nativeDragOffset(
  start: number,
  delta: number,
  range: number,
  travel: number,
) {
  return travel > 0
    ? Math.max(0, Math.min(range, start + (delta * range) / travel))
    : start;
}
