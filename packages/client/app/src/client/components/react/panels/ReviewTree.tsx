import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  IconChevronRight,
  IconFolder,
  IconFolderOpen,
  IconLoader2,
} from "@tabler/icons-react";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { createColumnResize } from "@/lib/column-resize";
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
 * 审阅面板内嵌的过滤文件树：只含当前审阅范围的变更文件及其祖先目录，
 * 默认全展开、不提供搜索。开合时外层宽度过渡、内层固定宽度，收起时内容不变形。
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
  onResize(width: number): void;
  onCollapse(): void;
  onSelect(path: string): void;
  onLoadMore(): void | Promise<void>;
}) {
  const { t } = useCoreMessages(),
    outer = useRef<HTMLDivElement>(null),
    scroll = useRef<HTMLDivElement>(null),
    [measuredWidth, setMeasuredWidth] = useState(0),
    [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set()),
    // 树内高亮与查看内容解耦：目录点击只移动高亮；外部选中变化时回同步
    [highlight, setHighlight] = useState(selectedPath),
    visibleRef = useRef(visible);
  visibleRef.current = visible;
  useEffect(() => setHighlight(selectedPath), [selectedPath]);
  useEffect(() => setCollapsed(new Set()), [cwd]);
  // 面板宽测量收归树自身：右栏随左栏动画改宽时只更新树宽上限，不触发 ReviewPanel 与 20 个 diff 重渲染。
  useEffect(() => {
    if (providedPanelWidth !== undefined) return;
    const parent = outer.current?.parentElement;
    if (!parent) return;
    // 仅经 ResizeObserver 在布局后异步读取宽度，避免显隐切换时同步读 clientWidth 触发强制重排。
    const observer = new ResizeObserver((entries) => {
      if (!visibleRef.current) return;
      const w = entries[0]?.contentRect.width ?? parent.clientWidth;
      if (w > 0) setMeasuredWidth(w);
    });
    observer.observe(parent);
    return () => observer.disconnect();
  }, [providedPanelWidth]);
  const panelWidth = providedPanelWidth ?? measuredWidth;
  // 面板宽度未测出时上限按 480，避免首帧先按下限渲染再跳宽
  const max =
      panelWidth > 0
        ? Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, panelWidth - CONTENT_RESERVE))
        : MAX_WIDTH,
    rendered = Math.min(width, max);
  const latest = useRef({ rendered, max, onResize, onCollapse });
  useLayoutEffect(() => {
    latest.current = { rendered, max, onResize, onCollapse };
  });
  const resize = useMemo(
    () =>
      createColumnResize({
        width: () => latest.current.rendered,
        min: () => MIN_WIDTH,
        max: () => latest.current.max,
        onResize: (value) => latest.current.onResize(value),
        collapseThreshold: () => COLLAPSE_THRESHOLD,
        onCollapse: () => latest.current.onCollapse(),
      }),
    [],
  );
  useEffect(() => () => resize.dispose(), [resize]);
  const rows = useMemo(
    () => reviewTreeRows(entries, cwd, collapsed),
    [entries, cwd, collapsed],
  );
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
          {loading && !rows.length ? (
            <div className="flex items-center justify-center gap-2 py-6 text-xs text-muted-foreground">
              <IconLoader2 className="size-3.5 animate-spin" />
              {t("sidePanel.fileTree.loading")}
            </div>
          ) : (
            <>
              {rows.map((row) => {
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
                      // 行左右各内缩 6px，与 03 单侧栏统一采用 8px 圆角透明轻遮罩，去掉旧版硬蓝内框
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
                      // 默认全展开，收起的目录做反向记录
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
                      // 过滤树里的目录必然在变更路径上，一律显示圆点
                      row.directory && (
                        <span className="ml-auto size-1.5 shrink-0 rounded-full bg-info/70" />
                      )
                    )}
                  </button>
                );
              })}
              {!rows.length && (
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
