import { createTwoFilesPatch } from "diff";
import { displayDirectoryName } from "./path-display.ts";

/** 把 Markdown 图片地址解析为工作目录内的规范相对路径；远程或越界地址不处理。 */
export function resolveMarkdownImagePath(markdownPath: string, source: string): string | undefined {
  const rawPath = source.trim().split(/[?#]/, 1)[0];
  if (!rawPath || rawPath.startsWith("//") || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(rawPath)) {
    return undefined;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath).replace(/\\/g, "/");
  } catch {
    return undefined;
  }

  const fromRoot = decodedPath.startsWith("/");
  const baseDirectory = displayDirectoryName(markdownPath.replace(/\\/g, "/"));
  const parts = (fromRoot ? decodedPath.slice(1) : `${baseDirectory}/${decodedPath}`).split("/");
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!normalized.length) return undefined;
      normalized.pop();
      continue;
    }
    normalized.push(part);
  }
  return normalized.length ? normalized.join("/") : undefined;
}

/**
 * 单个 Diff 文本解析上限，按 `diff.length`（UTF-16 字符数）比较，对齐 Git Review 与后端安全阈值。
 * 超过该上限的 Diff 放弃逐行 AST/DOM 构建，回退为熔断提示行，防止渲染进程 OOM。
 */
export const MAX_DIFF_PARSE_CHARS = 512 * 1024;

/**
 * 单个 Diff 解析的最大行数上限，防止极端长文件在循环中分配数百万个 JS 对象。
 */
export const MAX_DIFF_PARSE_ROWS = 5000;

export type ParsedDiffLineKind = "context" | "add" | "remove" | "fold" | "meta";

export interface ParsedDiffLine {
  kind: ParsedDiffLineKind;
  text: string;
  metaKind?: "noFinalNewline" | "binaryFiles" | "diffTooLarge";
  oldLine?: number;
  newLine?: number;
  foldedLineCount?: number;
  foldedRows?: ParsedDiffLine[];
  foldId?: string;
  foldDirection?: "up" | "down" | "both";
}

export type DiffFileKind = "add" | "update" | "delete";

/** 根据完整的新旧文本生成包含全部上下文的展示 diff。 */
export function createFullFileDiff(
  path: string,
  oldContent: string,
  newContent: string,
  showWhitespace: boolean,
): string {
  return createDisplayDiff(path, oldContent, newContent, showWhitespace, Number.MAX_SAFE_INTEGER);
}

/** 根据完整的新旧文本生成普通上下文或完整上下文的展示补丁。 */
export function createDisplayDiff(
  path: string,
  oldContent: string,
  newContent: string,
  showWhitespace: boolean,
  context = 3,
): string {
  const options = showWhitespace
    ? { context }
    : {
        context,
        comparator: (left: string, right: string) => (
          left.replace(/\s/g, "") === right.replace(/\s/g, "")
        ),
      };
  return createTwoFilesPatch(
    `a/${path}`,
    `b/${path}`,
    oldContent,
    newContent,
    undefined,
    undefined,
    options,
  );
}

/**
 * 完整文件仍按普通 diff 的上下文密度展示，大段未修改内容收成可展开区段。
 * 补丁本身产生的 fold 没有 foldedRows，因此只负责提示，不会被误判为可展开。
 */
export function collapseUnchangedRows(
  rows: ParsedDiffLine[],
  context = 3,
): ParsedDiffLine[] {
  const collapsed: ParsedDiffLine[] = [];
  const hasChangeAfter = new Array<boolean>(rows.length + 1).fill(false);
  for (let cursor = rows.length - 1; cursor >= 0; cursor -= 1) {
    const row = rows[cursor];
    hasChangeAfter[cursor] = hasChangeAfter[cursor + 1]
      || row?.kind === "add"
      || row?.kind === "remove";
  }
  let hasChangedBefore = false;
  let index = 0;

  while (index < rows.length) {
    if (rows[index]?.kind !== "context") {
      const row = rows[index];
      collapsed.push(row);
      if (row?.kind === "add" || row?.kind === "remove") hasChangedBefore = true;
      index += 1;
      continue;
    }

    const start = index;
    while (rows[index]?.kind === "context") index += 1;
    const run = rows.slice(start, index);
    const leadingContext = hasChangedBefore ? Math.min(context, run.length) : 0;
    const trailingContext = hasChangeAfter[index]
      ? Math.min(context, run.length - leadingContext)
      : 0;
    const hidden = run.slice(leadingContext, run.length - trailingContext);

    if (!hidden.length) {
      collapsed.push(...run);
      continue;
    }

    collapsed.push(...run.slice(0, leadingContext));
    const first = hidden[0];
    collapsed.push({
      kind: "fold",
      text: "",
      oldLine: first?.oldLine,
      newLine: first?.newLine,
      foldedLineCount: hidden.length,
      foldedRows: hidden,
      foldId: `full:${first?.oldLine ?? 0}:${first?.newLine ?? 0}:${hidden.length}`,
      foldDirection: !hasChangedBefore && hasChangeAfter[index]
        ? "up"
        : hasChangedBefore && !hasChangeAfter[index]
          ? "down"
          : "both",
    });
    collapsed.push(...run.slice(run.length - trailingContext));
  }

  return collapsed;
}

/** 画出来的一行由几格组成；格子里是 `rows` 的下标，null 表示这一侧没有对应的行。 */
export type DiffLineCells = readonly (number | null)[];

/**
 * 差异行怎么排。统一视图一行一格；双栏左旧右新两格，连续的删除与新增逐行对齐，未改动的行两侧都画。
 * 折叠段与说明行在两种视图里都独占一行。
 */
export function layoutDiffLines(
  rows: readonly ParsedDiffLine[],
  sideBySide: boolean,
): DiffLineCells[] {
  if (!sideBySide) return rows.map((_, index) => [index]);
  const lines: DiffLineCells[] = [];
  let removed: number[] = [];
  let added: number[] = [];
  const flush = () => {
    for (let index = 0; index < Math.max(removed.length, added.length); index += 1) {
      lines.push([removed[index] ?? null, added[index] ?? null]);
    }
    removed = [];
    added = [];
  };
  rows.forEach(({ kind }, index) => {
    if (kind === "remove") removed.push(index);
    else if (kind === "add") added.push(index);
    else {
      flush();
      lines.push(kind === "context" ? [index, index] : [index]);
    }
  });
  flush();
  return lines;
}

/** 新文件的开始：diff 内容行总以 +、-、空格开头，这些前缀不会出现在 hunk 内的内容里。 */
const FILE_START_PATTERN = /^(diff --git |Index: )/;
/** 文件头行；只在 hunk 之外识别，hunk 内以 "-- " 或 "++ " 开头的内容行会写成 "--- " 或 "+++ "。 */
const FILE_HEADER_PATTERN = /^(index |={3,}$|--- |\+\+\+ |new file mode |deleted file mode |similarity index |rename (from|to) )/;

function hasUnifiedStructure(lines: readonly string[]): boolean {
  return lines.some((line) => (
    line.startsWith("diff --git ")
    || line.startsWith("@@ ")
    || line.startsWith("--- ")
    || line.startsWith("+++ ")
  ));
}

export function parseUnifiedDiff(diff: string, fileKind?: DiffFileKind): ParsedDiffLine[] {
  if (!diff) return [];

  // 安全熔断：超过 MAX_DIFF_PARSE_CHARS 的单文件补丁不再进行全量行对象生成，直接返回提示行
  if (diff.length > MAX_DIFF_PARSE_CHARS) {
    return [{ kind: "meta", text: "", metaKind: "diffTooLarge" }];
  }

  const rows: ParsedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  const lines = diff.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  if (!hasUnifiedStructure(lines) && (fileKind === "add" || fileKind === "delete")) {
    const cappedLines = lines.length > MAX_DIFF_PARSE_ROWS ? lines.slice(0, MAX_DIFF_PARSE_ROWS) : lines;
    const mapped: ParsedDiffLine[] = cappedLines.map((line, index) => fileKind === "add"
      ? { kind: "add" as const, text: line, newLine: index + 1 }
      : { kind: "remove" as const, text: line, oldLine: index + 1 });
    if (lines.length > MAX_DIFF_PARSE_ROWS) {
      mapped.push({ kind: "meta", text: "", metaKind: "diffTooLarge" });
    }
    return mapped;
  }

  for (const line of lines) {
    if (rows.length >= MAX_DIFF_PARSE_ROWS) {
      rows.push({ kind: "meta", text: "", metaKind: "diffTooLarge" });
      break;
    }
    if (FILE_START_PATTERN.test(line)) {
      inHunk = false;
      continue;
    }
    if (!inHunk && FILE_HEADER_PATTERN.test(line)) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (hunk) {
      const nextOldLine = Number(hunk[1]);
      const nextNewLine = Number(hunk[2]);
      const omittedOldLines = nextOldLine - (inHunk ? oldLine : 1);
      const omittedNewLines = nextNewLine - (inHunk ? newLine : 1);
      const omittedLineCount = Math.max(0, omittedOldLines, omittedNewLines);
      if (omittedLineCount > 0) {
        rows.push({
          kind: "fold",
          text: "",
          oldLine: inHunk ? oldLine : 1,
          newLine: inHunk ? newLine : 1,
          foldedLineCount: omittedLineCount,
          foldId: `patch:${rows.length}:${nextOldLine}:${nextNewLine}`,
          foldDirection: inHunk ? "both" : "up",
        });
      }
      oldLine = nextOldLine;
      newLine = nextNewLine;
      inHunk = true;
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) {
      rows.push({ kind: "meta", text: "", metaKind: "noFinalNewline" });
      continue;
    }
    if (line.startsWith("Binary files ")) {
      rows.push({ kind: "meta", text: "", metaKind: "binaryFiles" });
      continue;
    }
    if (!inHunk && (line.startsWith("+") || line.startsWith("-"))) {
      oldLine = 1;
      newLine = 1;
      inHunk = true;
    }
    if (!inHunk) {
      if (line) rows.push({ kind: "meta", text: line });
      continue;
    }
    if (line.startsWith("+")) {
      rows.push({ kind: "add", text: line.slice(1), newLine });
      newLine += 1;
      continue;
    }
    if (line.startsWith("-")) {
      rows.push({ kind: "remove", text: line.slice(1), oldLine });
      oldLine += 1;
      continue;
    }
    const text = line.startsWith(" ") ? line.slice(1) : line;
    rows.push({ kind: "context", text, oldLine, newLine });
    oldLine += 1;
    newLine += 1;
  }
  return rows;
}

export function diffStats(diff: string, fileKind?: DiffFileKind): { added: number; removed: number } {
  if (!diff) return { added: 0, removed: 0 };

  // 快速统计：无需为每一行分配 ParsedDiffLine 结构，极大减轻垃圾回收负担。
  // 超过 MAX_DIFF_PARSE_CHARS 的超大 diff 仅扫描安全切片，避免主线程卡顿。
  const scanText = diff.length > MAX_DIFF_PARSE_CHARS
    ? diff.slice(0, MAX_DIFF_PARSE_CHARS)
    : diff;

  let added = 0;
  let removed = 0;
  let inHunk = false;

  const lines = scanText.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();

  if (!hasUnifiedStructure(lines) && (fileKind === "add" || fileKind === "delete")) {
    return {
      added: fileKind === "add" ? lines.length : 0,
      removed: fileKind === "delete" ? lines.length : 0,
    };
  }

  for (const line of lines) {
    if (FILE_START_PATTERN.test(line)) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (FILE_HEADER_PATTERN.test(line)) continue;
      if (!line.startsWith("+") && !line.startsWith("-")) continue;
      inHunk = true;
    }
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }

  return { added, removed };
}
