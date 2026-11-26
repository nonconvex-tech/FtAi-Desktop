import { useEffect, useRef, useState, type ReactNode } from "react";
import { IconAlertCircle } from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { capabilityError } from "@/stores/react/capabilities";
import type { PackEntry } from "@/services/plugin.service";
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
/** 安装来源的类型：内置、本地、Git、URL，旧记录里的其他值按未知处理。 */
export function packSourceLabel(pack: PackEntry, t: Translate) {
  if (pack.builtin) return t("settings.pluginSettings.sourceBuiltin");
  const type = pack.installedFrom?.sourceType;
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
  // 详情弹窗等处会复用同一实例切换插件，换图标时重置上一张的加载与失败状态；已命中缓存的直接标为已加载。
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
}: {
  title: string;
  count?: number;
}) {
  return (
    <h2 className="border-b border-border/60 pb-3 text-sm font-semibold">
      {title}
      {count !== undefined && (
        <>
          {" "}
          <span className="ml-1 font-normal text-muted-foreground">
            {count}
          </span>
        </>
      )}
    </h2>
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
