import { resolveOpenTarget } from '@/lib/open-target'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
} from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  IconAppWindow,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconCode,
  IconCopy,
  IconDots,
  IconEye,
  IconFileUnknown,
  IconFolder,
  IconFolderOpen,
  IconLoader2,
  IconRefresh,
  IconSearch,
  IconSubtask,
  IconTerminal2,
} from "@tabler/icons-react";
import {
  buildLocalMediaUrl,
  classifyUnsupportedPreviewKind,
  prefersNativeOpenTarget,
} from "@shared/local-media";
import type { PanelTab } from "@/stores/react/panels";
import type { FileTree, ReactWorkbench } from "@/stores/react/workbench";
import type { FileViewSnapshot } from "@/services/file-viewer.service";
import type {
  WorkspaceDirEntry,
  WorkspaceSearchHit,
} from "@/services/workspace-files.service";
import { WorkspaceOpenError } from "@/services/workspace-launcher.service";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { resolveSessionWorkspace } from "@/lib/workspace";
import {
  displayFileName,
  displayFilePath,
  isFilePathOutsideRoots,
} from "@/lib/path-display";
import { isDocumentPreviewPath } from "@/lib/document-preview";
import { revealInFileManagerKey } from "@/lib/reveal-label";
import { createColumnResize } from "@/lib/column-resize";
import { Button } from "../ui/Button";
import { ColResizeHandle } from "../ui/ColResizeHandle";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent,
} from "../ui/DropdownMenu";
import { Markdown } from "../chat/Markdown";
import { FileTypeIcon } from "./FileTypeIcon";
import { SourceText } from "./SourceText";
import { DocumentPreview } from "./DocumentPreview";
import { AudioPreview, VideoPreview } from "./MediaPreview";
import { FileEmptyState, FileFallbackActions } from "./FileEmptyState";

/** 面包屑：工作区内从工作区目录名开始，工作区外展示完整路径；最后一段是文件名。 */
function fileBreadcrumbs(path: string, cwd?: string) {
  const normalized = path.replace(/\\/g, "/"),
    root = cwd?.trim(),
    outside = !root || isFilePathOutsideRoots(normalized, { cwd: root }),
    segments = outside
      ? normalized.split("/").filter(Boolean)
      : [
          displayFileName(root),
          ...displayFilePath(normalized, { cwd: root }).split("/").filter(Boolean),
        ];
  const fileName = segments.pop() ?? normalized;
  return { directories: segments, fileName };
}

/** 按 MB/KB 换算（MB 保留 1 位小数、KB 取整），单位交给 Intl 按语言排版。 */
function fileSizeLabel(
  bytes: number,
  n: ReturnType<typeof useCoreMessages>["n"],
) {
  if (bytes >= 1024 * 1024)
    return n(Math.round((bytes / 1024 / 1024) * 10) / 10, {
      style: "unit",
      unit: "megabyte",
      unitDisplay: "short",
    });
  if (bytes >= 1024)
    return n(Math.round(bytes / 1024), {
      style: "unit",
      unit: "kilobyte",
      unitDisplay: "short",
    });
  return n(bytes, { style: "unit", unit: "byte", unitDisplay: "short" });
}

// 整条路径按自然宽度左对齐；空间不足时外层 RTL 让省略号落在左侧，始终优先保留文件名，内层仍按原顺序排版。
const truncateFromStart =
  "min-w-0 overflow-hidden text-ellipsis whitespace-nowrap text-left [direction:rtl]";
const truncateFromStartContent = "[direction:ltr] [unicode-bidi:isolate]";

export const FilePanel = memo(function FilePanel({
  tab,
  visible,
}: {
  tab: Extract<PanelTab, { kind: "file" }>;
  visible: boolean;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t, n } = useCoreMessages(),
    workbench = app.workbench!;
  // 只订阅工作区 cwd 字符串，避免 AI 流式输出每次替换 session 对象时重渲染整个文件面板与源码视图。
  const cwd = useStore(
    app.workspace.store,
    (s) => resolveSessionWorkspace(s.sessions.get(tab.ownerId), [...s.projects]).cwd,
  );
  // 对齐 Codex：文件目录树默认收起，不挤占单文件预览空间。
  const treeOpen = useStore(
    panels.store,
    () => panels.find(tab.id)?.scope.treeOpen ?? false,
  );
  const handleSelect = useCallback(
    (path: string) => panels.updateFile(tab.id, path),
    [panels, tab.id],
  );
  const [hasBeenVisible, setHasBeenVisible] = useState(visible),
    [reader, setReader] = useState<ReturnType<
      ReactWorkbench["file"]
    > | null>(null),
    [refresh, setRefresh] = useState(0),
    [source, setSource] = useState(false),
    [copiedPath, setCopiedPath] = useState(false),
    // 树内高亮（可以是目录）只决定标题栏「打开」作用的目标，查看内容只跟随文件选择
    [highlight, setHighlight] = useState<string | null>(null);
  const activated = visible || hasBeenVisible;
  useEffect(() => {
    if (visible && !hasBeenVisible) setHasBeenVisible(true);
  }, [visible, hasBeenVisible]);
  useEffect(() => {
    if (!activated) return;
    const value = workbench.file();
    setReader(value);
    return () => value.dispose();
  }, [workbench, activated]);
  useEffect(() => {
    if (activated && reader) void reader.load(tab.path);
    setSource(false);
    setHighlight(null);
    setCopiedPath(false);
  }, [activated, reader, tab.path, tab.ownerId, cwd, refresh]);
  useEffect(() => {
    if (!copiedPath) return;
    const timer = setTimeout(() => setCopiedPath(false), 1500);
    return () => clearTimeout(timer);
  }, [copiedPath]);
  const copyFilePath = useCallback(
    (targetPath: string) => {
      void app.content.copy(targetPath).then(
        () => {
          setCopiedPath(true);
          app.foundation.notices.showNotice("success", t("sidePanel.tabMenu.file.pathCopied"));
        },
        () =>
          app.foundation.notices.showNotice("error", t("sidePanel.tabMenu.file.copyPathFailed")),
      );
    },
    [app, t],
  );
  const revealFilePath = useCallback(
    (targetPath: string) => {
      void app.content
        .revealFile(targetPath)
        .catch(() =>
          app.foundation.notices.showNotice("error", t("sidePanel.tabMenu.file.revealFailed")),
        );
    },
    [app, t],
  );
  const row = useStore(reader?.store ?? emptyFileStore);
  const snapshot = row.path === tab.path ? row.snapshot : null;
  const document = isDocumentPreviewPath(tab.path),
    markdown = snapshot?.mimeType === "text/markdown" && snapshot.text !== null,
    isVideo = Boolean(snapshot?.mimeType?.startsWith("video/")),
    isAudio = Boolean(snapshot?.mimeType?.startsWith("audio/")),
    isImage = Boolean(snapshot?.mimeType?.startsWith("image/")),
    mediaSrc = tab.path ? buildLocalMediaUrl(tab.path, refresh) : "",
    crumbs = fileBreadcrumbs(tab.path, cwd),
    openTarget = highlight || tab.path,
    revealLabel = t(revealInFileManagerKey()),
    treeLabel = t(
      treeOpen ? "sidePanel.fileTree.close" : "sidePanel.fileTree.open",
    );
  const unsupportedMessageKey = (() => {
    const kind = classifyUnsupportedPreviewKind(tab.path);
    if (kind === "video") return "sidePanel.file.unsupportedVideo";
    if (kind === "audio") return "sidePanel.file.unsupportedAudio";
    if (kind === "image") return "sidePanel.file.unsupportedImage";
    if (kind === "archive") return "sidePanel.file.unsupportedArchive";
    return "sidePanel.file.binary";
  })();
  return (
    <section
      data-resource-session={tab.ownerId}
      data-file-panel={tab.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {/* 路径只消费剩余宽度，右侧操作区按 Codex 顺序排列（刷新 / 打开方式 / 文件选项 / 文件树开关）。 */}
      <header
        className="page-toolbar window-no-drag shrink-0"
        data-size="panel"
        data-tabs="true"
      >
        <div className="page-toolbar-content">
          <div
            data-file-breadcrumbs
            className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-xs"
          >
            {!tab.path ? (
              <span className="shrink-0 font-medium text-foreground">/</span>
            ) : (
              <>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span data-file-breadcrumb-content className={truncateFromStart}>
                      <span className={truncateFromStartContent}>
                        {crumbs.directories.map((segment, index) => (
                          <span key={index + ":" + segment}>
                            {index > 0 && (
                              <span className="mx-1 text-muted-foreground/40">›</span>
                            )}
                            <span className="text-muted-foreground">{segment}</span>
                          </span>
                        ))}
                        {crumbs.directories.length > 0 && (
                          <span className="mx-1 text-muted-foreground/40">›</span>
                        )}
                        <span className="font-medium text-foreground">
                          {crumbs.fileName}
                        </span>
                      </span>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" className="max-w-96 break-all">
                    {tab.path}
                  </TooltipContent>
                </Tooltip>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="page-toolbar-button shrink-0"
                      aria-label={t(copiedPath ? "sidePanel.file.pathCopied" : "sidePanel.file.copyPath")}
                      onClick={() => copyFilePath(tab.path)}
                    >
                      {copiedPath ? (
                        <IconCheck className="size-3.5 text-success" aria-hidden="true" />
                      ) : (
                        <IconCopy className="size-3.5" aria-hidden="true" />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    {t(copiedPath ? "sidePanel.file.pathCopied" : "sidePanel.file.copyPath")}
                  </TooltipContent>
                </Tooltip>
              </>
            )}
          </div>
        </div>
        <div className="page-toolbar-actions window-no-drag">
          {tab.path && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="page-toolbar-button"
                  aria-label={t("sidePanel.file.refresh")}
                  disabled={row.loading}
                  onClick={() => setRefresh((v) => v + 1)}
                >
                  <IconRefresh className={row.loading ? "animate-spin" : ""} />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t("sidePanel.file.refresh")}
              </TooltipContent>
            </Tooltip>
          )}
          {openTarget && <FileOpen path={openTarget} visible={visible} />}
          {openTarget && (
            <DropdownMenu>
              <Tooltip>
                <TooltipTrigger asChild>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className="page-toolbar-button"
                      aria-label={t("sidePanel.file.options")}
                    >
                      <IconDots aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("sidePanel.file.options")}
                </TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" side="bottom" sideOffset={4} className="w-48">
                {markdown && (
                  <>
                    <DropdownMenuItem onSelect={() => setSource((value) => !value)}>
                      {source ? <IconEye aria-hidden="true" /> : <IconCode aria-hidden="true" />}
                      {t(source ? "sidePanel.file.viewPreview" : "sidePanel.file.viewSource")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                  </>
                )}
                <DropdownMenuItem onSelect={() => revealFilePath(openTarget)}>
                  <IconFolderOpen aria-hidden="true" />
                  {revealLabel}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => copyFilePath(openTarget)}>
                  <IconCopy aria-hidden="true" />
                  {t("sidePanel.file.copyPath")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {cwd && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className={
                    "shrink-0 " +
                    (treeOpen
                      ? "bg-accent/60 text-foreground"
                      : "text-muted-foreground hover:text-foreground")
                  }
                  aria-pressed={treeOpen}
                  aria-label={treeLabel}
                  onClick={() => panels.toggleTree(panels.find(tab.id)?.key)}
                >
                  <IconSubtask />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{treeLabel}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </header>
      <div className="flex min-h-0 min-w-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          {/* 文档预览排在过大/二进制之前：几十 MB 的 PDF 不走通用读取，否则永远到不了预览。 */}
          {!tab.path ? (
            <FileEmptyState>
              <IconFolderOpen className="size-6 text-muted-foreground/50" />
              <p className="font-medium text-foreground">
                {t("sidePanel.file.emptyTitle")}
              </p>
              <p>{t("sidePanel.file.emptyHint")}</p>
            </FileEmptyState>
          ) : document ? (
            <DocumentPreview
              key={tab.ownerId + ":" + cwd + ":" + tab.path + ":" + refresh}
              path={tab.path}
              visible={visible}
            />
          ) : row.loading && !snapshot ? (
            <div
              role="status"
              className="flex min-h-0 flex-1 items-center justify-center gap-2 text-xs text-muted-foreground"
            >
              <IconLoader2 className="size-3.5 animate-spin" />
              {t("sidePanel.file.loading")}
            </div>
          ) : row.error ? (
            <FileEmptyState>
              <IconFileUnknown className="size-6 text-muted-foreground/50" />
              <p>{t("sidePanel.file.loadFailed")}</p>
            </FileEmptyState>
          ) : (
            snapshot &&
            (!snapshot.exists ? (
              <FileEmptyState>
                <IconFileUnknown className="size-6 text-muted-foreground/50" />
                <p>{t("sidePanel.file.notFound")}</p>
              </FileEmptyState>
            ) : snapshot.isDirectory ? (
              <FileEmptyState>
                <p>{t("sidePanel.file.directory")}</p>
                <FileFallbackActions
                  path={tab.path}
                  openLabel={t("sidePanel.file.openExternal")}
                />
              </FileEmptyState>
            ) : snapshot.tooLarge ? (
              <FileEmptyState>
                <p>
                  {t("sidePanel.file.tooLarge", {
                    size: fileSizeLabel(snapshot.sizeBytes, n),
                  })}
                </p>
                <FileFallbackActions
                  path={tab.path}
                  openLabel={t("sidePanel.file.openExternal")}
                />
              </FileEmptyState>
            ) : isVideo ? (
              <VideoPreview
                key={mediaSrc}
                path={tab.path}
                src={mediaSrc}
                name={crumbs.fileName}
                sizeBytes={snapshot.sizeBytes}
              />
            ) : isAudio ? (
              <AudioPreview
                key={mediaSrc}
                path={tab.path}
                src={mediaSrc}
                name={crumbs.fileName}
                sizeBytes={snapshot.sizeBytes}
              />
            ) : isImage && (snapshot.base64 || mediaSrc) ? (
              <div className="min-h-0 min-w-0 flex-1 overflow-auto">
                <div className="flex min-h-full items-center justify-center p-4">
                  <img
                    src={
                      snapshot.base64
                        ? `data:${snapshot.mimeType};base64,${snapshot.base64}`
                        : mediaSrc
                    }
                    alt={crumbs.fileName}
                    className="max-w-full rounded-md border border-border/60"
                  />
                </div>
              </div>
            ) : snapshot.text !== null ? (
              markdown && !source ? (
                <div className="min-h-0 min-w-0 flex-1 overflow-auto">
                  <div className="px-4 py-3">
                    {/* 文件内容里的 stock-card 围栏按代码块显示，不渲染行情卡片 */}
                    <Markdown trusted
                      source={snapshot.text}
                      cwd={tab.path.replace(/[\\/][^\\/]*$/, "")}
                      stockCards={false}
                    />
                  </div>
                </div>
              ) : (
                <SourceText
                  key={tab.path}
                  path={tab.path}
                  text={snapshot.text}
                  ownerId={tab.ownerId}
                  visible={visible}
                  line={tab.line}
                  revealSeq={tab.revealSeq}
                />
              )
            ) : (
              <FileEmptyState>
                <IconFileUnknown className="size-6 text-muted-foreground/50" />
                <p className="font-medium text-foreground">{t(unsupportedMessageKey)}</p>
                <p>{t("sidePanel.file.openExternalHint")}</p>
                <FileFallbackActions
                  path={tab.path}
                  openLabel={t("sidePanel.file.openExternal")}
                />
              </FileEmptyState>
            ))
          )}
        </div>
        {cwd && (
          <FileTreeSidebar
            key={cwd}
            cwd={cwd}
            open={treeOpen}
            selected={tab.path}
            visible={visible}
            onSelect={handleSelect}
            onHighlight={setHighlight}
          />
        )}
      </div>
    </section>
  );
});
// 读取器在 Effect 中取得生命周期，首帧只订阅稳定空源，不在 render 时分配应用资源。
const emptyFileStore = createStore(() => ({
  path: "",
  snapshot: null as FileViewSnapshot | null,
  loading: false,
  error: false,
}));

type OpenTarget = Awaited<
  ReturnType<ReactWorkbench["services"]["launcher"]["targets"]>
>[number];
// 标签菜单先收起、再执行动作，避免菜单退场与系统窗口争抢焦点。
const MENU_ACTION_DELAY_MS = 150;

function fallbackOpenIcon(kind: OpenTarget["kind"]) {
  if (kind === "editor") return IconCode;
  if (kind === "terminal") return IconTerminal2;
  if (kind === "application") return IconAppWindow;
  return IconFolderOpen;
}

/**
 * 「打开方式」：标题栏是分裂按钮（主按钮直接用选中应用打开，箭头展开应用列表），
 * 标签菜单里是同一份目标列表的子菜单。两处都按文件向系统查询候选应用，选择写回文件打开偏好。
 */
export const FileOpen = memo(function FileOpen({
  path,
  inMenu = false,
  visible = true,
}: {
  path: string;
  inMenu?: boolean;
  visible?: boolean;
}) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    workbench = app.workbench!,
    selection = useStore(workbench.store, (state) => state.fileOpenTarget),
    [hasBeenVisible, setHasBeenVisible] = useState(visible),
    [open, setOpen] = useState(false),
    [targets, setTargets] = useState<readonly OpenTarget[]>([]),
    [status, setStatus] = useState<"loading" | "ready" | "failed">("loading"),
    [attempt, setAttempt] = useState(0),
    [opening, setOpening] = useState<string | null>(null);
  const activated = visible || hasBeenVisible;
  useEffect(() => {
    if (visible && !hasBeenVisible) setHasBeenVisible(true);
  }, [visible, hasBeenVisible]);
  // 标题栏主按钮只在标签首次可见后查询；标签菜单只在展开子菜单时查询。
  const wanted = inMenu ? open : activated;
  useEffect(() => {
    if (!wanted) return;
    let active = true;
    setTargets([]);
    setStatus("loading");
    void workbench.services.launcher
      .targets(path)
      .then((value) => {
        if (!active) return;
        setTargets(value);
        setStatus("ready");
      })
      .catch(() => {
        if (active) setStatus("failed");
      });
    return () => {
      active = false;
    };
  }, [workbench, path, wanted, attempt]);
  const FILE_MANAGER_IDS = new Set(["finder", "explorer", "fileManager"]);
  const visibleTargets = inMenu
    ? targets
    : targets.filter((target) => !FILE_MANAGER_IDS.has(target.id));
  const selected = resolveOpenTarget(visibleTargets.length ? visibleTargets : targets, selection);
  function openIn(target: OpenTarget) {
    if (opening) return;
    // 媒体/文档的原生打开目标不覆盖全局源码编辑器偏好，避免用 QuickTime 开过视频后影响代码文件。
    if (!prefersNativeOpenTarget(path)) {
      workbench.selectOpenTarget("file", target.id);
    }
    setOpening(target.id);
    void workbench.services.launcher
      .file(path, target.id)
      .then(() =>
        app.foundation.notices.showNotice(
          "success",
          t("workspaceOpen.opened", { target: target.label }),
        ),
      )
      .catch((error) =>
        app.foundation.notices.showNotice(
          "error",
          t(
            "workspaceOpen.errors." +
              (error instanceof WorkspaceOpenError ? error.code : "openFailed"),
          ),
        ),
      )
      .finally(() => setOpening(null));
  }
  const choices =
    status === "loading" ? (
      <DropdownMenuItem disabled>
        {!inMenu && <IconLoader2 className="animate-spin" />}
        {t("workspaceOpen.loading")}
      </DropdownMenuItem>
    ) : status === "failed" ? (
      // 选中即收起菜单；标题栏随即重读，标签菜单下次展开时重读
      <DropdownMenuItem
        className="cursor-pointer"
        onSelect={() => setAttempt((value) => value + 1)}
      >
        {t("workspaceOpen.loadFailed")}
      </DropdownMenuItem>
    ) : !visibleTargets.length ? (
      <DropdownMenuItem disabled>{t("workspaceOpen.empty")}</DropdownMenuItem>
    ) : (
      visibleTargets.map((target) => {
        const Fallback = fallbackOpenIcon(target.kind);
        return (
          <DropdownMenuItem
            key={target.id}
            className="cursor-pointer"
            onSelect={() => {
              // 标签菜单随选择整体收起后再打开；菜单内容随之卸载，延迟动作不依赖组件状态
              if (inMenu) setTimeout(() => openIn(target), MENU_ACTION_DELAY_MS);
              else openIn(target);
            }}
          >
            {target.icon ? (
              <img
                src={target.icon}
                alt=""
                aria-hidden="true"
                className="size-4 shrink-0 object-contain"
              />
            ) : (
              !inMenu && <Fallback />
            )}
            <span className="truncate">{target.label}</span>
            {selected?.id === target.id && <IconCheck className="ml-auto" />}
          </DropdownMenuItem>
        );
      })
    );
  if (inMenu)
    return (
      <DropdownMenuSub open={open} onOpenChange={setOpen}>
        <DropdownMenuSubTrigger>
          {t("sidePanel.tabMenu.file.openWith")}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="min-w-44">{choices}</DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  const loading = status === "loading",
    primaryLabel = selected
      ? t("workspaceOpen.openWith", { target: selected.label })
      : t("workspaceOpen.trigger"),
    PrimaryFallback = selected ? fallbackOpenIcon(selected.kind) : IconFolderOpen;
  return (
    <div
      role="group"
      className="inline-flex shrink-0 rounded-full"
      aria-label={t("workspaceOpen.trigger")}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className="file-open-split-main window-no-drag w-auto gap-1.5 rounded-l-full rounded-r-none border border-r-0 border-input px-2.5 text-xs text-foreground hover:text-foreground"
            aria-label={primaryLabel}
            disabled={loading || !selected || !!opening}
            onMouseDown={(event) => event.stopPropagation()}
            onClick={() => selected && openIn(selected)}
          >
            {loading || opening ? (
              <IconLoader2 className="animate-spin" />
            ) : selected?.icon ? (
              <img
                src={selected.icon}
                alt=""
                aria-hidden="true"
                className="size-4 object-contain"
              />
            ) : (
              <PrimaryFallback />
            )}
            <span>{t("workspaceOpen.openFile")}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{primaryLabel}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger asChild>
          <span className="inline-flex shrink-0">
            <DropdownMenu
              open={open}
              onOpenChange={(next) => {
                setOpen(next);
                // 展开时补读失败或为空的列表（系统里可能刚装好应用）
                if (next && (status === "failed" || (status === "ready" && !targets.length)))
                  setAttempt((value) => value + 1);
              }}
            >
              <DropdownMenuTrigger asChild>
                  <Button
                  variant="ghost"
                  size="icon-xs"
                  className="file-open-split-trigger window-no-drag w-6 rounded-l-none rounded-r-full border border-input px-0 pr-0.5 icon-button-tertiary data-[state=open]:bg-sidebar-row-fill"
                  aria-label={t("workspaceOpen.chooseApplication")}
                  disabled={!!opening}
                  onMouseDown={(event) => event.stopPropagation()}
                >
                  <IconChevronDown className="size-3" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                side="bottom"
                sideOffset={4}
                className="w-52 p-1"
              >
                {choices}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="cursor-pointer"
                  onSelect={() =>
                    void app.content
                      .revealFile(path)
                      .catch(() =>
                        app.foundation.notices.showNotice(
                          "error",
                          t("sidePanel.tabMenu.file.revealFailed"),
                        ),
                      )
                  }
                >
                  <IconFolderOpen />
                  {t(revealInFileManagerKey())}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          {t("workspaceOpen.chooseApplication")}
        </TooltipContent>
      </Tooltip>
    </div>
  );
});

// 与审阅过滤树同一组几何：偏好宽度 150–480，内容区至少保留 240；拖过 120 才收起，
// 150~120 之间顶住下限不动，避免轻微越界误收起。
const TREE_MIN_WIDTH = 150,
  TREE_MAX_WIDTH = 480,
  TREE_CONTENT_RESERVE = 240,
  // 面板连「最小树宽 + 正文保留宽度」都放不下时自动隐藏树，避免正文被挤到读不出内容。
  TREE_AUTO_HIDE_WIDTH = TREE_MIN_WIDTH + TREE_CONTENT_RESERVE,
  TREE_COLLAPSE_THRESHOLD = 120,
  TREE_DEFAULT_WIDTH = 240;

/** 文件名拆成主体与扩展名：主体尾部省略，扩展名（文件类型）始终可见。 */
function splitFileName(name: string) {
  const dot = name.lastIndexOf(".");
  return dot <= 0
    ? { stem: name, suffix: "" }
    : { stem: name.slice(0, dot), suffix: name.slice(dot) };
}

/** 把相对路径按命中下标拆成连续的命中/未命中片段，逐段着色。 */
function hitSegments(hit: WorkspaceSearchHit) {
  const matched = new Set(hit.indices),
    segments: { text: string; matched: boolean }[] = [];
  for (let index = 0; index < hit.path.length; index += 1) {
    const current = matched.has(index),
      last = segments[segments.length - 1];
    if (last && last.matched === current) last.text += hit.path[index];
    else segments.push({ text: hit.path[index]!, matched: current });
  }
  return segments;
}

/**
 * 文件树列表的单锚点委托提示：避免为成百上千条树节点各挂载一套 Radix Tooltip Fiber，
 * 仅在当前悬停（带 400ms 延迟，对齐全局 TooltipProvider）或键盘聚焦行上动态挂出唯一提示。
 */
function useTreeRowTooltip() {
  const container = useRef<HTMLDivElement>(null),
    timer = useRef<ReturnType<typeof setTimeout> | undefined>(),
    active = useRef<HTMLElement | null>(null),
    [tip, setTip] = useState<{
      left: number;
      top: number;
      width: number;
      height: number;
      text: string;
    } | null>(null);
  const clear = useCallback(() => {
    clearTimeout(timer.current);
    timer.current = undefined;
    active.current = null;
    setTip(null);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  const showFor = (row: HTMLElement) => {
    const host = container.current,
      text = row.dataset.treeTooltip;
    if (!host || !text) {
      setTip(null);
      return;
    }
    const box = row.getBoundingClientRect(),
      base = host.getBoundingClientRect();
    setTip({
      left: box.left - base.left + host.scrollLeft,
      top: box.top - base.top + host.scrollTop,
      width: box.width,
      height: box.height,
      text,
    });
  };
  const rowOf = (target: EventTarget | null) =>
    (target instanceof Element ? target : target instanceof Node ? target.parentElement : null)
      ?.closest<HTMLElement>("[data-tree-tooltip]") ?? null;
  return {
    container,
    clear,
    handlers: {
      onPointerOver: (event: PointerEvent<HTMLDivElement>) => {
        const row = rowOf(event.target);
        if (!row || row === active.current) return;
        clearTimeout(timer.current);
        active.current = row;
        timer.current = setTimeout(() => {
          if (active.current === row && row.isConnected) showFor(row);
        }, 400);
      },
      onPointerOut: (event: PointerEvent<HTMLDivElement>) => {
        if (!active.current) return;
        const related = event.relatedTarget;
        if (related instanceof Node && active.current.contains(related)) return;
        clear();
      },
      onFocus: (event: FocusEvent<HTMLDivElement>) => {
        const row = rowOf(event.target);
        if (!row || !row.matches(":focus-visible")) return;
        clearTimeout(timer.current);
        active.current = row;
        showFor(row);
      },
      onBlur: (event: FocusEvent<HTMLDivElement>) => {
        const related = event.relatedTarget;
        if (active.current && related instanceof Node && active.current.contains(related)) return;
        clear();
      },
      onScroll: () => {
        if (tip || active.current) clear();
      },
    },
    tooltip: tip && (
      <Tooltip
        open
        onOpenChange={(open) => {
          if (!open) clear();
        }}
      >
        <TooltipTrigger asChild>
          <span
            aria-hidden="true"
            className="pointer-events-none absolute"
            style={{
              left: tip.left,
              top: tip.top,
              width: tip.width,
              height: tip.height,
            }}
          />
        </TooltipTrigger>
        <TooltipContent side="top" className="max-w-80 break-all">
          {tip.text}
        </TooltipContent>
      </Tooltip>
    ),
  };
}

/**
 * 工作区全量文件树：按目录惰性加载；筛选非空时切成全工作区模糊搜索的扁平结果。
 * 开合时外层宽度过渡、内层固定宽度，收起时内容不变形。
 */
export const FileTreeSidebar = memo(function FileTreeSidebar({
  cwd,
  open,
  selected,
  visible,
  onSelect,
  onHighlight,
}: {
  cwd: string;
  open: boolean;
  selected?: string;
  visible: boolean;
  onSelect(path: string): void;
  onHighlight?(path: string): void;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    workbench = app.workbench!,
    [hasBeenVisible, setHasBeenVisible] = useState(visible),
    [tree, setTree] = useState<FileTree | null>(null),
    [query, setQuery] = useState(""),
    host = useRef<HTMLDivElement>(null),
    filterInputRef = useRef<HTMLInputElement>(null),
    visibleRef = useRef(visible),
    hasSearchedRef = useRef(false),
    [panelWidth, setPanelWidth] = useState(0),
    size = useStore(workbench.store, (s) => s.treeWidth),
    // 树内高亮与查看内容解耦：目录点击只移动高亮；外部选中变化时回同步
    [highlight, setHighlight] = useState(selected),
    rowTooltip = useTreeRowTooltip();
  visibleRef.current = visible;
  const activated = visible || hasBeenVisible;
  useEffect(() => {
    if (visible && !hasBeenVisible) setHasBeenVisible(true);
  }, [visible, hasBeenVisible]);
  // 宽度不足时只隐藏渲染结果，不改用户的开合偏好：空间恢复后按原状态重新展开。
  // 首帧还没量到宽度（0）时维持展开，避免启动瞬间误收起。
  const hasRoom = panelWidth <= 0 || panelWidth >= TREE_AUTO_HIDE_WIDTH,
    shown = open && hasRoom;
  useEffect(() => {
    if (!visible) rowTooltip.clear();
  }, [visible, rowTooltip.clear]);
  useEffect(() => setHighlight(selected), [selected]);
  useEffect(() => {
    if (!activated) return;
    const value = workbench.tree(cwd);
    setTree(value);
    void value.load();
    return () => value.dispose();
  }, [workbench, cwd, activated]);
  useEffect(() => {
    if (tree && selected && shown && visible)
      void tree
        .reveal(selected)
        .then(() =>
          host.current
            ?.querySelector<HTMLElement>(
              `[data-path="${CSS.escape(selected)}"]`,
            )
            ?.scrollIntoView?.({ block: "nearest" }),
        );
  }, [tree, selected, shown, visible]);
  useEffect(() => {
    if (!selected && shown && visible) {
      // 主动打开空「打开文件」浏览标签时自动聚焦筛选框（对齐 Codex autoFocusSearch）
      filterInputRef.current?.focus({ preventScroll: true });
    }
  }, [selected, shown, visible]);
  useEffect(() => {
    if (!tree) return;
    if (!query && !hasSearchedRef.current) return;
    hasSearchedRef.current = true;
    const timer = setTimeout(() => {
      void tree.search(query);
    }, 160);
    return () => clearTimeout(timer);
  }, [tree, query]);
  useEffect(() => {
    const n = host.current?.parentElement;
    if (!n) return;
    // 隐藏态不响应 ResizeObserver，避免跨视图切换或离屏态下反复更新 panelWidth。
    const observer = new ResizeObserver(() => {
      if (visibleRef.current && n.clientWidth > 0) setPanelWidth(n.clientWidth);
    });
    observer.observe(n);
    if (visibleRef.current && n.clientWidth > 0) setPanelWidth(n.clientWidth);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const n = host.current?.parentElement;
    if (visible && n && n.clientWidth > 0) setPanelWidth(n.clientWidth);
  }, [visible]);
  // 面板宽度未测出时上限按 480，避免首帧先按下限渲染再跳宽；渲染宽度 = min(偏好, 动态上限)
  const max =
      panelWidth > 0
        ? Math.max(TREE_MIN_WIDTH, Math.min(TREE_MAX_WIDTH, panelWidth - TREE_CONTENT_RESERVE))
        : TREE_MAX_WIDTH,
    rendered = Math.min(size, max);
  const latest = useRef({ rendered, max });
  useLayoutEffect(() => {
    latest.current = { rendered, max };
  });
  const resize = useMemo(
    () =>
      createColumnResize({
        width: () => latest.current.rendered,
        min: () => TREE_MIN_WIDTH,
        max: () => latest.current.max,
        onResize: (value) => workbench.setTreeWidth(value),
        collapseThreshold: () => TREE_COLLAPSE_THRESHOLD,
        onCollapse: () => {
          // 拖拽收起：宽度复位默认值，下次展开有合理宽度
          workbench.setTreeWidth(TREE_DEFAULT_WIDTH);
          panels.toggleTree(panels.store.getState().scopeKey);
        },
      }),
    [workbench, panels],
  );
  useEffect(() => () => resize.dispose(), [resize]);
  const state = useStore(tree?.store ?? emptyTreeStore);
  const rows = useMemo(() => {
    const result: { entry: WorkspaceDirEntry; depth: number }[] = [];
    const walk = (dir: string, depth: number) => {
      for (const entry of state.dirs.get(dir) ?? []) {
        result.push({ entry, depth });
        if (entry.isDir && state.expanded.has(entry.path))
          walk(entry.path, depth + 1);
      }
    };
    walk(cwd, 0);
    return result;
  }, [state.dirs, state.expanded, cwd]);
  const loadingRow = (key: string) => (
    <div
      key={key}
      role="status"
      className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground"
    >
      <IconLoader2 className="size-3.5 animate-spin" />
      {t(key)}
    </div>
  );
  return (
    <div
      ref={host}
      className="shrink-0 overflow-hidden transition-[width] duration-[var(--sidebar-layout-motion-duration)] ease-[var(--sidebar-layout-motion-ease)] motion-reduce:transition-none"
      style={{ width: shown ? rendered : 0 }}
    >
      <aside
        style={{ width: rendered }}
        className="relative flex h-full min-h-0 flex-col"
        aria-label={t("sidePanel.fileTree.open")}
      >
        <ColResizeHandle
          tooltip={t("sidePanel.fileTree.resize")}
          tabIndex={0}
          aria-valuemin={TREE_MIN_WIDTH}
          aria-valuemax={max}
          aria-valuenow={rendered}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              workbench.setTreeWidth(
                Math.min(max, rendered + (e.key === "ArrowLeft" ? 10 : -10)),
              );
            }
          }}
          onPointerDown={resize.startResize}
          onPointerMove={resize.resize}
          onPointerUp={resize.finishResize}
          onPointerCancel={resize.finishResize}
        />
        <div className="relative shrink-0 px-2 pb-1 pt-2">
          <IconSearch className="pointer-events-none absolute left-4 top-1/2 mt-0.5 size-3 -translate-y-1/2 text-muted-foreground/60" />
          <input
            ref={filterInputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("sidePanel.fileTree.filter")}
            aria-label={t("sidePanel.fileTree.filter")}
            className="h-6.5 w-full rounded-md border border-input bg-background pl-6 pr-2 text-xs placeholder:text-muted-foreground focus-visible:outline-none focus-visible:border-ring/70"
          />
        </div>
        <div
          ref={rowTooltip.container}
          role="tree"
          className="relative min-h-0 flex-1 overflow-auto py-1"
          {...rowTooltip.handlers}
        >
          {query.trim() ? (
            state.searching && !state.hits.length ? (
              loadingRow("sidePanel.fileTree.searching")
            ) : state.searchFailed ? (
              <p className="px-3 py-6 text-center text-xs text-destructive">
                {t("sidePanel.fileTree.searchFailed")}
              </p>
            ) : (
              <div className="py-1">
                {!state.hits.length && (
                  <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                    {t("sidePanel.fileTree.noResults")}
                  </p>
                )}
                {state.hits.map((hit) => (
                  <button
                    key={hit.fullPath}
                    type="button"
                    role="treeitem"
                    data-tree-tooltip={hit.path}
                    onClick={() => onSelect(hit.fullPath)}
                    className="mx-1 flex h-6.5 w-[calc(100%-0.5rem)] min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs soft-ring hover:bg-accent/40 focus-visible:soft-ring-active"
                  >
                    <FileTypeIcon name={hit.fileName} />
                    <span className="min-w-0 truncate text-left">
                      {hitSegments(hit).map((segment, index) => (
                        <span
                          key={index}
                          className={
                            segment.matched
                              ? "font-medium text-foreground"
                              : "text-muted-foreground"
                          }
                        >
                          {segment.text}
                        </span>
                      ))}
                    </span>
                  </button>
                ))}
              </div>
            )
          ) : state.loading.has(cwd) && !rows.length ? (
            loadingRow("sidePanel.fileTree.loading")
          ) : state.failed.has(cwd) ? (
            <p className="px-3 py-6 text-center text-xs text-destructive">
              {t("sidePanel.fileTree.loadFailed")}
            </p>
          ) : (
            <>
              {rows.map(({ entry, depth }) => {
                const expanded = entry.isDir && state.expanded.has(entry.path),
                  name = splitFileName(entry.name);
                return (
                  <div key={entry.path}>
                    <button
                      type="button"
                      role="treeitem"
                      data-path={entry.path}
                      data-tree-tooltip={entry.name}
                      aria-level={depth + 1}
                      aria-selected={entry.path === highlight}
                      aria-expanded={entry.isDir ? expanded : undefined}
                      className={
                        // 行左右各内缩 4px 并圆角，选中与 hover 背景不贴容器边缘
                        "mx-1 flex h-6.5 w-[calc(100%-0.5rem)] min-w-0 items-center gap-1.5 rounded-md pr-2 text-xs soft-ring focus-visible:soft-ring-active " +
                        (entry.path === highlight
                          ? "bg-accent/60 text-foreground"
                          : "text-muted-foreground hover:bg-accent/40 hover:text-foreground")
                      }
                      style={{ paddingLeft: 4 + depth * 12 }}
                      onClick={() => {
                        setHighlight(entry.path);
                        onHighlight?.(entry.path);
                        if (entry.isDir) void tree?.toggle(entry.path);
                        else onSelect(entry.path);
                      }}
                      onKeyDown={(e) => {
                        if (
                          entry.isDir &&
                          ((e.key === "ArrowRight" && !expanded) ||
                            (e.key === "ArrowLeft" && expanded))
                        ) {
                          e.preventDefault();
                          void tree?.toggle(entry.path);
                        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                          e.preventDefault();
                          const all = [
                              ...(host.current?.querySelectorAll<HTMLElement>(
                                "[role=treeitem]",
                              ) ?? []),
                            ],
                            at = all.indexOf(e.currentTarget);
                          all[at + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
                        }
                      }}
                    >
                      {entry.isDir ? (
                        <>
                          <IconChevronRight
                            className={
                              "size-3 shrink-0 text-muted-foreground/60 " +
                              (expanded ? "rotate-90" : "")
                            }
                          />
                          {expanded ? (
                            <IconFolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
                          ) : (
                            <IconFolder className="size-3.5 shrink-0 text-muted-foreground" />
                          )}
                        </>
                      ) : (
                        <>
                          <span className="size-3 shrink-0" />
                          <FileTypeIcon name={entry.name} />
                        </>
                      )}
                      <span className="min-w-0 truncate">{name.stem}</span>
                      {name.suffix && (
                        <span className="-ml-1.5 shrink-0">{name.suffix}</span>
                      )}
                      {expanded && state.loading.has(entry.path) && (
                        <IconLoader2 className="size-3 shrink-0 animate-spin text-muted-foreground/60" />
                      )}
                    </button>
                    {/* 展开后子项读取失败：缩进到子项位置提示，再点目录行收起/展开即重试 */}
                    {expanded && state.failed.has(entry.path) && (
                      <p
                        className="py-1 pr-2 text-2xs text-destructive/80"
                        style={{ paddingLeft: 8 + (depth + 1) * 12 }}
                      >
                        {t("sidePanel.fileTree.loadFailed")}
                      </p>
                    )}
                  </div>
                );
              })}
              {!rows.length && (
                <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                  {t("sidePanel.fileTree.empty")}
                </p>
              )}
            </>
          )}
          {rowTooltip.tooltip}
        </div>
      </aside>
    </div>
  );
});
const emptyTreeStore = createStore(() => ({
  dirs: new Map<string, readonly WorkspaceDirEntry[]>(),
  expanded: new Set<string>(),
  loading: new Set<string>(),
  failed: new Set<string>(),
  query: "",
  hits: [] as WorkspaceSearchHit[],
  searching: false,
  searchFailed: false,
}));
