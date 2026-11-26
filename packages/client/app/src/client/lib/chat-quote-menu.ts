export type ViewportRect = {
  top: number;
  bottom: number;
  left: number;
  right: number;
};

export type HorizontalBounds = Pick<ViewportRect, "left" | "right">;

export const CHAT_QUOTE_MENU_GAP_PX = 8;
export const CHAT_QUOTE_MENU_VIEWPORT_MARGIN_PX = 8;

type RangeClientRect = ViewportRect & { width: number; height: number };

/**
 * 取选区首个实际字符的矩形。
 *
 * WebKit 在跨行选区恰好落到换行边界时，可能先返回上一行末端的零宽 rect；它有高度，
 * 却不代表任何可见字符。优先跳过这类边界 rect，才能把浮层锚定到下一行首字符左缘。
 */
export function quoteRangeAnchorRect(
  rects: readonly RangeClientRect[],
  boundingRect: RangeClientRect,
): ViewportRect {
  const rect = rects.find((candidate) => candidate.width > 0 && candidate.height > 0)
    ?? rects.find((candidate) => candidate.height > 0)
    ?? boundingRect;
  return { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right };
}

/** fixed 浮层与 Range.getClientRects() 都使用 viewport 坐标，不做祖先偏移补偿。 */
export function quoteMenuPosition(args: {
  anchor: ViewportRect;
  menu: { width: number; height: number };
  viewportWidth: number;
  horizontalBounds: HorizontalBounds;
}): { top: number; left: number; placement: "above" | "below" } {
  const { anchor, menu, viewportWidth, horizontalBounds } = args;
  const aboveTop = anchor.top - menu.height - CHAT_QUOTE_MENU_GAP_PX;
  const placement = aboveTop >= CHAT_QUOTE_MENU_VIEWPORT_MARGIN_PX ? "above" : "below";
  const top = placement === "above"
    ? aboveTop
    : anchor.bottom + CHAT_QUOTE_MENU_GAP_PX;

  // 浮层与 composer 共用消息列边界；视口边距只作为窗口过窄时的第二层兜底。
  const minLeft = Math.max(horizontalBounds.left, CHAT_QUOTE_MENU_VIEWPORT_MARGIN_PX);
  const maxRight = Math.min(
    horizontalBounds.right,
    viewportWidth - CHAT_QUOTE_MENU_VIEWPORT_MARGIN_PX,
  );
  const maxLeft = Math.max(minLeft, maxRight - menu.width);
  const left = Math.min(
    Math.max(anchor.left, minLeft),
    maxLeft,
  );
  return { top, left, placement };
}

export function rectIntersectsViewport(anchor: ViewportRect, viewport: ViewportRect): boolean {
  return (
    anchor.bottom > viewport.top
    && anchor.top < viewport.bottom
    && anchor.right > viewport.left
    && anchor.left < viewport.right
  );
}

/** 注入 RAF 便于测试滚动合帧；同一帧无论收到多少 scroll 都只强制一次布局。 */
export function createRafThrottle(
  callback: () => void,
  requestFrame: (callback: FrameRequestCallback) => number = requestAnimationFrame,
  cancelFrame: (handle: number) => void = cancelAnimationFrame,
) {
  let frame: number | null = null;
  return {
    schedule() {
      if (frame !== null) return;
      frame = requestFrame(() => {
        frame = null;
        callback();
      });
    },
    cancel() {
      if (frame === null) return;
      cancelFrame(frame);
      frame = null;
    },
  };
}

export type AnnotationDockSide = "top" | "bottom";

/**
 * 判定一条 annotation 的高亮文字是否已离开可视正文，评论卡需要脱离 marker 固定到哪一侧。
 * - 任一 fragment 与 composer 横向重叠且下沿压过其顶部：固定到 composer 上沿（bottom）；
 * - 向上滚动时必须等最后一个 fragment 也离开视口（全部 rect.bottom <= viewportTop）才脱锚到
 *   列表顶部（top），不能在选区仍部分可见时抢走卡片；
 * - 没有 rect 或仍在视口内：返回 null，评论卡继续跟随正文 marker。
 */
export function annotationDockSide(
  rects: readonly ViewportRect[],
  composerRect: ViewportRect,
  viewportTop: number,
): AnnotationDockSide | null {
  const behindComposer = rects.some((rect) => (
    rect.bottom > composerRect.top
    && rect.right > composerRect.left
    && rect.left < composerRect.right
  ));
  if (behindComposer) return "bottom";
  const fullyAboveViewport = rects.length > 0
    && rects.every((rect) => rect.bottom <= viewportTop);
  return fullyAboveViewport ? "top" : null;
}
