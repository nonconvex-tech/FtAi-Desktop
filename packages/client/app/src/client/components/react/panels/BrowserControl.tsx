import type { ComponentProps } from "react";
import { Button, IconButton } from "@ftai/design-system";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
/** 浏览器的图标按钮；只有下载入口与下载行内按钮开 tooltip 带悬停提示，工具栏与查找条只有 aria-label。 */
export function BrowserControl({
  label,
  tooltip = false,
  children,
  ...props
}: ComponentProps<typeof Button> & { label: string; tooltip?: boolean }) {
  const button = (
    <IconButton
      type="button"
      variant="ghost"
      size="xs"
      label={label}
      {...props}
      icon={children}
    />
  );
  if (!tooltip) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
