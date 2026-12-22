import type { KeyboardEvent, ReactNode } from "react";
import { IconChevronRight } from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "./HoverCard";
import { Skeleton } from "./Skeleton";
import { SurfaceCard } from "./SurfaceCard";

const PADDING = "px-4 py-3";
export const DESCRIPTION_TONE = {
  muted: "text-muted-foreground",
  warning: "text-warning",
  destructive: "text-destructive",
} satisfies Record<"muted" | "warning" | "destructive", string>;
export type DescriptionTone = keyof typeof DESCRIPTION_TONE;

const LINES = { 1: "truncate", 2: "line-clamp-2", all: "wrap-anywhere" };

/**
 * 卡片里的一条：左侧图标或状态点，中间标题与说明，右侧开关或按钮。能力中心的列表与模型页的服务商给 `onOpen`，
 * 整条点开详情；不给的只作展示。单列放进 {@link SurfaceCard}，双列放进 {@link CardGrid}，外观相同。设置项用 SettingsRow。
 */
export function CardItem({
  label,
  onOpen,
  leading,
  title,
  labels,
  description,
  descriptionTone = "muted",
  descriptionLines = 1,
  meta,
  action,
  stacked = false,
  footer,
  dimmed = false,
  arrow = false,
  preview,
}: (
  | {
      /** 整条的读屏名称。 */
      label: string;
      onOpen(): void;
    }
  | { label?: undefined; onOpen?: undefined }
) & {
  leading?: ReactNode;
  title: string;
  /** 标题后面的版本、来源与徽标。里面能点的东西自己拦住冒泡，否则会连带打开详情。 */
  labels?: ReactNode;
  description?: ReactNode;
  descriptionTone?: DescriptionTone;
  descriptionLines?: keyof typeof LINES;
  meta?: string;
  /** 右侧的开关与按钮；点这一块不会打开详情。 */
  action?: ReactNode;
  /** 内容靠上对齐：同一行的格子有的带 footer 有的没有时，图标与开关仍在同一高度。 */
  stacked?: boolean;
  footer?: ReactNode;
  /** 所属能力包已停用，整条变淡。 */
  dimmed?: boolean;
  /** 右侧画进入箭头，用在设置页里点开二级页的条目。 */
  arrow?: boolean;
  /** 悬停时用浮卡给出被截断的全文；`description` 不是纯文字时要在这里另给。 */
  preview?: {
    badge?: ReactNode;
    description?: string;
    meta: readonly (string | undefined)[];
  };
}) {
  const item = (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-2",
        // 卡片裁掉溢出内容，聚焦环要画在里面；聚焦时带上圆角，靠着卡片四角才不缺口。
        onOpen &&
          "focus-ring -outline-offset-2 hover:bg-(--settings-row-hover-surface) focus-visible:rounded-xl",
        !stacked && "justify-center",
        dimmed && "opacity-50",
        PADDING,
      )}
      {...(onOpen && {
        role: "link",
        tabIndex: 0,
        "aria-label": label,
        onClick: onOpen,
        onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
          // 焦点在里面的开关或按钮上时，回车与空格归它们自己。
          if (event.target !== event.currentTarget) return;
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          onOpen();
        },
      })}
    >
      <div className={cn("flex gap-3", stacked ? "items-start" : "items-center")}>
        {leading}
        <div className="min-w-0 flex-1">
          {/* 最低与徽标同高，有没有徽标的条目高度一致。 */}
          <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="truncate text-sm font-medium tabular-nums text-foreground">
              {title}
            </span>
            {labels}
          </div>
          {description && (
            <p
              className={cn(
                "mt-0.5 text-xs leading-5",
                LINES[descriptionLines],
                DESCRIPTION_TONE[descriptionTone],
              )}
            >
              {description}
            </p>
          )}
          {meta && (
            <p className="truncate text-xs tabular-nums text-muted-foreground">{meta}</p>
          )}
        </div>
        {action && (
          <div
            className="flex shrink-0 items-center gap-2"
            onClick={(event) => event.stopPropagation()}
          >
            {action}
          </div>
        )}
        {arrow && (
          <IconChevronRight aria-hidden className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        )}
      </div>
      {footer}
    </div>
  );
  if (!preview) return item;
  return (
    <ItemPreview
      title={title}
      badge={preview.badge}
      description={
        preview.description ??
        (typeof description === "string" ? description : undefined)
      }
      descriptionTone={descriptionTone}
      meta={preview.meta}
    >
      {item}
    </ItemPreview>
  );
}

/** 条目的悬停浮卡：说明在行里会被截断，悬停片刻给出全文与元信息，不必逐个点进详情。 */
function ItemPreview({
  title,
  badge,
  description,
  descriptionTone = "muted",
  meta,
  children,
}: {
  title: string;
  badge?: ReactNode;
  description?: string | null;
  descriptionTone?: DescriptionTone;
  meta?: readonly (string | undefined | false | null)[];
  children: ReactNode;
}) {
  const cleanMeta = (meta ?? []).filter((item): item is string => Boolean(item));
  const cleanDesc = description?.trim();
  if (!cleanDesc && cleanMeta.length === 0) return <>{children}</>;
  return (
    <HoverCard openDelay={320} closeDelay={100}>
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent
        side="top"
        align="start"
        sideOffset={8}
        solid
        className="w-84 max-w-(--radix-hover-card-content-available-width) px-4"
      >
        <div className="flex flex-wrap items-baseline gap-1.5">
          <span className="text-xs font-semibold leading-5 text-foreground">
            {title}
          </span>
          {badge}
        </div>
        {cleanDesc && (
          <p
            className={cn(
              "mt-1.5 whitespace-pre-wrap break-words text-xs leading-5",
              DESCRIPTION_TONE[descriptionTone],
            )}
          >
            {cleanDesc}
          </p>
        )}
        {cleanMeta.length > 0 && (
          <div className="mt-2.5 flex flex-wrap gap-x-2.5 gap-y-1 border-t border-(--settings-card-divider) pt-2 text-xs tabular-nums text-muted-foreground">
            {cleanMeta.map((item, idx) => (
              <span key={`${item}:${idx}`} className="break-all">
                {item}
              </span>
            ))}
          </div>
        )}
      </HoverCardContent>
    </HoverCard>
  );
}

/** 标题后面的灰字：来源、传输方式、工具数。需要用户处理的状态用 Badge。 */
export function ItemLabel({ children }: { children: ReactNode }) {
  return (
    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{children}</span>
  );
}

/** 双列卡片：格子各画下边线，左列画右边线；最后一排的下边线移出卡片被裁掉，奇数个时不会留下悬空的线。 */
export function CardGrid({
  as: List = "div",
  className,
  children,
}: {
  as?: "div" | "dl";
  className?: string;
  children: ReactNode;
}) {
  return (
    <SurfaceCard as="div" className={className}>
      <List className="-mb-px grid *:border-b *:border-(--settings-card-divider) md:grid-cols-2 md:*:odd:border-r">
        {children}
      </List>
    </SurfaceCard>
  );
}

/** 与 {@link CardItem} 等高的加载占位。 */
export function CardItemSkeleton() {
  return (
    <div className={cn("flex items-center gap-3", PADDING)}>
      <Skeleton className="size-10 shrink-0 rounded-xl" />
      <div className="flex-1 space-y-1.5">
        <Skeleton className="h-3.5 w-1/2" />
        <Skeleton className="h-3 w-3/4" />
      </div>
      <Skeleton className="h-7 w-14 shrink-0 rounded-full" />
    </div>
  );
}
