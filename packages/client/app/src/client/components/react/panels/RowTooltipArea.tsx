import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
} from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";

const HOVER_DELAY_MS = 400;

const rowOf = (target: EventTarget | null) =>
  (target instanceof Element ? target : target instanceof Node ? target.parentElement : null)
    ?.closest<HTMLElement>("[data-row-tooltip]") ?? null;

/**
 * 可滚动的列表区域：悬停或用键盘聚焦到带 `data-row-tooltip` 的行时，显示被截断的完整文字。
 * 整个列表共用一个提示，成百上千行不必各挂一套；提示的开合也不会让列表重绘。
 */
export const RowTooltipArea = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<"div"> & {
    /** 列表是否可见；切走时收起提示。 */
    active: boolean;
  }
>(function RowTooltipArea({ active, children, ...props }, ref) {
  const timer = useRef<ReturnType<typeof setTimeout>>(),
    current = useRef<HTMLElement | null>(null),
    [tip, setTip] = useState<{
      text: string;
      box: { left: number; top: number; width: number; height: number };
    } | null>(null);
  function clear() {
    clearTimeout(timer.current);
    current.current = null;
    setTip(null);
  }
  useEffect(() => {
    if (!active) clear();
    return () => clearTimeout(timer.current);
  }, [active]);
  function show(area: HTMLElement, row: HTMLElement) {
    if (!row.isConnected) return;
    const from = area.getBoundingClientRect(),
      { left, top, width, height } = row.getBoundingClientRect();
    setTip({
      text: row.dataset.rowTooltip!,
      box: {
        left: left - from.left + area.scrollLeft,
        top: top - from.top + area.scrollTop,
        width,
        height,
      },
    });
  }
  /** 还在当前这一行里移动。 */
  const staying = (to: EventTarget | null) => to instanceof Node && !!current.current?.contains(to);
  return (
    <div
      ref={ref}
      {...props}
      onPointerOver={(event) => {
        const area = event.currentTarget,
          row = rowOf(event.target);
        if (!row || row === current.current) return;
        clearTimeout(timer.current);
        current.current = row;
        timer.current = setTimeout(() => show(area, row), HOVER_DELAY_MS);
      }}
      onPointerOut={(event) => {
        if (current.current && !staying(event.relatedTarget)) clear();
      }}
      onFocus={(event) => {
        const row = rowOf(event.target);
        if (!row?.matches(":focus-visible")) return;
        clearTimeout(timer.current);
        current.current = row;
        show(event.currentTarget, row);
      }}
      onBlur={(event) => {
        if (!staying(event.relatedTarget)) clear();
      }}
      onScroll={() => {
        if (current.current) clear();
      }}
    >
      {children}
      {tip && (
        <Tooltip open onOpenChange={(open) => !open && clear()}>
          <TooltipTrigger asChild>
            <span aria-hidden="true" className="pointer-events-none absolute" style={tip.box} />
          </TooltipTrigger>
          <TooltipContent side="top" className="max-w-80 break-all">
            {tip.text}
          </TooltipContent>
        </Tooltip>
      )}
    </div>
  );
});
