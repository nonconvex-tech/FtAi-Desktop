import { memo, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useStore } from "zustand";
import { mergeSegments, wordSegments } from "@/composables/react/diff";
import { useApplication } from "@/composables/react/useApplication";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useDiffRange } from "@/composables/react/useDiffRange";
import { useDiffSyntax, useParsedDiff } from "@/composables/react/useParsedDiff";
import {
  layoutDiffLines,
  MAX_DIFF_PARSE_CHARS,
  type DiffLineCells,
  type ParsedDiffLine,
} from "@/lib/change-display";
import type { ChangeViewOptions } from "@/lib/change-view-options";
import { quoteRangeAnchorRect } from "@/lib/chat-quote-menu";
import {
  diffSelectionLines,
  normalizeReviewDiffSelection,
  reviewCommentSideForDiffKind,
  reviewCommentsConflict,
  reviewCommentsForReviewView,
  snapshotReviewDiffSelection,
  stableTextIdentity,
  type ReviewCommentTarget,
} from "@/lib/review-comment";
import { cn } from "@/lib/utils";
import type { ReviewComment } from "@/types";
import { ContextMenuSeparator } from "../ui/ContextMenu";
import { CodeSelectionArea, type CodeSelection } from "./CodeSelectionArea";
import { DiffLine, DiffLines } from "./DiffLines";
import { NewComment, SavedComment } from "./ReviewComments";

/** 正在写的评论和它占的行：`from` 到 `to` 高亮，卡片挂在 `to` 下面，加号停在 `endpoint`（拖动或点击的终点）。 */
interface Writing {
  target: ReviewCommentTarget;
  from: number;
  to: number;
  endpoint: number;
}

/** 评论挂在它结束行之后；左侧评论按旧文件行号，右侧按新文件行号。 */
function commentEndsAt(comment: ReviewComment, row: ParsedDiffLine) {
  return (
    !!reviewCommentSideForDiffKind(row.kind) &&
    comment.endLine === (comment.side === "left" ? row.oldLine : row.newLine)
  );
}

/** 选区一端所在的差异行；不在行上（如落在评论卡片里）时为 null。 */
function rowIndexAt(node: Node | null) {
  const element = node instanceof Element ? node : node?.parentElement,
    row = element?.closest<HTMLElement>("[data-review-row]");
  return row ? Number(row.dataset.reviewRow) : null;
}

/** 一个文件的差异，统一或双栏显示；选中代码可以引用、提问，行上可以写评论。 */
export const DiffContent = memo(function DiffContent({
  path,
  leftPath = path,
  before,
  after,
  diff,
  ownerId,
  scopeId,
  scroller,
  visible,
  options,
  searchQuery,
}: {
  path: string;
  /** 改名前的路径。 */
  leftPath?: string;
  before: string | null;
  after: string | null;
  diff: string;
  ownerId: string;
  scopeId: string;
  /** 纵向滚动的列表，差异自己只有横向滚动。 */
  scroller: RefObject<HTMLElement>;
  visible: boolean;
  options: ChangeViewOptions;
  searchQuery: string;
}) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    { sideBySide, wordDiffs } = options,
    // 双栏不换行的话，一行长代码就会把另一侧推出屏幕
    wordWrap = sideBySide || options.wordWrap,
    root = useRef<HTMLDivElement>(null),
    [folds, setFolds] = useState<ReadonlySet<string>>(new Set()),
    [writing, setWriting] = useState<Writing | null>(null),
    { display, parsed } = useParsedDiff({ path, before, after, diff }, options);
  useEffect(() => {
    setFolds(new Set());
    setWriting(null);
  }, [display]);

  const leftIdentity = useMemo(() => stableTextIdentity(before ?? ""), [before]),
    rightIdentity = useMemo(() => stableTextIdentity(after ?? ""), [after]),
    all = useStore(
      app.workspace.drafts.store,
      (state) => state.drafts.get(ownerId)?.draftReviewComments,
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
    ),
    // 用户点开过的折叠段，以及里面挂着评论的折叠段，都展开
    rows = useMemo(
      () =>
        parsed.flatMap((row) =>
          row.foldedRows &&
          (folds.has(row.foldId!) ||
            row.foldedRows.some((folded) => comments.some((item) => commentEndsAt(item, folded))))
            ? row.foldedRows
            : [row],
        ),
      [parsed, folds, comments],
    ),
    lines = useMemo(() => layoutDiffLines(rows, sideBySide), [rows, sideBySide]),
    syntax = useDiffSyntax(path, rows),
    words = useMemo(
      () => (wordDiffs && display.length <= MAX_DIFF_PARSE_CHARS ? wordSegments(rows) : null),
      [rows, display, wordDiffs],
    ),
    gutter = useMemo(() => {
      const last = rows.reduce((max, row) => Math.max(max, row.oldLine ?? 0, row.newLine ?? 0), 0);
      return { width: `calc(${Math.max(4, String(last).length)}ch + 1.5rem)` };
    }, [rows]);

  /** 从第 a 行到第 b 行能不能写评论；跨过折叠段，或同一范围已有评论时不能。 */
  function writingAt(a: number, b: number): Writing | null {
    const range = normalizeReviewDiffSelection(rows, a, b);
    if (!range) return null;
    const { side, startLine, endLine } = range,
      left = side === "left",
      snapshot = snapshotReviewDiffSelection(rows, side, startLine, endLine, left ? before : after);
    if (snapshot === undefined) return null;
    const target: ReviewCommentTarget = {
      origin: "review",
      scopeId,
      path: left ? leftPath : path,
      side,
      startLine,
      endLine,
      snapshot,
      sourceIdentity: left ? leftIdentity : rightIdentity,
      contextIdentity: `${scopeId}:${a}:${b}`,
    };
    if (all?.some((item) => reviewCommentsConflict(item, target))) return null;
    return { target, from: range.visualStartIndex, to: range.visualEndIndex, endpoint: b };
  }
  function pick(a: number, b: number) {
    const next = writingAt(a, b);
    if (next) setWriting(next);
  }
  const drag = useDiffRange({ root, scroller, visible, onPick: pick }),
    // 拖动中高亮拖过的行，写评论期间高亮它针对的行
    highlight = drag.range
      ? {
          from: Math.min(drag.range.start, drag.range.end),
          to: Math.max(drag.range.start, drag.range.end),
          endpoint: drag.range.end,
          dragging: true,
        }
      : writing;

  function readSelection(): CodeSelection | null {
    const host = root.current,
      selection = window.getSelection();
    if (!host || !selection?.rangeCount || selection.isCollapsed) return null;
    const ends = [selection.anchorNode, selection.focusNode].map((node) =>
      host.contains(node) ? { row: rowIndexAt(node) } : null,
    );
    if (!ends[0] && !ends[1]) return null;
    const text = selection.toString();
    if (!text) return null;
    const start = ends[0]?.row ?? null,
      end = ends[1]?.row ?? null,
      span = diffSelectionLines(rows, start, end),
      // 双栏里一次选区会横跨两侧，对不上单侧的行，不提供评论
      writable = !sideBySide && start !== null && end !== null ? writingAt(start, end) : null,
      range = selection.getRangeAt(0);
    return {
      text,
      lines: span && { ...span, content: text },
      comment: writable ? () => setWriting(writable) : undefined,
      anchor: quoteRangeAnchorRect([...range.getClientRects()], range.getBoundingClientRect()),
    };
  }

  if (!rows.length)
    return (
      <p className="px-3 py-4 text-xs text-muted-foreground">{t("changes.diff.empty")}</p>
    );
  const segments = (index: number) => {
      // 空行也要有一个字符，否则没有高度
      const text = rows[index]!.text || " ";
      return mergeSegments(
        words?.get(index) ?? [{ text, changed: false }],
        syntax?.[index] ?? [{ text, className: "" }],
      );
    },
    commentsBelow = (cells: DiffLineCells) =>
      comments.filter((comment) =>
        cells.some((index) => index !== null && commentEndsAt(comment, rows[index]!)),
      );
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
      <div
        className={cn(!wordWrap && "w-max", sideBySide ? "min-w-[max(100%,34rem)]" : "min-w-full")}
      >
        <DiffLines lines={lines} scroller={scroller} visible={visible}>
          {(cells) => (
            <>
              <DiffLine
                cells={cells}
                rows={rows}
                segments={segments}
                gutter={gutter}
                wordWrap={wordWrap}
                searchQuery={searchQuery}
                highlight={highlight}
                onExpandFold={(foldId) => setFolds((current) => new Set(current).add(foldId))}
                onStartDrag={(event, index) => {
                  setWriting(null);
                  drag.start(event, index);
                }}
                onKeyboardPick={(index) => pick(index, index)}
              />
              {commentsBelow(cells).map((comment) => (
                <SavedComment key={comment.id} ownerId={ownerId} comment={comment} />
              ))}
              {writing && cells.includes(writing.to) && (
                <NewComment
                  key={writing.target.contextIdentity}
                  ownerId={ownerId}
                  target={writing.target}
                  onClose={() => setWriting(null)}
                />
              )}
            </>
          )}
        </DiffLines>
      </div>
    </CodeSelectionArea>
  );
});
