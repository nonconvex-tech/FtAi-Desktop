import { Fragment, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
  Tooltip, TooltipContent, TooltipTrigger,
  type StockChartDrawingMagnet, type StockChartDrawingTool,
} from "@ftai/plugin-sdk/app";
import {
  IconDots, IconArrowBackUp, IconArrowForwardUp, IconArrowsDiagonal, IconEqual,
  IconChartDots, IconEye, IconEyeOff, IconLetterT, IconLine, IconLock, IconLockOpen,
  IconMagnet, IconMathFunction, IconMinus, IconRectangle, IconRefresh, IconRuler, IconTrash, IconTrashX,
} from "@tabler/icons-react";
import { stockChartDrawingLimits } from "@ftai/plugin-sdk/stock-chart";
import { useMessages } from "./context.tsx";

const MENU_GROUPS = ["lines", "shapes"] as const;
const TOOLS = {
  horizontalLine: IconMinus,
  ray: IconArrowsDiagonal,
  segment: IconLine,
  straightLine: IconRuler,
  parallelChannel: IconEqual,
  priceChannel: IconChartDots,
  fibonacci: IconMathFunction,
  rect: IconRectangle,
  text: IconLetterT,
  verticalLine: "lines",
  arrowSegment: "lines",
  triangle: "shapes",
  ellipse: "shapes",
} satisfies Record<StockChartDrawingTool, typeof IconMinus | (typeof MENU_GROUPS)[number]>;
const toolIds = Object.keys(TOOLS) as StockChartDrawingTool[];
const MAGNETS: StockChartDrawingMagnet[] = ["weak", "strong", "off"];

export function drawingHistoryKey(event: KeyboardEvent) {
  if (event.defaultPrevented || event.altKey || !(event.metaKey || event.ctrlKey) ||
      event.key.toLowerCase() !== "z")
    return null;
  return event.shiftKey ? "redo" : "undo";
}

interface Props {
  tool: StockChartDrawingTool | null;
  pick(tool: StockChartDrawingTool | null): void;
  magnet: StockChartDrawingMagnet;
  setMagnet(value: StockChartDrawingMagnet): void;
  locked: boolean | undefined;
  toggleLock(): void;
  remove(): void;
  hidden: boolean;
  toggleHidden(): void;
  count: number;
  ready: boolean;
  failed: boolean;
  retry(): void;
  clear(): void;
  canUndo: boolean;
  canRedo: boolean;
  history(action: "undo" | "redo"): void;
}

export function DrawingToolbar(props: Props) {
  const { t, n } = useMessages();
  const [confirm, setConfirm] = useState(false);
  const full = props.count >= stockChartDrawingLimits.perSymbol;
  function button(label: string, icon: ReactNode, action: () => void, disabled = false, pressed?: boolean, tip = label) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <Button size="icon-sm" variant={pressed ? "secondary" : "ghost"}
              aria-label={label} aria-pressed={pressed} onClick={action} disabled={disabled}>
              {icon}
            </Button>
          </span>
        </TooltipTrigger>
        <TooltipContent side="right">{tip}</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <div role="toolbar" aria-orientation="vertical" aria-label={t("drawings.toolbar")}
      className="flex shrink-0 flex-col items-center gap-0.5 overflow-y-auto border-r border-border-subtle px-1">
      {toolIds.map(tool => {
        const Icon = TOOLS[tool];
        if (typeof Icon === "string") return null;
        const label = t(`drawings.tools.${tool}`);
        return <Fragment key={tool}>
          {button(label, <Icon aria-hidden />, () => props.pick(props.tool === tool ? null : tool),
            full || !props.ready || props.hidden, props.tool === tool,
            full ? t("drawings.limit", { count: n(stockChartDrawingLimits.perSymbol) }) : label)}
        </Fragment>;
      })}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="icon-xs" disabled={full || !props.ready || props.hidden}
            variant={props.tool && typeof TOOLS[props.tool] === "string" ? "secondary" : "ghost"}
            aria-label={t("drawings.more")} title={t("drawings.more")}><IconDots aria-hidden /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right">
          <DropdownMenuRadioGroup value={props.tool ?? ""} onValueChange={value => {
            const tool = toolIds.find(id => id === value);
            if (tool) props.pick(tool);
          }}>
            {MENU_GROUPS.map(group => (
              <Fragment key={group}>
                {group === "shapes" && <DropdownMenuSeparator />}
                <DropdownMenuLabel>{t(`drawings.${group}`)}</DropdownMenuLabel>
                {toolIds.filter(tool => TOOLS[tool] === group).map(tool => (
                  <DropdownMenuRadioItem key={tool} value={tool}>
                    {t(`drawings.tools.${tool}`)}
                  </DropdownMenuRadioItem>
                ))}
              </Fragment>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <div className="my-1 h-px w-full shrink-0 bg-border-subtle" />
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant={props.magnet === "off" ? "ghost" : "secondary"}
                  aria-label={t(`drawings.magnet.${props.magnet}`)}>
                  <IconMagnet aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="right">
                <DropdownMenuRadioGroup value={props.magnet} onValueChange={(value) => {
                  const magnet = MAGNETS.find(option => option === value);
                  if (magnet) props.setMagnet(magnet);
                }}>
                  {MAGNETS.map(value => <DropdownMenuRadioItem key={value} value={value}>
                    {t(`drawings.magnet.${value}`)}
                  </DropdownMenuRadioItem>)}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </TooltipTrigger>
        <TooltipContent side="right">{t(`drawings.magnet.${props.magnet}`)}</TooltipContent>
      </Tooltip>
      {button(t(props.locked ? "drawings.unlock" : "drawings.lock"),
        props.locked ? <IconLockOpen aria-hidden /> : <IconLock aria-hidden />,
        props.toggleLock, props.locked === undefined, props.locked === true)}
      {button(t("drawings.remove"), <IconTrash aria-hidden />, props.remove, props.locked === undefined)}
      {button(t(props.hidden ? "drawings.show" : "drawings.hide"),
        props.hidden ? <IconEyeOff aria-hidden /> : <IconEye aria-hidden />, props.toggleHidden, false, props.hidden)}
      {button(t("drawings.clear"), <IconTrashX aria-hidden />, () => setConfirm(true), props.count === 0)}
      {button(t("drawings.undo"), <IconArrowBackUp aria-hidden />, () => props.history("undo"), !props.canUndo)}
      {button(t("drawings.redo"), <IconArrowForwardUp aria-hidden />, () => props.history("redo"), !props.canRedo)}
      {props.failed && button(t("drawings.loadError"), <IconRefresh aria-hidden />, props.retry)}
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("drawings.clear")}</DialogTitle>
            <DialogDescription>{t("drawings.clearConfirm")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>{t("drawings.cancel")}</Button>
            <Button variant="destructive" onClick={() => { setConfirm(false); props.clear(); }}>
              {t("drawings.clear")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
