import {
  useEffect,
  useState,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  Button,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  ColResizeHandle,
  useColResize,
  type ColResize,
} from '@ftai/plugin-sdk/app'
import { IconChevronLeft, IconChevronRight } from "@tabler/icons-react";
import {
  resolveWatchlistSplitLayout,
  WATCHLIST_RIGHT_MIN_WIDTH,
  WATCHLIST_SPLIT_GUTTER_WIDTH,
} from "../components/watchlist-layout.ts";
import {
  fitSplitPanes,
  openLeftPane,
  OPEN_SPLIT_PANES,
  toggleRightPane,
  type SplitPanes,
} from "../lib/split-panes.ts";
import { useMessages, useSize } from "./context.tsx";

/**
 * 分栏的开合状态与窄窗口自动收起。contentWidth 是扣掉分栏槽后两区可分的宽度，0 表示还没量到，不做判断；
 * 不在分栏态时（紧凑布局、市场页多图）active 为 false，不做自动收起。需要跨预设保留时由调用方持有 value。
 */
export function useSplitPanes({
  contentWidth,
  canShowBoth,
  active = true,
  value,
  onChange,
}: {
  contentWidth: number;
  canShowBoth: boolean;
  active?: boolean;
  value?: SplitPanes;
  onChange?: Dispatch<SetStateAction<SplitPanes>>;
}) {
  const [local, setLocal] = useState(OPEN_SPLIT_PANES);
  const panes = value ?? local,
    update = onChange ?? setLocal;
  useEffect(() => {
    if (contentWidth <= 0 || !active) return;
    update((previous) => fitSplitPanes(previous, canShowBoth));
  }, [contentWidth, canShowBoth, active]);
  return {
    panes,
    toggleRight: () =>
      update((previous) => toggleRightPane(previous, canShowBoth)),
    openLeft: () => update((previous) => openLeftPane(previous, canShowBoth)),
  };
}

/**
 * 左右分栏之间的分栏槽（自选主分栏、详情标签与市场页共用）：拖拽热区铺满整槽，切换按钮叠在热区之上；
 * 关掉一侧后槽贴到剩余区外缘，恢复入口仍在槽里。开合状态见 useSplitPanes，拖拽交给调用方的 useColResize。
 */
export function SplitGutter({
  leftOpen,
  rightOpen,
  canResize,
  resize,
  resizeTooltip,
  handleClass = "",
  onToggleRight,
  onOpenLeft,
}: {
  leftOpen: boolean;
  rightOpen: boolean;
  canResize: boolean;
  resize: ColResize;
  /** 拖拽手柄的悬停提示：详情标签给「调整右侧宽度」，主分栏与市场页不给。 */
  resizeTooltip?: string | undefined;
  handleClass?: string;
  onToggleRight(): void;
  onOpenLeft(): void;
}) {
  const { t } = useMessages();
  const label = t(
    !leftOpen
      ? "layout.openLeft"
      : rightOpen
        ? "layout.closeRight"
        : "layout.openRight",
  );
  return (
    <div
      className={
        "watchlist-split-gutter relative flex shrink-0 flex-col items-center justify-center " +
        (!leftOpen ? "is-edge-left " : "") +
        (!rightOpen ? "is-edge-right" : "")
      }
    >
      {leftOpen && rightOpen && (
        <ColResizeHandle
          className={"watchlist-resize-handle " + handleClass}
          {...(resizeTooltip ? { tooltip: resizeTooltip } : {})}
          highlight={false}
          disabled={!canResize}
          onPointerDown={resize.startResize}
          onPointerMove={resize.resize}
          onPointerUp={resize.finishResize}
          onPointerCancel={resize.finishResize}
        />
      )}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="icon-2xs"
            variant="ghost"
            className="watchlist-split-button z-40 cursor-pointer watchlist-split-collapse"
            aria-label={label}
            onClick={leftOpen ? onToggleRight : onOpenLeft}
          >
            {!leftOpen || rightOpen ? (
              <IconChevronRight className="size-2.5" aria-hidden="true" />
            ) : (
              <IconChevronLeft className="size-2.5" aria-hidden="true" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    </div>
  );
}

/** 比例由调用方持有（按预设或跨标签保留，离开自选页后回到默认）；开合可以交给调用方，也可以留在本组件。 */
export function Split({
  left,
  right,
  minimum = 172,
  rightMinimum = WATCHLIST_RIGHT_MIN_WIDTH,
  ratio,
  defaultLeftWidth,
  onRatio,
  panes: controlledPanes,
  onPanesChange,
  compact = false,
  compactSide = "left",
  resizeTooltip,
  handleClass,
  rightClassName = "",
}: {
  left: ReactNode;
  right: ReactNode;
  minimum?: number;
  rightMinimum?: number;
  ratio?: number | undefined;
  /** 未手动拖拽（ratio 未设置）时，按左区固定目标宽度分配，窗口拉宽后的新增宽度优先给右区。 */
  defaultLeftWidth?: number | undefined;
  onRatio(ratio: number): void;
  panes?: SplitPanes;
  onPanesChange?: Dispatch<SetStateAction<SplitPanes>>;
  compact?: boolean;
  compactSide?: "left" | "right";
  resizeTooltip?: string | undefined;
  handleClass?: string;
  /** 右栏外壳的附加 class（主分栏的详情区要隔离布局与绘制）。 */
  rightClassName?: string;
}) {
  const { ref, width } = useSize<HTMLDivElement>();
  const available = Math.max(0, width - WATCHLIST_SPLIT_GUTTER_WIDTH),
    enough = available > 0 && available >= minimum + rightMinimum;
  const { panes, toggleRight, openLeft } = useSplitPanes({
    contentWidth: available,
    canShowBoth: enough,
    active: !compact,
    ...(controlledPanes ? { value: controlledPanes } : {}),
    ...(onPanesChange ? { onChange: onPanesChange } : {}),
  });
  const effectiveRatio =
    ratio !== undefined
      ? ratio
      : defaultLeftWidth !== undefined && available > 0
        ? Math.max(0, (available - defaultLeftWidth) / available)
        : 0.5;
  const layout = resolveWatchlistSplitLayout(
    available,
    effectiveRatio,
    panes.left,
    panes.right,
    minimum,
    rightMinimum,
  );
  const resize = useColResize({
    width: () => layout.rightWidth,
    min: () => layout.rightMinWidth,
    max: () => layout.rightMaxWidth,
    onResize: (value) => {
      if (available) onRatio(value / available);
    },
  });
  return (
    <div
      ref={ref}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      <section
        className="flex min-h-0 min-w-0 flex-col overflow-hidden"
        style={
          compact
            ? { flex: 1, display: compactSide !== "left" ? "none" : undefined }
            : {
                flex: width ? `0 0 ${layout.leftWidth}px` : "1 1 0",
                display: panes.left ? undefined : "none",
              }
        }
      >
        {left}
      </section>
      {!compact && (
        <SplitGutter
          leftOpen={panes.left}
          rightOpen={panes.right}
          canResize={layout.canResize}
          resize={resize}
          resizeTooltip={resizeTooltip}
          {...(handleClass ? { handleClass } : {})}
          onToggleRight={toggleRight}
          onOpenLeft={openLeft}
        />
      )}
      <section
        className={"flex min-h-0 min-w-0 flex-col overflow-hidden " + rightClassName}
        style={
          compact
            ? { flex: 1, display: compactSide !== "right" ? "none" : undefined }
            : {
                flex: width ? `0 0 ${layout.rightWidth}px` : "1 1 0",
                display: panes.right ? undefined : "none",
              }
        }
      >
        {right}
      </section>
    </div>
  );
}
