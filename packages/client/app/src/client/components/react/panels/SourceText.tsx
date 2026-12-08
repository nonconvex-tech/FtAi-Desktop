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
import { createPortal } from "react-dom";
import { useStore } from "zustand";
import {
  IconChevronsDown,
  IconChevronsUp,
  IconClipboardCopy,
  IconCopy,
  IconMessageCircle,
  IconMessagePlus,
  IconPlus,
  IconQuote,
  IconSelector,
} from "@tabler/icons-react";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { createFileLinesReference } from "@/lib/chat-reference";
import {
  quoteMenuPosition,
  quoteRangeAnchorRect,
  type HorizontalBounds,
  type ViewportRect,
} from "@/lib/chat-quote-menu";
import {
  stableTextIdentity,
  reviewCommentsForFileView,
  reviewCommentsConflict,
  reviewCommentsForReviewView,
  normalizeReviewDiffSelection,
  snapshotReviewDiffSelection,
  reviewCommentSidesForDiffKind,
  type ReviewCommentDraft,
} from "@/lib/review-comment";
import {
  collapseUnchangedRows,
  createDisplayDiff,
  MAX_DIFF_PARSE_BYTES,
  parseUnifiedDiff,
  type ParsedDiffLine,
} from "@/lib/change-display";
import type { SyntaxNode, SyntaxToken } from "@/lib/syntax-highlight";
import type { ReviewComment } from "@/types";
import { wordSegments, mergeSegments } from "@/composables/react/diff";
import { Markdown } from "../chat/Markdown";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "../ui/ContextMenu";
import { ReviewCommentCard } from "./ReviewCommentCard";

type RangeTarget = {
  quote?: string;
  /** diff：新建卡片挂在这一行之后；选中高亮覆盖 visualStartIndex..afterIndex */
  afterIndex?: number;
  visualStartIndex?: number;
  /** diff：拖动或点击的终点行，新建期间它的评论入口常显 */
  endpointIndex?: number;
  side: "left" | "right";
  startLine: number;
  endLine: number;
  snapshot: string;
  path: string;
  sourceIdentity: string;
  scopeId: string;
  origin: "file" | "review";
  contextIdentity: string;
};

/** 去掉只服务于界面的定位字段，得到写入会话的评论草稿。 */
function reviewDraft(target: RangeTarget, comment: string): ReviewCommentDraft {
  const {
    quote: _quote,
    afterIndex: _afterIndex,
    visualStartIndex: _visualStartIndex,
    endpointIndex: _endpointIndex,
    ...context
  } = target;
  return { ...context, comment };
}

/** 新建评论：写入成功，或同一范围已有评论（重复提交）都收起编辑卡。 */
function useCreateComment(ownerId: string) {
  const app = useApplication();
  return (target: RangeTarget, comment: string) => {
    const draft = reviewDraft(target, comment);
    return (
      !!app.composer.addReviewComment(ownerId, draft) ||
      (app.workspace.drafts.get(ownerId).draftReviewComments ?? []).some(
        (item) => reviewCommentsConflict(item, draft),
      )
    );
  };
}

/** 已有评论卡：编辑与删除写回来源会话。 */
function SavedComment({
  comment,
  ownerId,
}: {
  comment: ReviewComment;
  ownerId: string;
}) {
  const app = useApplication();
  return (
    <ReviewCommentCard
      comment={comment}
      side={comment.side}
      startLine={comment.startLine}
      endLine={comment.endLine}
      onUpdate={(value) => !!app.composer.editReviewComment(ownerId, comment.id, value)}
      onDelete={() => app.composer.removeReviewComment(ownerId, comment.id)}
    />
  );
}

/** 超过这个行数不再逐行渲染，整块显示且没有行号。 */
const MAX_LINE_RENDER = 10000;
/** 超过这个字符数不着色，避免长时间阻塞渲染。 */
const SYNTAX_MAX_CHARS = 300_000;

/**
 * 源码逐行模式按 20 行分块，并在超过 300 行且具备真实视口高度时启用行级虚拟滚动：
 * 仅挂载可视窗口上下约 80–120 行 DOM，上下用等高 spacer 维持精确总高度；
 * 无布局环境（jsdom clientHeight === 0）自动降级为全量挂载。
 */
const SOURCE_CHUNK_SIZE = 20;
const SOURCE_VIRTUAL_THRESHOLD = 300;
const SOURCE_ESTIMATED_LINE_HEIGHT = 20;
const SOURCE_OVERSCAN_LINES = 30;
const SOURCE_INITIAL_CHUNKS = 5;
const SOURCE_FULL_CHUNK_STYLE: CSSProperties = {
  contentVisibility: "auto",
  containIntrinsicSize: `auto ${SOURCE_CHUNK_SIZE * SOURCE_ESTIMATED_LINE_HEIGHT}px`,
};

function initialSourceWindow(totalLines: number, targetLine?: number) {
  if (totalLines <= SOURCE_VIRTUAL_THRESHOLD) return null;
  const totalChunks = Math.ceil(totalLines / SOURCE_CHUNK_SIZE);
  if (targetLine && targetLine > 0) {
    const clamped = Math.min(totalLines, Math.max(1, targetLine)) - 1;
    const startChunk = Math.max(
      0,
      Math.floor((clamped - SOURCE_OVERSCAN_LINES) / SOURCE_CHUNK_SIZE),
    );
    const endChunk = Math.min(
      totalChunks,
      Math.max(
        startChunk + SOURCE_INITIAL_CHUNKS,
        Math.ceil((clamped + SOURCE_OVERSCAN_LINES + 1) / SOURCE_CHUNK_SIZE),
      ),
    );
    return { startChunk, endChunk };
  }
  return { startChunk: 0, endChunk: Math.min(totalChunks, SOURCE_INITIAL_CHUNKS) };
}

/**
 * 逐行模式里的一块（{@link SOURCE_CHUNK_SIZE} 行）。content-visibility 只跳过样式与排版，React 仍要为每一行建元素；
 * 按块 memo 后，点击行、选区浮标、新建评论只重建涉及的那一两块，大文件不必整页重建。
 */
const SourceChunk = memo(function SourceChunk({ first, start, end, lines, lineNumbers, highlighted, activeLine, pending, comments, creating, ownerId, onLine }: {
  first: boolean;
  start: number;
  end: number;
  lines: readonly string[];
  lineNumbers: readonly string[];
  highlighted: readonly ReactNode[] | null | undefined;
  activeLine: number | null;
  pending: RangeTarget | null;
  comments: ReadonlyMap<number, readonly ReviewComment[]>;
  creating: ReactNode;
  ownerId: string;
  onLine(index: number): void;
}) {
  const count = end - start;
  // 首块直接绘制；整块用共享样式对象，最后一块按实际行数估高。
  const style: CSSProperties | undefined = first ? undefined : count === SOURCE_CHUNK_SIZE ? SOURCE_FULL_CHUNK_STYLE : { contentVisibility: "auto", containIntrinsicSize: `auto ${count * 20}px` };
  return (
    <div style={style}>
      {lines.slice(start, end).map((value, offset) => {
        const index = start + offset;
        return (
          <Fragment key={index}>
            <div
              className={
                "flex " +
                // 新建评论覆盖的行优先于光标行
                (pending && index + 1 >= pending.startLine && index + 1 <= pending.endLine
                  ? "bg-primary/10"
                  : activeLine === index
                    ? "bg-accent/50"
                    : "")
              }
              data-source-line={index + 1}
              onClick={() => onLine(index)}
            >
              <span className={"w-12 shrink-0 select-none pr-3 text-right tabular-nums " + (activeLine === index ? "text-foreground" : "text-muted-foreground/40")}>
                {lineNumbers[index]}
              </span>
              <code data-source-code className="text-selectable min-w-0 flex-1 whitespace-pre-wrap break-words pr-4 text-foreground">
                {value ? highlighted?.[index] ?? value : "\u00a0"}
              </code>
            </div>
            {comments.get(index + 1)?.map((comment) => <SavedComment key={comment.id} comment={comment} ownerId={ownerId} />)}
            {creating !== null && pending?.endLine === index + 1 && creating}
          </Fragment>
        );
      })}
    </div>
  );
});

export const SourceText = memo(function SourceText({
  path,
  text,
  ownerId,
  visible,
  line,
  revealSeq,
}: {
  path: string;
  text: string;
  ownerId: string;
  visible: boolean;
  line?: number;
  revealSeq?: number;
}) {
  const messages = useCoreMessages(),
    { t } = messages,
    locale = messages.locale(),
    app = useApplication(),
    host = useRef<HTMLDivElement>(null),
    identity = useMemo(() => stableTextIdentity(text), [text]),
    // 选区浮标与新建评论分开：评论只能从浮标「评论」进入，把选区转成插在末行下的新建卡
    [quote, setQuote] = useState<{
      target: RangeTarget;
      anchor: ViewportRect;
      bounds: HorizontalBounds;
    } | null>(null),
    [pending, setPending] = useState<RangeTarget | null>(null),
    // 点击标记的光标行（只读，0 起）；换文件时组件按路径重建，自然清空
    [activeLine, setActiveLine] = useState<number | null>(null),
    create = useCreateComment(ownerId);
  const source = useStore(
      app.workspace.drafts.store,
      (s) => s.drafts.get(ownerId)?.draftReviewComments,
    ),
    // 归档或已删除的会话不再接受引用与评论
    available = useStore(app.workspace.store, (s) => {
      const session = s.sessions.get(ownerId);
      return !!session && !session.archived;
    }),
    comments = useMemo(
      () =>
        reviewCommentsForFileView(source ?? [], {
          path,
          sourceIdentity: identity,
        }),
      [source, path, identity],
    ),
    commentsByEndLine = useMemo(() => {
      const map = new Map<number, ReviewComment[]>();
      for (const comment of comments) {
        const list = map.get(comment.endLine);
        if (list) list.push(comment);
        else map.set(comment.endLine, [comment]);
      }
      return map;
    }, [comments]),
    lines = useMemo(() => text.split("\n"), [text]),
    rowMode = lines.length <= MAX_LINE_RENDER,
    canVirtualize = rowMode && lines.length > SOURCE_VIRTUAL_THRESHOLD,
    totalChunks = Math.ceil(lines.length / SOURCE_CHUNK_SIZE),
    [virtualWindow, setVirtualWindow] = useState<{
      startChunk: number;
      endChunk: number;
    } | null>(() => (rowMode ? initialSourceWindow(lines.length, line) : null)),
    visibleRef = useRef(visible),
    hasMeasuredViewport = useRef(false),
    pendingRevealLine = useRef<number | null>(null),
    // 复用单份 Intl.NumberFormat 预格式化行号，避免逐行过 Intlify number() 在大文件重渲染时成为热路径。
    lineNumbers = useMemo(() => {
      if (!rowMode) return [];
      const formatter = new Intl.NumberFormat(locale, { useGrouping: false });
      return lines.map((_, i) => formatter.format(i + 1));
    }, [lines, rowMode, locale]),
    syntax = useSourceSyntax(path, text),
    // 着色元素只在结果变化时重建：选区、光标行等重渲染复用同一批元素，React 跳过整树比对
    highlighted = useMemo(
      () =>
        syntax
          ? (rowMode ? syntax.lines : [syntax.nodes]).map(renderSyntax)
          : null,
      [syntax, rowMode],
    );
  visibleRef.current = visible;
  useEffect(() => {
    if (!pending || !app.workbench) return;
    return app.workbench.markReviewEditing(ownerId);
  }, [app.workbench, ownerId, pending]);
  const computeSourceWindow = useCallback(
    (scrollTop: number, viewportHeight: number) => {
      if (!canVirtualize || viewportHeight <= 0) return null;
      const firstVisible = Math.min(
        lines.length,
        Math.max(0, Math.floor(scrollTop / SOURCE_ESTIMATED_LINE_HEIGHT)),
      );
      const visibleCount = Math.ceil(viewportHeight / SOURCE_ESTIMATED_LINE_HEIGHT);
      const rawStart = Math.max(0, firstVisible - SOURCE_OVERSCAN_LINES);
      const rawEnd = Math.min(
        lines.length,
        firstVisible + visibleCount + SOURCE_OVERSCAN_LINES,
      );
      const startChunk = Math.floor(rawStart / SOURCE_CHUNK_SIZE);
      const endChunk = Math.min(
        totalChunks,
        Math.max(startChunk + 1, Math.ceil(rawEnd / SOURCE_CHUNK_SIZE)),
      );
      return { startChunk, endChunk };
    },
    [canVirtualize, lines.length, totalChunks],
  );
  const syncVirtualWindow = useCallback(() => {
    const el = host.current;
    if (!el || !visibleRef.current) return;
    if (!canVirtualize) {
      hasMeasuredViewport.current = false;
      setVirtualWindow(null);
      return;
    }
    const height = el.clientHeight;
    if (height <= 0) {
      // 无真实布局高度（如 jsdom）时降级全量挂载；已量过有效视口后切隐不破坏虚拟窗口。
      if (!hasMeasuredViewport.current) setVirtualWindow(null);
      return;
    }
    hasMeasuredViewport.current = true;
    const next = computeSourceWindow(el.scrollTop, height);
    setVirtualWindow((prev) => {
      if (prev === next) return prev;
      if (
        prev &&
        next &&
        prev.startChunk === next.startChunk &&
        prev.endChunk === next.endChunk
      )
        return prev;
      return next;
    });
  }, [canVirtualize, computeSourceWindow]);
  useLayoutEffect(() => {
    if (!canVirtualize) {
      hasMeasuredViewport.current = false;
      setVirtualWindow(null);
      return;
    }
    if (!visible) return;
    const el = host.current;
    if (!el) return;
    syncVirtualWindow();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (visibleRef.current) syncVirtualWindow();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [canVirtualize, visible, syncVirtualWindow]);
  useEffect(() => {
    // 定位行号时把目标行标成光标行；整块渲染没有行元素，不定位
    if (visible && line && rowMode && host.current) {
      const target = Math.min(Math.max(1, line), lines.length);
      setActiveLine(target - 1);
      const el = host.current;
      if (canVirtualize && el.clientHeight > 0) {
        const targetTop = Math.max(
          0,
          (target - 1) * SOURCE_ESTIMATED_LINE_HEIGHT -
            Math.max(0, (el.clientHeight - SOURCE_ESTIMATED_LINE_HEIGHT) / 2),
        );
        el.scrollTop = targetTop;
        pendingRevealLine.current = target;
        const next = computeSourceWindow(targetTop, el.clientHeight);
        if (next) {
          const targetChunk = Math.floor((target - 1) / SOURCE_CHUNK_SIZE);
          const startChunk = Math.min(next.startChunk, targetChunk);
          const endChunk = Math.max(
            next.endChunk,
            Math.min(totalChunks, targetChunk + 1),
          );
          setVirtualWindow((prev) =>
            prev && prev.startChunk === startChunk && prev.endChunk === endChunk
              ? prev
              : { startChunk, endChunk },
          );
        }
      } else {
        el.querySelector<HTMLElement>(
          `[data-source-line="${target}"]`,
        )?.scrollIntoView?.({ block: "center" });
      }
    }
  }, [
    visible,
    line,
    revealSeq,
    lines.length,
    rowMode,
    canVirtualize,
    computeSourceWindow,
    totalChunks,
  ]);
  useLayoutEffect(() => {
    const target = pendingRevealLine.current;
    if (target === null || !host.current) return;
    const row = host.current.querySelector<HTMLElement>(
      `[data-source-line="${target}"]`,
    );
    if (row) {
      pendingRevealLine.current = null;
      row.scrollIntoView?.({ block: "center" });
    }
  }, [virtualWindow, activeLine]);
  useEffect(() => {
    setQuote(null);
    setPending(null);
  }, [visible, ownerId, path, text]);
  function closeQuote() {
    setQuote(null);
    window.getSelection()?.removeAllRanges();
  }
  function readSourceSelection() {
    const selection = window.getSelection(),
      root = host.current;
    if (!visible || !selection?.rangeCount || selection.isCollapsed || !root) {
      return null;
    }
    const range = selection.getRangeAt(0),
      a = elementOf(range.startContainer)?.closest<HTMLElement>(
        "[data-source-line]",
      ),
      b = elementOf(range.endContainer)?.closest<HTMLElement>(
        "[data-source-line]",
      );
    let startLine: number, endLine: number;
    const raw = root.querySelector("[data-raw-source]");
    if (
      raw?.contains(range.startContainer) &&
      raw.contains(range.endContainer)
    ) {
      // 大文件整块显示没有行元素，按原文字符偏移求行号（着色后文本拼接仍等于原文），不为引用再创建上万行 DOM。
      const prefix = document.createRange();
      prefix.selectNodeContents(raw);
      prefix.setEnd(range.startContainer, range.startOffset);
      const start = prefix.toString().length,
        content = range.toString();
      startLine = text.slice(0, start).split("\n").length;
      endLine = text
        .slice(0, start + content.length - (content.endsWith("\n") ? 1 : 0))
        .split("\n").length;
    } else if (a && b && root.contains(a) && root.contains(b)) {
      startLine = Number(a.dataset.sourceLine);
      endLine = Number(b.dataset.sourceLine);
    } else {
      return null;
    }
    const selectedText = selection.toString();
    if (!selectedText.trim()) {
      return null;
    }
    const bounds = root.getBoundingClientRect();
    return {
      target: {
        side: "right" as const,
        startLine,
        endLine,
        path,
        snapshot: lines.slice(startLine - 1, endLine).join("\n"),
        quote: selectedText,
        sourceIdentity: identity,
        scopeId: "file:" + path,
        origin: "file" as const,
        contextIdentity: `${identity}:${startLine}:${endLine}`,
      },
      // 锚点取选区首个实际字符（不是整段外接矩形），提示条落在选区起点上方
      anchor: quoteRangeAnchorRect(
        typeof range.getClientRects === "function"
          ? Array.from(range.getClientRects())
          : [],
        range.getBoundingClientRect(),
      ),
      bounds: { left: bounds.left, right: bounds.right },
    };
  }
  function capture() {
    setQuote(readSourceSelection());
  }
  function startComment(target: RangeTarget) {
    // 同一范围已有评论时只收起浮标，不重复新建
    if ((source ?? []).some((item) => reviewCommentsConflict(item, reviewDraft(target, "")))) {
      closeQuote();
      return;
    }
    setPending(target);
    closeQuote();
  }
  const creating = (target: RangeTarget) => (
    <ReviewCommentCard
      key={"new:" + target.contextIdentity}
      creating
      side={target.side}
      startLine={target.startLine}
      endLine={target.endLine}
      onCreate={(value) => {
        if (create(target, value)) setPending(null);
      }}
      onCancel={() => setPending(null)}
    />
  );
  const showPending = !!pending && visible && available;
  const activeSourceWindow = canVirtualize ? virtualWindow : null;
  const startChunk = activeSourceWindow
    ? Math.min(activeSourceWindow.startChunk, Math.max(0, totalChunks - 1))
    : 0;
  const endChunk = activeSourceWindow
    ? Math.min(activeSourceWindow.endChunk, totalChunks)
    : totalChunks;
  const topSpacerHeight =
    startChunk * SOURCE_CHUNK_SIZE * SOURCE_ESTIMATED_LINE_HEIGHT;
  const renderedEndLine = Math.min(lines.length, endChunk * SOURCE_CHUNK_SIZE);
  const bottomSpacerHeight =
    Math.max(0, lines.length - renderedEndLine) * SOURCE_ESTIMATED_LINE_HEIGHT;
  const [sourceContext, setSourceContext] = useState<{
    text: string;
    target: RangeTarget | null;
  }>({ text: "", target: null });
  const skipSourceContextAutoFocusRef = useRef(false);
  const captureSourceContext = () => {
    const selection = window.getSelection();
    const container = host.current;
    const selectedText =
      selection &&
      !selection.isCollapsed &&
      container &&
      (container.contains(selection.anchorNode) || container.contains(selection.focusNode))
        ? selection.toString()
        : "";
    const resolved = selectedText ? readSourceSelection() : null;
    setSourceContext({
      text: selectedText,
      target: resolved?.target ?? null,
    });
    setQuote(null);
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={host}
          onPointerUp={(event) => {
            if (event.button === 0) capture();
          }}
          onKeyUp={(event) => { if (event.key !== 'Escape') capture() }}
          onContextMenu={captureSourceContext}
          onScroll={() => {
            setQuote(null);
            syncVirtualWindow();
          }}
          className="code-selection min-h-0 min-w-0 flex-1 overflow-auto"
        >
      {rowMode ? (
        // 逐行渲染：长行自动换行，评论卡作为块级元素插在评论末行之后
        <div className="py-3 font-mono text-xs leading-relaxed">
          {topSpacerHeight > 0 && (
            <div
              style={{ height: topSpacerHeight }}
              aria-hidden="true"
              data-virtual-spacer="top"
            />
          )}
          {Array.from(
            { length: Math.max(0, endChunk - startChunk) },
            (_, offset) => {
              const chunkIndex = startChunk + offset,
                start = chunkIndex * SOURCE_CHUNK_SIZE,
                end = Math.min(lines.length, start + SOURCE_CHUNK_SIZE);
              // 只把落在本块内的光标行、新建评论范围与评论卡交给它，块外传空值保持不变，memo 的块就不必重建。
              const inChunk = (lineNumber: number) => lineNumber > start && lineNumber <= end;
              const chunkPending =
                pending && pending.startLine <= end && pending.endLine > start
                  ? pending
                  : null;
              return (
                <SourceChunk
                  key={chunkIndex}
                  first={chunkIndex === 0}
                  start={start}
                  end={end}
                  lines={lines}
                  lineNumbers={lineNumbers}
                  highlighted={highlighted}
                  activeLine={activeLine !== null && inChunk(activeLine + 1) ? activeLine : null}
                  pending={chunkPending}
                  comments={commentsByEndLine}
                  creating={showPending && inChunk(pending.endLine) ? creating(pending) : null}
                  ownerId={ownerId}
                  onLine={setActiveLine}
                />
              );
            },
          )}
          {bottomSpacerHeight > 0 && (
            <div
              style={{ height: bottomSpacerHeight }}
              aria-hidden="true"
              data-virtual-spacer="bottom"
            />
          )}
        </div>
      ) : (
        <>
          {/* 整块显示也着色：整段的 span 树原样放进 code */}
          <pre
            data-raw-source
            className="text-selectable whitespace-pre-wrap break-words px-4 py-3 font-mono text-xs leading-relaxed text-foreground"
          >
            {highlighted ? <code>{highlighted[0]}</code> : text}
          </pre>
          {comments.map((comment) => (
            <SavedComment key={comment.id} comment={comment} ownerId={ownerId} />
          ))}
          {showPending && creating(pending)}
        </>
      )}
      {quote && visible && available && (
        <SelectionRightClickHint
          key={quote.target.contextIdentity}
          anchor={quote.anchor}
          bounds={quote.bounds}
          text={t("changes.diff.selectionRightClickHint")}
          onDismiss={() => setQuote(null)}
        />
      )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="w-48"
        onCloseAutoFocus={(event) => {
          if (skipSourceContextAutoFocusRef.current) {
            event.preventDefault();
            skipSourceContextAutoFocusRef.current = false;
          }
        }}
      >
        <ContextMenuItem
          disabled={!sourceContext.text}
          onSelect={() => {
            if (sourceContext.text) void app.content.copy(sourceContext.text);
          }}
        >
          <IconCopy />
          {t("sidePanel.browser.contextMenu.copy")}
        </ContextMenuItem>
        {sourceContext.target && available && (
          <>
            <ContextMenuItem
              onSelect={() => {
                if (!sourceContext.target) return;
                app.composer.addReference(ownerId, fileReference(sourceContext.target));
              }}
            >
              <IconQuote />
              {t("sidePanel.file.quoteSelection")}
            </ContextMenuItem>
            {app.sideChats.parentAvailable(ownerId) && (
              <ContextMenuItem
                onSelect={() => {
                  if (!sourceContext.target) return;
                  void app.sideChats.open(ownerId, {
                    kind: "references",
                    references: [fileReference(sourceContext.target)],
                  });
                }}
              >
                <IconMessageCircle />
                {t("chat.quote.askInSideChat")}
              </ContextMenuItem>
            )}
            <ContextMenuItem
              onSelect={() => {
                if (!sourceContext.target) return;
                skipSourceContextAutoFocusRef.current = true;
                startComment(sourceContext.target);
              }}
            >
              <IconMessagePlus />
              {t("sidePanel.file.commentSelection")}
            </ContextMenuItem>
          </>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() => {
            void app.content.copy(path);
          }}
        >
          <IconClipboardCopy />
          {t("sidePanel.file.copyPath")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
});
function fileReference(target: RangeTarget) {
  return createFileLinesReference({
    path: target.path,
    content: target.quote ?? target.snapshot,
    startLine: target.startLine,
    endLine: target.endLine,
  });
}
function elementOf(node: Node) {
  return node instanceof Element ? node : node.parentElement;
}
/** 渲染着色树：文本只作 React 文本节点，hljs 的 HTML 不直接插入页面 */
function renderSyntax(nodes: readonly SyntaxNode[]): ReactNode[] {
  return nodes.map((node, index) =>
    typeof node === "string" ? (
      node
    ) : (
      <span key={index} className={node.className}>
        {renderSyntax(node.children)}
      </span>
    ),
  );
}

type SourceSyntax = { nodes: SyntaxNode[]; lines: SyntaxNode[][] };

/**
 * 源码视图的着色：只按字符数决定是否着色，整段一次高亮，
 * 整块显示用整棵树，逐行渲染用切好的行（跨行的 span 逐行补齐）。
 * 结果按 path 与 text 认领：内容刚变时不会拿旧结果配新的行。
 */
function useSourceSyntax(path: string, text: string): SourceSyntax | null {
  const [result, setResult] = useState<{
    path: string;
    text: string;
    syntax: SourceSyntax | null;
  } | null>(null);
  useEffect(() => {
    let active = true;
    if (text.length <= SYNTAX_MAX_CHARS)
      void import("@/lib/syntax-highlight")
        .then(async (m) => {
          const nodes = await m.highlightSource(text, m.languageForPath(path) ?? "");
          return nodes && { nodes, lines: m.splitSyntaxLines(nodes) };
        })
        .then((syntax) => {
          if (active) setResult({ path, text, syntax });
        })
        .catch(() => {});
    return () => {
      active = false;
    };
  }, [path, text]);
  return result?.path === path && result.text === text ? result.syntax : null;
}

/** diff 逐行着色：行里混排新旧两侧，只能每行独立高亮。 */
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

/**
 * 文件选区浮标：传送到 body 后按实测尺寸定位在选区上方，放不下翻到下方，
 * 横向夹在正文视口内；测量前隐藏。侧边对话不可用时连同分隔线不渲染。
 */
export function FileQuoteMenu({
  anchor,
  bounds,
  sideChat,
  onClose,
  onQuote,
  onSideChat,
  onComment,
}: {
  anchor: ViewportRect;
  bounds: HorizontalBounds;
  sideChat: boolean;
  onClose(): void;
  onQuote(): void;
  onSideChat(): void;
  onComment(): void;
}) {
  const { t } = useCoreMessages(),
    menu = useRef<HTMLDivElement>(null),
    [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const rect = menu.current?.getBoundingClientRect();
    if (rect) setSize({ width: rect.width, height: rect.height });
  }, [sideChat]);
  useEffect(() => {
    // 浮标可见时 Esc 只关闭它；输入法组合中的 Esc 不处理，卸载时撤销监听
    function key(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      onClose();
    }
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose]);
  const position = size
    ? quoteMenuPosition({
        anchor,
        menu: size,
        viewportWidth: window.innerWidth,
        horizontalBounds: bounds,
      })
    : null;
  const button =
    "soft-ring focus-visible:soft-ring-active flex h-7 items-center px-2 text-xs text-foreground hover:bg-accent";
  const separator = <span aria-hidden="true" className="my-1 w-px bg-border/70" />;
  return createPortal(
    <div
      ref={menu}
      data-file-quote-menu
      role="toolbar"
      aria-label={t("sidePanel.file.selectionActions")}
      className="fixed z-50 flex select-none items-stretch overflow-hidden rounded-md border border-border bg-popover text-popover-foreground [box-shadow:var(--popover-shadow)]"
      style={
        position
          ? { top: position.top, left: position.left }
          : { visibility: "hidden", top: 0, left: 0 }
      }
    >
      <button
        type="button"
        className={button}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onQuote}
      >
        {t("sidePanel.file.quoteSelection")}
      </button>
      {separator}
      {sideChat && (
        <>
          <button
            type="button"
            className={button}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onSideChat}
          >
            {t("chat.quote.askInSideChat")}
          </button>
          {separator}
        </>
      )}
      <button
        type="button"
        className={button}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onComment}
      >
        {t("sidePanel.file.commentSelection")}
      </button>
    </div>,
    document.body,
  );
}

const SELECTION_HINT_VISIBLE_MS = 2400;
const SELECTION_HINT_FADE_OUT_MS = 200;

/**
 * 代码与 Diff 选区弱悬浮提示：选中代码后在选区上方轻轻提示「点击右键可引用、提问或评论」，
 * 约 2.4 秒后自动淡出消失；全程 pointer-events-none 不挡编辑与右键，右键、滚动或取消选中时立即消失。
 */
export function SelectionRightClickHint({
  anchor,
  bounds,
  text,
  onDismiss,
}: {
  anchor: ViewportRect;
  bounds: HorizontalBounds;
  text: string;
  onDismiss(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect();
    if (rect) setSize({ width: rect.width, height: rect.height });
  }, [text]);
  useEffect(() => {
    const fadeTimer = setTimeout(() => setLeaving(true), SELECTION_HINT_VISIBLE_MS);
    const removeTimer = setTimeout(
      () => onDismissRef.current(),
      SELECTION_HINT_VISIBLE_MS + SELECTION_HINT_FADE_OUT_MS,
    );
    return () => {
      clearTimeout(fadeTimer);
      clearTimeout(removeTimer);
    };
  }, []);
  const position = size
    ? quoteMenuPosition({
        anchor,
        menu: size,
        viewportWidth: window.innerWidth,
        horizontalBounds: bounds,
      })
    : null;
  return createPortal(
    <div
      ref={ref}
      role="status"
      aria-live="polite"
      data-selection-right-click-hint
      className={
        "pointer-events-none fixed z-40 select-none rounded-md border border-border/70 bg-popover/95 px-2 py-1 text-2xs text-muted-foreground backdrop-blur-xs transition-none [box-shadow:var(--popover-shadow)]" +
        (leaving
          ? " animate-out fade-out-0 fill-mode-forwards"
          : position
            ? " animate-in fade-in-0"
            : "")
      }
      style={
        position
          ? { top: position.top, left: position.left }
          : { visibility: "hidden", top: anchor.top, left: anchor.left }
      }
    >
      {text}
    </div>,
    document.body,
  );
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
  return "text-muted-foreground/55";
}

// 复用的加号图标与行内评论按钮样式：仅在当前悬停/聚焦/选区终点行按需挂载单个按钮，避免数千行常驻隐藏按钮与重复 i18n 插值。
const DIFF_PLUS_ICON = <IconPlus className="size-3" aria-hidden="true" />;
const DIFF_ADD_BUTTON_BASE =
  "soft-ring focus-visible:soft-ring-active absolute right-2 top-0 z-10 flex size-[1.125rem] touch-none items-center justify-center rounded bg-foreground text-background shadow-none hover:bg-foreground/90 hover:text-background";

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
  creatingSelected,
  ownerId,
  searchQuery,
  onStartDrag,
  onKeyboardPick,
  onCreateComment,
  onCancelComment,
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
  creatingSelected: RangeTarget | null;
  ownerId: string;
  searchQuery: string;
  onStartDrag(event: ReactPointerEvent<HTMLElement>, index: number): void;
  onKeyboardPick(index: number): void;
  onCreateComment(target: RangeTarget, value: string): void;
  onCancelComment(): void;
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
            <button
              type="button"
              className={DIFF_ADD_BUTTON_BASE}
              aria-label={addLineLabel}
              onPointerDown={(e) => onStartDrag(e, index)}
              onClick={(event) => {
                if (event.detail === 0) onKeyboardPick(index);
              }}
            >
              {DIFF_PLUS_ICON}
            </button>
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
        <SavedComment
          key={comment.id}
          comment={comment}
          ownerId={ownerId}
        />
      ))}
      {creatingSelected && (
        <ReviewCommentCard
          key={"new:" + creatingSelected.contextIdentity}
          creating
          side={creatingSelected.side}
          startLine={creatingSelected.startLine}
          endLine={creatingSelected.endLine}
          onCreate={(value) => onCreateComment(creatingSelected, value)}
          onCancel={onCancelComment}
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
  activeSelected,
  searchQuery,
  onExpandFold,
  onStartDrag,
  onKeyboardPick,
  onCreateComment,
  onCancelComment,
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
  activeSelected: RangeTarget | null;
  searchQuery: string;
  onExpandFold(foldId: string): void;
  onStartDrag(event: ReactPointerEvent<HTMLElement>, index: number): void;
  onKeyboardPick(index: number): void;
  onCreateComment(target: RangeTarget, value: string): void;
  onCancelComment(): void;
}) {
  const { t } = useCoreMessages();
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
      const count = row.foldedLineCount ?? 0,
        label = t("changes.diff.unmodifiedLines", { count });
      rendered.push(
        loadFullFiles && row.foldedRows?.length && row.foldId ? (
          <button
            key={index}
            type="button"
            className="soft-ring sticky left-0 flex min-w-full items-center gap-1.5 bg-muted/45 px-3 py-1 text-left font-sans text-2xs text-muted-foreground hover:text-foreground focus-visible:soft-ring-active"
            aria-label={t("changes.diff.expandUnmodifiedLines", { count })}
            onClick={() => onExpandFold(row.foldId!)}
          >
            {row.foldDirection === "up" ? (
              <IconChevronsUp className="size-3 shrink-0" />
            ) : row.foldDirection === "down" ? (
              <IconChevronsDown className="size-3 shrink-0" />
            ) : (
              <IconSelector className="size-3 shrink-0" />
            )}
            {label}
          </button>
        ) : (
          <div
            key={index}
            className="sticky left-0 min-w-full bg-muted/45 px-3 py-1 font-sans text-2xs text-muted-foreground"
          >
            {label}
          </div>
        ),
      );
      continue;
    }
    if (row.kind === "meta") {
      rendered.push(
        <div
          key={index}
          className={
            "flex px-3 py-0.5 italic text-muted-foreground/70 " +
            (wordWrap
              ? "w-full whitespace-pre-wrap break-words"
              : "w-full min-w-max whitespace-pre")
          }
        >
          {row.metaKind ? t("changes.diff." + row.metaKind) : row.text || " "}
        </div>,
      );
      continue;
    }
    const inRange = activeStart >= 0 && index >= activeStart && index <= activeEnd;
    const showAddButton =
      reviewCommentSidesForDiffKind(row.kind).length > 0 &&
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
        creatingSelected={
          activeSelected && activeSelected.afterIndex === index
            ? activeSelected
            : null
        }
        ownerId={ownerId}
        searchQuery={searchQuery}
        onStartDrag={onStartDrag}
        onKeyboardPick={onKeyboardPick}
        onCreateComment={onCreateComment}
        onCancelComment={onCancelComment}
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
    [selected, setSelected] = useState<RangeTarget | null>(null),
    [imageFailed, setImageFailed] = useState(false),
    root = useRef<HTMLDivElement>(null),
    create = useCreateComment(ownerId);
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
    available = useStore(app.workspace.store, (s) => {
      const session = s.sessions.get(ownerId);
      return !!session && !session.archived;
    }),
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
        options.wordDiffs && display.length <= MAX_DIFF_PARSE_BYTES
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
    setSelected(null);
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
  const latestPick = useRef<(a: number, b: number) => void>(() => {});
  latestPick.current = (a: number, b: number) => {
    const range = normalizeReviewDiffSelection(rows, a, b);
    if (!range) return;
    const snapshot = snapshotReviewDiffSelection(
      rows,
      range.side,
      range.startLine,
      range.endLine,
      range.side === "left" ? before : after,
    );
    if (snapshot === undefined) return;
    const target: RangeTarget = {
      side: range.side,
      startLine: range.startLine,
      endLine: range.endLine,
      snapshot,
      path: range.side === "left" ? leftPath ?? path : path,
      sourceIdentity: range.side === "left" ? leftIdentity : rightIdentity,
      scopeId,
      origin: "review",
      contextIdentity: `${scopeId}:${a}:${b}`,
      afterIndex: range.visualEndIndex,
      visualStartIndex: range.visualStartIndex,
      endpointIndex: b,
    };
    // 已有单行仍可作为多行拖动起点；只有最终范围与已有评论完全相同才不新建
    if ((all ?? []).some((item) => reviewCommentsConflict(item, reviewDraft(target, ""))))
      return;
    setSelected(target);
  };
  const pick = useCallback((a: number, b: number) => latestPick.current(a, b), []);
  const drag = useDiffRange(root, visible, pick);
  const dragStartRef = useRef(drag.start);
  dragStartRef.current = drag.start;
  useEffect(() => {
    if (!visible) {
      drag.cancel();
      setSelected(null);
    }
  }, [visible]);
  const onExpandFold = useCallback((foldId: string) => {
    setFolds((current) => new Set([...current, foldId]));
  }, []);
  const onStartDrag = useCallback((e: ReactPointerEvent<HTMLElement>, index: number) => {
    setSelected(null);
    dragStartRef.current(e, index);
  }, []);
  const onKeyboardPick = useCallback((index: number) => {
    latestPick.current(index, index);
  }, []);
  const createRef = useRef(create);
  createRef.current = create;
  const onCreateComment = useCallback((target: RangeTarget, value: string) => {
    if (createRef.current(target, value)) setSelected(null);
  }, []);
  const onCancelComment = useCallback(() => setSelected(null), []);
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
  useEffect(() => {
    if (!selected || !app.workbench) return;
    return app.workbench.markReviewEditing(ownerId);
  }, [app.workbench, ownerId, selected]);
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
  const [diffContext, setDiffContext] = useState<{
    text: string;
    startLine: number | null;
    endLine: number | null;
    commentRange: { start: number; end: number } | null;
  }>({ text: "", startLine: null, endLine: null, commentRange: null });
  const [diffHint, setDiffHint] = useState<{
    key: string;
    anchor: ViewportRect;
    bounds: HorizontalBounds;
    canComment: boolean;
  } | null>(null);
  const skipDiffContextAutoFocusRef = useRef(false);
  // 解析当前 Diff 选区的文本、起止行号、可评论范围与视口定位，供右键菜单与弱悬浮提示共用。
  const readDiffSelection = useCallback(() => {
    const container = root.current;
    const selection = window.getSelection();
    if (
      !container ||
      !selection ||
      selection.isCollapsed ||
      !selection.rangeCount ||
      (!container.contains(selection.anchorNode) && !container.contains(selection.focusNode))
    ) {
      return null;
    }
    const text = selection.toString();
    if (!text) return null;
    const rowIndexOf = (node: Node | null): number | null => {
      if (!node) return null;
      const el = node instanceof Element ? node : node.parentElement;
      const rowEl = el?.closest<HTMLElement>("[data-review-row]");
      if (!rowEl || !container.contains(rowEl)) return null;
      const parsedIndex = Number(rowEl.dataset.reviewRow);
      return Number.isInteger(parsedIndex) && parsedIndex >= 0 && parsedIndex < rows.length
        ? parsedIndex
        : null;
    };
    const anchorIdx = rowIndexOf(selection.anchorNode);
    const focusIdx = rowIndexOf(selection.focusNode);
    let startLine: number | null = null;
    let endLine: number | null = null;
    let commentRange: { start: number; end: number } | null = null;
    if (anchorIdx !== null || focusIdx !== null) {
      const fromIdx = Math.min(anchorIdx ?? focusIdx!, focusIdx ?? anchorIdx!);
      const toIdx = Math.max(anchorIdx ?? focusIdx!, focusIdx ?? anchorIdx!);
      for (let i = fromIdx; i <= toIdx; i += 1) {
        const line = rows[i]?.newLine ?? rows[i]?.oldLine;
        if (line && line > 0) {
          startLine = startLine === null ? line : Math.min(startLine, line);
          endLine = endLine === null ? line : Math.max(endLine, line);
        }
      }
      if (
        !options.sideBySide &&
        anchorIdx !== null &&
        focusIdx !== null &&
        normalizeReviewDiffSelection(rows, anchorIdx, focusIdx) !== null
      ) {
        commentRange = { start: anchorIdx, end: focusIdx };
      }
    }
    const range = selection.getRangeAt(0);
    const containerRect = container.getBoundingClientRect();
    const anchor = quoteRangeAnchorRect(
      typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [],
      range.getBoundingClientRect(),
    );
    return {
      text,
      startLine,
      endLine,
      commentRange,
      anchor,
      bounds: { left: containerRect.left, right: containerRect.right },
    };
  }, [rows, options.sideBySide]);
  // 在 contextmenu 同步捕获当前选区并收起弱悬浮提示，避免右键菜单弹出时重叠。
  const captureDiffContext = useCallback(() => {
    setDiffHint(null);
    const info = readDiffSelection();
    if (!info) {
      setDiffContext({ text: "", startLine: null, endLine: null, commentRange: null });
      return;
    }
    setDiffContext({
      text: info.text,
      startLine: info.startLine,
      endLine: info.endLine,
      commentRange: info.commentRange,
    });
  }, [readDiffSelection]);
  const captureDiffHint = useCallback(() => {
    if (!visible || !available || selected || drag.range) {
      setDiffHint(null);
      return;
    }
    const info = readDiffSelection();
    if (!info || info.startLine === null || info.endLine === null) {
      setDiffHint(null);
      return;
    }
    setDiffHint({
      key: `${path}:${info.startLine}-${info.endLine}:${info.text.length}`,
      anchor: info.anchor,
      bounds: info.bounds,
      canComment: info.commentRange !== null,
    });
  }, [visible, available, selected, drag.range, readDiffSelection, path]);
  useEffect(() => {
    if (!visible || !available || selected || drag.range) setDiffHint(null);
  }, [visible, available, selected, drag.range]);
  // 选区清空、滚动外层容器或按 Esc 时立即收起弱悬浮提示，不残留旧位置。
  useEffect(() => {
    if (!diffHint) return;
    const hideIfCleared = () => {
      const container = root.current;
      const selection = window.getSelection();
      if (
        !container ||
        !selection ||
        selection.isCollapsed ||
        (!container.contains(selection.anchorNode) && !container.contains(selection.focusNode))
      ) {
        setDiffHint(null);
      }
    };
    const hideOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDiffHint(null);
    };
    const hideOnScroll = () => setDiffHint(null);
    const scrollContainer = root.current ? findVerticalScrollContainer(root.current) : null;
    document.addEventListener("selectionchange", hideIfCleared);
    document.addEventListener("keydown", hideOnEscape);
    scrollContainer?.addEventListener("scroll", hideOnScroll, { passive: true });
    return () => {
      document.removeEventListener("selectionchange", hideIfCleared);
      document.removeEventListener("keydown", hideOnEscape);
      scrollContainer?.removeEventListener("scroll", hideOnScroll);
    };
  }, [diffHint]);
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
  // 拖动中取拖动范围，新建评论期间保持它的范围高亮；终点行的评论入口在这两种状态下常显。
  // DiffRows 不接收 visible：切到其他视图隐藏审阅面板时，无选区/拖拽态的千行 diff 零重渲染。
  const activeSelected = selected && visible && available ? selected : null;
  const activeStart = drag.range
    ? Math.min(drag.range.start, drag.range.end)
    : activeSelected?.visualStartIndex !== undefined && activeSelected.afterIndex !== undefined
      ? activeSelected.visualStartIndex
      : -1;
  const activeEnd = drag.range
    ? Math.max(drag.range.start, drag.range.end)
    : activeSelected?.afterIndex ?? -1;
  const endpoint = drag.range ? drag.range.end : activeSelected?.endpointIndex;
  const normalizedQuery = searchQuery?.trim() ?? "";
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={root}
          onContextMenu={captureDiffContext}
          onPointerUp={(event) => {
            if (event.button === 0) captureDiffHint();
          }}
          onKeyUp={(event) => {
            if (event.key !== "Escape") captureDiffHint();
          }}
          onScroll={() => setDiffHint(null)}
          className="code-selection overflow-x-auto py-1 font-mono text-xs leading-[1.125rem]"
        >
          {options.sideBySide ? (
            <SplitDiffRows
              rows={rows}
              mergedRows={mergedRows}
              formattedLines={formattedLines}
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
              activeStart={activeStart}
              activeEnd={activeEnd}
              endpoint={endpoint}
              hasDragRange={!!drag.range}
              activeSelected={activeSelected}
              searchQuery={normalizedQuery}
              onExpandFold={onExpandFold}
              onStartDrag={onStartDrag}
              onKeyboardPick={onKeyboardPick}
              onCreateComment={onCreateComment}
              onCancelComment={onCancelComment}
            />
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="w-48"
        onCloseAutoFocus={(event) => {
          if (skipDiffContextAutoFocusRef.current) {
            event.preventDefault();
            skipDiffContextAutoFocusRef.current = false;
          }
        }}
      >
        <ContextMenuItem
          disabled={!diffContext.text}
          onSelect={() => {
            if (diffContext.text) void app.content.copy(diffContext.text);
          }}
        >
          <IconCopy />
          {t("sidePanel.browser.contextMenu.copy")}
        </ContextMenuItem>
        {diffContext.text &&
          available &&
          diffContext.startLine !== null &&
          diffContext.endLine !== null && (
            <>
              <ContextMenuItem
                onSelect={() => {
                  app.composer.addReference(
                    ownerId,
                    createFileLinesReference({
                      path,
                      content: diffContext.text,
                      startLine: diffContext.startLine!,
                      endLine: diffContext.endLine!,
                    }),
                  );
                }}
              >
                <IconQuote />
                {t("sidePanel.file.quoteSelection")}
              </ContextMenuItem>
              {app.sideChats.parentAvailable(ownerId) && (
                <ContextMenuItem
                  onSelect={() => {
                    const reference = createFileLinesReference({
                      path,
                      content: diffContext.text,
                      startLine: diffContext.startLine!,
                      endLine: diffContext.endLine!,
                    });
                    void app.sideChats.open(ownerId, {
                      kind: "references",
                      references: [reference],
                    });
                  }}
                >
                  <IconMessageCircle />
                  {t("chat.quote.askInSideChat")}
                </ContextMenuItem>
              )}
              {diffContext.commentRange && (
                <ContextMenuItem
                  onSelect={() => {
                    if (!diffContext.commentRange) return;
                    skipDiffContextAutoFocusRef.current = true;
                    latestPick.current(
                      diffContext.commentRange.start,
                      diffContext.commentRange.end,
                    );
                  }}
                >
                  <IconMessagePlus />
                  {t("sidePanel.file.commentSelection")}
                </ContextMenuItem>
              )}
            </>
          )}
        <ContextMenuSeparator />
        <ContextMenuItem
          onSelect={() => {
            void app.content.copy(path);
          }}
        >
          <IconClipboardCopy />
          {t("sidePanel.file.copyPath")}
        </ContextMenuItem>
      </ContextMenuContent>
      {diffHint && visible && available && (
        <SelectionRightClickHint
          key={diffHint.key}
          anchor={diffHint.anchor}
          bounds={diffHint.bounds}
          text={t(
            diffHint.canComment
              ? "changes.diff.selectionRightClickHint"
              : "changes.diff.selectionRightClickHintNoComment",
          )}
          onDismiss={() => setDiffHint(null)}
        />
      )}
    </ContextMenu>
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

function renderDiffLineText(
  text: string,
  segments: readonly { text: string; className?: string; changed?: boolean }[] | undefined,
  kind: ParsedDiffLine["kind"],
  searchQuery: string,
) {
  if (searchQuery) {
    const lower = text.toLocaleLowerCase();
    const needle = searchQuery.toLocaleLowerCase();
    if (lower.includes(needle)) {
      const parts: ReactNode[] = [];
      let cursor = 0;
      let hit = lower.indexOf(needle, cursor);
      while (hit !== -1) {
        if (hit > cursor) parts.push(text.slice(cursor, hit));
        parts.push(
          <mark key={hit} className="rounded-xs bg-warning/35 text-foreground">
            {text.slice(hit, hit + needle.length)}
          </mark>,
        );
        cursor = hit + needle.length;
        hit = lower.indexOf(needle, cursor);
      }
      if (cursor < text.length) parts.push(text.slice(cursor));
      return parts;
    }
  }
  if (!segments) return text || "\u00a0";
  const wordBg =
    kind === "add"
      ? "review-diff-word-add"
      : kind === "remove"
        ? "review-diff-word-remove"
        : "";
  return segments.map((seg, i) => (
    <span
      key={i}
      className={
        (seg.className ?? "") + (seg.changed && wordBg ? " " + wordBg : "")
      }
    >
      {seg.text}
    </span>
  ));
}

const SplitDiffRows = memo(function SplitDiffRows({
  rows,
  mergedRows,
  formattedLines,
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
  commentsByIndex: ReadonlyMap<number, readonly ReviewComment[]>;
  wordWrap: boolean;
  loadFullFiles: boolean;
  ownerId: string;
  searchQuery: string;
  onExpandFold(id: string): void;
}) {
  const { t, n } = useCoreMessages();
  const pairs = useMemo(() => buildSideBySidePairs(rows), [rows]);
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
            const label = t("changes.diff.unmodifiedLines", { count: n(count) });
            return loadFullFiles && row.foldedRows?.length && row.foldId ? (
              <button
                key={`fold-${index}`}
                type="button"
                className="flex w-full items-center gap-2 border-y border-border/40 bg-muted/35 px-3 py-1 text-left font-sans text-2xs text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                onClick={() => onExpandFold(row.foldId!)}
              >
                <IconSelector className="size-3 shrink-0" />
                <span>{label}</span>
              </button>
            ) : (
              <div
                key={`fold-${index}`}
                className="border-y border-border/40 bg-muted/35 px-3 py-1 font-sans text-2xs text-muted-foreground"
              >
                {label}
              </div>
            );
          }
          return (
            <div key={`full-${index}`} className="bg-muted/30 px-3 py-0.5 text-2xs italic text-muted-foreground/75">
              {row.metaKind ? t("changes.diff." + row.metaKind) : row.text || " "}
            </div>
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
                <span className="w-10 shrink-0 select-none pr-2 text-right tabular-nums text-muted-foreground/55">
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
                <span className="w-10 shrink-0 select-none pr-2 text-right tabular-nums text-muted-foreground/55">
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
