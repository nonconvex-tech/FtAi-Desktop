import type { ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";

/**
 * 横贯一块区域顶部的工具条，里面依次放 ToolbarContent 与 ToolbarActions。
 * - window：macOS 窗口栏里的一段，高度与窗口控件一致，不画底边；
 * - page：其他平台的页内顶栏；
 * - panel：右侧面板里的工具条，38px；
 * - address：内置浏览器的地址栏，32px，与网页之间不画线（对齐 Codex）。
 */
const SIZES = {
  window: "relative h-(--app-shell-window-control-size) bg-transparent px-2",
  page: "h-11.5 border-b-[0.5px] border-border-subtle bg-background",
  panel: "window-no-drag h-9.5 border-b-[0.5px] border-border-subtle bg-background px-2",
  address: "window-no-drag h-8 bg-background px-2",
} as const;
/** 左缘的分界线：页内画整条左边框，窗口栏里只画中间一段。 */
const DIVIDED = {
  window:
    "before:pointer-events-none before:absolute before:inset-y-2 before:left-0 before:w-[0.5px] before:bg-border-subtle before:content-['']",
  page: "border-l-[0.5px]",
  panel: "",
  address: "",
} as const;

export function Toolbar({
  as: Tag = "div",
  size,
  tabs = false,
  divided = false,
  className,
  ...props
}: {
  as?: "div" | "header" | "form";
  size: keyof typeof SIZES;
  /** 左侧放的是标签条：页内顶栏的左右留白从 16px 收到 8px。 */
  tabs?: boolean;
  divided?: boolean;
} & Omit<ComponentPropsWithoutRef<"form">, "action">) {
  const Root = Tag as "form";
  return (
    <Root
      data-size={size}
      data-tabs={tabs}
      data-divided={divided}
      className={cn(
        "group/toolbar flex min-w-0 shrink-0 items-center gap-1.5 text-sm",
        SIZES[size],
        size === "page" && (tabs ? "px-2" : "px-4"),
        divided && DIVIDED[size],
        className,
      )}
      {...props}
    />
  );
}

/** 工具条左侧的内容，占满剩余宽度。 */
export function ToolbarContent(props: { children: ComponentPropsWithoutRef<"div">["children"] }) {
  // 内容可能与容器等高、贴着左缘：裁剪放宽 2px，控件外侧的聚焦环才完整。
  return (
    <div
      className="flex min-w-0 flex-1 items-center gap-1.5 overflow-clip [overflow-clip-margin:2px]"
      {...props}
    />
  );
}

/** 工具条右侧的一组操作，不参与拖动窗口。 */
export function ToolbarActions({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      className={cn("window-no-drag flex shrink-0 items-center gap-1.5", className)}
      {...props}
    />
  );
}

/** 主页面顶栏左侧的标题、路径或标签。窗口栏里放标题时按内容取宽，其后的空白留给拖动窗口。 */
export function ToolbarPath({ className, ...props }: ComponentPropsWithoutRef<"div">) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground",
        "group-data-[size=window]/toolbar:group-data-[tabs=false]/toolbar:flex-initial",
        className,
      )}
      {...props}
    />
  );
}
