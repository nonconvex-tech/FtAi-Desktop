import { Fragment, useEffect, useState } from "react";
import { useStore } from "zustand";
import {
  IconDownload,
  IconLoader2,
  IconCircleCheck,
  IconCircleMinus,
  IconAlertCircle,
  IconAlertTriangle,
  IconPlayerPause,
  IconPlayerPlay,
  IconFolderOpen,
  IconCopy,
  IconLink,
  IconExternalLink,
  IconX,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import type {
  BrowserDownloadAction,
  BrowserDownloadSnapshot,
} from "@shared/browser/browser-download";
import { BrowserControl } from "./BrowserControl";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogDescription,
  DialogHeader,
} from "../ui/Dialog";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/ContextMenu";
const isActive = (d: BrowserDownloadSnapshot) =>
  ["awaiting_destination", "downloading", "paused", "interrupted"].includes(
    d.status,
  );
/**
 * 顺序：主操作与取消，分隔线，复制链接、复制文件名，分隔线，移除。
 * 复制两项只进右键菜单，其余同时是行内按钮。
 */
function downloadActions(
  d: BrowserDownloadSnapshot,
): { action: BrowserDownloadAction; separatorBefore: boolean }[] {
  const primary: BrowserDownloadAction[] = [
    ...(d.status === "completed"
      ? (["open", "reveal"] as const)
      : d.status === "downloading"
        ? (["pause"] as const)
        : d.canResume && ["paused", "interrupted"].includes(d.status)
          ? (["resume"] as const)
          : []),
    ...(isActive(d) ? (["cancel"] as const) : []),
  ];
  const copy: BrowserDownloadAction[] = [
    ...(d.canCopyLink ? (["copy_link"] as const) : []),
    "copy_filename",
  ];
  return [
    ...primary.map((action) => ({ action, separatorBefore: false })),
    ...copy.map((action, index) => ({
      action,
      separatorBefore: index === 0 && primary.length > 0,
    })),
    ...(isActive(d)
      ? []
      : [{ action: "dismiss" as const, separatorBefore: true }]),
  ];
}
const isInline = (action: BrowserDownloadAction) => !action.startsWith("copy_");
export function BrowserDownloads({
  id,
  visible,
}: {
  id: string;
  visible: boolean;
}) {
  const app = useApplication(),
    settings = app.browserSettings!,
    state = useStore(settings.store),
    { t, locale } = useCoreMessages(),
    [open, setOpen] = useState(false),
    [result, setResult] = useState("");
  const activeCount = state.downloads.filter(isActive).length;
  useEffect(() => {
    if (!visible) setOpen(false);
  }, [visible]);
  useEffect(() => {
    if (!open) return;
    settings.dialog(true);
    app.browserRuntime.blockTab(id, true);
    return () => {
      settings.dialog(false);
      app.browserRuntime.blockTab(id, false);
    };
  }, [open, settings, id]);
  const bytes = (value: number) => {
    const [threshold, unit] =
      value >= 1024 ** 3
        ? [1024 ** 3, "gigabyte"]
        : value >= 1024 ** 2
          ? [1024 ** 2, "megabyte"]
          : value >= 1024
            ? [1024, "kilobyte"]
            : [1, "byte"];
    return new Intl.NumberFormat(locale(), {
      style: "unit",
      unit: unit as string,
      unitDisplay: "narrow",
      maximumFractionDigits: unit === "byte" ? 0 : 1,
    }).format(value / Number(threshold));
  };
  const label = (action: BrowserDownloadAction) =>
    t(
      "sidePanel.browser.downloads.actions." + actionPresentation[action].label,
    );
  const source = (d: BrowserDownloadSnapshot) => {
    try {
      if (d.origin) return new URL(d.origin).host;
    } catch {}
    return t("sidePanel.browser.downloads.unknownSource");
  };
  const status = (d: BrowserDownloadSnapshot) =>
    t(
      "sidePanel.browser.downloads.status." +
        (d.status === "failed" && d.errorCode === "browser_download_interrupted"
          ? "interrupted"
          : d.status),
    );
  const progress = (d: BrowserDownloadSnapshot) =>
    d.totalBytes
      ? Math.min(100, Math.max(0, (d.receivedBytes / d.totalBytes) * 100))
      : 0;
  async function action(
    d: BrowserDownloadSnapshot,
    action: BrowserDownloadAction,
  ) {
    setResult("");
    const ok = await settings.downloadAction(d.downloadId, action);
    if (!ok) setResult("actionFailed");
    else if (action === "copy_link") setResult("linkCopied");
    else if (action === "copy_filename") setResult("filenameCopied");
  }
  return (
    <>
      <BrowserControl
        label={t("sidePanel.browser.downloads.open")}
        tooltip
        className="relative"
        aria-expanded={open}
        onClick={() => {
          setResult("");
          setOpen(true);
        }}
      >
        {activeCount ? (
          <IconLoader2 className="animate-spin" />
        ) : (
          <IconDownload />
        )}
        {state.unseen && (
          <span
            aria-hidden
            className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-primary"
          />
        )}
      </BrowserControl>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md gap-0 overflow-hidden p-0">
          <DialogHeader className="px-4 pt-4 pb-3 text-left">
            {/* 标题与进行中数量同一基线两端对齐，右侧留出关闭按钮的位置 */}
            <div className="flex items-baseline justify-between gap-3 pr-6">
              <DialogTitle>{t("sidePanel.browser.downloads.title")}</DialogTitle>
              {!!activeCount && (
                <span className="text-2xs tabular-nums text-muted-foreground">
                  {t("sidePanel.browser.downloads.activeCount", {
                    count: activeCount,
                  })}
                </span>
              )}
            </div>
            <DialogDescription className="sr-only">
              {t("sidePanel.browser.downloads.description")}
            </DialogDescription>
          </DialogHeader>
          {state.downloads.length ? (
            <div className="max-h-80 divide-y divide-border/60 overflow-y-auto overscroll-contain border-t border-border/60">
              {state.downloads.map((d) => (
                <ContextMenu key={d.downloadId}>
                  <ContextMenuTrigger asChild>
                    <div
                      tabIndex={0}
                      className="soft-ring grid min-h-16 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-3 py-2.5 hover:bg-accent/20 focus-visible:soft-ring-active"
                    >
                      <DownloadStatus download={d} />
                      <div className="min-w-0">
                        <p
                          className="truncate text-sm font-medium"
                          aria-label={d.filename}
                        >
                          {d.filename}
                        </p>
                        {/* 只截断来源，状态与时间始终完整 */}
                        <p className="mt-0.5 flex min-w-0 items-baseline gap-1.5 overflow-hidden text-xs text-muted-foreground">
                          <span className="min-w-0 truncate">{source(d)}</span>
                          <span className="shrink-0" aria-hidden>
                            ·
                          </span>
                          <span className="shrink-0">{status(d)}</span>
                          <span className="shrink-0" aria-hidden>
                            ·
                          </span>
                          <span className="shrink-0">
                            {new Intl.DateTimeFormat(locale(), {
                              dateStyle: "short",
                              timeStyle: "short",
                            }).format(d.completedAtMs ?? d.createdAtMs)}
                          </span>
                        </p>
                        {isActive(d) && (
                          <div className="mt-2 flex items-center gap-2">
                            <div
                              role="progressbar"
                              aria-label={status(d)}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-valuenow={
                                d.totalBytes
                                  ? Math.round(progress(d))
                                  : undefined
                              }
                              className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted"
                            >
                              <div
                                className="h-full rounded-full bg-primary transition-[width] duration-150"
                                style={{ width: progress(d) + "%" }}
                              />
                            </div>
                            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
                              {d.totalBytes
                                ? t("sidePanel.browser.downloads.progressKnown", {
                                    received: bytes(d.receivedBytes),
                                    total: bytes(d.totalBytes),
                                  })
                                : t(
                                    "sidePanel.browser.downloads.progressUnknown",
                                    { received: bytes(d.receivedBytes) },
                                  )}
                            </span>
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        {downloadActions(d)
                          .filter(({ action }) => isInline(action))
                          .map(({ action: key }) => (
                            <BrowserControl
                              key={key}
                              label={label(key)}
                              tooltip
                              onClick={() => void action(d, key)}
                            >
                              <DownloadActionIcon action={key} />
                            </BrowserControl>
                          ))}
                      </div>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-48">
                    {downloadActions(d).map(({ action: key, separatorBefore }) => (
                      <Fragment key={key}>
                        {separatorBefore && <ContextMenuSeparator />}
                        <ContextMenuItem onSelect={() => void action(d, key)}>
                          <DownloadActionIcon action={key} />
                          <span>{label(key)}</span>
                        </ContextMenuItem>
                      </Fragment>
                    ))}
                  </ContextMenuContent>
                </ContextMenu>
              ))}
            </div>
          ) : (
            <div className="border-t border-border/60 px-4 py-8 text-center">
              <IconDownload className="mx-auto size-5 text-muted-foreground/60" />
              <p className="mt-3 text-sm font-medium">
                {t("sidePanel.browser.downloads.emptyTitle")}
              </p>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                {t("sidePanel.browser.downloads.emptyDescription")}
              </p>
            </div>
          )}
          {result && (
            <p
              role="status"
              className={
                "border-t border-border/60 px-4 py-2.5 text-xs " +
                (result === "actionFailed"
                  ? "text-destructive"
                  : "text-success")
              }
            >
              {t("sidePanel.browser.downloads." + result)}
            </p>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

const actionPresentation = {
  open: { label: "openFile", icon: IconExternalLink },
  reveal: { label: "reveal", icon: IconFolderOpen },
  pause: { label: "pause", icon: IconPlayerPause },
  resume: { label: "resume", icon: IconPlayerPlay },
  cancel: { label: "cancel", icon: IconX },
  dismiss: { label: "dismiss", icon: IconX },
  copy_link: { label: "copyLink", icon: IconLink },
  copy_filename: { label: "copyFilename", icon: IconCopy },
} as const;
function DownloadActionIcon({ action }: { action: BrowserDownloadAction }) {
  const Icon = actionPresentation[action].icon;
  return <Icon className="size-4" />;
}
function DownloadStatus({
  download: d,
}: {
  download: BrowserDownloadSnapshot;
}) {
  const [Icon, color]: [typeof IconDownload, string] =
    d.status === "completed"
      ? [IconCircleCheck, "text-success"]
      : d.status === "cancelled"
        ? [IconCircleMinus, "text-muted-foreground"]
        : d.status === "failed" &&
            d.errorCode !== "browser_download_interrupted"
          ? [IconAlertCircle, "text-destructive"]
          : d.status === "failed" || d.status === "interrupted"
            ? [IconAlertTriangle, "text-warning"]
            : d.status === "paused"
              ? [IconPlayerPause, "text-muted-foreground"]
              : [IconLoader2, "animate-spin text-primary"];
  return <Icon className={"size-4 shrink-0 " + color} />;
}
