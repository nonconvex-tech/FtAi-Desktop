import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import {
  IconChevronRight,
  IconFolder,
  IconFolderOpen,
} from "@tabler/icons-react";
import { cn } from "@/lib/utils";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { isAuxiliaryChangePath } from "@/lib/change-view-options";
import { createColumnResize } from "@/lib/column-resize";
import { displayFilePath } from "@/lib/path-display";
import { reviewStatusTone, reviewTreeRows } from "@/lib/review-tree";
import { ColResizeHandle } from "../ui/ColResizeHandle";
import { Spinner } from "../ui/Spinner";
import { StatusDot } from "../ui/StatusDot";
import { FileTypeIcon } from "./FileTypeIcon";
import { LoadMoreSentinel } from "./LoadMoreSentinel";

// 与全量文件树同一组几何：偏好宽度 150–480，正文至少保留 240；拖过 120 才收起，
// 150~120 之间顶住下限不动，避免轻微越界误收起。
const MIN_WIDTH = 150,
  MAX_WIDTH = 480,
  CONTENT_RESERVE = 240,
  COLLAPSE_THRESHOLD = 120;

// 行内缩进：基础留白、每级目录缩进，以及文件行为对齐目录行文字而让出的箭头槽位（箭头 12 + 间距 6）。
const ROW_INDENT = 4,
  DEPTH_INDENT = 12,
  CHEVRON_SLOT = 18,
  FLAT_INDENT = 8;

/** 文件名拆成主体与扩展名：主体尾部省略，扩展名（文件类型）始终可见。 */
function FileName({ name }: { name: string }) {
  const dot = name.lastIndexOf("."),
    stem = dot <= 0 ? name : name.slice(0, dot),
    suffix = dot <= 0 ? "" : name.slice(dot);
  return (
    <span className="flex min-w-0 items-baseline">
      <span className="truncate">{stem}</span>
      {suffix && <span className="shrink-0">{suffix}</span>}
    </span>
  );
}

/** 文件状态字母（A/M/D…），颜色由状态决定；位置由调用处用 className 声明。 */
export function StatusCode({
  code,
  className,
}: {
  code: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "shrink-0 text-xs font-medium",
        reviewStatusTone(code),
        className,
      )}
    >
      {code}
    </span>
  );
}

/** 折叠组、目录与文件头共用的展开箭头。 */
export function ExpandChevron({ expanded }: { expanded: boolean }) {
  return (
    <IconChevronRight
      className={cn(
        "size-3 shrink-0 text-tertiary transition-transform",
        expanded && "rotate-90",
      )}
    />
  );
}

/** 面板内的加载提示行；上下留白由调用处声明。 */
export function LoadingRow({
  label,
  className,
}: {
  label: ReactNode;
  className?: string;
}) {
  return (
    <div
      role="status"
      className={cn(
        "flex items-center justify-center gap-2 text-xs text-muted-foreground",
        className,
      )}
    >
      <Spinner />
      {label}
    </div>
  );
}

/** 文件列表、目录树与折叠组头共用的行：容器提供左右留白，行自身占满宽度。 */
function TreeRow({
  highlighted = false,
  indent,
  ...props
}: Omit<ComponentPropsWithoutRef<"button">, "style"> & {
  highlighted?: boolean;
  indent: number;
}) {
  return (
    <button
      type="button"
      {...props}
      style={{ paddingLeft: indent }}
      className={cn(
        "flex h-7 w-full min-w-0 items-center gap-1.5 rounded-lg pr-2 text-xs focus-ring",
        highlighted
          ? "bg-sidebar-row-fill-strong font-medium text-foreground"
          : "text-muted-foreground hover:bg-sidebar-row-fill hover:text-foreground",
      )}
    />
  );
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
    visibleRef = useRef(visible);
  visibleRef.current = visible;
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
      return {
        primaryEntries: entries,
        auxiliaryEntries: [] as typeof entries,
      };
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
      return (
        <TreeRow
          key={entry.path}
          title={rel}
          data-path={entry.path}
          highlighted={entry.path === selectedPath}
          indent={FLAT_INDENT}
          onClick={() => onSelect(entry.path)}
        >
          <FileTypeIcon name={file} />
          <FileName name={file} />
          {parentDir && (
            <span className="min-w-0 flex-1 truncate text-right text-xs text-tertiary">
              {parentDir}
            </span>
          )}
          {entry.code && <StatusCode code={entry.code} className="ml-auto" />}
        </TreeRow>
      );
    });
  }

  function renderTreeList(rows: ReturnType<typeof reviewTreeRows>) {
    return rows.map((row) => {
      const expanded = row.directory && !collapsed.has(row.path);
      return (
        <TreeRow
          key={row.path}
          title={row.name}
          data-path={row.path}
          aria-expanded={row.directory ? expanded : undefined}
          highlighted={row.path === selectedPath}
          indent={
            ROW_INDENT +
            row.depth * DEPTH_INDENT +
            (row.directory ? 0 : CHEVRON_SLOT)
          }
          onClick={() => {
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
              <ExpandChevron expanded={expanded} />
              {expanded ? (
                <IconFolderOpen className="size-3.5 shrink-0 text-muted-foreground" />
              ) : (
                <IconFolder className="size-3.5 shrink-0 text-muted-foreground" />
              )}
            </>
          ) : (
            <FileTypeIcon name={row.name} />
          )}
          <FileName name={row.name} />
          {row.code ? (
            <StatusCode code={row.code} className="ml-auto" />
          ) : (
            row.directory && <StatusDot tone="info" className="ml-auto" />
          )}
        </TreeRow>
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
        <div ref={scroll} className="min-h-0 flex-1 overflow-auto px-1.5 py-1">
          {loading && !hasAny ? (
            <LoadingRow
              label={t("sidePanel.fileTree.loading")}
              className="py-6"
            />
          ) : (
            <>
              {groupByFolder
                ? renderTreeList(primaryRows)
                : renderFlatList(primaryEntries)}
              {auxiliaryEntries.length > 0 && (
                <div className="-mx-1.5 mt-1.5 border-t border-border/40 px-1.5 pt-1">
                  <TreeRow
                    aria-expanded={auxiliaryOpen}
                    indent={ROW_INDENT}
                    onClick={() => setAuxiliaryOpen((v) => !v)}
                  >
                    <ExpandChevron expanded={auxiliaryOpen} />
                    <span className="min-w-0 flex-1 truncate text-left">
                      {t("changes.compare.auxiliaryGroup")}
                    </span>
                    <span className="shrink-0 tabular-nums text-xs text-tertiary">
                      {n(auxiliaryEntries.length)}
                    </span>
                  </TreeRow>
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
