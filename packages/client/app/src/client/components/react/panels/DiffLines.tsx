import {
  Fragment,
  useRef,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { IconChevronsDown, IconChevronsUp, IconPlus, IconSelector } from "@tabler/icons-react";
import { markHits, type mergeSegments } from "@/composables/react/diff";
import { useCoreMessages } from "@/composables/react/useCoreMessages";
import { useNear } from "@/composables/react/useNear";
import type { DiffLineCells, ParsedDiffLine } from "@/lib/change-display";
import { cn } from "@/lib/utils";
import { Button } from "../ui/Button";

/** 一段多少行。太大时滚到新的一段会卡一下，太小则要观察的段太多。 */
const CHUNK_LINES = 100;
/** 还没画过的行按这个高度占位，画出来后以实际高度为准。 */
const LINE_HEIGHT = 18;

interface DiffLinesProps {
  lines: readonly DiffLineCells[];
  scroller: RefObject<HTMLElement>;
  visible: boolean;
  /** 画其中一行。 */
  children(cells: DiffLineCells): ReactNode;
}

/** 分段画差异行：滚到附近的段才画，滚远了换成等高的占位。 */
export function DiffLines({ lines, ...props }: DiffLinesProps) {
  const chunks: ReactNode[] = [];
  for (let start = 0; start < lines.length; start += CHUNK_LINES)
    chunks.push(
      <DiffChunk
        key={start}
        {...props}
        lines={lines.slice(start, start + CHUNK_LINES)}
        // 开头一段随文件一起画出来，不先闪一下占位
        initial={start === 0}
      />,
    );
  return <>{chunks}</>;
}

function DiffChunk({ lines, initial, scroller, visible, children }: DiffLinesProps & { initial: boolean }) {
  const chunk = useRef<HTMLDivElement>(null),
    { near, height } = useNear(chunk, {
      scroller,
      visible,
      initial,
      measure: () => chunk.current!.offsetHeight,
    });
  return (
    <div ref={chunk} style={near ? undefined : { height: height ?? lines.length * LINE_HEIGHT }}>
      {near && lines.map((cells, index) => <Fragment key={index}>{children(cells)}</Fragment>)}
    </div>
  );
}

interface CodeStyle {
  /** 行号列的宽度，按最大的行号算。 */
  gutter: CSSProperties;
  wordWrap: boolean;
  searchQuery: string;
}

interface CellProps extends CodeStyle {
  row: ParsedDiffLine;
  index: number;
  /** 代码按着色与改动切成的几段。 */
  segments: ReturnType<typeof mergeSegments>;
}

export interface LineRange {
  from: number;
  to: number;
  endpoint: number;
}

interface LineCommenting {
  /** 拖选中或正在写评论的行；加号停在 `endpoint`。 */
  highlights: readonly LineRange[];
  /** 拖选中，别的行悬停也不出加号。 */
  dragging: boolean;
  onStartDrag(event: ReactPointerEvent, index: number): void;
  onKeyboardPick(index: number): void;
}

/** 差异里的一行：折叠段、说明，或者代码。代码在统一视图里占一格，双栏里左旧右新两格。 */
export function DiffLine({
  cells,
  rows,
  segments,
  onExpandFold,
  highlights,
  dragging,
  onStartDrag,
  onKeyboardPick,
  ...style
}: CodeStyle &
  LineCommenting & {
    cells: DiffLineCells;
    rows: readonly ParsedDiffLine[];
    segments(index: number): CellProps["segments"];
    onExpandFold(foldId: string): void;
  }) {
  const cell = (index: number): CellProps => ({
    ...style,
    index,
    row: rows[index]!,
    segments: segments(index),
  });
  if (cells.length > 1)
    return (
      <div className="grid grid-cols-2 border-b border-border/15 [&>:first-child]:border-r [&>:first-child]:border-border/40">
        {cells.map((index, side) =>
          index === null ? (
            <div key={side} className="bg-muted/20" />
          ) : (
            <SplitCell key={side} {...cell(index)} />
          ),
        )}
      </div>
    );
  const index = cells[0]!,
    row = rows[index]!;
  if (row.kind === "fold") return <FoldLine row={row} onExpand={onExpandFold} />;
  if (row.kind === "meta") return <MetaLine row={row} />;
  return <UnifiedCell {...cell(index)} {...{ highlights, dragging, onStartDrag, onKeyboardPick }} />;
}

/** 删除行显示旧文件的行号，其余显示当前文件的。 */
const lineNumber = (row: ParsedDiffLine) => row.newLine ?? row.oldLine;
/** 不换行时代码把整块撑宽，横向一起滚动。 */
const cellWidth = (wordWrap: boolean) => (wordWrap ? "min-w-0" : "min-w-max");

const TONES = {
  add: {
    background: "review-diff-line-add",
    word: "review-diff-word-add",
    bar: "before:bg-success",
    number: "text-success",
  },
  remove: {
    background: "review-diff-line-remove",
    word: "review-diff-word-remove",
    bar: "before:bg-destructive",
    number: "text-destructive",
  },
};
const toneOf = ({ kind }: ParsedDiffLine) =>
  kind === "add" || kind === "remove" ? TONES[kind] : undefined;

function SplitCell({ row, index, gutter, ...code }: CellProps) {
  return (
    <div
      data-review-row={index}
      className={cn("flex", cellWidth(code.wordWrap), toneOf(row)?.background)}
    >
      <span className="shrink-0 select-none pr-2 text-right tabular-nums text-tertiary" style={gutter}>
        {lineNumber(row)}
      </span>
      <Code {...code} tone={toneOf(row)} className="pr-2" />
    </div>
  );
}

/** 统一视图里增删行另有左侧竖条与同色的行号；悬停时行号上出现加号，点它或按住拖选几行来写评论。 */
function UnifiedCell({
  row,
  index,
  gutter,
  highlights,
  dragging,
  onStartDrag,
  onKeyboardPick,
  ...code
}: CellProps & LineCommenting) {
  const { t } = useCoreMessages(),
    tone = toneOf(row),
    selected = highlights.some(({ from, to }) => index >= from && index <= to);
  return (
    <div
      data-review-row={index}
      className={cn(
        "flex items-baseline",
        cellWidth(code.wordWrap),
        // 底色二选一：普通类优先级高于工具类，两者同挂会盖掉选中色
        selected ? "bg-primary/15" : tone?.background,
        tone
          ? ["relative before:pointer-events-none before:absolute before:inset-y-0 before:left-0 before:w-1", tone.bar]
          : "text-foreground/85",
      )}
    >
      <span
        className={cn(
          "relative shrink-0 select-none self-stretch border-r border-border/60 pr-2 text-right text-xs tabular-nums",
          tone?.number ?? "text-tertiary",
        )}
        style={gutter}
      >
        {lineNumber(row)}
        <Button
          size="icon-xs"
          className={cn(
            "absolute right-2 -top-[3px] z-10 touch-none",
            !highlights.some(({ endpoint }) => endpoint === index) && "invisible",
            // 不用 group-hover：它只在主输入是鼠标时生效，触屏上点了行也出不来
            !dragging && "[[data-review-row]:hover_&]:visible",
          )}
          aria-label={t("changes.reviewComment.addLine", {
            side: row.kind === "remove" ? "L" : "R",
            line: lineNumber(row),
          })}
          onPointerDown={(event) => onStartDrag(event, index)}
          onClick={(event) => {
            // 鼠标在松开时已经选好行，这里只管键盘
            if (event.detail === 0) onKeyboardPick(index);
          }}
        >
          <IconPlus aria-hidden="true" />
        </Button>
      </span>
      <Code {...code} tone={tone} className="pl-2 pr-4" />
    </div>
  );
}

/** 一行代码：语法着色，改动的词加底色，查找命中的文字再标出来。 */
function Code({
  segments,
  tone,
  wordWrap,
  searchQuery,
  className,
}: Pick<CellProps, "segments" | "wordWrap" | "searchQuery"> & {
  tone: (typeof TONES)["add"] | undefined;
  className: string;
}) {
  return (
    <code
      className={cn(
        "text-selectable",
        wordWrap ? "min-w-0 flex-1 whitespace-pre-wrap break-words" : "shrink-0 whitespace-pre",
        className,
      )}
    >
      {markHits(segments, searchQuery).map(({ text, className: syntax, changed, hit }, index) => (
        <span key={index} className={cn(syntax, changed && tone?.word) || undefined}>
          {hit ? <mark className="rounded-xs bg-warning/35 text-foreground">{text}</mark> : text}
        </span>
      ))}
    </code>
  );
}

/** 一段没改动的行；手里有全文时可以点开。 */
function FoldLine({ row, onExpand }: { row: ParsedDiffLine; onExpand(foldId: string): void }) {
  const { t, n } = useCoreMessages(),
    count = n(row.foldedLineCount ?? 0),
    label = t("changes.diff.unmodifiedLines", { count }),
    className = "w-full bg-muted/45 px-3 py-1 font-sans text-xs text-muted-foreground";
  if (!row.foldedRows) return <div className={className}>{label}</div>;
  const Icon = { up: IconChevronsUp, down: IconChevronsDown, both: IconSelector }[
    row.foldDirection ?? "both"
  ];
  return (
    <button
      type="button"
      className={cn("focus-ring flex items-center gap-1.5 text-left hover:text-foreground", className)}
      aria-label={t("changes.diff.expandUnmodifiedLines", { count })}
      onClick={() => onExpand(row.foldId!)}
    >
      <Icon className="size-3 shrink-0" />
      {label}
    </button>
  );
}

/** 说明行（如二进制文件、权限变更）：自然语言，用正文字体。 */
function MetaLine({ row }: { row: ParsedDiffLine }) {
  const { t } = useCoreMessages();
  return (
    <div className="px-3 py-0.5 font-sans text-xs italic text-tertiary">
      {row.metaKind ? t("changes.diff." + row.metaKind) : row.text || " "}
    </div>
  );
}
