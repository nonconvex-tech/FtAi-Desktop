import { memo, useMemo, useRef, useState, type RefObject } from "react";
import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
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
  directLineForSide,
  normalizeReviewDiffSelection,
  relocateLines,
  reviewCommentSideForDiffKind,
  reviewCommentsConflict,
  reviewCommentsForReviewView,
  snapshotReviewDiffSelection,
  stableTextIdentity,
  type ReviewCommentSide,
  type ReviewCommentTarget,
} from "@/lib/review-comment";
import { cn } from "@/lib/utils";
import type { RangeDrafts } from "@/stores/react/comment-drafts";
import type { ReviewComment } from "@/types";
import { ContextMenuSeparator } from "../ui/ContextMenu";
import { CodeSelectionArea, type CodeSelection } from "./CodeSelectionArea";
import { DiffLine, DiffLines } from "./DiffLines";
import { CommentForm, SavedComment } from "./ReviewComments";

/** 一行代码在某一侧的行号；折叠段与说明行没有。 */
function lineOn(row: ParsedDiffLine, side: ReviewCommentSide) {
  return reviewCommentSideForDiffKind(row.kind) && directLineForSide(row, side);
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
  drafts,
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
  /** 没写完的评论。 */
  drafts: RangeDrafts;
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
    { display, parsed } = useParsedDiff({ path, before, after, diff }, options);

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
    own = useStore(
      drafts.store,
      useShallow((state) =>
        state.drafts.filter((draft) => draft.range === drafts.range && draft.path === path),
      ),
    ),
    // 草稿现在对着哪几行：由开始写时的全文与现在的算出来，文件怎么变都跟着
    writing = useMemo(
      () =>
        own.map((draft) => {
          const { side, startLine, endLine } = draft.target,
            left = side === "left",
            now = left ? before : after;
          if (draft.source === null || now === null)
            return { draft, target: draft.target, changed: draft.source !== now };
          const { changed, ...lines } = relocateLines(draft.source, now, startLine, endLine);
          return {
            draft,
            changed,
            target: {
              ...draft.target,
              ...lines,
              scopeId,
              sourceIdentity: left ? leftIdentity : rightIdentity,
            },
          };
        }),
      [own, before, after, scopeId, leftIdentity, rightIdentity],
    ),
    // 用户点开过的折叠段，以及里面挂着评论的折叠段，都展开
    rows = useMemo(() => {
      const anchors = [...comments, ...writing.map(({ target }) => target)];
      return parsed.flatMap((row) =>
        row.foldedRows &&
        (folds.has(row.foldId!) ||
          row.foldedRows.some((folded) =>
            anchors.some(({ side, endLine }) => lineOn(folded, side) === endLine),
          ))
          ? row.foldedRows
          : [row],
      );
    }, [parsed, folds, comments, writing]),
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

  /** 从第 a 行到第 b 行能不能写评论；跨过折叠段，或同一范围已经有评论时不能。 */
  function targetAt(a: number, b: number): ReviewCommentTarget | null {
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
      },
      taken = [...(all ?? []), ...writing.map((item) => item.target)];
    return taken.some((item) => reviewCommentsConflict(item, target)) ? null : target;
  }
  function write(target: ReviewCommentTarget, comment?: ReviewComment) {
    drafts.open({ path, target, comment, source: target.side === "left" ? before : after });
  }
  function pick(a: number, b: number) {
    const target = targetAt(a, b);
    if (target) write(target);
  }
  const drag = useDiffRange({ root, scroller, visible, onPick: pick }),
    // 卡片挂在评论的最后一行下面；那一行不在差异里时（只读到局部差异），挂在它前面最近的一行
    placed = writing.map(({ draft, target, changed }) => {
      let from = -1,
        row = 0;
      rows.forEach((item, index) => {
        const line = lineOn(item, target.side);
        if (line === undefined) return;
        if (from < 0 && line >= target.startLine) from = index;
        if (line <= target.endLine) row = index;
      });
      return { draft, target, changed, from, row };
    }),
    // 高亮拖过的行，以及新写的评论针对的行
    highlights = placed
      .filter(({ draft }) => !draft.comment)
      .map(({ from, row }) => ({ from, to: row, endpoint: row }));
  if (drag.range) {
    const { start, end } = drag.range;
    highlights.push({ from: Math.min(start, end), to: Math.max(start, end), endpoint: end });
  }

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
      target = !sideBySide && start !== null && end !== null ? targetAt(start, end) : null,
      range = selection.getRangeAt(0);
    return {
      text,
      lines: span && { ...span, content: text },
      comment: target ? () => write(target) : undefined,
      anchor: quoteRangeAnchorRect([...range.getClientRects()], range.getBoundingClientRect()),
    };
  }

  const form = ({ draft, target, changed }: (typeof writing)[number]) => (
    <CommentForm
      key={draft.id}
      ownerId={ownerId}
      target={target}
      comment={draft.comment}
      codeChanged={changed}
      memory={draft.memory}
      onWrite={(text) => drafts.write(draft, text)}
      onClose={() => drafts.close(draft)}
    />
  );
  if (!rows.length)
    return (
      <>
        <p className="px-3 py-4 text-xs text-muted-foreground">{t("changes.diff.empty")}</p>
        {writing.map(form)}
      </>
    );
  const segments = (index: number) => {
      // 空行也要有一个字符，否则没有高度
      const text = rows[index]!.text || " ";
      return mergeSegments(
        words?.get(index) ?? [{ text, changed: false }],
        syntax?.[index] ?? [{ text, className: "" }],
      );
    },
    // 正在修改的评论由编辑框代替
    saved = comments.filter(({ id }) => !own.some(({ comment }) => comment?.id === id)),
    savedBelow = (cells: DiffLineCells) =>
      saved.filter(({ side, endLine }) =>
        cells.some((index) => index !== null && lineOn(rows[index]!, side) === endLine),
      );
  return (
    <CodeSelectionArea
      area={root}
      className="code-selection overflow-x-auto py-1 font-mono text-xs leading-[1.125rem]"
      ownerId={ownerId}
      path={path}
      hints={visible && !own.length && !drag.range}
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
                highlights={highlights}
                dragging={!!drag.range}
                onExpandFold={(foldId) => setFolds((current) => new Set(current).add(foldId))}
                onStartDrag={drag.start}
                onKeyboardPick={(index) => pick(index, index)}
              />
              {savedBelow(cells).map((comment) => (
                <SavedComment
                  key={comment.id}
                  ownerId={ownerId}
                  comment={comment}
                  onEdit={() => write(comment, comment)}
                />
              ))}
              {placed.filter(({ row }) => cells.includes(row)).map(form)}
            </>
          )}
        </DiffLines>
      </div>
    </CodeSelectionArea>
  );
});
