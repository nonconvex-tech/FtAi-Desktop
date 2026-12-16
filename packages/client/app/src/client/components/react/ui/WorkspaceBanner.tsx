import type { ReactNode } from "react";
import { IconX } from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { Button } from "./Button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./Tooltip";

export interface WorkspaceBannerAction {
  label: string;
  onClick(): void;
}

export interface WorkspaceBannerDismiss {
  label: string;
  onClick(): void;
}

export interface WorkspaceBannerProps {
  /** 无障碍标签（`role="status"` 的 `aria-label`）。 */
  label: string;
  /** 左侧状态图标；组件统一约束尺寸并与正文首行居中对齐。 */
  icon: ReactNode;
  /** 横幅正文；自然换行展示全文，不单行截断隐藏关键信息。 */
  children: ReactNode;
  /** 进行中等弱提示态，正文降为次级前景色。 */
  muted?: boolean;
  /** 紧跟在正文末尾的文字链接操作（如「查看」）。 */
  action?: WorkspaceBannerAction;
  /** 传入时在右侧首行显示关闭按钮及其 tooltip。 */
  dismiss?: WorkspaceBannerDismiss;
  className?: string;
}

/**
 * 主内容区顶部信息横幅（遵守 项目规格文档「主内容区横幅」）：
 * - 采用顶部对齐（`items-start`）+ 正文自然换行，确保含动态列表的长提示无需悬停即可一眼读完；
 * - 图标与关闭按钮各放在与正文首行等高的 `h-5` 行内居中，不靠外边距微调；
 * - 仅正文文本节点开启 `.text-selectable`，避免按钮区域被意外选中。
 */
export function WorkspaceBanner({
  label,
  icon,
  children,
  muted = false,
  action,
  dismiss,
  className,
}: WorkspaceBannerProps) {
  return (
    <div
      role="status"
      aria-label={label}
      className={cn(
        "flex shrink-0 items-start gap-2 border-b border-border/60 px-4 py-2 text-sm leading-5 text-foreground",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="flex h-5 shrink-0 items-center [&_svg]:size-4"
      >
        {icon}
      </span>
      <p
        className={cn(
          "min-w-0 flex-1 break-words [overflow-wrap:anywhere]",
          muted && "text-muted-foreground",
        )}
      >
        <span className="text-selectable">{children}</span>
        {action && (
          <Button
            variant="link"
            size="xs"
            className="ms-2 h-auto px-0 align-baseline text-sm leading-5"
            onClick={action.onClick}
          >
            {action.label}
          </Button>
        )}
      </p>
      {dismiss && (
        <span className="flex h-5 shrink-0 items-center">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={dismiss.label}
                onClick={dismiss.onClick}
              >
                <IconX />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{dismiss.label}</TooltipContent>
          </Tooltip>
        </span>
      )}
    </div>
  );
}
