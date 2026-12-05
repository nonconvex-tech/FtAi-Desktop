import type { InputSize } from "../components/Input"
import { cn } from "./cn"

/** 与 Input、Button 同名同高：24 / 28 / 32 / 36 / 40px */
const FIELD_SIZE: Record<InputSize, string> = {
  xs: "h-control-xs gap-1 px-1.5 text-small",
  sm: "h-control-sm gap-1.5 px-2 text-control",
  md: "h-control-md gap-2 px-2.5 text-control",
  lg: "h-control-lg gap-2 px-3 text-body",
  xl: "h-control-xl gap-2 px-3.5 text-body",
}

/** 字段里前后缀图标的尺寸（Input 的前后缀、FieldButton 的前置图标），加在图标的直接父元素上。与同档按钮的图标一致：12px 字配 14px，13px 字配 16px */
export const FIELD_ICON: Record<InputSize, string> = {
  xs: "[&>svg]:size-3.5",
  sm: "[&>svg]:size-4",
  md: "[&>svg]:size-4",
  lg: "[&>svg]:size-4",
  xl: "[&>svg]:size-[18px]",
}

/**
 * 字段式触发器（Select 的触发器、FieldButton）共用的外观。
 * - 默认与 Input 一致：卡片底、输入框描边，hover 瞬时加深（只在未聚焦时），键盘聚焦换强调色描边加柔光；
 * - 无边框（borderless）：嵌进设置行、工具栏这类外层已给出边界的地方，与 Input 的 borderless 同用法。
 *   描边位置留透明的 1px，几何与有边框的同档一致；它是可点的触发器，所以保留悬停底色与键盘焦点框；
 * - 没有值时（data-placeholder）文字取占位色。
 */
export function fieldTrigger(size: InputSize, borderless = false) {
  return cn(
    "flex items-center justify-between rounded-md border text-foreground outline-none data-[placeholder]:text-faint-foreground disabled:cursor-not-allowed disabled:opacity-40",
    FIELD_SIZE[size],
    borderless
      ? "border-transparent bg-transparent focus-ring hover:bg-hover"
      : "border-input bg-card focus-field hover:not-focus-visible:border-input-hover",
  )
}
