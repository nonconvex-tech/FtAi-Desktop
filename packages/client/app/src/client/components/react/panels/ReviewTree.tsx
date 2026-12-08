import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  IconChevronRight,
  IconFolder,
  IconFolderOpen,
  IconLoader2,
} from "@tabler/icons-react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { isAuxiliaryChangePath } from "@/lib/change-view-options";
import { createColumnResize } from "@/lib/column-resize";
import { displayFilePath } from "@/lib/path-display";
import { reviewStatusTone, reviewTreeRows } from "@/lib/review-tree";
import { ColResizeHandle } from "../ui/ColResizeHandle";
import { FileTypeIcon } from "./FileTypeIcon";
import { LoadMoreSentinel } from "./LoadMoreSentinel";

// 与全量文件树同一组几何：偏好宽度 150–480，正文至少保留 240；拖过 120 才收起，
// 150~120 之间顶住下限不动，避免轻微越界误收起。
const MIN_WIDTH = 150,
  MAX_WIDTH = 480,
  CONTENT_RESERVE = 240,
  COLLAPSE_THRESHOLD = 120;

/** 文件名拆成主体与扩展名：主体尾部省略，扩展名（文件类型）始终可见。 */
function splitFileName(name: string) {
  const dot = name.lastIndexOf(".");
  return dot <= 0
    ? { stem: name, suffix: "" }
    : { stem: name.slice(0, dot), suffix: name.slice(dot) };
}

/**
 * 更改面板内嵌的文件列表/目录树：
 * - 支持「自动/左/右」停靠位置（手柄自动贴在内缘）；
 * - 支持按文件夹分组或扁平列表展示；
 * - 支持「分离测试与构建文件」将辅助文件归入底部折叠组。
 */
export const ReviewTree = memo(function ReviewTree({
  cwd,
  open,
  visible = true,
  entries,
  hasMore,
  loading,
  selectedPath,
  panelWidth: providedPanelWidth,
  width,
  position = "right",
  groupByFolder = true,
  separateGenerated = false,
  onResize,
  onCollapse,
  onSelect,
  onLoadMore,
}: {
  cwd: string;
  open: boolean;
  visible?: boolean;
  entries: readonly { path: string; code: string }[];
  hasMore: boolean;
  loading: boolean;
  selectedPath?: string;
  panelWidth?: number;
  width: number;
  position?: "left" | "right";
  groupByFolder?: boolean;
  separateGenerated?: boolean;
  onResize(width: number): void;
  onCollapse(): void;
  onSelect(path: string): void;
  onLoadMore(): void | Promise<void>;
}) {
  const { t, n } = useCoreMessages(),
    outer = useRef<HTMLDivElement>(null),
    scroll = useRef<HTMLDivElement>(null),
    [measuredWidth, setMeasuredWidth] = useState(0),
    [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set()),
    [auxiliaryOpen, setAuxiliaryOpen] = useState(false),
    // 树内高亮与查看内容解耦：目录点击只移动高亮；外部选中变化时回同步
    [highlight, setHighlight] = useState(selectedPath),
    visibleRef = useRef(visible);
  visibleRef.current = visible;
  useEffect(() => setHighlight(selectedPath), [selectedPath]);
  useEffect(() => setCollapsed(new Set()), [cwd]);
  useEffect(() => {
    if (providedPanelWidth !== undefined) return;
    const parent = outer.current?.parentElement;
    if (!parent) return;
    const observer = new ResizeObserver((items) => {
      if (!visibleRef.current) return;
      const w = items[0]?.contentRect.width ?? parent.clientWidth;
      if (w > 0) setMeasuredWidth(w);
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, [providedPanelWidth]);
  const panelWidth = providedPanelWidth ?? measuredWidth;
  const max =
      panelWidth > 0
        ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, panelWidth - CONTENT_RESERVE))
        : MAX_WIDTH,
    rendered = Math.min(width, max);
  const handleEdge: "left" | "right" = position === "left" ? "right" : "left";
  const latest = useRef({ rendered, max, handleEdge, onResize, onCollapse });
  useLayoutEffect(() => {
    latest.current = { rendered, max, handleEdge, onResize, onCollapse };
  });
  const resize = useMemo(
    () =>
      createColumnResize({
        width: () => latest.current.rendered,
        min: () => MIN_WIDTH,
        max: () => latest.current.max,
        edge: () => latest.current.handleEdge,
        onResize: (value) => latest.current.onResize(value),
        collapseThreshold: () => COLLAPSE_THRESHOLD,
        onCollapse: () => latest.current.onCollapse(),
      }),
    [],
  );
  useEffect(() => () => resize.dispose(), [resize]);

  const { primaryEntries, auxiliaryEntries } = useMemo(() => {
    if (!separateGenerated) {
      return { primaryEntries: entries, auxiliaryEntries: [] as typeof entries };
    }
    const primary: { path: string; code: string }[] = [];
    const auxiliary: { path: string; code: string }[] = [];
    for (const item of entries) {
      const rel = displayFilePath(item.path, { cwd });
      if (isAuxiliaryChangePath(rel)) auxiliary.push(item);
      else primary.push(item);
    }
    return { primaryEntries: primary, auxiliaryEntries: auxiliary };
  }, [entries, separateGenerated, cwd]);

  const primaryRows = useMemo(
    () => (groupByFolder ? reviewTreeRows(primaryEntries, cwd, collapsed) : []),
    [primaryEntries, cwd, collapsed, groupByFolder],
  );
  const auxiliaryRows = useMemo(
    () =>
      groupByFolder && auxiliaryEntries.length
        ? reviewTreeRows(auxiliaryEntries, cwd, collapsed)
        : [],
    [auxiliaryEntries, cwd, collapsed, groupByFolder],
  );

  function renderFlatList(list: readonly { path: string; code: string }[]) {
    return list.map((entry) => {
      const rel = displayFilePath(entry.path, { cwd });
      const parts = rel.split("/");
      const file = parts.pop() ?? rel;
      const parentDir = parts.join("/");
      const name = splitFileName(file);
      return (
        <button
          key={entry.path}
          type="button"
          title={rel}
          data-path={entry.path}
          className={
            "mx-1.5 flex h-7 w-[calc(100%-0.75rem)] min-w-0 items-center gap-1.5 rounded-lg px-2 text-xs soft-ring focus-visible:soft-ring-active " +
            (entry.path === highlight
              ? "bg-sidebar-row-fill-strong font-medium text-foreground"
              : "text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground")
          }
          onClick={() => {
            setHighlight(entry.path);
            onSelect(entry.path);
          }}
        >
          <FileTypeIcon name={file} />
          <span className="min-w-0 truncate">{name.stem}</span>
          {name.suffix && (
            <span className="-ml-1.5 shrink-0">{name.suffix}</span>
          )}
          {parentDir && (
            <span className="min-w-0 flex-1 truncate text-right text-3xs text-muted-foreground/55">
              {parentDir}
            </span>
          )}
          {entry.code && (
            <span
              className={
                "ml-auto shrink-0 pl-1 text-2xs font-medium " +
                reviewStatusTone(entry.code)
              }
            >
              {entry.code}
            </span>
          )}
        </button>
      );
    });
  }

  function renderTreeList(rows: ReturnType<typeof reviewTreeRows>) {
    return rows.map((row) => {
      const name = splitFileName(row.name),
        expanded = row.directory && !collapsed.has(row.path);
      return (
        <button
          key={row.path}
          type="button"
          title={row.name}
          data-path={row.path}
          aria-expanded={row.directory ? expanded : undefined}
          className={
            "mx-1.5 flex h-7 w-[calc(100%-0.75rem)] min-w-0 items-center gap-1.5 rounded-lg pr-2 text-xs soft-ring focus-visible:soft-ring-active " +
            (row.path === highlight
              ? "bg-sidebar-row-fill-strong font-medium text-foreground"
              : "text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground")
          }
          style={{ paddingLeft: 4 + row.depth * 12 }}
          onClick={() => {
            setHighlight(row.path);
            if (!row.directory) {
              onSelect(row.path);
              return;
            }
            setCollapsed((current) => {
              const next = new Set(current);
              if (!next.delete(row.path)) next.add(row.path);
              return next;
            });
          }}
        >
          {row.directory ? (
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
              <FileTypeIcon name={row.name} />
            </>
          )}
          <span className="min-w-0 truncate">{name.stem}</span>
          {name.suffix && (
            <span className="-ml-1.5 shrink-0">{name.suffix}</span>
          )}
          {row.code ? (
            <span
              className={
                "ml-auto shrink-0 pl-1.5 text-2xs font-medium " +
                reviewStatusTone(row.code)
              }
            >
              {row.code}
            </span>
          ) : (
            row.directory && (
              <span className="ml-auto size-1.5 shrink-0 rounded-full bg-info/70" />
            )
          )}
        </button>
      );
    });
  }

  const hasAny = entries.length > 0;
  return (
    <div
      ref={outer}
      className="shrink-0 overflow-hidden transition-[width] duration-[var(--sidebar-layout-motion-duration)] ease-[var(--sidebar-layout-motion-ease)] motion-reduce:transition-none"
      style={{ width: open ? rendered : 0 }}
    >
      <div
        className="relative flex h-full min-h-0 flex-col"
        style={{ width: rendered }}
      >
        <ColResizeHandle
          edge={handleEdge}
          tooltip={t("sidePanel.fileTree.resize")}
          onPointerDown={resize.startResize}
          onPointerMove={resize.resize}
          onPointerUp={resize.finishResize}
          onPointerCancel={resize.finishResize}
        />
        <div
          ref={scroll}
          className="min-h-0 flex-1 overflow-auto py-1"
        >
          {loading && !hasAny ? (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
              <IconLoader2 className="size-3.5 animate-spin" />
              {t("sidePanel.fileTree.loading")}
            </div>
          ) : (
            <>
              {groupByFolder ? renderTreeList(primaryRows) : renderFlatList(primaryEntries)}
              {auxiliaryEntries.length > 0 && (
                <div className="mt-1.5 border-t border-border/40 pt-1">
                  <button
                    type="button"
                    aria-expanded={auxiliaryOpen}
                    className="mx-1.5 flex h-6.5 w-[calc(100%-0.75rem)] items-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground/80 hover:bg-sidebar-row-fill hover:text-foreground"
                    onClick={() => setAuxiliaryOpen((v) => !v)}
                  >
                    <IconChevronRight
                      className={
                        "size-3 shrink-0 transition-transform " +
                        (auxiliaryOpen ? "rotate-90" : "")
                      }
                    />
                    <span className="min-w-0 flex-1 truncate text-left">
                      {t("changes.compare.auxiliaryGroup")}
                    </span>
                    <span className="shrink-0 tabular-nums text-3xs text-muted-foreground/60">
                      {n(auxiliaryEntries.length)}
                    </span>
                  </button>
                  {auxiliaryOpen &&
                    (groupByFolder
                      ? renderTreeList(auxiliaryRows)
                      : renderFlatList(auxiliaryEntries))}
                </div>
              )}
              {!hasAny && (
                <p className="px-3 py-6 text-center text-xs text-muted-foreground">
                  {t("sidePanel.fileTree.noChanges")}
                </p>
              )}
              {hasMore && (
                <LoadMoreSentinel
                  root={scroll}
                  rootMargin="0px 0px 120px 0px"
                  loading={loading}
                  label={t("sidePanel.fileTree.loading")}
                  canLoadMore={() => hasMore && !loading}
                  onLoadMore={onLoadMore}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
});
