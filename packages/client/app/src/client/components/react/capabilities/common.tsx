import { useState, type ReactNode } from "react";
import { IconArrowLeft, IconCircleArrowUp, type TablerIcon } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { capabilityError } from "@/stores/react/capabilities";
import { pluginDisplayName } from "@/lib/plugin-presentation";
import type {
  PackEntry,
  PackMarketEntry,
  PackMarketStatus,
  PackMarketVersion,
} from "@/services/plugin.service";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../ui/Dialog";
import { Badge, type BadgeTone } from "../ui/Badge";
import { Button, type ButtonProps } from "../ui/Button";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../ui/HoverCard";
import { Notice } from "../ui/Notice";
import { PageHeading } from "../ui/PageHeading";
import { SearchInput } from "../ui/SearchInput";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import {
  resolvePluginFallbackIcon,
  resolveSafePluginIcon,
} from "./plugin-glyph";

export function useCapabilities() {
  const app = useApplication();
  if (!app.capabilities) throw new Error("Capability services required");
  return app.capabilities;
}
export function useCapabilityAction() {
  const app = useApplication(),
    { t } = useCoreMessages();
  return async (action: () => Promise<unknown>, success?: string) => {
    try {
      await action();
      if (success) app.foundation.notices.showNotice("success", success);
    } catch (error) {
      app.foundation.notices.showNotice("error", capabilityError(error, t));
    }
  };
}
type Translate = (key: string, params?: Record<string, unknown>) => string;

/** 市场条目与本机已安装能力包的聚合视图（状态完全以宿主算出的为准）。 */
export type MarketItem = {
  entry: PackMarketEntry;
  status: PackMarketStatus | "installing";
  installed?: PackEntry;
};

/** 市场条目用于能力预览与版本展示的参考版本：优先取兼容目标版本，无兼容版本时取最新版本。 */
export function marketDisplayVersion(
  entry: PackMarketEntry,
): PackMarketVersion | undefined {
  return (
    (entry.targetVersion
      ? entry.versions.find((v) => v.version === entry.targetVersion)
      : undefined) ?? entry.versions[0]
  );
}

/**
 * 合成能力包图标数据源：
 * - 市场托管包（`namespace === "market"` 或由该市场条目托管）优先采用市场下发的 `icon`（管理端换图可即时生效，不必重发包），缺失时回退包内清单 `icon`；
 * - 手动/内置包保留包内清单 `icon`，仅在本地未声明图标时按同名市场条目补全；
 * - 同时透传市场分类以统一无图兜底图标。
 */
export function resolvePackGlyphSource(
  pack: PackEntry | undefined,
  marketEntry: PackMarketEntry | undefined,
): { id?: string; name: string; icon?: string; category?: string } {
  if (!pack) return marketEntry!;
  const managedByMarket =
    pack.namespace === "market" ||
    Boolean(marketEntry?.managedByMarket && marketEntry.installedId === pack.id);
  const icon = managedByMarket
    ? marketEntry?.icon || pack.icon
    : pack.icon || marketEntry?.icon;
  return {
    id: pack.id,
    name: pack.name,
    icon,
    category: marketEntry?.category,
  };
}

/** 结合进行中的安装态与已安装列表，组装市场条目的展示视图。 */
export function resolveMarketItem(
  entry: PackMarketEntry,
  packs: readonly PackEntry[],
  installing: ReadonlySet<string>,
): MarketItem {
  const installed = entry.installedId
    ? packs.find((pack) => pack.id === entry.installedId)
    : undefined;
  if (installing.has(entry.name)) {
    return { entry, status: "installing", installed };
  }
  return { entry, status: entry.status, installed };
}

/** 市场能力包安装与更新钩子：列表页与统一详情页共用，统一调 `ftaiPacks.installFromMarket`。 */
export function useMarketPackInstall() {
  const cap = useCapabilities(),
    app = useApplication(),
    { t } = useCoreMessages(),
    [installing, setInstalling] = useState<ReadonlySet<string>>(new Set());

  async function install(entry: PackMarketEntry, update: boolean) {
    const key = entry.name,
      name = pluginDisplayName(entry, t),
      notice = app.foundation.notices.showNotice;
    setInstalling((current) => new Set(current).add(key));
    try {
      const installed = await cap.installMarketPack(entry.name);
      if (!installed) return;
      notice(
        "success",
        t(
          update
            ? "settings.pluginSettings.marketplace.updateSuccess"
            : "settings.pluginSettings.marketplace.installSuccess",
          { name },
        ),
      );
    } catch (error) {
      notice("error", capabilityError(error, t));
    } finally {
      setInstalling((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }

  function reset() {
    if (installing.size) cap.cancelInstall("pack");
    setInstalling(new Set());
  }

  return { installing, install, reset };
}

/** 清单读不出或名字与安装目录不符时的说明。 */
export function packErrorText(pack: PackEntry, t: Translate) {
  if (!pack.error) return "";
  return pack.error.code === "name-mismatch"
    ? t("chat.pluginErrors.manifestNameMismatch", {
        manifestName: pack.error.manifestName,
        cacheName: pack.name,
      })
    : t("chat.pluginErrors.manifestMissing");
}
/** 安装来源的类型：内置、官方市场、本地、Git、URL，旧记录里的其他值按未知处理。 */
export function packSourceLabel(pack: PackEntry, t: Translate) {
  if (pack.builtin) return t("settings.pluginSettings.sourceBuiltin");
  const type = pack.installedFrom?.sourceType;
  if (pack.namespace === "market" || type === "market")
    return t("settings.pluginSettings.sourceMarket");
  if (type === "local") return t("settings.pluginSettings.sourceLocal");
  if (type === "git") return "Git";
  if (type === "url") return "URL";
  return t("settings.pluginSettings.sourceUnknown");
}
/** 列表与详情共用的错误条：外边距由调用处给出。 */
export function ErrorText({
  error,
  className,
}: {
  error: unknown;
  className?: string;
}) {
  const { t } = useCoreMessages();
  return error ? (
    <Notice tone="danger" title={capabilityError(error, t)} className={className} />
  ) : null;
}

/** 能力中心统一搜索框（带清空按钮），底层直接复用 SearchInput 原语。 */
export function CapabilitySearch({
  value,
  placeholder,
  onChange,
  className,
}: {
  value: string;
  placeholder: string;
  onChange(value: string): void;
  className?: string;
}) {
  const { t } = useCoreMessages();
  return (
    <SearchInput
      variant="surface"
      size="md"
      containerClassName={className}
      aria-label={placeholder}
      placeholder={placeholder}
      value={value}
      onValueChange={onChange}
      clearLabel={t("common.clear")}
    />
  );
}

/** 分类/来源/状态筛选标签条：全胶囊形态，与全站纯白现代控件语言一致。 */
export function FilterPills<T extends string>({
  items,
  value,
  onChange,
  label,
  className,
}: {
  items: readonly { id: T; label: string; count?: number }[];
  value: NoInfer<T>;
  onChange(value: NoInfer<T>): void;
  label?: string;
  className?: string;
}) {
  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn("flex flex-wrap items-center gap-1", className)}
    >
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={selected}
            className={cn(
              "cap-filter-pill focus-ring",
              selected && "is-selected",
            )}
            onClick={() => onChange(item.id)}
          >
            <span>{item.label}</span>
            {item.count !== undefined && (
              <span className="text-xs tabular-nums text-muted-foreground">
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export type StatusTone =
  | "neutral"
  | "primary"
  | "success"
  | "warning"
  | "destructive"
  | "info";

const BADGE_TONE: Record<StatusTone, BadgeTone> = {
  neutral: "neutral",
  primary: "info",
  success: "success",
  warning: "warning",
  destructive: "danger",
  info: "info",
};

/** 只读语义状态徽章，外观由 Badge 决定。 */
export function StatusBadge({
  tone = "neutral",
  className,
  children,
}: {
  tone?: StatusTone;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Badge tone={BADGE_TONE[tone]} className={className}>
      {children}
    </Badge>
  );
}

/**
 * 能力包图标：有图显示图，加载中占位、失败回退到按名字/分类挑的线条图标。
 * 加载状态属于具体图片，所以以图片地址作 key，换能力包时状态自然重置。
 */
export function Glyph({
  plugin,
  className = "size-12",
}: {
  plugin: { id?: string; name: string; icon?: string; category?: string };
  className?: string;
}) {
  const icon = resolveSafePluginIcon(plugin.icon);
  return <GlyphBox key={icon ?? ""} plugin={plugin} icon={icon} className={className} />;
}

function GlyphBox({
  plugin,
  icon,
  className,
}: {
  plugin: { id?: string; name: string; category?: string };
  icon: string | undefined;
  className: string;
}) {
  const [status, setStatus] = useState<"loading" | "loaded" | "failed">("loading"),
    Icon = resolvePluginFallbackIcon(plugin.id || plugin.name, plugin.category);
  const showImage = icon && status !== "failed";
  return (
    <div
      aria-hidden="true"
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden",
        showImage
          ? status === "loaded"
            ? "bg-transparent"
            : "bg-muted/60"
          : "border border-border bg-card text-foreground shadow-2xs",
        className,
      )}
    >
      {showImage ? (
        <img
          src={icon}
          alt={plugin.name}
          decoding="async"
          className={cn(
            "size-full object-contain transition-opacity duration-150",
            status === "loaded" ? "opacity-100" : "opacity-0",
          )}
          onLoad={() => setStatus("loaded")}
          onError={() => setStatus("failed")}
        />
      ) : (
        <Icon className="size-[52%] shrink-0 stroke-[2]" />
      )}
    </div>
  );
}
/** 详情页的精炼吸顶标题条（磨砂纯白/深石墨背景与 6% 发丝底线）。 */
export const STICKY_HEADING = "cap-detail-head";

/**
 * 能力中心详情页统一吸顶卡头：将左对齐「← 返回…」按钮置于标题上方（与设置二级页、设备子页保持一致），
 * 并随吸顶卡头常驻，浏览长 README 或工具列表时也能随时一键回到列表/市场。
 */
export function CapabilityDetailHeader({
  backLabel,
  onBack,
  ...headingProps
}: Parameters<typeof PageHeading>[0] & {
  backLabel: string;
  onBack(): void;
}) {
  return (
    <div className={STICKY_HEADING}>
      <div className="settings-page-back">
        <Button
          variant="ghost"
          size="xs"
          className="settings-page-back-button"
          onClick={onBack}
        >
          <IconArrowLeft aria-hidden="true" />
          <span className="truncate">{backLabel}</span>
        </Button>
      </div>
      <PageHeading {...headingProps} />
    </div>
  );
}
/** 列表里一行字的空态与失败态，可带图标和一个操作；整页没有内容时用 EmptyState。 */
export function Placeholder({
  icon: Icon,
  tone = "muted",
  className,
  children,
}: {
  icon?: TablerIcon;
  tone?: "muted" | "destructive";
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-h-24 items-center justify-center gap-2 rounded-xl border border-dashed border-(--settings-card-border) p-4 text-xs",
        DESCRIPTION_TONE[tone],
        className,
      )}
    >
      {Icon && <Icon className="size-4 shrink-0" />}
      {children}
    </div>
  );
}
/** 版本号：列表、悬停浮卡与详情页标题共用。 */
export function VersionLabel({ version }: { version: string }) {
  const { t } = useCoreMessages();
  return (
    <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
      {t("settings.pluginManager.version", { version })}
    </span>
  );
}
const COMMAND =
  "inline-flex h-5 shrink-0 items-center rounded-full border border-(--settings-card-border) px-2 font-mono text-xs text-muted-foreground";

/** 技能的斜杠命令，描边胶囊：灰底徽标在行悬停时会融进底色。给了 onCopy 就能点，点它只复制，不打开所在的条目。 */
export function SkillCommand({ name, onCopy }: { name: string; onCopy?(): void }) {
  const { t } = useCoreMessages();
  if (!onCopy) return <span className={COMMAND}>/{name}</span>;
  const label = t("capabilityCenter.skills.copyCommand", { name });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={cn(COMMAND, "focus-ring hover:border-(--settings-control-border-hover) hover:text-foreground")}
          aria-label={label}
          onClick={(event) => {
            event.stopPropagation();
            onCopy();
          }}
        >
          /{name}
        </button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}
/** 「更新」按钮：列表、详情与全部更新共用；compact 放在条目底部的元信息行里。 */
export function UpdateButton({
  compact = false,
  disabled,
  onClick,
  children,
}: {
  compact?: boolean;
  disabled: boolean;
  onClick(): void;
  children: ReactNode;
}) {
  return (
    <Button
      variant="secondary"
      size={compact ? "xs" : "sm"}
      disabled={disabled}
      onClick={onClick}
    >
      <IconCircleArrowUp />
      <span>{children}</span>
    </Button>
  );
}
/** 分区标题，与设置页分组标题同一档。 */
export function SectionTitle({
  title,
  count,
  action,
  className,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center justify-between gap-3", className)}>
      <h2 className="text-sm font-semibold text-foreground">
        {title}
        {count !== undefined && (
          <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">
            {count}
          </span>
        )}
      </h2>
      {action}
    </div>
  );
}
export const DESCRIPTION_TONE = {
  muted: "text-muted-foreground",
  warning: "text-warning",
  destructive: "text-destructive",
} satisfies Record<"muted" | "warning" | "destructive", string>;
export type DescriptionTone = keyof typeof DESCRIPTION_TONE;

/**
 * 能力中心条目的完整信息悬浮窗：当列表/网格里的描述被单行截断时，悬停 320ms 后展示完整名称、说明与元信息，
 * 不必逐个点进详情页。包裹整格卡片/整行，保证悬停高亮区域与浮卡触发热区 1:1 一致，无内边距死区。
 */
export function CapabilityHoverCard({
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
        className="cap-hover-card"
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
          <div className="cap-hover-card-meta tabular-nums">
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

/** 只有图标的幽灵按钮，悬停在上方给出与无障碍名称相同的提示。 */
export function TooltipButton({
  label,
  children,
  ...props
}: ButtonProps & { label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" aria-label={label} {...props}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
}
const CONFIRM_VARIANT = {
  primary: "default",
  solid: "destructive",
  outline: "outline",
} as const;

/**
 * 确认框：max-w-md、取消为 ghost。
 * 危险操作默认实底，appearance="outline" 为低饱和描边；busy 由需要防重复提交的调用方选择传入。
 */
export function Confirmation({
  title,
  description,
  detail,
  action,
  cancelText,
  onClose,
  onConfirm,
  busy = false,
  destructive = false,
  appearance = "solid",
}: {
  title: string;
  description: ReactNode;
  detail?: string;
  action: string;
  cancelText?: string;
  busy?: boolean;
  destructive?: boolean;
  appearance?: "solid" | "outline";
  onClose(): void;
  onConfirm(): void;
}) {
  const { t } = useCoreMessages();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription asChild>
            <div className={cn("break-words", detail && "space-y-3")}>
              <div>{description}</div>
              {detail && (
                <span className="text-selectable block max-h-32 overflow-y-auto break-all rounded-md bg-muted px-3 py-2 text-xs leading-relaxed text-foreground">
                  {detail}
                </span>
              )}
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            {cancelText ?? t("common.cancel")}
          </Button>
          <Button
            variant={CONFIRM_VARIANT[destructive ? appearance : "primary"]}
            disabled={busy}
            onClick={onConfirm}
          >
            {action}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
