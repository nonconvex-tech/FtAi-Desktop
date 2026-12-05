import type { ReactNode } from "react";
import { IconButton, Tooltip, type IconButtonProps } from "@ftai/design-system";
/** 浏览器的图标按钮；只有下载入口与下载行内按钮开 tooltip 带悬停提示，工具栏与查找条只有 aria-label。 */
export function BrowserControl({
  label,
  tooltip = false,
  children,
  ...props
}: Omit<IconButtonProps, "icon"> & { tooltip?: boolean; children: ReactNode }) {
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
    <Tooltip content={label} side="bottom">{button}</Tooltip>
  );
}
