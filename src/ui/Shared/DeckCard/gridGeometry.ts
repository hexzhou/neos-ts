/**
 * 编辑区卡片网格零回流几何快照与算术定位模块。
 *
 * 在拖拽会话期间按容器缓存一次网格几何参数（列数、起始坐标、单卡宽高、间距与滚动基准），
 * 后续 hover 帧全部用 O(1) 纯算术推导目标卡片的 `before` / `after` 插入侧，
 * 消除移动端与桌面端每帧同步调用 getBoundingClientRect() 引发的强制布局回流。
 */

export interface DeckGridGeometry {
  originX: number;
  originY: number;
  cellWidth: number;
  cellHeight: number;
  columnGap: number;
  rowGap: number;
  columns: number;
  cardCount: number;
  scrollElement: HTMLElement | null;
  scrollLeftAtCapture: number;
  scrollTopAtCapture: number;
}

export interface GridDropTarget {
  index: number;
  position: "before" | "after";
}

interface CachedContainerGeometry {
  sessionId: number;
  geometry: DeckGridGeometry;
}

const containerGeometryCache = new WeakMap<
  HTMLElement,
  CachedContainerGeometry
>();

let dragSessionId = 1;
let resizeListenerAttached = false;

/** 开始一次新的拖拽会话，使之前的容器快照失效以便按最新布局采样一次。 */
export function beginDeckDragGeometrySession(): number {
  dragSessionId += 1;
  return dragSessionId;
}

/** 结束拖拽或视口尺寸变更时推进会话版本号，强制下次拖拽重新采样。 */
export function invalidateDeckGridGeometryCache(): void {
  dragSessionId += 1;
}

function ensureResizeInvalidation(): void {
  if (resizeListenerAttached || typeof window === "undefined") return;
  resizeListenerAttached = true;
  window.addEventListener("resize", invalidateDeckGridGeometryCache, {
    passive: true,
  });
}

function findScrollAncestor(element: HTMLElement): HTMLElement | null {
  const viewport = element.closest<HTMLElement>(
    "[data-overlayscrollbars-viewport]",
  );
  if (viewport) return viewport;

  let cursor: HTMLElement | null = element.parentElement;
  while (cursor) {
    const style = window.getComputedStyle(cursor);
    if (
      style.overflowY === "auto" ||
      style.overflowY === "scroll" ||
      style.overflowX === "auto" ||
      style.overflowX === "scroll"
    ) {
      return cursor;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

function parseGridColumns(
  container: HTMLElement,
  computedStyle: CSSStyleDeclaration,
  containerWidth: number,
  cellWidth: number,
  columnGap: number,
): number {
  const template = computedStyle.gridTemplateColumns.trim();
  if (template && template !== "none") {
    const tracks = template.split(/\s+/).filter(Boolean).length;
    if (tracks > 0) return tracks;
  }

  const cssVar = Number(computedStyle.getPropertyValue("--card-grid").trim());
  if (Number.isFinite(cssVar) && cssVar >= 1) {
    return Math.floor(cssVar);
  }

  if (cellWidth > 0 && containerWidth > 0) {
    return Math.max(
      1,
      Math.round((containerWidth + columnGap) / (cellWidth + columnGap)),
    );
  }

  return Math.max(1, container.children.length);
}

/**
 * 获取当前拖拽会话内指定网格容器的几何快照。
 * 同一拖拽会话中每个 DeckZone 容器仅测量 1 次 DOM，后续全部命中 WeakMap 缓存。
 */
export function getDeckGridGeometry(
  container: HTMLElement | null,
): DeckGridGeometry | null {
  if (!container || typeof window === "undefined") return null;

  ensureResizeInvalidation();

  const cached = containerGeometryCache.get(container);
  if (cached && cached.sessionId === dragSessionId) {
    return cached.geometry;
  }

  const cards = container.querySelectorAll<HTMLElement>(
    '[data-testid="deck-card"]',
  );
  const firstCard = cards[0];
  if (!firstCard) return null;

  const firstRect = firstCard.getBoundingClientRect();
  if (firstRect.width <= 0 || firstRect.height <= 0) return null;

  const containerRect = container.getBoundingClientRect();
  const computed = window.getComputedStyle(container);
  // 客户区坐标已含视口缩放。优先采样相邻卡的实际步长，单行或单列才换算样式间距。
  const scale =
    firstCard.offsetWidth > 0 ? firstRect.width / firstCard.offsetWidth : 1;
  const nextCard = cards[1]?.getBoundingClientRect();
  const columnGap =
    nextCard &&
    Math.abs(nextCard.top - firstRect.top) < 1 &&
    nextCard.left > firstRect.left
      ? nextCard.left - firstRect.left - firstRect.width
      : (parseFloat(computed.columnGap) || 0) * scale;
  const columns = parseGridColumns(
    container,
    computed,
    containerRect.width,
    firstRect.width,
    columnGap,
  );

  const nextRow = cards[columns]?.getBoundingClientRect();
  const rowGap =
    nextRow && nextRow.top > firstRect.top
      ? nextRow.top - firstRect.top - firstRect.height
      : (parseFloat(computed.rowGap) || 0) * scale;
  const cardCount = cards.length;
  const scrollElement = findScrollAncestor(container);

  const geometry: DeckGridGeometry = {
    originX: firstRect.left,
    originY: firstRect.top,
    cellWidth: firstRect.width,
    cellHeight: firstRect.height,
    columnGap,
    rowGap,
    columns,
    cardCount,
    scrollElement,
    scrollLeftAtCapture: scrollElement?.scrollLeft ?? 0,
    scrollTopAtCapture: scrollElement?.scrollTop ?? 0,
  };

  containerGeometryCache.set(container, {
    sessionId: dragSessionId,
    geometry,
  });

  return geometry;
}

/**
 * 纯算术计算第 `cardIndex` 张卡当前的中心 X 坐标并判定指针位于 `before` 还是 `after`。
 * 当指针超出卡片左右半区逻辑范围时（例如多行换行），仍然严格沿用该卡片自身中心线判定。
 */
export function computeCardDropAfter(
  geometry: Pick<
    DeckGridGeometry,
    "originX" | "cellWidth" | "columnGap" | "columns"
  >,
  cardIndex: number,
  clientX: number,
  deltaScrollX = 0,
): boolean {
  const columns = Math.max(1, Math.floor(geometry.columns));
  const safeIndex = Math.max(0, Math.floor(cardIndex));
  const col = safeIndex % columns;
  const stepX = geometry.cellWidth + geometry.columnGap;
  const cardLeft = geometry.originX - deltaScrollX + col * stepX;
  const cardCenterX = cardLeft + geometry.cellWidth / 2;
  return clientX > cardCenterX;
}

/**
 * 纯算术校验指针坐标是否落在指定索引卡片的合理包围盒内（含半个间距容差），
 * 若明显越界（如容器在拖拽期间发生外部排版偏移），调用方可据此安全回退实测 rect。
 */
export function isPointerNearCardCell(
  geometry: Pick<
    DeckGridGeometry,
    | "originX"
    | "originY"
    | "cellWidth"
    | "cellHeight"
    | "columnGap"
    | "rowGap"
    | "columns"
  >,
  cardIndex: number,
  clientX: number,
  clientY: number,
  deltaScrollX = 0,
  deltaScrollY = 0,
): boolean {
  const columns = Math.max(1, Math.floor(geometry.columns));
  const safeIndex = Math.max(0, Math.floor(cardIndex));
  const col = safeIndex % columns;
  const row = Math.floor(safeIndex / columns);
  const stepX = geometry.cellWidth + geometry.columnGap;
  const stepY = geometry.cellHeight + geometry.rowGap;

  const left = geometry.originX - deltaScrollX + col * stepX;
  const top = geometry.originY - deltaScrollY + row * stepY;
  const padX = Math.max(4, geometry.columnGap);
  const padY = Math.max(4, geometry.rowGap);

  return (
    clientX >= left - padX &&
    clientX <= left + geometry.cellWidth + padX &&
    clientY >= top - padY &&
    clientY <= top + geometry.cellHeight + padY
  );
}

/**
 * 根据指针坐标直接反推网格内目标卡片索引与 `before` / `after` 插入侧，
 * 兼容多行网格、列间距、行间距与末行非满列边界夹紧。
 */
export function resolveGridDropTarget(
  geometry: Pick<
    DeckGridGeometry,
    | "originX"
    | "originY"
    | "cellWidth"
    | "cellHeight"
    | "columnGap"
    | "rowGap"
    | "columns"
    | "cardCount"
  >,
  clientX: number,
  clientY: number,
  deltaScrollX = 0,
  deltaScrollY = 0,
): GridDropTarget | null {
  if (
    geometry.cardCount <= 0 ||
    geometry.cellWidth <= 0 ||
    geometry.cellHeight <= 0
  ) {
    return null;
  }

  const columns = Math.max(1, Math.floor(geometry.columns));
  const stepX = geometry.cellWidth + geometry.columnGap;
  const stepY = geometry.cellHeight + geometry.rowGap;
  const totalRows = Math.ceil(geometry.cardCount / columns);

  const relX = clientX - (geometry.originX - deltaScrollX);
  const relY = clientY - (geometry.originY - deltaScrollY);

  const rawRow = Math.floor(relY / stepY);
  const row = Math.min(Math.max(0, rawRow), totalRows - 1);

  const rawCol = Math.floor(relX / stepX);
  const col = Math.min(Math.max(0, rawCol), columns - 1);

  const candidateIndex = row * columns + col;
  if (candidateIndex >= geometry.cardCount) {
    return {
      index: geometry.cardCount - 1,
      position: "after",
    };
  }

  const after = computeCardDropAfter(
    geometry,
    candidateIndex,
    clientX,
    deltaScrollX,
  );
  return {
    index: candidateIndex,
    position: after ? "after" : "before",
  };
}
