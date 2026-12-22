import type { ReactNode } from "react";
import type { TablerIcon } from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { PageBack } from "../ui/PageBack";
import { PageHeading } from "../ui/PageHeading";
import { SurfaceCard } from "../ui/SurfaceCard";
import { CapabilityGrid } from "./CapabilityItem";

/**
 * 详情页顶部：返回按钮在标题上方（同设置二级页），整块吸顶，读长文档时也能随时返回。
 * 左右负边距抵掉内容列的内边距，底线与毛玻璃才能铺满整列。
 */
export function DetailHeader({
  backLabel,
  onBack,
  badges,
  tags,
  ...heading
}: Pick<
  Parameters<typeof PageHeading>[0],
  "title" | "description" | "leading" | "actions"
> & {
  backLabel: string;
  onBack(): void;
  /** 标题后面的版本、来源与状态。 */
  badges?: ReactNode;
  /** 说明下面的一行灰字：第一项是概括，其余是标签。 */
  tags?: readonly string[];
}) {
  return (
    <div className="sticky top-0 z-20 -mx-6 border-b border-(--settings-card-divider) bg-background/88 px-6 pt-3 pb-4 backdrop-blur-md lg:-mx-8 lg:px-8">
      <PageBack onClick={onBack}>{backLabel}</PageBack>
      <PageHeading
        {...heading}
        titleSuffix={
          badges && <div className="flex flex-wrap items-center gap-1.5">{badges}</div>
        }
        metadata={
          !!tags?.length && (
            <div className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-muted-foreground">
              {tags.map((tag) => (
                <span key={tag}>{tag}</span>
              ))}
            </div>
          )
        }
      />
    </div>
  );
}

/** 基本信息：双列，标签在左、值在右，放 {@link Info}。 */
export function InfoGrid({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <CapabilityGrid as="dl" className={className}>
      {children}
    </CapabilityGrid>
  );
}

export function Info({
  label,
  icon: Icon,
  mono = false,
  title,
  children,
}: {
  label: string;
  icon?: TablerIcon;
  /** 版本号、路径、命令这类标识符。 */
  mono?: boolean;
  /** 值可能被截断时，悬停给出全文。 */
  title?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-3 px-4 py-3 text-xs leading-5">
      <dt className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
        {Icon && <Icon className="size-3.5" />}
        {label}
      </dt>
      {/* 截断会裁掉溢出内容：内边距配等量负边距，给里面链接的聚焦环留位置，文字位置不变。 */}
      <dd
        className={cn("-m-1 min-w-0 truncate p-1 tabular-nums text-foreground", mono && "font-mono")}
        title={title}
      >
        {children}
      </dd>
    </div>
  );
}

/** 信息格里的链接。 */
export function InfoLink({
  icon: Icon,
  title,
  onClick,
  children,
}: {
  icon?: TablerIcon;
  title?: string;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      className="focus-ring inline-flex max-w-full items-center gap-1 rounded-sm align-top font-sans text-primary hover:underline"
      title={title}
      onClick={onClick}
    >
      <span className="truncate">{children}</span>
      {Icon && <Icon className="size-3.5 shrink-0" />}
    </button>
  );
}

/** README 与 SKILL.md 正文的卡片。 */
export function DocumentCard({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <SurfaceCard as="div" className={className}>
      <div className="px-6 py-5">{children}</div>
    </SurfaceCard>
  );
}
