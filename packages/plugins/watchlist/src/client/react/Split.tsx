import {
  useEffect,
  useState,
  type ReactNode,
  type Dispatch,
  type SetStateAction,
} from "react";
import {
  cn,
  Button,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  ColResizeHandle,
  useColResize,
  useShellNotice,
  type ColResize,
} from '@ftai/plugin-sdk/app'
import { IconChevronLeft, IconChevronRight, IconRotate } from "@tabler/icons-react";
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
import type { SplitPanelKey } from "../lib/panel-sizes.ts";
import { useMessages, useSize } from "./context.tsx";
import { usePanelSize } from "./use-panel-size.ts";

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

export function ResetButton({ label, enabled, reset, restored }: {
  restored: string;
  label: string;
  enabled: boolean;
  reset(): (() => void) | undefined;
}) {
  const { t } = useMessages();
  const { showNotice } = useShellNotice();
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          aria-disabled={!enabled}
          className="aria-disabled:opacity-50"
          onClick={() => {
            if (!enabled) return;
            const undo = reset();
            if (!undo) return;
            showNotice("success", restored, {
              page: true,
              actions: [{ label: t("presets.undo"), onClick: undo }],
            });
          }}
        >
          <IconRotate className="rotate-180" aria-hidden="true" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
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
  handleClass,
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
  // 三态只在这里算一次：左收起 → 打开左；两侧都开 → 收右；右已收起 → 打开右。
  const mode = !leftOpen ? "openLeft" : rightOpen ? "closeRight" : "openRight",
    label = t(`layout.${mode}`);
  return (
    <div
      className={cn(
        "watchlist-split-gutter relative flex shrink-0 flex-col items-center justify-center",
        !leftOpen && "is-edge-left",
        !rightOpen && "is-edge-right",
      )}
      style={{ width: WATCHLIST_SPLIT_GUTTER_WIDTH }}
    >
      {leftOpen && rightOpen && (
        <ColResizeHandle
          className={cn("watchlist-resize-handle", handleClass)}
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
            size="icon-xs"
            variant="ghost"
            className="watchlist-split-collapse z-40"
            aria-label={label}
            onClick={leftOpen ? onToggleRight : onOpenLeft}
          >
            {mode === "openRight" ? (
              <IconChevronLeft className="size-2.5" aria-hidden="true" />
            ) : (
              <IconChevronRight className="size-2.5" aria-hidden="true" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{label}</TooltipContent>
      </Tooltip>
    </div>
  );
}

/** 左右分栏按布局恢复右区比例，所有标的详情标签共用同一份。 */
export function Split({
  left,
  right,
  minimum = 172,
  rightMinimum = WATCHLIST_RIGHT_MIN_WIDTH,
  sizeKey,
  defaultLeftWidth,
  defaultRatio = 0.5,
  panes: controlledPanes,
  onPanesChange,
  compact = false,
  compactSide = "left",
  resizeTooltip,
  handleClass,
  rightClassName,
}: {
  left: ReactNode;
  right: ReactNode;
  minimum?: number;
  rightMinimum?: number;
  sizeKey: SplitPanelKey;
  /** 未手动拖拽时，自选主分栏与行情分栏按左区目标宽度分配，其他分栏用默认比例。 */
  defaultLeftWidth?: number | undefined;
  defaultRatio?: number;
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
  const panel = usePanelSize(sizeKey);
  const available = Math.max(0, width - WATCHLIST_SPLIT_GUTTER_WIDTH);
  // 两区放不下时先收起右区，避免默认列表截断现价。手动拖过后继续按原有最小宽度适配。
  const requiredLeft = panel.size === undefined && defaultLeftWidth !== undefined
    ? Math.max(minimum, defaultLeftWidth)
    : minimum;
  const enough = available > 0 && available >= requiredLeft + rightMinimum;
  const { panes, toggleRight, openLeft } = useSplitPanes({
    contentWidth: available,
    canShowBoth: enough,
    active: !compact,
    ...(controlledPanes ? { value: controlledPanes } : {}),
    ...(onPanesChange ? { onChange: onPanesChange } : {}),
  });
  const effectiveRatio = panel.size ?? (
    defaultLeftWidth !== undefined && available > 0
      ? Math.max(0, (available - defaultLeftWidth) / available)
      : defaultRatio
  );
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
      if (available) panel.resize(value / available);
    },
    onFinish: panel.finish,
  });
  return (
    <div
      ref={ref}
      className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      <section
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-hidden",
          (compact ? compactSide !== "left" : !panes.left) && "hidden",
          compact && "flex-1",
        )}
        style={compact ? undefined : { flex: width ? `0 0 ${layout.leftWidth}px` : "1 1 0" }}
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
        className={cn(
          "flex min-h-0 min-w-0 flex-col overflow-hidden",
          (compact ? compactSide !== "right" : !panes.right) && "hidden",
          compact && "flex-1",
          rightClassName,
        )}
        style={compact ? undefined : { flex: width ? `0 0 ${layout.rightWidth}px` : "1 1 0" }}
      >
        {right}
      </section>
    </div>
  );
}
