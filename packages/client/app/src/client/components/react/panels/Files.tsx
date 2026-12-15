import { resolveOpenTarget } from "@/lib/open-target";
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
  IconFilePlus,
  IconFileUnknown,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconLayoutSidebar,
  IconLayoutSidebarRight,
  IconLineHeight,
  IconLoader2,
  IconPencil,
  IconRefresh,
  IconSearch,
  IconTable,
  IconTerminal2,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import {
  buildLocalMediaUrl,
  classifyUnsupportedPreviewKind,
  prefersNativeOpenTarget,
} from "@shared/local-media";
import type { CheckedTextRead } from "@/types/host/files";
import type { PanelTab } from "@/stores/react/panels";
import type { FileTree, ReactWorkbench } from "@/stores/react/workbench";
import type { FileViewSnapshot } from "@/services/file-viewer.service";
import type {
  WorkspaceContentSearchResult,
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
import { isCsvPreviewPath } from "@/lib/csv";
import { revealInFileManagerKey } from "@/lib/reveal-label";
import { createColumnResize } from "@/lib/column-resize";
import {
  resolveTreeSidebarSide,
  type TreeSidebarPosition,
} from "@/lib/change-view-options";
import { Button } from "../ui/Button";
import { ColResizeHandle } from "../ui/ColResizeHandle";
import { SplitButton } from "../ui/SplitButton";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "../ui/HoverCard";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../ui/DropdownMenu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/ContextMenu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/Dialog";
import { Markdown } from "../chat/Markdown";
import { FileTypeIcon } from "./FileTypeIcon";
import { SourceText } from "./SourceText";
import {
  CodeEditor,
  type CodeEditorHandle,
  type EditorCursorInfo,
  type EditorManualSaveState,
} from "./CodeEditor";
import { CsvPreview } from "./CsvPreview";
import { DocumentPreview } from "./DocumentPreview";
import { AudioPreview, VideoPreview } from "./MediaPreview";
import { FileEmptyState, FileFallbackActions } from "./FileEmptyState";

const POSITION_CHOICES: { value: TreeSidebarPosition; labelKey: string }[] = [
  { value: "auto", labelKey: "sidePanel.fileTree.positionAuto" },
  { value: "left", labelKey: "sidePanel.fileTree.positionLeft" },
  { value: "right", labelKey: "sidePanel.fileTree.positionRight" },
];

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

/** 根据扩展名给出易读语言/格式标签，供文件名 HoverCard 展示。 */
function formatLabelForPath(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return "UTF-8";
  const ext = name.slice(dot + 1).toLowerCase();
  const map: Record<string, string> = {
    ts: "TypeScript",
    tsx: "TSX",
    js: "JavaScript",
    jsx: "JSX",
    json: "JSON",
    md: "Markdown",
    mdx: "MDX",
    css: "CSS",
    scss: "SCSS",
    html: "HTML",
    py: "Python",
    rs: "Rust",
    yml: "YAML",
    yaml: "YAML",
    toml: "TOML",
    sql: "SQL",
    sh: "Shell",
    csv: "CSV",
    tsv: "TSV",
  };
  return map[ext] ?? ext.toUpperCase();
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
    workbench = app.workbench!,
    editorRef = useRef<CodeEditorHandle>(null),
    skipMenuAutoFocusRef = useRef(false);

  // 只订阅工作区 cwd 字符串，避免 AI 流式输出每次替换 session 对象时重渲染整个文件面板与源码视图。
  const cwd = useStore(
    app.workspace.store,
    (s) => resolveSessionWorkspace(s.sessions.get(tab.ownerId), [...s.projects]).cwd,
  );
  // 对齐 Claude Desktop：文件目录树默认收起，默认停靠在贴近窗口边缘的右侧（可配置自动/左/右）。
  const treeOpen = useStore(
    panels.store,
    () => panels.find(tab.id)?.scope.treeOpen ?? false,
  );
  const contentSide = useStore(panels.store, (s) => s.contentSide);
  const options = useStore(workbench.store, (s) => s.options);
  const treePosition = resolveTreeSidebarSide(options.fileTreePosition, contentSide);

  const handleSelect = useCallback(
    (path: string, line?: number) => panels.updateFile(tab.id, path, line),
    [panels, tab.id],
  );

  const [hasBeenVisible, setHasBeenVisible] = useState(visible),
    [reader, setReader] = useState<ReturnType<ReactWorkbench["file"]> | null>(null),
    [refresh, setRefresh] = useState(0),
    [source, setSource] = useState(false),
    [copiedPath, setCopiedPath] = useState(false),
    // 树内高亮（可以是目录）决定外部打开与新建目标，查看内容跟随文件选择
    [highlight, setHighlight] = useState<string | null>(null),
    [cursorInfo, setCursorInfo] = useState<EditorCursorInfo | null>(null),
    [manualSave, setManualSave] = useState<EditorManualSaveState>({
      savesOnlyOnPress: false,
      dirty: false,
      saving: false,
      hasConflict: false,
    }),
    [treeSearchRequest, setTreeSearchRequest] = useState<{
      prefix: string;
      seq: number;
    }>({ prefix: "", seq: 0 });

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
    setCursorInfo(null);
    setManualSave({
      savesOnlyOnPress: false,
      dirty: false,
      saving: false,
      hasConflict: false,
    });
  }, [activated, reader, tab.path, tab.ownerId, cwd, refresh]);
  useEffect(() => {
    if (!copiedPath) return;
    const timer = setTimeout(() => setCopiedPath(false), 1500);
    return () => clearTimeout(timer);
  }, [copiedPath]);

  // ⇧⌘F / Ctrl+Shift+F：打开文件树并聚焦搜索框，预填 `?` 进入全文搜索（对齐 Claude Desktop）
  useEffect(() => {
    if (!visible || !cwd) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        const scopeKey = panels.find(tab.id)?.key;
        if (!panels.find(tab.id)?.scope.treeOpen) {
          panels.toggleTree(scopeKey);
        }
        setTreeSearchRequest((prev) => ({ prefix: "?", seq: prev.seq + 1 }));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [visible, cwd, panels, tab.id]);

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
  const copyFileContents = useCallback(
    (content: string) => {
      void app.content.copy(content).then(
        () =>
          app.foundation.notices.showNotice("success", t("sidePanel.file.contentsCopied")),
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
  const checked = row.path === tab.path ? row.checked : null;
  const document = isDocumentPreviewPath(tab.path),
    csv = isCsvPreviewPath(tab.path),
    markdown = snapshot?.mimeType === "text/markdown" && snapshot.text !== null,
    // 非 UTF-8 的 CSV/TSV 只读展示，避免编辑器按 UTF-8 保存时改写原编码。
    csvReadOnlyEncoding = Boolean(
      csv && snapshot?.textEncoding && snapshot.textEncoding !== "utf-8",
    ),
    csvReady = Boolean(
      csv && snapshot?.exists && snapshot.isFile && !snapshot.tooLarge && snapshot.text !== null,
    ),
    isVideo = Boolean(snapshot?.mimeType?.startsWith("video/")),
    isAudio = Boolean(snapshot?.mimeType?.startsWith("audio/")),
    isImage = Boolean(snapshot?.mimeType?.startsWith("image/")),
    mediaSrc = tab.path ? buildLocalMediaUrl(tab.path, refresh) : "",
    crumbs = fileBreadcrumbs(tab.path, cwd),
    openTarget = highlight || tab.path,
    revealLabel = t(revealInFileManagerKey()),
    treeLabel = t(treeOpen ? "sidePanel.fileTree.close" : "sidePanel.fileTree.open");

  // 文本且在 2 MB 可编辑上限内、非二进制且非 Markdown 预览态时使用轻量 CodeMirror 6 编辑器
  const showCodeEditor = Boolean(
    snapshot &&
      snapshot.exists &&
      snapshot.isFile &&
      !snapshot.tooLarge &&
      snapshot.text !== null &&
      (!markdown || source) &&
      (!csv || source) &&
      !csvReadOnlyEncoding &&
      checked &&
      checked.exists &&
      !checked.tooLarge &&
      !checked.binary &&
      checked.text !== null,
  );
  const isReadOnlyLargeText = Boolean(
    snapshot &&
      snapshot.exists &&
      snapshot.isFile &&
      !snapshot.tooLarge &&
      snapshot.text !== null &&
      checked?.tooLarge,
  );

  const lineCount = useMemo(() => {
    if (cursorInfo) return cursorInfo.lineCount;
    if (snapshot?.text !== null && snapshot?.text !== undefined) {
      return snapshot.text.split("\n").length;
    }
    return null;
  }, [cursorInfo, snapshot?.text]);

  const unsupportedMessageKey = (() => {
    const kind = classifyUnsupportedPreviewKind(tab.path);
    if (kind === "video") return "sidePanel.file.unsupportedVideo";
    if (kind === "audio") return "sidePanel.file.unsupportedAudio";
    if (kind === "image") return "sidePanel.file.unsupportedImage";
    if (kind === "archive") return "sidePanel.file.unsupportedArchive";
    return "sidePanel.file.binary";
  })();

  const TreeToggleIcon =
    treePosition === "left" ? IconLayoutSidebar : IconLayoutSidebarRight;

  const treeSidebar = cwd ? (
    <FileTreeSidebar
      key={cwd}
      cwd={cwd}
      open={treeOpen}
      position={treePosition}
      selected={tab.path}
      visible={visible}
      searchRequest={treeSearchRequest}
      onSelect={handleSelect}
      onHighlight={setHighlight}
      onCopyPath={copyFilePath}
      onRevealPath={revealFilePath}
    />
  ) : null;

  return (
    <section
      data-resource-session={tab.ownerId}
      data-file-panel={tab.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      {/* 精简工具栏：左侧仅面包屑文件名（HoverCard 承载元信息与路径操作），右侧仅查找 / ··· / 文件树开关；受保护文件改脏时才出现「取消 / 保存」。 */}
      <header
        className="page-toolbar window-no-drag shrink-0"
        data-size="panel"
        data-tabs="true"
      >
        <div className="page-toolbar-content">
          <div
            data-file-breadcrumbs
            className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden text-xs"
          >
            {!tab.path ? (
              <span className="shrink-0 font-medium text-foreground">/</span>
            ) : (
              <HoverCard openDelay={220} closeDelay={120}>
                <HoverCardTrigger asChild>
                  <button
                    type="button"
                    data-file-breadcrumb-content
                    className={
                      truncateFromStart +
                      " soft-ring inline-flex max-w-full cursor-default items-center rounded-md px-1.5 py-0.5 hover:bg-sidebar-row-fill focus-visible:soft-ring-active"
                    }
                  >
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
                  </button>
                </HoverCardTrigger>
                <HoverCardContent
                  align="start"
                  side="bottom"
                  sideOffset={6}
                  collisionPadding={8}
                  className="w-72 space-y-2.5 p-3 text-xs"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <FileTypeIcon name={crumbs.fileName} />
                      <span className="truncate font-medium text-foreground">
                        {crumbs.fileName}
                      </span>
                    </div>
                    {showCodeEditor && (
                      <span
                        className={
                          "shrink-0 rounded-full px-1.5 py-0.5 text-3xs font-medium " +
                          (manualSave.savesOnlyOnPress
                            ? "bg-warning/15 text-warning"
                            : "bg-success/15 text-success")
                        }
                      >
                        {t(
                          manualSave.savesOnlyOnPress
                            ? "sidePanel.file.manualSaveMode"
                            : "sidePanel.file.autoSaveEnabled",
                        )}
                      </span>
                    )}
                  </div>
                  <p className="text-selectable break-all rounded bg-muted/50 px-2 py-1 font-mono text-2xs text-muted-foreground">
                    {tab.path}
                  </p>
                  {snapshot?.exists && snapshot.isFile && (
                    <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-2xs">
                      <div className="flex items-center justify-between gap-1">
                        <dt className="text-muted-foreground">{t("sidePanel.file.infoSize")}</dt>
                        <dd className="tabular-nums text-foreground">
                          {fileSizeLabel(snapshot.sizeBytes, n)}
                        </dd>
                      </div>
                      <div className="flex items-center justify-between gap-1">
                        <dt className="text-muted-foreground">{t("sidePanel.file.infoFormat")}</dt>
                        <dd className="text-foreground">{formatLabelForPath(tab.path)}</dd>
                      </div>
                      {lineCount !== null && (
                        <div className="flex items-center justify-between gap-1">
                          <dt className="text-muted-foreground">
                            {t("sidePanel.file.infoPosition")}
                          </dt>
                          <dd className="tabular-nums text-foreground">
                            {cursorInfo
                              ? t("sidePanel.file.infoLineCol", {
                                  line: n(cursorInfo.line),
                                  col: n(cursorInfo.col),
                                })
                              : t("sidePanel.file.infoLines", { count: n(lineCount) })}
                          </dd>
                        </div>
                      )}
                      {cursorInfo && (
                        <div className="flex items-center justify-between gap-1">
                          <dt className="text-muted-foreground">
                            {t("sidePanel.file.infoLines", { count: n(cursorInfo.lineCount) })}
                          </dt>
                          <dd className="text-muted-foreground">
                            {(snapshot.textEncoding ?? "utf-8").toUpperCase()}
                          </dd>
                        </div>
                      )}
                    </dl>
                  )}
                  <div className="flex flex-wrap items-center gap-1 border-t border-border/60 pt-2">
                    <Button
                      variant="ghost"
                      size="2xs"
                      className="h-6 gap-1 px-1.5 text-2xs"
                      onClick={() => copyFilePath(tab.path)}
                    >
                      {copiedPath ? (
                        <IconCheck className="size-3 text-success" />
                      ) : (
                        <IconCopy className="size-3" />
                      )}
                      {t(copiedPath ? "sidePanel.file.pathCopied" : "sidePanel.file.copyPath")}
                    </Button>
                    {cwd && (
                      <Button
                        variant="ghost"
                        size="2xs"
                        className="h-6 gap-1 px-1.5 text-2xs"
                        onClick={() => {
                          const scopeKey = panels.find(tab.id)?.key;
                          if (!treeOpen) panels.toggleTree(scopeKey);
                        }}
                      >
                        <IconFolder className="size-3" />
                        {t("sidePanel.file.showInFileTree")}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="2xs"
                      className="h-6 gap-1 px-1.5 text-2xs"
                      onClick={() => revealFilePath(tab.path)}
                    >
                      <IconFolderOpen className="size-3" />
                      {revealLabel}
                    </Button>
                  </div>
                </HoverCardContent>
              </HoverCard>
            )}
            {/* 仅受保护文件未保存或存在冲突时在文件名旁露一个极轻圆点 */}
            {showCodeEditor &&
              ((manualSave.savesOnlyOnPress && manualSave.dirty) ||
                manualSave.hasConflict) && (
                <span
                  aria-hidden="true"
                  className={
                    "size-1.5 shrink-0 rounded-full " +
                    (manualSave.hasConflict ? "bg-destructive" : "bg-primary")
                  }
                />
              )}
          </div>
        </div>
        <div className="page-toolbar-actions window-no-drag">
          {/* 对齐 Claude Desktop：普通文件走 1000ms 静默自动保存、不放保存按钮；仅受保护文件改脏时才出现「取消 / 保存」。 */}
          {showCodeEditor && manualSave.savesOnlyOnPress && manualSave.dirty && (
            <div className="mr-1 flex items-center gap-1">
              <Button
                variant="ghost"
                size="2xs"
                disabled={manualSave.saving}
                onClick={() => editorRef.current?.discardChanges()}
              >
                {t("sidePanel.file.cancelEdit")}
              </Button>
              <Button
                variant="default"
                size="2xs"
                disabled={manualSave.saving}
                onClick={() => void editorRef.current?.saveNow()}
              >
                {manualSave.saving && <IconLoader2 className="size-3 animate-spin" />}
                {t("sidePanel.file.saveFile")}
              </Button>
            </div>
          )}

          {markdown && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="2xs"
                  className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground"
                  aria-label={t(source ? "sidePanel.file.viewPreview" : "sidePanel.file.viewSource")}
                  aria-pressed={source}
                  onClick={() => setSource((value) => !value)}
                >
                  {source ? (
                    <IconEye className="size-3.5" aria-hidden="true" />
                  ) : (
                    <IconPencil className="size-3.5" aria-hidden="true" />
                  )}
                  <span>{t(source ? "sidePanel.file.previewAction" : "sidePanel.file.editAction")}</span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t(source ? "sidePanel.file.viewPreview" : "sidePanel.file.viewSource")}
              </TooltipContent>
            </Tooltip>
          )}

          {csvReady && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="2xs"
                  className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground"
                  aria-label={t(
                    source
                      ? "sidePanel.file.csv.viewTable"
                      : csvReadOnlyEncoding
                        ? "sidePanel.file.csv.viewSource"
                        : "sidePanel.file.viewSource",
                  )}
                  aria-pressed={source}
                  onClick={() => setSource((value) => !value)}
                >
                  {source ? (
                    <IconTable className="size-3.5" aria-hidden="true" />
                  ) : csvReadOnlyEncoding ? (
                    <IconCode className="size-3.5" aria-hidden="true" />
                  ) : (
                    <IconPencil className="size-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {t(
                      source
                        ? "sidePanel.file.csv.viewTable"
                        : csvReadOnlyEncoding
                          ? "sidePanel.file.csv.viewSource"
                          : "sidePanel.file.editAction",
                    )}
                  </span>
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t(
                  source
                    ? "sidePanel.file.csv.viewTable"
                    : csvReadOnlyEncoding
                      ? "sidePanel.file.csv.viewSource"
                      : "sidePanel.file.viewSource",
                )}
              </TooltipContent>
            </Tooltip>
          )}

          {showCodeEditor && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="page-toolbar-button"
                  aria-label={t("sidePanel.file.findInFile")}
                  onClick={() => editorRef.current?.openFind()}
                >
                  <IconSearch className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">
                {t("sidePanel.file.findInFile")} (⌘F)
              </TooltipContent>
            </Tooltip>
          )}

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
              <DropdownMenuContent
                align="end"
                side="bottom"
                sideOffset={4}
                className="w-52"
                onCloseAutoFocus={(event) => {
                  if (skipMenuAutoFocusRef.current) {
                    event.preventDefault();
                    skipMenuAutoFocusRef.current = false;
                  }
                }}
              >
                {showCodeEditor && (
                  <DropdownMenuItem
                    onSelect={() => {
                      skipMenuAutoFocusRef.current = true;
                      editorRef.current?.openGoToLine();
                    }}
                  >
                    <IconLineHeight className="text-muted-foreground" aria-hidden="true" />
                    <span>{t("sidePanel.file.goToLine")}</span>
                    <span className="ml-auto text-xs text-muted-foreground">⌃G</span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onSelect={() => copyFilePath(openTarget)}>
                  <IconCopy className="text-muted-foreground" aria-hidden="true" />
                  {t("sidePanel.file.copyPath")}
                </DropdownMenuItem>
                {snapshot?.text !== null && snapshot?.text !== undefined && (
                  <DropdownMenuItem
                    onSelect={() =>
                      copyFileContents(editorRef.current?.getText() ?? snapshot.text ?? "")
                    }
                  >
                    <IconCopy className="text-muted-foreground" aria-hidden="true" />
                    {t("sidePanel.file.copyContents")}
                  </DropdownMenuItem>
                )}
                {tab.path && (
                  <DropdownMenuItem onSelect={() => setRefresh((v) => v + 1)}>
                    <IconRefresh className="text-muted-foreground" aria-hidden="true" />
                    {t("sidePanel.file.refresh")}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <FileOpen path={openTarget} inMenu visible={visible} />
                <DropdownMenuItem onSelect={() => revealFilePath(openTarget)}>
                  <IconFolderOpen className="text-muted-foreground" aria-hidden="true" />
                  {revealLabel}
                </DropdownMenuItem>
                {cwd && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger>
                        <TreeToggleIcon className="text-muted-foreground" aria-hidden="true" />
                        {t("sidePanel.fileTree.position")}
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="min-w-36">
                        {POSITION_CHOICES.map((choice) => (
                          <DropdownMenuItem
                            key={choice.value}
                            onSelect={() =>
                              workbench.setOptions({
                                ...options,
                                fileTreePosition: choice.value,
                              })
                            }
                          >
                            <span>{t(choice.labelKey)}</span>
                            {options.fileTreePosition === choice.value && (
                              <IconCheck className="ml-auto size-3.5" />
                            )}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  </>
                )}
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
                  <TreeToggleIcon className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{treeLabel}</TooltipContent>
            </Tooltip>
          )}
        </div>
      </header>

      <div className="flex min-h-0 min-w-0 flex-1">
        {treePosition === "left" && treeSidebar}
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
                    <Markdown
                      trusted
                      source={snapshot.text}
                      cwd={tab.path.replace(/[\\/][^\\/]*$/, "")}
                      stockCards={false}
                    />
                  </div>
                </div>
              ) : csv && !source ? (
                <CsvPreview
                  key={tab.path}
                  path={tab.path}
                  text={snapshot.text}
                  visible={visible}
                  onShowSource={() => setSource(true)}
                />
              ) : showCodeEditor && checked && checked.text !== null && reader ? (
                <CodeEditor
                  ref={editorRef}
                  key={`${tab.path}:${refresh}`}
                  path={tab.path}
                  initialText={checked.text}
                  initialHash={checked.hash}
                  savesOnlyOnPress={checked.savesOnlyOnPress}
                  hasReplacementChars={checked.hasReplacementChars}
                  ownerId={tab.ownerId}
                  visible={visible}
                  line={tab.line}
                  revealSeq={tab.revealSeq}
                  writeChecked={reader.writeChecked}
                  onSaved={(text, hash, sizeBytes) =>
                    reader.syncSaved(tab.path, text, hash, sizeBytes)
                  }
                  onReload={() => setRefresh((v) => v + 1)}
                  onCursorChange={setCursorInfo}
                  onManualSaveStateChange={setManualSave}
                />
              ) : (
                <>
                  {isReadOnlyLargeText && (
                    <div className="shrink-0 border-b border-border/60 bg-muted/40 px-3 py-1 text-2xs text-muted-foreground">
                      {t("sidePanel.file.readOnlyLarge")}
                    </div>
                  )}
                  {csvReadOnlyEncoding && (
                    <div className="shrink-0 border-b border-border/60 bg-muted/40 px-3 py-1 text-2xs text-muted-foreground">
                      {t("sidePanel.file.csv.readOnlyEncoding", {
                        encoding: (snapshot.textEncoding ?? "utf-8").toUpperCase(),
                      })}
                    </div>
                  )}
                  <SourceText
                    key={tab.path}
                    path={tab.path}
                    text={snapshot.text}
                    ownerId={tab.ownerId}
                    visible={visible}
                    line={tab.line}
                    revealSeq={tab.revealSeq}
                  />
                </>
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
        {treePosition === "right" && treeSidebar}
      </div>
    </section>
  );
});

// 读取器在 Effect 中取得生命周期，首帧只订阅稳定空源，不在 render 时分配应用资源。
const emptyFileStore = createStore(() => ({
  path: "",
  snapshot: null as FileViewSnapshot | null,
  checked: null as CheckedTextRead | null,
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
 * 「打开方式」：标签菜单与文件面板 `···` 菜单里是子菜单；空态/旧入口保留分裂按钮形态。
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
          <IconAppWindow className="text-muted-foreground" aria-hidden="true" />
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
    <SplitButton label={t("workspaceOpen.trigger")}>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            className="file-open-split-main window-no-drag w-auto gap-1.5 border border-input px-2.5 text-xs text-foreground hover:text-foreground"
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
                if (next && (status === "failed" || (status === "ready" && !targets.length)))
                  setAttempt((value) => value + 1);
              }}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="file-open-split-trigger window-no-drag w-6 border border-input px-0 pr-0.5 icon-button-tertiary data-[state=open]:bg-sidebar-row-fill"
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
    </SplitButton>
  );
});

// 与更改文件列表同一组几何：偏好宽度 150–480，内容区至少保留 240；拖过 120 才收起。
const TREE_MIN_WIDTH = 150,
  TREE_MAX_WIDTH = 480,
  TREE_CONTENT_RESERVE = 240,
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

/** 校验用户输入的单段文件名/文件夹名（不允许路径穿越或非法分隔符）。 */
function validateEntryName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === "..") return null;
  if (/[\\/]/.test(trimmed)) return null;
  return trimmed;
}

function parentDirOf(path: string, fallback: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx > 0 ? normalized.slice(0, idx) : fallback;
}

function joinDir(dir: string, name: string): string {
  return `${dir.replace(/[\\/]+$/, "")}/${name}`;
}

/** 文件树列表的单锚点委托提示：避免为成百上千条树节点各挂载一套 Radix Tooltip Fiber。 */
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

type InlineEditState =
  | { kind: "newFile"; parentDir: string; depth: number; value: string }
  | { kind: "newFolder"; parentDir: string; depth: number; value: string }
  | { kind: "rename"; entry: WorkspaceDirEntry; depth: number; value: string };

/**
 * 工作区全量文件树（对齐 Claude Desktop 极简形态）：
 * - 顶部仅保留单一静默搜索框：「筛选文件，或输入 ? 搜内容」（无冗余 Tab 与工具图标行）；
 * - 接入 `ftaiFiles.watch` 自动刷新展开目录，默认隐藏 `.git`；
 * - 右键菜单（节点或空白区）提供新建文件/文件夹、重命名、刷新与移入系统回收站。
 */
export const FileTreeSidebar = memo(function FileTreeSidebar({
  cwd,
  open,
  position = "right",
  selected,
  visible,
  searchRequest,
  onSelect,
  onHighlight,
  onCopyPath,
  onRevealPath,
}: {
  cwd: string;
  open: boolean;
  position?: "left" | "right";
  selected?: string;
  visible: boolean;
  searchRequest?: { prefix: string; seq: number };
  onSelect(path: string, line?: number): void;
  onHighlight?(path: string): void;
  onCopyPath?(path: string): void;
  onRevealPath?(path: string): void;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    workbench = app.workbench!,
    [hasBeenVisible, setHasBeenVisible] = useState(visible),
    [tree, setTree] = useState<FileTree | null>(null),
    [query, setQuery] = useState(""),
    [caseSensitive, setCaseSensitive] = useState(false),
    [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null),
    [trashTarget, setTrashTarget] = useState<WorkspaceDirEntry | null>(null),
    [busyAction, setBusyAction] = useState(false),
    host = useRef<HTMLDivElement>(null),
    filterInputRef = useRef<HTMLInputElement>(null),
    inlineInputRef = useRef<HTMLInputElement>(null),
    visibleRef = useRef(visible),
    hasSearchedRef = useRef(false),
    [panelWidth, setPanelWidth] = useState(0),
    size = useStore(workbench.store, (s) => s.treeWidth),
    [highlight, setHighlight] = useState(selected),
    rowTooltip = useTreeRowTooltip();

  // 对齐 Claude Desktop：以 `?` 开头自动切入工作区全文内容搜索，否则做文件名模糊筛选
  const isContentMode = query.startsWith("?");
  const effectiveQuery = isContentMode ? query.slice(1).trim() : query.trim();

  visibleRef.current = visible;
  const activated = visible || hasBeenVisible;
  useEffect(() => {
    if (visible && !hasBeenVisible) setHasBeenVisible(true);
  }, [visible, hasBeenVisible]);

  // 响应 ⇧⌘F 外部聚焦并预填 `?`
  useEffect(() => {
    if (!searchRequest?.seq) return;
    if (searchRequest.prefix) {
      setQuery((prev) => (prev.startsWith(searchRequest.prefix) ? prev : `${searchRequest.prefix}${prev}`));
    }
    requestAnimationFrame(() => {
      const input = filterInputRef.current;
      if (!input) return;
      input.focus({ preventScroll: true });
      const end = input.value.length;
      input.setSelectionRange(end, end);
    });
  }, [searchRequest]);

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

  // 可见且展开时挂载实时目录监听，隐藏或收起时立即释放
  useEffect(() => {
    tree?.setVisible(visible && shown);
  }, [tree, visible, shown]);

  useEffect(() => {
    if (tree && selected && shown && visible)
      void tree
        .reveal(selected)
        .then(() =>
          host.current
            ?.querySelector<HTMLElement>(`[data-path="${CSS.escape(selected)}"]`)
            ?.scrollIntoView?.({ block: "nearest" }),
        );
  }, [tree, selected, shown, visible]);

  useEffect(() => {
    if (!selected && shown && visible) {
      filterInputRef.current?.focus({ preventScroll: true });
    }
  }, [selected, shown, visible]);

  // 根据 `?` 前缀触发模糊文件名搜索或工作区全文搜索
  useEffect(() => {
    if (!tree) return;
    if (!query && !hasSearchedRef.current) return;
    hasSearchedRef.current = true;
    const delay = isContentMode ? 220 : 160;
    const timer = setTimeout(() => {
      if (isContentMode) void tree.searchContent(effectiveQuery, caseSensitive);
      else void tree.search(effectiveQuery);
    }, delay);
    return () => clearTimeout(timer);
  }, [tree, query, isContentMode, effectiveQuery, caseSensitive]);

  const inlineEditSessionKey = inlineEdit
    ? inlineEdit.kind === "rename"
      ? `rename:${inlineEdit.entry.path}`
      : `${inlineEdit.kind}:${inlineEdit.parentDir}`
    : null;
  useEffect(() => {
    if (!inlineEditSessionKey) return;
    requestAnimationFrame(() => {
      inlineInputRef.current?.focus();
      inlineInputRef.current?.select();
    });
  }, [inlineEditSessionKey]);

  useEffect(() => {
    const n = host.current?.parentElement;
    if (!n) return;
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

  const max =
      panelWidth > 0
        ? Math.max(TREE_MIN_WIDTH, Math.min(TREE_MAX_WIDTH, panelWidth - TREE_CONTENT_RESERVE))
        : TREE_MAX_WIDTH,
    rendered = Math.min(size, max);
  const latest = useRef({ rendered, max });
  useLayoutEffect(() => {
    latest.current = { rendered, max };
  });

  const handleEdge = position === "left" ? "right" : "left";
  const resize = useMemo(
    () =>
      createColumnResize({
        edge: () => handleEdge,
        width: () => latest.current.rendered,
        min: () => TREE_MIN_WIDTH,
        max: () => latest.current.max,
        onResize: (value) => workbench.setTreeWidth(value),
        collapseThreshold: () => TREE_COLLAPSE_THRESHOLD,
        onCollapse: () => {
          workbench.setTreeWidth(TREE_DEFAULT_WIDTH);
          panels.toggleTree(panels.store.getState().scopeKey);
        },
      }),
    [workbench, panels, handleEdge],
  );
  useEffect(() => () => resize.dispose(), [resize]);

  const state = useStore(tree?.store ?? emptyTreeStore);
  const rows = useMemo(() => {
    const result: { entry: WorkspaceDirEntry; depth: number }[] = [];
    const walk = (dir: string, depth: number) => {
      for (const entry of state.dirs.get(dir) ?? []) {
        // 默认隐藏 .git 目录，减少项目浏览干扰
        if (entry.isDir && entry.name === ".git") continue;
        result.push({ entry, depth });
        if (entry.isDir && state.expanded.has(entry.path))
          walk(entry.path, depth + 1);
      }
    };
    walk(cwd, 0);
    return result;
  }, [state.dirs, state.expanded, cwd]);

  const startCreate = useCallback(
    async (kind: "newFile" | "newFolder", parentDir: string, depth: number) => {
      if (parentDir !== cwd && tree && !tree.store.getState().expanded.has(parentDir)) {
        await tree.toggle(parentDir);
      }
      setQuery("");
      setInlineEdit({ kind, parentDir, depth, value: "" });
    },
    [cwd, tree],
  );

  const commitInlineEdit = useCallback(async () => {
    if (!inlineEdit || !tree || busyAction) return;
    const name = validateEntryName(inlineEdit.value);
    if (!name) {
      setInlineEdit(null);
      return;
    }
    setBusyAction(true);
    try {
      if (inlineEdit.kind === "newFile") {
        const created = await tree.createFile(joinDir(inlineEdit.parentDir, name));
        app.foundation.notices.showNotice("success", t("sidePanel.fileTree.created"));
        onSelect(created);
      } else if (inlineEdit.kind === "newFolder") {
        await tree.createDir(joinDir(inlineEdit.parentDir, name));
        app.foundation.notices.showNotice("success", t("sidePanel.fileTree.created"));
      } else {
        const parent = parentDirOf(inlineEdit.entry.path, cwd);
        const moved = await tree.rename(inlineEdit.entry.path, joinDir(parent, name));
        app.foundation.notices.showNotice("success", t("sidePanel.fileTree.renamed"));
        if (!inlineEdit.entry.isDir && selected === inlineEdit.entry.path) {
          onSelect(moved);
        }
      }
      setInlineEdit(null);
    } catch {
      app.foundation.notices.showNotice("error", t("sidePanel.fileTree.operationFailed"));
    } finally {
      setBusyAction(false);
    }
  }, [inlineEdit, tree, busyAction, app, t, onSelect, cwd, selected]);

  const confirmTrash = useCallback(async () => {
    if (!trashTarget || !tree || busyAction) return;
    setBusyAction(true);
    try {
      await tree.trash(trashTarget.path);
      app.foundation.notices.showNotice("success", t("sidePanel.fileTree.deleted"));
      setTrashTarget(null);
    } catch {
      app.foundation.notices.showNotice("error", t("sidePanel.fileTree.operationFailed"));
    } finally {
      setBusyAction(false);
    }
  }, [trashTarget, tree, busyAction, app, t]);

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

  const revealLabel = t(revealInFileManagerKey());
  const isBusySearching = isContentMode ? state.contentSearching : state.searching;
  const inlineInputRow = (depth: number, placeholderKey: string) => (
    <div
      className="mx-1.5 my-0.5 flex h-7 items-center gap-1.5 rounded-lg bg-sidebar-row-fill pr-1.5"
      style={{ paddingLeft: 6 + depth * 12 }}
    >
      <input
        ref={inlineInputRef}
        type="text"
        value={inlineEdit?.value ?? ""}
        disabled={busyAction}
        onChange={(e) =>
          setInlineEdit((prev) => (prev ? { ...prev, value: e.target.value } : null))
        }
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            void commitInlineEdit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            setInlineEdit(null);
          }
        }}
        onBlur={() => setInlineEdit(null)}
        placeholder={t(placeholderKey)}
        className="h-6 w-full rounded bg-background px-1.5 text-xs text-foreground outline-none ring-1 ring-border"
      />
    </div>
  );

  return (
    <div
      ref={host}
      data-file-tree-position={position}
      className="shrink-0 overflow-hidden transition-[width] duration-[var(--sidebar-layout-motion-duration)] ease-[var(--sidebar-layout-motion-ease)] motion-reduce:transition-none"
      style={{ width: shown ? rendered : 0 }}
    >
      <aside
        style={{ width: rendered }}
        className="relative flex h-full min-h-0 flex-col"
        aria-label={t("sidePanel.fileTree.open")}
      >
        <ColResizeHandle
          edge={handleEdge}
          tooltip={t("sidePanel.fileTree.resize")}
          tabIndex={0}
          aria-valuemin={TREE_MIN_WIDTH}
          aria-valuemax={max}
          aria-valuenow={rendered}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              const delta =
                position === "left"
                  ? e.key === "ArrowRight"
                    ? 10
                    : -10
                  : e.key === "ArrowLeft"
                    ? 10
                    : -10;
              workbench.setTreeWidth(Math.min(max, rendered + delta));
            }
          }}
          onPointerDown={resize.startResize}
          onPointerMove={resize.resize}
          onPointerUp={resize.finishResize}
          onPointerCancel={resize.finishResize}
        />

        {/* 单一静默搜索框（对齐 Claude Desktop："Filter, or ? to search in files"） */}
        <div className="shrink-0 px-2 pb-1.5 pt-2">
          <div className="flex h-7 w-full items-center gap-1.5 rounded-lg bg-sidebar-row-fill px-2 text-xs transition-colors focus-within:bg-background focus-within:ring-1 focus-within:ring-border">
            {isBusySearching ? (
              <IconLoader2 className="size-3.5 shrink-0 animate-spin text-muted-foreground/70" />
            ) : (
              <IconSearch className="size-3.5 shrink-0 text-muted-foreground/60" />
            )}
            <input
              ref={filterInputRef}
              type="text"
              value={query}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query) {
                  e.preventDefault();
                  setQuery("");
                }
              }}
              placeholder={t("sidePanel.fileTree.filterOrSearchContent")}
              aria-label={t("sidePanel.fileTree.filter")}
              className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground/75 focus:outline-none"
            />
            {isContentMode && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-pressed={caseSensitive}
                    aria-label={t("sidePanel.fileTree.caseSensitive")}
                    className={
                      "inline-flex h-5 items-center justify-center rounded px-1 font-mono text-3xs font-medium transition-colors " +
                      (caseSensitive
                        ? "bg-foreground/12 text-foreground"
                        : "text-muted-foreground hover:text-foreground")
                    }
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => setCaseSensitive((v) => !v)}
                  >
                    Aa
                  </button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("sidePanel.fileTree.caseSensitive")}
                </TooltipContent>
              </Tooltip>
            )}
            {query && (
              <button
                type="button"
                className="inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:text-foreground"
                aria-label={t("sidePanel.browser.find.close")}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setQuery("")}
              >
                <IconX className="size-3" />
              </button>
            )}
          </div>
        </div>

        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              ref={rowTooltip.container}
              role="tree"
              className="relative min-h-0 flex-1 overflow-auto py-0.5"
              {...rowTooltip.handlers}
            >
              {effectiveQuery ? (
                isContentMode ? (
                  state.contentSearching && !state.contentResult?.files.length ? (
                    loadingRow("sidePanel.fileTree.searching")
                  ) : state.contentSearchFailed ? (
                    <p className="px-3 py-6 text-center text-xs text-destructive">
                      {t("sidePanel.fileTree.searchFailed")}
                    </p>
                  ) : !state.contentResult?.files.length ? (
                    <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                      {t("sidePanel.fileTree.noContentResults")}
                    </p>
                  ) : (
                    <div className="space-y-1 py-0.5">
                      {state.contentResult.files.map((file) => (
                        <div key={file.fullPath} className="px-1.5">
                          <button
                            type="button"
                            data-tree-tooltip={file.path}
                            className="flex h-6.5 w-full min-w-0 items-center gap-1.5 rounded-md px-1.5 text-left text-2xs font-medium text-foreground hover:bg-sidebar-row-fill"
                            onClick={() => onSelect(file.fullPath, file.matches[0]?.line)}
                          >
                            <FileTypeIcon name={file.fileName} />
                            <span className="min-w-0 flex-1 truncate">{file.fileName}</span>
                            <span className="shrink-0 tabular-nums text-muted-foreground/65">
                              {file.matches.length}
                            </span>
                          </button>
                          <div className="space-y-0.5 pl-4">
                            {file.matches.map((hit, idx) => {
                              const before = hit.preview.slice(0, hit.matchStart);
                              const matched = hit.preview.slice(
                                hit.matchStart,
                                hit.matchStart + hit.matchLength,
                              );
                              const after = hit.preview.slice(
                                hit.matchStart + hit.matchLength,
                              );
                              return (
                                <button
                                  key={`${hit.line}:${hit.column}:${idx}`}
                                  type="button"
                                  role="treeitem"
                                  onClick={() => onSelect(file.fullPath, hit.line)}
                                  className="flex w-full min-w-0 items-baseline gap-1.5 rounded-md px-1.5 py-0.5 text-left font-mono text-3xs text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground"
                                >
                                  <span className="shrink-0 tabular-nums text-muted-foreground/55">
                                    :{hit.line}
                                  </span>
                                  <span className="min-w-0 truncate">
                                    {before}
                                    <mark className="rounded-xs bg-warning/35 text-foreground">
                                      {matched}
                                    </mark>
                                    {after}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                ) : state.searching && !state.hits.length ? (
                  loadingRow("sidePanel.fileTree.searching")
                ) : state.searchFailed ? (
                  <p className="px-3 py-6 text-center text-xs text-destructive">
                    {t("sidePanel.fileTree.searchFailed")}
                  </p>
                ) : (
                  <div className="py-0.5">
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
                        className="mx-1.5 flex h-7 w-[calc(100%-0.75rem)] min-w-0 items-center gap-1.5 rounded-lg px-2 text-xs soft-ring hover:bg-sidebar-row-fill focus-visible:soft-ring-active"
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
                  {inlineEdit &&
                    (inlineEdit.kind === "newFile" || inlineEdit.kind === "newFolder") &&
                    inlineEdit.parentDir === cwd &&
                    inlineInputRow(
                      0,
                      inlineEdit.kind === "newFile"
                        ? "sidePanel.fileTree.newFilePlaceholder"
                        : "sidePanel.fileTree.newFolderPlaceholder",
                    )}
                  {rows.map(({ entry, depth }) => {
                    const expanded = entry.isDir && state.expanded.has(entry.path),
                      name = splitFileName(entry.name),
                      isRenaming =
                        inlineEdit?.kind === "rename" && inlineEdit.entry.path === entry.path;

                    return (
                      <div key={entry.path}>
                        {isRenaming ? (
                          inlineInputRow(depth, "sidePanel.fileTree.renamePlaceholder")
                        ) : (
                          <ContextMenu>
                            <ContextMenuTrigger asChild>
                              <button
                                type="button"
                                role="treeitem"
                                data-path={entry.path}
                                data-tree-tooltip={entry.name}
                                aria-level={depth + 1}
                                aria-selected={entry.path === highlight}
                                aria-expanded={entry.isDir ? expanded : undefined}
                                className={
                                  "mx-1.5 flex h-7 w-[calc(100%-0.75rem)] min-w-0 items-center gap-1.5 rounded-lg pr-2 text-xs soft-ring focus-visible:soft-ring-active " +
                                  (entry.path === highlight
                                    ? "bg-sidebar-row-fill font-medium text-foreground"
                                    : "text-muted-foreground hover:bg-sidebar-row-fill/70 hover:text-foreground")
                                }
                                style={{ paddingLeft: 6 + depth * 12 }}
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
                                        "size-3 shrink-0 text-muted-foreground/55 transition-transform " +
                                        (expanded ? "rotate-90" : "")
                                      }
                                    />
                                    {expanded ? (
                                      <IconFolderOpen className="size-3.5 shrink-0 text-muted-foreground/80" />
                                    ) : (
                                      <IconFolder className="size-3.5 shrink-0 text-muted-foreground/80" />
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
                            </ContextMenuTrigger>
                            <ContextMenuContent className="w-44">
                              {entry.isDir && (
                                <>
                                  <ContextMenuItem
                                    onSelect={() =>
                                      void startCreate("newFile", entry.path, depth + 1)
                                    }
                                  >
                                    <IconFilePlus className="size-3.5 text-muted-foreground" />
                                    {t("sidePanel.fileTree.newFile")}
                                  </ContextMenuItem>
                                  <ContextMenuItem
                                    onSelect={() =>
                                      void startCreate("newFolder", entry.path, depth + 1)
                                    }
                                  >
                                    <IconFolderPlus className="size-3.5 text-muted-foreground" />
                                    {t("sidePanel.fileTree.newFolder")}
                                  </ContextMenuItem>
                                  <ContextMenuSeparator />
                                </>
                              )}
                              <ContextMenuItem
                                onSelect={() =>
                                  setInlineEdit({
                                    kind: "rename",
                                    entry,
                                    depth,
                                    value: entry.name,
                                  })
                                }
                              >
                                <IconPencil className="size-3.5 text-muted-foreground" />
                                {t("sidePanel.fileTree.rename")}
                              </ContextMenuItem>
                              {onCopyPath && (
                                <ContextMenuItem onSelect={() => onCopyPath(entry.path)}>
                                  <IconCopy className="size-3.5 text-muted-foreground" />
                                  {t("sidePanel.file.copyPath")}
                                </ContextMenuItem>
                              )}
                              {onRevealPath && (
                                <ContextMenuItem onSelect={() => onRevealPath(entry.path)}>
                                  <IconFolderOpen className="size-3.5 text-muted-foreground" />
                                  {revealLabel}
                                </ContextMenuItem>
                              )}
                              <ContextMenuSeparator />
                              <ContextMenuItem
                                className="text-destructive focus:text-destructive"
                                onSelect={() => setTrashTarget(entry)}
                              >
                                <IconTrash className="size-3.5" />
                                {t("sidePanel.fileTree.delete")}
                              </ContextMenuItem>
                            </ContextMenuContent>
                          </ContextMenu>
                        )}

                        {inlineEdit &&
                          (inlineEdit.kind === "newFile" ||
                            inlineEdit.kind === "newFolder") &&
                          inlineEdit.parentDir === entry.path &&
                          inlineInputRow(
                            depth + 1,
                            inlineEdit.kind === "newFile"
                              ? "sidePanel.fileTree.newFilePlaceholder"
                              : "sidePanel.fileTree.newFolderPlaceholder",
                          )}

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
                  {!rows.length && !inlineEdit && (
                    <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                      {t("sidePanel.fileTree.empty")}
                    </p>
                  )}
                </>
              )}
              {rowTooltip.tooltip}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent className="w-44">
            <ContextMenuItem onSelect={() => void startCreate("newFile", cwd, 0)}>
              <IconFilePlus className="size-3.5 text-muted-foreground" />
              {t("sidePanel.fileTree.newFile")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void startCreate("newFolder", cwd, 0)}>
              <IconFolderPlus className="size-3.5 text-muted-foreground" />
              {t("sidePanel.fileTree.newFolder")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => void tree?.refreshAll()}>
              <IconRefresh className="size-3.5 text-muted-foreground" />
              {t("sidePanel.file.refresh")}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      </aside>

      {/* 移入系统回收站轻量确认对话框（不永久删除） */}
      <Dialog
        open={trashTarget !== null}
        onOpenChange={(next) => {
          if (!next) setTrashTarget(null);
        }}
      >
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("sidePanel.fileTree.deleteTitle")}</DialogTitle>
            <DialogDescription>
              {t("sidePanel.fileTree.deleteDescription", {
                name: trashTarget?.name ?? "",
              })}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              variant="outline"
              size="sm"
              disabled={busyAction}
              onClick={() => setTrashTarget(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={busyAction}
              onClick={() => void confirmTrash()}
            >
              {t("sidePanel.fileTree.deleteConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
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
  contentQuery: "",
  contentResult: null as WorkspaceContentSearchResult | null,
  contentSearching: false,
  contentSearchFailed: false,
}));
