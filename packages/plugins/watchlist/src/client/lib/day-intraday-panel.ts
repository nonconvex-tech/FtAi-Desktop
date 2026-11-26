/**
 * 历史分时浮层的几何：fixed 定位、只能在应用窗口内移动和缩放（拖出窗口要另开原生窗口，现在的架构不支持）。
 * 最窄：图表头部一行（名称、价、均价、幅、量、额）与左右两条价格轴放得下；最矮：标题栏、头部与主图、成交量各留出能看清的高度，
 * 每个副图另要 MIN_PANE_HEIGHT。最宽 1200：一天 241 分钟，再宽每分钟也只是更稀，不多给信息；最高只受视口限制，副图多时用得上。
 * 每次打开都在视口右下角、缺省大小，不记上次的位置和大小：拖动与缩放只在这次打开期间有效。
 */
const DEFAULT_WIDTH = 560;
const DEFAULT_HEIGHT = 400;
/** 每多一个副图，缺省高度加这么多、最小高度加 MIN_PANE_HEIGHT。 */
const PANE_HEIGHT = 88;
const MIN_WIDTH = 460;
const MAX_WIDTH = 1200;
const MIN_HEIGHT = 280;
const MIN_PANE_HEIGHT = 64;
const VIEWPORT_MARGIN = 16;

export interface PanelRect {
  left: number;
  top: number;
  width: number;
  height: number;
}
export interface PanelViewport {
  width: number;
  height: number;
}
/** 拖动标题栏（move）或拖动某条边、某个角（n、s、e、w 的组合）。 */
export type ResizeEdge = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";
export type PanelGesture = "move" | ResizeEdge;

export const panelMinHeight = (paneCount: number) =>
  MIN_HEIGHT + MIN_PANE_HEIGHT * paneCount;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** 先按视口收大小（视口比最小尺寸还小时以最小尺寸为准），再把位置夹进视口。 */
export function clampPanelRect(
  next: PanelRect,
  viewport: PanelViewport,
  minHeight: number,
): PanelRect {
  const width = clamp(
    next.width,
    MIN_WIDTH,
    Math.min(MAX_WIDTH, viewport.width - VIEWPORT_MARGIN * 2),
  );
  const height = clamp(
    next.height,
    minHeight,
    viewport.height - VIEWPORT_MARGIN * 2,
  );
  return {
    width,
    height,
    left: clamp(
      next.left,
      VIEWPORT_MARGIN,
      viewport.width - width - VIEWPORT_MARGIN,
    ),
    top: clamp(
      next.top,
      VIEWPORT_MARGIN,
      viewport.height - height - VIEWPORT_MARGIN,
    ),
  };
}

/** 缺省大小：高度随副图个数走。 */
export function panelDefaultSize(paneCount: number): {
  width: number;
  height: number;
} {
  return {
    width: DEFAULT_WIDTH,
    height: DEFAULT_HEIGHT + PANE_HEIGHT * paneCount,
  };
}

/** 打开时贴视口右下角、离边 VIEWPORT_MARGIN，缺省大小；视口放不下时由 clampPanelRect 收小并夹回。 */
export function panelRectOnOpen(
  paneCount: number,
  viewport: PanelViewport,
): PanelRect {
  const { width, height } = panelDefaultSize(paneCount);
  return clampPanelRect(
    {
      left: viewport.width - width - VIEWPORT_MARGIN,
      top: viewport.height - height - VIEWPORT_MARGIN,
      width,
      height,
    },
    viewport,
    panelMinHeight(paneCount),
  );
}

export function movePanelRect(
  kind: PanelGesture,
  start: PanelRect,
  dx: number,
  dy: number,
  viewport: PanelViewport,
  minHeight: number,
): PanelRect {
  if (kind === "move")
    return clampPanelRect(
      { ...start, left: start.left + dx, top: start.top + dy },
      viewport,
      minHeight,
    );
  // 拖哪条边就只动哪条边，对边固定：先在视口内算出那条边的新位置，再由对边减出大小，大小越过上下限时边停在限值上。
  const right = start.left + start.width,
    bottom = start.top + start.height,
    maxWidth = Math.min(MAX_WIDTH, viewport.width - VIEWPORT_MARGIN * 2),
    maxHeight = viewport.height - VIEWPORT_MARGIN * 2,
    next = { ...start };
  if (kind.includes("e")) {
    next.width = clamp(
      Math.min(right + dx, viewport.width - VIEWPORT_MARGIN) - start.left,
      MIN_WIDTH,
      maxWidth,
    );
  } else if (kind.includes("w")) {
    next.width = clamp(
      right - Math.max(start.left + dx, VIEWPORT_MARGIN),
      MIN_WIDTH,
      maxWidth,
    );
    next.left = right - next.width;
  }
  if (kind.includes("s")) {
    next.height = clamp(
      Math.min(bottom + dy, viewport.height - VIEWPORT_MARGIN) - start.top,
      minHeight,
      maxHeight,
    );
  } else if (kind.includes("n")) {
    next.height = clamp(
      bottom - Math.max(start.top + dy, VIEWPORT_MARGIN),
      minHeight,
      maxHeight,
    );
    next.top = bottom - next.height;
  }
  return clampPanelRect(next, viewport, minHeight);
}
