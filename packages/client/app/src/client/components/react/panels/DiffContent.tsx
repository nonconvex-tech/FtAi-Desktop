import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import {
  IconChevronsDown,
  IconChevronsUp,
  IconPlus,
  IconSelector,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { quoteRangeAnchorRect } from "@/lib/chat-quote-menu";
import {
  diffSelectionLines,
  stableTextIdentity,
  reviewCommentsConflict,
  reviewCommentsForReviewView,
  normalizeReviewDiffSelection,
  snapshotReviewDiffSelection,
  reviewCommentSideForDiffKind,
  type ReviewCommentTarget,
} from "@/lib/review-comment";
import {
  collapseUnchangedRows,
  createDisplayDiff,
  MAX_DIFF_PARSE_CHARS,
  parseUnifiedDiff,
  type ParsedDiffLine,
} from "@/lib/change-display";
import type { SyntaxToken } from "@/lib/syntax-highlight";
import type { ReviewComment } from "@/types";
import { wordSegments, mergeSegments } from "@/composables/react/diff";
import { Markdown } from "../chat/Markdown";
import { ContextMenuSeparator } from "../ui/ContextMenu";
import { Button } from "../ui/Button";
import { CodeSelectionArea, type CodeSelection } from "./CodeSelectionArea";
import { NewComment, SavedComment } from "./ReviewComments";

/** 正在写的评论和它占的行：`from` 到 `to` 高亮，卡片挂在 `to` 下面，加号停在 `endpoint`（拖动或点击的终点）。 */
interface Writing {
  target: ReviewCommentTarget;
  from: number;
  to: number;
  endpoint: number;
}

function elementOf(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}
/**
 * 跨挂载复用的 diff 派生结果，最近用过的若干份。审阅面板按视口窗口化，文件滚出视口就卸载，
 * 滚回来时不必在渲染里重算全文 diff、解析与着色。查找按字段比较，同一份内容通常是同一个字符串对象，比较几乎不花时间。
 */
const DIFF_CACHE_LIMIT = 16;
function lruCache<K extends Record<string, unknown>, V>() {
  const entries: { key: K; value: V }[] = [];
  const matches = (a: K, b: K) => Object.keys(a).every((field) => a[field] === b[field]);
  return {
    get(key: K): V | undefined {
      const index = entries.findIndex((entry) => matches(entry.key, key));
      if (index < 0) return undefined;
      const [entry] = entries.splice(index, 1);
      entries.unshift(entry!);
      return entry!.value;
    },
    set(key: K, value: V) {
      entries.unshift({ key, value });
      entries.length = Math.min(entries.length, DIFF_CACHE_LIMIT);
    },
  };
}
const displayCache = lruCache<{ path: string; before: string | null; after: string | null; diff: string; whitespace: boolean; complete: boolean }, { display: string; parsed: ParsedDiffLine[] }>();
const syntaxCache = lruCache<{ path: string; text: string }, SyntaxToken[][]>();

/** diff 逐行着色：行里混排新旧两侧，只能每行独立高亮。 */
function useSyntax(path: string, lines: readonly string[], enabled: boolean) {
  // 同一份内容着色过就同步取回，不先画一遍无着色再整表重画。
  const text = useMemo(() => (enabled ? lines.join("\n") : ""), [lines, enabled]);
  const cached = enabled ? syntaxCache.get({ path, text }) : undefined;
  const [tokens, setTokens] = useState<{ text: string; value: SyntaxToken[][] | null } | null>(null);
  useEffect(() => {
    let active = true;
    if (!enabled || syntaxCache.get({ path, text })) return;
    void import("@/lib/syntax-highlight")
      .then((m) => m.tokenizeLines([...lines], m.languageForPath(path) ?? ""))
      .then((value) => {
        if (value) syntaxCache.set({ path, text }, value);
        if (active) setTokens({ text, value });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [path, lines, text, enabled]);
  return cached ?? (tokens?.text === text ? tokens.value : null);
}

// 行数过多时跳过语法着色，避免阻塞
const DIFF_SYNTAX_MAX_ROWS = 2000;
/** 单文件 Diff 超过 200 行且存在真实视口高度时启用视口行级虚拟滚动，无布局环境（clientHeight === 0）自动降级全量挂载。 */
const DIFF_VIRTUAL_THRESHOLD = 200;
const DIFF_ESTIMATED_ROW_HEIGHT = 18;
const DIFF_OVERSCAN_ROWS = 30;
const DIFF_WINDOW_STRIDE = 10;
const DIFF_INITIAL_ROWS = 100;

function initialDiffWindow(rowCount: number) {
  if (rowCount <= DIFF_VIRTUAL_THRESHOLD) return null;
  return { startIndex: 0, endIndex: Math.min(rowCount, DIFF_INITIAL_ROWS) };
}

function findVerticalScrollContainer(el: HTMLElement): HTMLElement | null {
  const reviewScroll = el.closest<HTMLElement>("[data-review-scroll]");
  if (reviewScroll) return reviewScroll;
  let node: HTMLElement | null = el.parentElement;
  while (node && node !== document.documentElement) {
    const overflowY = getComputedStyle(node).overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      node.clientHeight > 0
    ) {
      return node;
    }
    node = node.parentElement;
  }
  if (el.clientHeight > 0) {
    const overflowY = getComputedStyle(el).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return el;
  }
  return null;
}

function computeDiffWindow(
  root: HTMLElement,
  container: HTMLElement,
  rowCount: number,
): { startIndex: number; endIndex: number } | null {
  if (rowCount <= DIFF_VIRTUAL_THRESHOLD) return null;
  const viewportHeight = container.clientHeight;
  if (viewportHeight <= 0) return null;
  const containerRect = container.getBoundingClientRect();
  const rootRect = root.getBoundingClientRect();
  const visibleTop =
    container === root
      ? container.scrollTop
      : containerRect.height > 0 && rootRect.height > 0
        ? containerRect.top - rootRect.top
        : container.scrollTop;
  const clampedTop = Math.max(0, visibleTop);
  const firstVisible = Math.min(
    rowCount,
    Math.floor(clampedTop / DIFF_ESTIMATED_ROW_HEIGHT),
  );
  const visibleCount = Math.ceil(viewportHeight / DIFF_ESTIMATED_ROW_HEIGHT);
  const rawStart = Math.max(0, firstVisible - DIFF_OVERSCAN_ROWS);
  const rawEnd = Math.min(
    rowCount,
    firstVisible + visibleCount + DIFF_OVERSCAN_ROWS,
  );
  const startIndex =
    Math.floor(rawStart / DIFF_WINDOW_STRIDE) * DIFF_WINDOW_STRIDE;
  const endIndex = Math.min(
    rowCount,
    Math.max(
      startIndex + DIFF_WINDOW_STRIDE,
      Math.ceil(rawEnd / DIFF_WINDOW_STRIDE) * DIFF_WINDOW_STRIDE,
    ),
  );
  return { startIndex, endIndex };
}

/** 增删底色与选中色二选一：普通类优先级高于工具类，两者同挂会盖掉选中色；增删行另有左侧 4px 状态色竖条。 */
function diffRowClass(row: ParsedDiffLine, selected: boolean) {
  if (row.kind === "add")
    return `relative ${selected ? "bg-primary/15" : "review-diff-line-add"} before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-success`;
  if (row.kind === "remove")
    return `relative ${selected ? "bg-primary/15" : "review-diff-line-remove"} before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-destructive`;
  return selected ? "bg-primary/15 text-foreground/85" : "text-foreground/85";
}

/** 评论挂在它结束行之后；左侧评论按旧文件行号，右侧按新文件行号。 */
function commentEndsAt(comment: ReviewComment, row: ParsedDiffLine) {
  return comment.endLine === (comment.side === "left" ? row.oldLine : row.newLine);
}

function lineNumberClass(row: ParsedDiffLine) {
  if (row.kind === "add") return "text-success";
  if (row.kind === "remove") return "text-destructive";
  return "text-tertiary";
}

// 复用的加号图标与行内评论按钮样式：仅在当前悬停/聚焦/选区终点行按需挂载单个按钮，避免数千行常驻隐藏按钮与重复 i18n 插值。
const DIFF_PLUS_ICON = <IconPlus aria-hidden="true" />;
const DIFF_ADD_BUTTON_BASE = "absolute right-2 -top-[3px] z-10 touch-none";

const DiffRowItem = memo(function DiffRowItem({
  index,
  row,
  segments,
  formattedLine,
  gutterStyle,
  wordWrap,
  inRange,
  addLineLabel,
  rowComments,
  writing,
  ownerId,
  searchQuery,
  onStartDrag,
  onKeyboardPick,
  onCloseComment,
}: {
  index: number;
  row: ParsedDiffLine;
  segments: readonly { text: string; className: string; changed: boolean }[];
  formattedLine: string;
  gutterStyle: CSSProperties;
  wordWrap: boolean;
  inRange: boolean;
  addLineLabel: string | null;
  rowComments: readonly ReviewComment[] | undefined;
  /** 新评论写在这一行下面时才有 */
  writing: ReviewCommentTarget | null;
  ownerId: string;
  searchQuery: string;
  onStartDrag(event: ReactPointerEvent<HTMLElement>, index: number): void;
  onKeyboardPick(index: number): void;
  onCloseComment(): void;
}) {
  return (
    <div>
      <div
        data-review-row={index}
        className={
          "flex items-baseline " +
          (wordWrap ? "w-full min-w-0 " : "w-full min-w-max ") +
          diffRowClass(row, inRange)
        }
      >
        {/* 单列 gutter：删除行显示旧文件行号，其余显示当前文件行号；悬停/聚焦或拖拽终点时按需覆盖单个评论入口 */}
        <span
          className="relative shrink-0 select-none self-stretch border-r border-border/60 text-right text-xs tabular-nums"
          style={gutterStyle}
        >
          <span className={"block pr-2 " + lineNumberClass(row)}>
            {formattedLine}
          </span>
          {addLineLabel !== null && (
            <Button
              size="icon-xs"
              className={DIFF_ADD_BUTTON_BASE}
              aria-label={addLineLabel}
              onPointerDown={(e) => onStartDrag(e, index)}
              onClick={(event) => {
                if (event.detail === 0) onKeyboardPick(index);
              }}
            >
              {DIFF_PLUS_ICON}
            </Button>
          )}
        </span>
        <code
          className={
            "text-selectable pl-2 pr-4 " +
            (wordWrap
              ? "min-w-0 flex-1 whitespace-pre-wrap break-words"
              : "shrink-0 whitespace-pre")
          }
        >
          {searchQuery
            ? renderDiffLineText(row.text, segments, row.kind, searchQuery)
            : segments.map((segment, i) =>
                !segment.className && !segment.changed ? (
                  segment.text
                ) : (
                  <span
                    key={i}
                    className={
                      segment.className +
                      (segment.changed
                        ? row.kind === "add"
                          ? " review-diff-word-add"
                          : " review-diff-word-remove"
                        : "")
                    }
                  >
                    {segment.text}
                  </span>
                ),
              )}
        </code>
      </div>
      {rowComments?.map((comment) => (
        <SavedComment key={comment.id} ownerId={ownerId} comment={comment} />
      ))}
      {writing && (
        <NewComment
          key={writing.contextIdentity}
          ownerId={ownerId}
          target={writing}
          onClose={onCloseComment}
        />
      )}
    </div>
  );
});

const DiffRows = memo(function DiffRows({
  rows,
  mergedRows,
  formattedLines,
  commentsByIndex,
  startIndex,
  endIndex,
  wordWrap,
  loadFullFiles,
  digits,
  ownerId,
  activeStart,
  activeEnd,
  endpoint,
  hasDragRange,
  writing,
  searchQuery,
  onExpandFold,
  onStartDrag,
  onKeyboardPick,
  onCloseComment,
}: {
  rows: readonly ParsedDiffLine[];
  mergedRows: readonly (readonly { text: string; className: string; changed: boolean }[])[];
  formattedLines: readonly string[];
  commentsByIndex: ReadonlyMap<number, ReviewComment[]>;
  startIndex: number;
  endIndex: number;
  wordWrap: boolean;
  loadFullFiles: boolean;
  digits: number;
  ownerId: string;
  activeStart: number;
  activeEnd: number;
  endpoint: number | undefined;
  hasDragRange: boolean;
  writing: Writing | null;
  searchQuery: string;
  onExpandFold(foldId: string): void;
  onStartDrag(event: ReactPointerEvent<HTMLElement>, index: number): void;
  onKeyboardPick(index: number): void;
  onCloseComment(): void;
}) {
  const { t, n } = useCoreMessages();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const gutterStyle = useMemo<CSSProperties>(
    () => ({ width: `calc(${digits}ch + 1.5rem)` }),
    [digits],
  );
  useEffect(() => {
    setHoveredIndex(null);
    setFocusedIndex(null);
  }, [rows]);
  const resolveRowIndex = (target: EventTarget | null) => {
    const el =
      target instanceof Node
        ? elementOf(target)?.closest<HTMLElement>("[data-review-row]")
        : null;
    if (!el) return null;
    const parsed = Number(el.dataset.reviewRow);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const handleHover = useCallback(
    (event: ReactPointerEvent<HTMLDivElement> | ReactMouseEvent<HTMLDivElement>) => {
      const next = resolveRowIndex(event.target);
      setHoveredIndex((prev) => (prev === next ? prev : next));
    },
    [],
  );
  const handleLeave = useCallback(() => {
    setHoveredIndex((prev) => (prev === null ? prev : null));
  }, []);
  const handleFocus = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const next = resolveRowIndex(event.target);
    setFocusedIndex((prev) => (prev === next ? prev : next));
  }, []);
  const handleBlur = useCallback((event: ReactFocusEvent<HTMLDivElement>) => {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setFocusedIndex((prev) => (prev === null ? prev : null));
  }, []);
  const safeStart = Math.max(0, Math.min(startIndex, rows.length));
  const safeEnd = Math.max(safeStart, Math.min(endIndex, rows.length));
  const topSpacerHeight = safeStart * DIFF_ESTIMATED_ROW_HEIGHT;
  const bottomSpacerHeight = (rows.length - safeEnd) * DIFF_ESTIMATED_ROW_HEIGHT;
  const rendered: ReactNode[] = [];
  for (let index = safeStart; index < safeEnd; index += 1) {
    const row = rows[index]!;
    if (row.kind === "fold") {
      const count = row.foldedLineCount ?? 0;
      rendered.push(
        <DiffFoldRow
          key={index}
          className="sticky left-0 min-w-full"
          label={t("changes.diff.unmodifiedLines", { count: n(count) })}
          direction={row.foldDirection}
          expandLabel={t("changes.diff.expandUnmodifiedLines", { count: n(count) })}
          onExpand={loadFullFiles && row.foldedRows?.length && row.foldId ? () => onExpandFold(row.foldId!) : undefined}
        />,
      );
      continue;
    }
    if (row.kind === "meta") {
      rendered.push(
        <DiffMetaRow key={index} className={wordWrap ? "w-full whitespace-pre-wrap break-words" : "w-full min-w-max whitespace-pre"}>
          {row.metaKind ? t("changes.diff." + row.metaKind) : row.text || " "}
        </DiffMetaRow>,
      );
      continue;
    }
    const inRange = activeStart >= 0 && index >= activeStart && index <= activeEnd;
    const showAddButton =
      reviewCommentSideForDiffKind(row.kind) !== undefined &&
      (hasDragRange
        ? endpoint === index
        : endpoint === index || hoveredIndex === index || focusedIndex === index);
    const addLineLabel = showAddButton
      ? t("changes.reviewComment.addLine", {
          side: row.kind === "remove" ? "L" : "R",
          line: row.newLine ?? row.oldLine,
        })
      : null;
    rendered.push(
      <DiffRowItem
        key={index}
        index={index}
        row={row}
        segments={mergedRows[index]!}
        formattedLine={formattedLines[index]!}
        gutterStyle={gutterStyle}
        wordWrap={wordWrap}
        inRange={inRange}
        addLineLabel={addLineLabel}
        rowComments={commentsByIndex.get(index)}
        writing={writing?.to === index ? writing.target : null}
        ownerId={ownerId}
        searchQuery={searchQuery}
        onStartDrag={onStartDrag}
        onKeyboardPick={onKeyboardPick}
        onCloseComment={onCloseComment}
      />,
    );
  }
  return (
    <div
      className={wordWrap ? "min-w-0" : "w-max min-w-full"}
      onPointerOver={handleHover}
      onMouseOver={handleHover}
      onPointerLeave={handleLeave}
      onMouseLeave={handleLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      {topSpacerHeight > 0 && (
        <div
          style={{ height: topSpacerHeight }}
          aria-hidden="true"
          data-virtual-spacer="top"
        />
      )}
      {rendered}
      {bottomSpacerHeight > 0 && (
        <div
          style={{ height: bottomSpacerHeight }}
          aria-hidden="true"
          data-virtual-spacer="bottom"
        />
      )}
    </div>
  );
});

export const DiffContent = memo(function DiffContent({
  path,
  leftPath,
  before,
  after,
  diff,
  ownerId,
  scopeId,
  visible,
  options,
  versions,
  searchQuery,
}: {
  path: string;
  leftPath?: string;
  before: string | null;
  after: string | null;
  diff: string;
  ownerId: string;
  scopeId: string;
  visible: boolean;
  options: import("@/lib/change-view-options").ChangeViewOptions;
  versions?: import("@/services/git.service").GitFileVersions;
  searchQuery?: string;
}) {
  const app = useApplication(),
    messages = useCoreMessages(),
    { t } = messages,
    locale = messages.locale(),
    [folds, setFolds] = useState<ReadonlySet<string>>(new Set()),
    [writing, setWriting] = useState<Writing | null>(null),
    [imageFailed, setImageFailed] = useState(false),
    root = useRef<HTMLDivElement>(null);
  // 两侧全文都在才按全文生成 diff 并折叠未改动段；缺一侧（二进制、超限）时用传入的局部 diff
  const complete = options.loadFullFiles && before !== null && after !== null;
  const { display, parsed } = useMemo(() => {
    const key = { path, before, after, diff, whitespace: options.showWhitespace, complete };
    const hit = displayCache.get(key);
    if (hit) return hit;
    const display = complete
      ? createDisplayDiff(path, before ?? "", after ?? "", options.showWhitespace, Number.MAX_SAFE_INTEGER)
      : diff;
    const rows = parseUnifiedDiff(display);
    const value = { display, parsed: complete ? collapseUnchangedRows(rows) : rows };
    displayCache.set(key, value);
    return value;
  }, [path, before, after, diff, complete, options.showWhitespace]);
  const leftIdentity = useMemo(
      () => stableTextIdentity(before ?? ""),
      [before],
    ),
    rightIdentity = useMemo(() => stableTextIdentity(after ?? ""), [after]),
    all = useStore(
      app.workspace.drafts.store,
      (s) => s.drafts.get(ownerId)?.draftReviewComments,
    ),
    comments = useMemo(
      () =>
        reviewCommentsForReviewView(all ?? [], {
          path,
          leftPath,
          scopeId,
          leftSourceIdentity: leftIdentity,
          rightSourceIdentity: rightIdentity,
        }),
      [all, path, leftPath, scopeId, leftIdentity, rightIdentity],
    );
  // 用户展开过的折叠段，以及段内挂着评论的折叠段（否则评论随隐藏行一起看不见）
  const rows = useMemo(
    () =>
      parsed.flatMap((row) =>
        row.kind === "fold" &&
        row.foldedRows?.length &&
        ((row.foldId && folds.has(row.foldId)) ||
          row.foldedRows.some((folded) =>
            comments.some((comment) => commentEndsAt(comment, folded)),
          ))
          ? row.foldedRows
          : [row],
      ),
    [parsed, folds, comments],
  );
  const words = useMemo(
      () =>
        options.wordDiffs && display.length <= MAX_DIFF_PARSE_CHARS
          ? wordSegments(rows)
          : new Map(),
      [rows, display, options.wordDiffs],
    ),
    lines = useMemo(() => rows.map((row) => row.text), [rows]),
    syntax = useSyntax(path, lines, rows.length <= DIFF_SYNTAX_MAX_ROWS);
  // 复用单份 Intl.NumberFormat 预格式化全部 diff 行号，避免渲染循环内逐行调用 Intlify n()（数千行可达数百毫秒）。
  const formattedLines = useMemo(() => {
    const fmt = new Intl.NumberFormat(locale, { useGrouping: false });
    return rows.map((row) => {
      const num = row.newLine || row.oldLine;
      return num ? fmt.format(num) : "";
    });
  }, [rows, locale]);
  const mergedRows = useMemo(
    () =>
      rows.map((row, index) =>
        mergeSegments(
          words.get(index) ?? [{ text: row.text || " ", changed: false }],
          syntax?.[index] ?? [{ text: row.text || " ", className: "" }],
        ),
      ),
    [rows, words, syntax],
  );
  const commentsByIndex = useMemo(() => {
    const grouped = new Map<number, ReviewComment[]>();
    if (!comments.length) return grouped;
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      if (row.kind === "fold" || row.kind === "meta") continue;
      for (const comment of comments) {
        if (!commentEndsAt(comment, row)) continue;
        const list = grouped.get(index);
        if (list) list.push(comment);
        else grouped.set(index, [comment]);
      }
    }
    return grouped;
  }, [rows, comments]);
  useEffect(() => {
    setFolds(new Set());
    setWriting(null);
  }, [display]);
  const image =
    versions?.new.mimeType?.startsWith("image/") && versions.new.base64
      ? `data:${versions.new.mimeType};base64,${versions.new.base64}`
      : null;
  useEffect(() => setImageFailed(false), [image]);
  const digits = useMemo(
    () =>
      Math.max(
        4,
        String(
          rows.reduce((m, r) => Math.max(m, r.oldLine ?? 0, r.newLine ?? 0), 0),
        ).length,
      ),
    [rows],
  );
  /** 从第 a 行到第 b 行能不能写评论；跨过折叠段，或同一范围已有评论时不能。 */
  const writingAt = (a: number, b: number): Writing | null => {
    const range = normalizeReviewDiffSelection(rows, a, b);
    if (!range) return null;
    const { side, startLine, endLine } = range,
      left = side === "left",
      snapshot = snapshotReviewDiffSelection(rows, side, startLine, endLine, left ? before : after);
    if (snapshot === undefined) return null;
    const target: ReviewCommentTarget = {
      origin: "review",
      scopeId,
      path: left ? leftPath ?? path : path,
      side,
      startLine,
      endLine,
      snapshot,
      sourceIdentity: left ? leftIdentity : rightIdentity,
      contextIdentity: `${scopeId}:${a}:${b}`,
    };
    if (all?.some((item) => reviewCommentsConflict(item, target))) return null;
    return { target, from: range.visualStartIndex, to: range.visualEndIndex, endpoint: b };
  };
  const latestWritingAt = useRef(writingAt);
  latestWritingAt.current = writingAt;
  const pick = useCallback((a: number, b: number) => {
    const next = latestWritingAt.current(a, b);
    if (next) setWriting(next);
  }, []);
  const drag = useDiffRange(root, visible, pick);
  const dragStartRef = useRef(drag.start);
  dragStartRef.current = drag.start;
  const onExpandFold = useCallback((foldId: string) => {
    setFolds((current) => new Set([...current, foldId]));
  }, []);
  const onStartDrag = useCallback((e: ReactPointerEvent<HTMLElement>, index: number) => {
    setWriting(null);
    dragStartRef.current(e, index);
  }, []);
  const onKeyboardPick = useCallback((index: number) => pick(index, index), [pick]);
  const onCloseComment = useCallback(() => setWriting(null), []);
  const showRichImage = !!(options.richPreview && image && !imageFailed);
  const showRichMarkdown =
    !showRichImage &&
    options.richPreview &&
    /\.(?:md|mdx|markdown)$/i.test(path) &&
    after !== null;
  const showingDiffRows = !showRichImage && !showRichMarkdown && rows.length > 0;
  const canVirtualizeRows = showingDiffRows && rows.length > DIFF_VIRTUAL_THRESHOLD;
  const [diffWindow, setDiffWindow] = useState<{
    startIndex: number;
    endIndex: number;
  } | null>(() => initialDiffWindow(rows.length));
  const diffVisibleRef = useRef(visible);
  diffVisibleRef.current = visible;
  const diffMeasuredViewport = useRef(false);
  useLayoutEffect(() => {
    if (!canVirtualizeRows) {
      diffMeasuredViewport.current = false;
      setDiffWindow(null);
      return;
    }
    if (!visible) return;
    const rootEl = root.current;
    if (!rootEl) return;
    const container = findVerticalScrollContainer(rootEl);
    if (!container || container.clientHeight <= 0) {
      if (!diffMeasuredViewport.current) setDiffWindow(null);
      return;
    }
    const sync = () => {
      if (!diffVisibleRef.current || !root.current) return;
      if (container.clientHeight <= 0) {
        if (!diffMeasuredViewport.current) setDiffWindow(null);
        return;
      }
      diffMeasuredViewport.current = true;
      const next = computeDiffWindow(root.current, container, rows.length);
      setDiffWindow((prev) => {
        if (prev === next) return prev;
        if (
          prev &&
          next &&
          prev.startIndex === next.startIndex &&
          prev.endIndex === next.endIndex
        )
          return prev;
        return next;
      });
    };
    sync();
    container.addEventListener("scroll", sync, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(sync);
      observer.observe(container);
    }
    return () => {
      container.removeEventListener("scroll", sync);
      observer?.disconnect();
    };
  }, [canVirtualizeRows, rows.length, visible, showingDiffRows]);
  const readSelection = (): CodeSelection | null => {
    const host = root.current,
      selection = window.getSelection();
    if (!host || !selection?.rangeCount || selection.isCollapsed) return null;
    if (!host.contains(selection.anchorNode) && !host.contains(selection.focusNode)) return null;
    const text = selection.toString();
    if (!text) return null;
    const rowAt = (node: Node | null) => {
      const row = node && elementOf(node)?.closest<HTMLElement>("[data-review-row]");
      return row && host.contains(row) ? Number(row.dataset.reviewRow) : null;
    };
    const start = rowAt(selection.anchorNode),
      end = rowAt(selection.focusNode),
      span = diffSelectionLines(rows, start, end),
      // 双栏里一次选区会横跨两侧，对不上单侧的行，不提供评论
      writable =
        !options.sideBySide && start !== null && end !== null ? writingAt(start, end) : null,
      range = selection.getRangeAt(0);
    return {
      text,
      lines: span && { ...span, content: text },
      comment: writable ? () => setWriting(writable) : undefined,
      anchor: quoteRangeAnchorRect([...range.getClientRects()], range.getBoundingClientRect()),
    };
  };
  if (showRichImage && image)
    return (
      <div className="flex justify-center px-3 py-2">
        <img
          src={image}
          alt={t("changes.diff.previewAlt", { path })}
          className="max-h-[28rem] max-w-full rounded-md object-contain"
          onError={() => setImageFailed(true)}
        />
      </div>
    );
  if (showRichMarkdown && after !== null)
    return (
      // 审阅里的 Markdown 预览正文压到 12px，与 diff 同一密度
      <div className="px-3 py-2 [&>.markdown-view]:!text-xs">
        <Markdown trusted source={after} cwd={path.replace(/[\\/][^\\/]*$/, "")} />
      </div>
    );
  if (!rows.length)
    return (
      <p className="px-3 py-4 text-xs text-muted-foreground">
        {t("changes.diff.empty")}
      </p>
    );
  const activeDiffWindow = canVirtualizeRows ? diffWindow : null;
  const startIndex = activeDiffWindow
    ? Math.max(0, Math.min(activeDiffWindow.startIndex, rows.length))
    : 0;
  const endIndex = activeDiffWindow
    ? Math.max(startIndex, Math.min(activeDiffWindow.endIndex, rows.length))
    : rows.length;
  // 拖动中高亮拖动范围，写评论期间高亮它针对的行；终点行的加号在这两种状态下常显。
  // DiffRows 不接收 visible：切到其他视图隐藏审阅面板时，千行 diff 零重渲染。
  const highlight = drag.range
    ? {
        from: Math.min(drag.range.start, drag.range.end),
        to: Math.max(drag.range.start, drag.range.end),
        endpoint: drag.range.end,
      }
    : writing;
  const normalizedQuery = searchQuery?.trim() ?? "";
  return (
    <CodeSelectionArea
      area={root}
      className="code-selection overflow-x-auto py-1 font-mono text-xs leading-[1.125rem]"
      ownerId={ownerId}
      path={path}
      hints={visible && !writing && !drag.range}
      read={readSelection}
      menu={({ copy, actions, copyPath }) => (
        <>
          {copy}
          {actions}
          <ContextMenuSeparator />
          {copyPath}
        </>
      )}
    >
      {options.sideBySide ? (
        <SplitDiffRows
          rows={rows}
          mergedRows={mergedRows}
          formattedLines={formattedLines}
          digits={digits}
          commentsByIndex={commentsByIndex}
          wordWrap={options.wordWrap}
          loadFullFiles={options.loadFullFiles}
          ownerId={ownerId}
          searchQuery={normalizedQuery}
          onExpandFold={onExpandFold}
        />
      ) : (
        <DiffRows
          rows={rows}
          mergedRows={mergedRows}
          formattedLines={formattedLines}
          commentsByIndex={commentsByIndex}
          startIndex={startIndex}
          endIndex={endIndex}
          wordWrap={options.wordWrap}
          loadFullFiles={options.loadFullFiles}
          digits={digits}
          ownerId={ownerId}
          activeStart={highlight?.from ?? -1}
          activeEnd={highlight?.to ?? -1}
          endpoint={highlight?.endpoint}
          hasDragRange={!!drag.range}
          writing={writing}
          searchQuery={normalizedQuery}
          onExpandFold={onExpandFold}
          onStartDrag={onStartDrag}
          onKeyboardPick={onKeyboardPick}
          onCloseComment={onCloseComment}
        />
      )}
    </CodeSelectionArea>
  );
});

interface SplitDiffEntry {
  kind: "pair" | "full";
  left?: { row: ParsedDiffLine; index: number };
  right?: { row: ParsedDiffLine; index: number };
  full?: { row: ParsedDiffLine; index: number };
}

/** 将统一 diff 行配对为双栏（左旧右新）：连续删/增块逐行对齐，上下文两侧对称，折叠/块头跨两栏。 */
function buildSideBySidePairs(rows: readonly ParsedDiffLine[]): SplitDiffEntry[] {
  const result: SplitDiffEntry[] = [];
  let i = 0;
  while (i < rows.length) {
    const row = rows[i]!;
    if (row.kind === "remove" || row.kind === "add") {
      const removed: { row: ParsedDiffLine; index: number }[] = [];
      const added: { row: ParsedDiffLine; index: number }[] = [];
      while (i < rows.length && (rows[i]!.kind === "remove" || rows[i]!.kind === "add")) {
        if (rows[i]!.kind === "remove") removed.push({ row: rows[i]!, index: i });
        else added.push({ row: rows[i]!, index: i });
        i += 1;
      }
      const maxLen = Math.max(removed.length, added.length);
      for (let k = 0; k < maxLen; k += 1) {
        result.push({ kind: "pair", left: removed[k], right: added[k] });
      }
      continue;
    }
    if (row.kind === "context") {
      result.push({ kind: "pair", left: { row, index: i }, right: { row, index: i } });
    } else {
      result.push({ kind: "full", full: { row, index: i } });
    }
    i += 1;
  }
  return result;
}

type DiffTextSegment = { text: string; className?: string; changed?: boolean };

function renderDiffLineText(
  text: string,
  segments: readonly DiffTextSegment[] | undefined,
  kind: ParsedDiffLine["kind"],
  searchQuery: string,
) {
  // 命中区间按整行文本计算，再按着色分段切开，命中行保留语法色与词级底色
  const ranges: [number, number][] = [];
  if (searchQuery) {
    const lower = text.toLocaleLowerCase();
    const needle = searchQuery.toLocaleLowerCase();
    for (let hit = lower.indexOf(needle); hit !== -1; hit = lower.indexOf(needle, hit + needle.length))
      ranges.push([hit, hit + needle.length]);
  }
  if (!segments && !ranges.length) return text || "\u00a0";
  const wordBg =
    kind === "add"
      ? "review-diff-word-add"
      : kind === "remove"
        ? "review-diff-word-remove"
        : "";
  let offset = 0;
  const parts: readonly DiffTextSegment[] = segments ?? [{ text }];
  return parts.map((seg, i) => {
    const start = offset,
      end = start + seg.text.length,
      pieces: ReactNode[] = [];
    offset = end;
    let cursor = start;
    for (const [from, to] of ranges) {
      const a = Math.max(from, cursor),
        b = Math.min(to, end);
      if (a >= b) continue;
      if (a > cursor) pieces.push(seg.text.slice(cursor - start, a - start));
      pieces.push(
        <mark key={a} className="rounded-xs bg-warning/35 text-foreground">
          {seg.text.slice(a - start, b - start)}
        </mark>,
      );
      cursor = b;
    }
    if (cursor < end) pieces.push(seg.text.slice(cursor - start));
    return (
      <span
        key={i}
        className={
          (seg.className ?? "") + (seg.changed && wordBg ? " " + wordBg : "")
        }
      >
        {pieces}
      </span>
    );
  });
}

/** 折叠行：统一与双栏两种视图共用；可展开时是按钮，否则只是文字。 */
function DiffFoldRow({
  label,
  expandLabel,
  direction,
  onExpand,
  className,
}: {
  label: string;
  expandLabel: string;
  direction: ParsedDiffLine["foldDirection"];
  onExpand?: () => void;
  className: string;
}) {
  const base = "bg-muted/45 px-3 py-1 font-sans text-xs text-muted-foreground " + className;
  if (!onExpand) return <div className={base}>{label}</div>;
  const Icon = direction === "up" ? IconChevronsUp : direction === "down" ? IconChevronsDown : IconSelector;
  return (
    <button
      type="button"
      className={"focus-ring flex items-center gap-1.5 text-left hover:text-foreground " + base}
      aria-label={expandLabel}
      onClick={onExpand}
    >
      <Icon className="size-3 shrink-0" />
      {label}
    </button>
  );
}

/** diff 里的说明行（如二进制文件、权限变更）：自然语言，用正文字体。 */
function DiffMetaRow({ className = "", children }: { className?: string; children: ReactNode }) {
  return <div className={"flex px-3 py-0.5 font-sans text-xs italic text-tertiary " + className}>{children}</div>;
}

const SplitDiffRows = memo(function SplitDiffRows({
  rows,
  mergedRows,
  formattedLines,
  digits,
  commentsByIndex,
  wordWrap,
  loadFullFiles,
  ownerId,
  searchQuery,
  onExpandFold,
}: {
  rows: readonly ParsedDiffLine[];
  mergedRows: readonly (readonly { text: string; className: string; changed: boolean }[])[];
  formattedLines: readonly string[];
  digits: number;
  commentsByIndex: ReadonlyMap<number, readonly ReviewComment[]>;
  wordWrap: boolean;
  loadFullFiles: boolean;
  ownerId: string;
  searchQuery: string;
  onExpandFold(id: string): void;
}) {
  const { t, n } = useCoreMessages();
  const pairs = useMemo(() => buildSideBySidePairs(rows), [rows]);
  const gutterStyle = useMemo<CSSProperties>(() => ({ width: `calc(${digits}ch + 1.5rem)` }), [digits]);
  const codeClass = wordWrap
    ? "text-selectable min-w-0 flex-1 whitespace-pre-wrap break-words pr-2"
    : "text-selectable min-w-0 flex-1 whitespace-pre pr-2";
  return (
    <div data-diff-layout="split" className="min-w-[34rem]">
      {pairs.map((entry, idx) => {
        if (entry.kind === "full" && entry.full) {
          const { row, index } = entry.full;
          if (row.kind === "fold") {
            const count = row.foldedLineCount ?? 0;
            return (
              <DiffFoldRow
                key={`fold-${index}`}
                className="w-full"
                label={t("changes.diff.unmodifiedLines", { count: n(count) })}
                direction={row.foldDirection}
                expandLabel={t("changes.diff.expandUnmodifiedLines", { count: n(count) })}
                onExpand={loadFullFiles && row.foldedRows?.length && row.foldId ? () => onExpandFold(row.foldId!) : undefined}
              />
            );
          }
          return (
            <DiffMetaRow key={`full-${index}`}>
              {row.metaKind ? t("changes.diff." + row.metaKind) : row.text || " "}
            </DiffMetaRow>
          );
        }
        const left = entry.left;
        const right = entry.right;
        const rowComments = [
          ...(left ? (commentsByIndex.get(left.index) ?? []) : []),
          ...(right && right.index !== left?.index ? (commentsByIndex.get(right.index) ?? []) : []),
        ];
        return (
          <Fragment key={idx}>
            <div className="grid grid-cols-2 border-b border-border/15">
              <div
                data-review-row={left?.index}
                className={
                  "flex min-w-0 border-r border-border/40 " +
                  (left?.row.kind === "remove"
                    ? "review-diff-line-remove"
                    : !left
                      ? "bg-muted/20"
                      : "")
                }
              >
                <span className="shrink-0 select-none pr-2 text-right tabular-nums text-tertiary" style={gutterStyle}>
                  {left ? formattedLines[left.index] : ""}
                </span>
                <code className={codeClass}>
                  {left
                    ? renderDiffLineText(
                        left.row.text,
                        mergedRows[left.index],
                        left.row.kind,
                        searchQuery,
                      )
                    : "\u00a0"}
                </code>
              </div>
              <div
                data-review-row={right?.index}
                className={
                  "flex min-w-0 " +
                  (right?.row.kind === "add"
                    ? "review-diff-line-add"
                    : !right
                      ? "bg-muted/20"
                      : "")
                }
              >
                <span className="shrink-0 select-none pr-2 text-right tabular-nums text-tertiary" style={gutterStyle}>
                  {right ? formattedLines[right.index] : ""}
                </span>
                <code className={codeClass}>
                  {right
                    ? renderDiffLineText(
                        right.row.text,
                        mergedRows[right.index],
                        right.row.kind,
                        searchQuery,
                      )
                    : "\u00a0"}
                </code>
              </div>
            </div>
            {rowComments.map((comment) => (
              <SavedComment key={comment.id} comment={comment} ownerId={ownerId} />
            ))}
          </Fragment>
        );
      })}
    </div>
  );
});

/** 指针捕获期间用页面命中定位终点；边缘滚动与全局监听在结束、隐藏及卸载时一起撤销。 */
function useDiffRange(
  root: React.RefObject<HTMLDivElement>,
  visible: boolean,
  pick: (a: number, b: number) => void,
) {
  const state = useRef<{
      start: number;
      end: number;
      x: number;
      y: number;
    } | null>(null),
    cleanup = useRef<(() => void) | null>(null),
    // 拖动起点与当前终点（未排序）：终点行在拖动中单独显示评论入口
    [range, setRange] = useState<{ start: number; end: number } | null>(null),
    latest = useRef(pick);
  latest.current = pick;
  function cancel() {
    cleanup.current?.();
    cleanup.current = null;
    state.current = null;
    setRange(null);
  }
  useEffect(() => {
    if (!visible) cancel();
    return () => cancel();
  }, [visible]);
  return {
    range,
    cancel,
    start(event: React.PointerEvent, index: number) {
      if (event.button !== 0) return;
      event.preventDefault();
      cancel();
      state.current = {
        start: index,
        end: index,
        x: event.clientX,
        y: event.clientY,
      };
      setRange({ start: index, end: index });
      let frame = 0;
      const locate = () => {
        const value = state.current;
        if (!value) return;
        const row = document
          .elementFromPoint(value.x, value.y)
          ?.closest<HTMLElement>("[data-review-row]");
        if (row && root.current?.contains(row)) {
          value.end = Number(row.dataset.reviewRow);
          setRange({ start: value.start, end: value.end });
        }
      };
      const move = (e: PointerEvent) => {
        if (!state.current) return;
        state.current.x = e.clientX;
        state.current.y = e.clientY;
        locate();
      };
      const finish = () => {
        const value = state.current;
        if (value) latest.current(value.start, value.end);
        cancel();
      };
      const scroll = () => {
        const value = state.current,
          host = root.current?.closest<HTMLElement>("[data-review-scroll]");
        if (value && host) {
          const rect = host.getBoundingClientRect(),
            distance =
              value.y < rect.top + 32
                ? -Math.min(16, (rect.top + 32 - value.y) / 2)
                : value.y > rect.bottom - 32
                  ? Math.min(16, (value.y - rect.bottom + 32) / 2)
                  : 0;
          if (distance) {
            host.scrollTop += distance;
            locate();
          }
        }
        if (state.current) frame = requestAnimationFrame(scroll);
      };
      cleanup.current = () => {
        cancelAnimationFrame(frame);
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", cancel);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", finish, { once: true });
      window.addEventListener("pointercancel", cancel, { once: true });
      frame = requestAnimationFrame(scroll);
    },
  };
}
