import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
} from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import {
  IconCopy,
  IconFilePlus,
  IconFolderOpen,
  IconFolderPlus,
  IconPencil,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconX,
} from "@tabler/icons-react";
import type { FileTree } from "@/stores/react/workbench";
import type {
  WorkspaceContentSearchResult,
  WorkspaceDirEntry,
  WorkspaceSearchHit,
} from "@/services/workspace-files.service";
import { useActivated } from "@/composables/react/useActivated";
import { useApplication } from "@/composables/react/useApplication";
import { useShell } from "@/composables/react/useShell";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useFileActions } from "@/composables/react/useFileActions";
import { revealInFileManagerKey } from "@/lib/reveal-label";
import { createColumnResize } from "@/lib/column-resize";
import { cn } from "@/lib/utils";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Spinner } from "../ui/Spinner";
import { ColResizeHandle } from "../ui/ColResizeHandle";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/Tooltip";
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
import { FileTypeIcon } from "./FileTypeIcon";
import { FileMark, FileName, FolderMark, TreeRow, treeIndent } from "./TreeRow";
import { Placeholder } from "../ui/Placeholder";
import { LoadingRow } from "../ui/LoadingRow";

// 与更改文件列表同一组几何：偏好宽度 150–480，内容区至少保留 240；拖过 120 才收起。
const TREE_MIN_WIDTH = 150,
  TREE_MAX_WIDTH = 480,
  TREE_CONTENT_RESERVE = 240,
  TREE_AUTO_HIDE_WIDTH = TREE_MIN_WIDTH + TREE_CONTENT_RESERVE,
  TREE_COLLAPSE_THRESHOLD = 120,
  TREE_DEFAULT_WIDTH = 240;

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
  position,
  selected,
  highlight,
  visible,
  searchRequest,
  onSelect,
  onPickFolder,
}: {
  cwd: string;
  open: boolean;
  position: "left" | "right";
  selected: string;
  /** 树内当前高亮，可能是点中的文件夹，由文件面板持有。 */
  highlight: string;
  visible: boolean;
  searchRequest: { prefix: string; seq: number };
  onSelect(path: string, line?: number): void;
  onPickFolder(path: string): void;
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    { copyPath, reveal } = useFileActions(),
    workbench = app.workbench!,
    activated = useActivated(visible),
    [tree, setTree] = useState<FileTree | null>(null),
    [query, setQuery] = useState(""),
    [caseSensitive, setCaseSensitive] = useState(false),
    [inlineEdit, setInlineEdit] = useState<InlineEditState | null>(null),
    [trashTarget, setTrashTarget] = useState<WorkspaceDirEntry | null>(null),
    [busyAction, setBusyAction] = useState(false),
    host = useRef<HTMLDivElement>(null),
    filterInputRef = useRef<HTMLInputElement>(null),
    inlineInputRef = useRef<HTMLInputElement>(null),
    hasSearchedRef = useRef(false),
    [panelWidth, setPanelWidth] = useState(0),
    size = useStore(workbench.store, (s) => s.treeWidth),
    rowTooltip = useTreeRowTooltip();

  // 对齐 Claude Desktop：以 `?` 开头自动切入工作区全文内容搜索，否则做文件名模糊筛选
  const isContentMode = query.startsWith("?");
  const effectiveQuery = isContentMode ? query.slice(1).trim() : query.trim();

  // 响应 ⇧⌘F 外部聚焦并预填 `?`
  useEffect(() => {
    if (!searchRequest.seq) return;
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

  // 树宽要在父容器宽度内让出内容区，只能在父容器可见（宽度非 0）时测量。
  useEffect(() => {
    const parent = host.current?.parentElement;
    if (!parent || !visible) return;
    const measure = () => {
      if (parent.clientWidth > 0) setPanelWidth(parent.clientWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [visible]);

  const max =
      panelWidth > 0
        ? Math.max(TREE_MIN_WIDTH, Math.min(TREE_MAX_WIDTH, panelWidth - TREE_CONTENT_RESERVE))
        : TREE_MAX_WIDTH,
    rendered = Math.min(size, max);
  const latest = useRef({ rendered, max });
  latest.current = { rendered, max };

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
        const { path } = inlineEdit.entry;
        // 打开着的标签跟到新路径，没保存的改动一起过去
        await panels.renameFile(path, () => tree.rename(path, joinDir(parent, name)));
        app.foundation.notices.showNotice("success", t("sidePanel.fileTree.renamed"));
      }
      setInlineEdit(null);
    } catch {
      app.foundation.notices.showNotice("error", t("sidePanel.fileTree.operationFailed"));
    } finally {
      setBusyAction(false);
    }
  }, [inlineEdit, tree, busyAction, app, panels, t, onSelect, cwd]);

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

  const isBusySearching = isContentMode ? state.contentSearching : state.searching;
  const inlineInputRow = (depth: number, placeholderKey: string) => (
    <div className="my-0.5 pr-1.5" style={{ paddingLeft: treeIndent(depth) }}>
      <Input
        ref={inlineInputRef}
        size="sm"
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
      />
    </div>
  );

  return (
    <div
      ref={host}
      data-file-tree-position={position}
      className={cn(
        "row-start-2 overflow-hidden transition-[width] duration-[var(--sidebar-layout-motion-duration)] ease-[var(--sidebar-layout-motion-ease)] motion-reduce:transition-none",
        position === "left" ? "col-start-1" : "col-start-3",
      )}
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
          <div className="relative">
            <span className="pointer-events-none absolute left-2.5 top-1/2 flex -translate-y-1/2 text-muted-foreground">
              {isBusySearching ? <Spinner /> : <IconSearch className="size-3.5" />}
            </span>
            <Input
              ref={filterInputRef}
              size="sm"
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
              className={cn("pl-8", (isContentMode || query) && "pr-14")}
            />
            <div className="absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-0.5">
              {isContentMode && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant={caseSensitive ? "secondary" : "ghost"}
                      size="xs"
                      aria-pressed={caseSensitive}
                      aria-label={t("sidePanel.fileTree.caseSensitive")}
                      className="px-1 font-mono"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setCaseSensitive((v) => !v)}
                    >
                      Aa
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    {t("sidePanel.fileTree.caseSensitive")}
                  </TooltipContent>
                </Tooltip>
              )}
              {query && (
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("sidePanel.browser.find.close")}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setQuery("")}
                >
                  <IconX />
                </Button>
              )}
            </div>
          </div>
        </div>

        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              ref={rowTooltip.container}
              role="tree"
              className="relative min-h-0 flex-1 overflow-auto px-1.5 py-1"
              {...rowTooltip.handlers}
            >
              {effectiveQuery ? (
                isContentMode ? (
                  state.contentSearching && !state.contentResult?.files.length ? (
                    <LoadingRow label={t("sidePanel.fileTree.searching")} />
                  ) : state.contentSearchFailed ? (
                    <Placeholder plain tone="destructive">
                      {t("sidePanel.fileTree.searchFailed")}
                    </Placeholder>
                  ) : !state.contentResult?.files.length ? (
                    <Placeholder plain>
                      {t("sidePanel.fileTree.noContentResults")}
                    </Placeholder>
                  ) : (
                    <div className="space-y-1">
                      {state.contentResult.files.map((file) => (
                        <div key={file.fullPath}>
                          <TreeRow
                            data-tree-tooltip={file.path}
                            onClick={() => onSelect(file.fullPath, file.matches[0]?.line)}
                          >
                            <FileTypeIcon name={file.fileName} />
                            <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                              {file.fileName}
                            </span>
                            <span className="shrink-0 tabular-nums text-muted-foreground">
                              {file.matches.length}
                            </span>
                          </TreeRow>
                          <div>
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
                                <TreeRow
                                  key={`${hit.line}:${hit.column}:${idx}`}
                                  dense
                                  role="treeitem"
                                  onClick={() => onSelect(file.fullPath, hit.line)}
                                >
                                  <span className="shrink-0 tabular-nums text-tertiary">
                                    :{hit.line}
                                  </span>
                                  <span className="min-w-0 truncate">
                                    {before}
                                    <mark className="rounded-xs bg-warning/35 text-foreground">
                                      {matched}
                                    </mark>
                                    {after}
                                  </span>
                                </TreeRow>
                              );
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  )
                ) : state.searching && !state.hits.length ? (
                  <LoadingRow label={t("sidePanel.fileTree.searching")} />
                ) : state.searchFailed ? (
                  <Placeholder plain tone="destructive">
                    {t("sidePanel.fileTree.searchFailed")}
                  </Placeholder>
                ) : (
                  <div>
                    {!state.hits.length && (
                      <Placeholder plain>
                        {t("sidePanel.fileTree.noResults")}
                      </Placeholder>
                    )}
                    {state.hits.map((hit) => (
                      <TreeRow
                        key={hit.fullPath}
                        role="treeitem"
                        data-tree-tooltip={hit.path}
                        onClick={() => onSelect(hit.fullPath)}
                      >
                        <FileTypeIcon name={hit.fileName} />
                        <span className="min-w-0 truncate">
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
                      </TreeRow>
                    ))}
                  </div>
                )
              ) : state.loading.has(cwd) && !rows.length ? (
                <LoadingRow label={t("sidePanel.fileTree.loading")} />
              ) : state.failed.has(cwd) ? (
                <Placeholder plain tone="destructive">
                  {t("sidePanel.fileTree.loadFailed")}
                </Placeholder>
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
                      isRenaming =
                        inlineEdit?.kind === "rename" && inlineEdit.entry.path === entry.path;

                    return (
                      <div key={entry.path}>
                        {isRenaming ? (
                          inlineInputRow(depth, "sidePanel.fileTree.renamePlaceholder")
                        ) : (
                          <ContextMenu>
                            <ContextMenuTrigger asChild>
                              <TreeRow
                                depth={depth}
                                selected={entry.path === highlight}
                                role="treeitem"
                                data-path={entry.path}
                                data-tree-tooltip={entry.name}
                                aria-level={depth + 1}
                                aria-selected={entry.path === highlight}
                                aria-expanded={entry.isDir ? expanded : undefined}
                                onClick={() => {
                                  if (!entry.isDir) return onSelect(entry.path);
                                  onPickFolder(entry.path);
                                  void tree?.toggle(entry.path);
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
                                  <FolderMark expanded={expanded} />
                                ) : (
                                  <FileMark name={entry.name} />
                                )}
                                <FileName name={entry.name} />
                                {expanded && state.loading.has(entry.path) && (
                                  <Spinner />
                                )}
                              </TreeRow>
                            </ContextMenuTrigger>
                            <ContextMenuContent>
                              {entry.isDir && (
                                <>
                                  <ContextMenuItem
                                    onSelect={() =>
                                      void startCreate("newFile", entry.path, depth + 1)
                                    }
                                  >
                                    <IconFilePlus />
                                    {t("sidePanel.fileTree.newFile")}
                                  </ContextMenuItem>
                                  <ContextMenuItem
                                    onSelect={() =>
                                      void startCreate("newFolder", entry.path, depth + 1)
                                    }
                                  >
                                    <IconFolderPlus />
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
                                <IconPencil />
                                {t("sidePanel.fileTree.rename")}
                              </ContextMenuItem>
                              <ContextMenuItem onSelect={() => void copyPath(entry.path)}>
                                <IconCopy />
                                {t("sidePanel.file.copyPath")}
                              </ContextMenuItem>
                              <ContextMenuItem onSelect={() => void reveal(entry.path)}>
                                <IconFolderOpen />
                                {t(revealInFileManagerKey())}
                              </ContextMenuItem>
                              <ContextMenuSeparator />
                              <ContextMenuItem
                                variant="destructive"
                                onSelect={() => setTrashTarget(entry)}
                              >
                                <IconTrash />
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
                            className="py-1 pr-2 text-xs text-destructive"
                            style={{ paddingLeft: treeIndent(depth + 1) }}
                          >
                            {t("sidePanel.fileTree.loadFailed")}
                          </p>
                        )}
                      </div>
                    );
                  })}
                  {!rows.length && !inlineEdit && (
                    <Placeholder plain>
                      {t("sidePanel.fileTree.empty")}
                    </Placeholder>
                  )}
                </>
              )}
              {rowTooltip.tooltip}
            </div>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem onSelect={() => void startCreate("newFile", cwd, 0)}>
              <IconFilePlus />
              {t("sidePanel.fileTree.newFile")}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => void startCreate("newFolder", cwd, 0)}>
              <IconFolderPlus />
              {t("sidePanel.fileTree.newFolder")}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => void tree?.refreshAll()}>
              <IconRefresh />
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
        <DialogContent size="sm">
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
              size="lg"
              disabled={busyAction}
              onClick={() => setTrashTarget(null)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="destructive"
              size="lg"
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
