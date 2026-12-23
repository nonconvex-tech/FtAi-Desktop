import { memo, useMemo, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { isAuxiliaryChangePath } from "@/lib/change-view-options";
import { displayFilePath } from "@/lib/path-display";
import { reviewStatusTone, reviewTreeRows } from "@/lib/review-tree";
import { Placeholder } from "../ui/Placeholder";
import { LoadingRow } from "../ui/LoadingRow";
import { StatusDot } from "../ui/StatusDot";
import { FileTypeIcon } from "./FileTypeIcon";
import { ExpandChevron, FileMark, FileName, FolderMark, TreeRow } from "./TreeRow";
import { LoadMoreSentinel } from "./LoadMoreSentinel";
import { TreeColumn } from "./TreeColumn";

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
  position = "right",
  groupByFolder = true,
  separateGenerated = false,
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
  position?: "left" | "right";
  groupByFolder?: boolean;
  separateGenerated?: boolean;
  onCollapse(): void;
  onSelect(path: string): void;
  onLoadMore(): void | Promise<void>;
}) {
  const { t, n } = useCoreMessages(),
    scroll = useRef<HTMLDivElement>(null),
    [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set()),
    [auxiliaryOpen, setAuxiliaryOpen] = useState(false);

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
          selected={entry.path === selectedPath}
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
          depth={row.depth}
          selected={row.path === selectedPath}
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
          {row.directory ? <FolderMark expanded={expanded} /> : <FileMark name={row.name} />}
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
    <TreeColumn open={open} side={position} visible={visible} onCollapse={onCollapse}>
      {() => (
        <div ref={scroll} className="min-h-0 flex-1 overflow-auto px-1.5 py-1">
          {loading && !hasAny ? (
            <LoadingRow label={t("sidePanel.fileTree.loading")} />
          ) : (
            <>
              {groupByFolder
                ? renderTreeList(primaryRows)
                : renderFlatList(primaryEntries)}
              {auxiliaryEntries.length > 0 && (
                <div className="-mx-1.5 mt-1.5 border-t border-border/40 px-1.5 pt-1">
                  <TreeRow
                    aria-expanded={auxiliaryOpen}
                    depth={0}
                    onClick={() => setAuxiliaryOpen((v) => !v)}
                  >
                    <ExpandChevron expanded={auxiliaryOpen} />
                    <span className="min-w-0 flex-1 truncate">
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
                <Placeholder plain>
                  {t("sidePanel.fileTree.noChanges")}
                </Placeholder>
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
      )}
    </TreeColumn>
  );
});
