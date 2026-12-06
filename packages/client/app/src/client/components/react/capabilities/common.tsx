import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconAlertCircle, IconSearch, IconX } from "@tabler/icons-react";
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
import { Button, type ButtonProps } from "../ui/Button";
import { Input } from "../ui/Input";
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
    [installing, setInstalling] = useState<ReadonlySet<string>>(new Set()),
    installingRef = useRef(installing),
    mounted = useRef(true);
  installingRef.current = installing;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function install(entry: PackMarketEntry, update: boolean) {
    const key = entry.name,
      name = pluginDisplayName(entry, t),
      notice = app.foundation.notices.showNotice;
    setInstalling((current) => new Set(current).add(key));
    try {
      const installed = await cap.installMarketPack(entry.name);
      if (!installed || !mounted.current) return;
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
      if (mounted.current) notice("error", capabilityError(error, t));
    } finally {
      if (mounted.current)
        setInstalling((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
    }
  }

  function reset() {
    if (installingRef.current.size) cap.cancelInstall("pack");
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
  icon = true,
}: {
  error: unknown;
  className?: string;
  icon?: boolean;
}) {
  const { t } = useCoreMessages();
  return error ? (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive",
        className,
      )}
    >
      {icon && <IconAlertCircle className="mt-0.5 size-4 shrink-0" />}
      <span className="min-w-0 break-words">{capabilityError(error, t)}</span>
    </div>
  ) : null;
}

/** 能力中心统一搜索框（带清空按钮），取代旧版两套不一致的搜索实现。 */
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
    <div className={cn("relative w-full", className)}>
      <IconSearch className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
      <Input
        className="h-9.5 rounded-xl border-border/60 bg-muted/40 pl-9.5 pr-8 text-xs focus:bg-background"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button
          type="button"
          className="soft-ring absolute right-2.5 top-1/2 -translate-y-1/2 rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:soft-ring-active"
          aria-label={t("common.clear")}
          onClick={() => onChange("")}
        >
          <IconX className="size-3.5" />
        </button>
      )}
    </div>
  );
}

/** 分类/来源/状态筛选标签条（遵循 UI 风格规范「分类筛选标签」：h-8 rounded-lg px-3 text-sm）。 */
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
              "soft-ring inline-flex h-8 cursor-pointer items-center rounded-lg px-3 text-sm focus-visible:soft-ring-active",
              selected
                ? "bg-accent font-medium text-foreground"
                : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            )}
            onClick={() => onChange(item.id)}
          >
            <span>{item.label}</span>
            {item.count !== undefined && (
              <span className="ml-1 text-xs tabular-nums text-muted-foreground">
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

const STATUS_TONE_CLASSES: Record<StatusTone, string> = {
  neutral: "bg-muted text-muted-foreground",
  primary: "bg-primary/10 text-primary",
  success: "bg-success/10 text-success",
  warning: "bg-warning/10 text-warning",
  destructive: "bg-destructive/10 text-destructive",
  info: "bg-info/10 text-info",
};

/** 只读语义状态徽章（遵循 UI 风格规范「状态徽章」）。 */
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
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium",
        STATUS_TONE_CLASSES[tone],
        className,
      )}
    >
      {children}
    </span>
  );
}

export function Glyph({
  plugin,
  className = "size-12",
}: {
  plugin: { id?: string; name: string; icon?: string; category?: string };
  className?: string;
}) {
  const icon = resolveSafePluginIcon(plugin.icon),
    [failed, setFailed] = useState(false),
    [loaded, setLoaded] = useState(false),
    imgRef = useRef<HTMLImageElement | null>(null),
    Icon = resolvePluginFallbackIcon(plugin.id || plugin.name, plugin.category);
  // 详情页复用同一实例切换能力包，换图标时重置加载与失败状态；已命中缓存的直接标为已加载。
  useEffect(() => {
    setFailed(false);
    const img = imgRef.current;
    setLoaded(Boolean(icon && img && img.complete && img.naturalWidth > 0));
  }, [icon]);
  return (
    <div
      aria-hidden="true"
      className={cn(
        "relative flex shrink-0 items-center justify-center overflow-hidden",
        icon && !failed
          ? loaded
            ? "bg-transparent"
            : "bg-muted/60"
          : "rounded-xl border border-border/80 bg-card text-foreground/85 shadow-2xs dark:border-border/60 dark:bg-card dark:text-foreground/90",
        className,
      )}
    >
      {icon && !failed ? (
        <img
          ref={imgRef}
          src={icon}
          alt={plugin.name}
          decoding="async"
          className={cn(
            "size-full object-contain transition-opacity duration-150",
            loaded ? "opacity-100" : "opacity-0",
          )}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
        />
      ) : (
        <Icon className="size-[52%] shrink-0 stroke-[2]" />
      )}
    </div>
  );
}
/** 详情页的吸顶标题条（磨砂背景、底边线），经 className 交给 ui/PageHeading。 */
export const STICKY_HEADING =
  "sticky top-0 z-20 -mx-6 border-b border-border/40 bg-background/95 px-6 py-8 backdrop-blur supports-[backdrop-filter]:bg-background/85 lg:-mx-8 lg:px-8 lg:py-10";
/** 分区标题：底边线加灰色计数。 */
export function SectionTitle({
  title,
  count,
  action,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border/60 pb-3">
      <h2 className="text-sm font-semibold">
        {title}
        {count !== undefined && (
          <>
            {" "}
            <span className="ml-1 font-normal tabular-nums text-muted-foreground">
              {count}
            </span>
          </>
        )}
      </h2>
      {action}
    </div>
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
        className="max-w-md"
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
            variant={
              destructive && appearance === "solid"
                ? "destructive"
                : destructive
                  ? "outline"
                  : "default"
            }
            className={
              destructive && appearance === "outline"
                ? "border-destructive/30 text-destructive shadow-none hover:border-destructive/45 hover:bg-destructive/8 hover:text-destructive active:bg-destructive/12"
                : undefined
            }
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
