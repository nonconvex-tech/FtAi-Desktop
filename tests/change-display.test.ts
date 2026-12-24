import { test, expect } from "vitest";
import {
  collapseUnchangedRows,
  diffStats,
  layoutDiffLines,
  MAX_DIFF_PARSE_CHARS,
  MAX_DIFF_PARSE_ROWS,
  parseUnifiedDiff,
  resolveMarkdownImagePath,
  type ParsedDiffLine,
} from "@/lib/change-display.ts";

test("二进制补丁使用可国际化的元信息类型", () => {
  const rows = parseUnifiedDiff(`diff --git a/image.bin b/image.bin
new file mode 100644
--- /dev/null
+++ b/image.bin
Binary files /dev/null and b/image.bin differ
`, "add");
  expect(rows).toStrictEqual([{ kind: "meta", text: "", metaKind: "binaryFiles" }]);
});

test("普通补丁把 hunk 之间缺省的上下文显示为未修改区段", () => {
  const rows = parseUnifiedDiff(`diff --git a/file.ts b/file.ts
--- a/file.ts
+++ b/file.ts
@@ -1,5 +1,5 @@
 line 1
-old line 2
+new line 2
 line 3
 line 4
 line 5
@@ -22,3 +22,3 @@
 line 22
-old line 23
+new line 23
 line 24
`);

  const fold = rows.find((row) => row.kind === "fold");
  expect(fold?.foldedLineCount).toBe(16);
  expect(fold?.foldedRows).toBe(undefined);
  expect(fold?.foldDirection).toBe("both");
  expect(rows.some((row) => row.kind === "context" && row.text === "line 5")).toBe(true);
});

test("Markdown 图片按文档目录解析且拒绝工作目录外路径", () => {
  expect(resolveMarkdownImagePath("docs/guide/readme.md", "../assets/demo%20image.png#preview")).toBe("docs/assets/demo image.png");
  expect(resolveMarkdownImagePath("readme.md", "/assets/demo.png")).toBe("assets/demo.png");
  expect(resolveMarkdownImagePath("readme.md", "../outside.png")).toBe(undefined);
  expect(resolveMarkdownImagePath("readme.md", "https://example.com/demo.png")).toBe(undefined);
  expect(resolveMarkdownImagePath("readme.md", "data:image/png;base64,abc")).toBe(undefined);
});

test("完整文件只折叠超过前后上下文范围的未修改行", () => {
  const rows: ParsedDiffLine[] = [
    { kind: "add", text: "changed 1", newLine: 1 },
    { kind: "add", text: "changed 2", newLine: 2 },
    ...Array.from({ length: 22 }, (_, index): ParsedDiffLine => ({
      kind: "context",
      text: `line ${index + 3}`,
      oldLine: index + 3,
      newLine: index + 3,
    })),
    { kind: "add", text: "changed 25", newLine: 25 },
  ];

  const collapsed = collapseUnchangedRows(rows);
  const fold = collapsed.find((row) => row.kind === "fold");
  expect(fold?.foldedLineCount).toBe(16);
  expect(fold?.foldedRows?.length).toBe(16);
  expect(fold?.foldDirection).toBe("both");
  expect(collapsed.filter((row) => row.kind === "context").map((row) => row.text)).toStrictEqual(["line 3", "line 4", "line 5", "line 22", "line 23", "line 24"]);
});

test("六行以内的未修改上下文保持直接展示", () => {
  const rows: ParsedDiffLine[] = [
    { kind: "remove", text: "before", oldLine: 1 },
    ...Array.from({ length: 6 }, (_, index): ParsedDiffLine => ({
      kind: "context",
      text: `line ${index + 2}`,
      oldLine: index + 2,
      newLine: index + 2,
    })),
    { kind: "add", text: "after", newLine: 8 },
  ];

  expect(collapseUnchangedRows(rows).some((row) => row.kind === "fold")).toBe(false);
});

test("文件首尾的未修改区段使用对应的单向展开方向", () => {
  const leadingRows: ParsedDiffLine[] = [
    ...Array.from({ length: 10 }, (_, index): ParsedDiffLine => ({
      kind: "context",
      text: `line ${index + 1}`,
      oldLine: index + 1,
      newLine: index + 1,
    })),
    { kind: "add", text: "changed", newLine: 11 },
  ];
  const trailingRows: ParsedDiffLine[] = [
    { kind: "remove", text: "changed", oldLine: 1 },
    ...Array.from({ length: 10 }, (_, index): ParsedDiffLine => ({
      kind: "context",
      text: `line ${index + 2}`,
      oldLine: index + 2,
      newLine: index + 2,
    })),
  ];

  expect(collapseUnchangedRows(leadingRows).find((row) => row.kind === "fold")?.foldDirection).toBe("up");
  expect(collapseUnchangedRows(trailingRows).find((row) => row.kind === "fold")?.foldDirection).toBe("down");
});

test("diffStats 快速统计增删行数且兼容普通与统一格式", () => {
  expect(diffStats(`diff --git a/f.ts b/f.ts
--- a/f.ts
+++ b/f.ts
@@ -1,3 +1,3 @@
 ctx
-old
+new1
+new2
`)).toStrictEqual({ added: 2, removed: 1 });

  expect(diffStats("+line1\n+line2\n-line3")).toStrictEqual({ added: 2, removed: 1 });
  expect(diffStats("content1\ncontent2", "add")).toStrictEqual({ added: 2, removed: 0 });
  expect(diffStats("content1\ncontent2", "delete")).toStrictEqual({ added: 0, removed: 2 });
});

test("超过 MAX_DIFF_PARSE_CHARS 的超大 diff 触发熔断保护", () => {
  // 构造超过 512KB 的超大 diff
  const hugeChunk = `diff --git a/huge.csv b/huge.csv
--- a/huge.csv
+++ b/huge.csv
@@ -1,1 +1,1 @@
` + "+data,".repeat(150_000);

  expect(hugeChunk.length).toBeGreaterThan(MAX_DIFF_PARSE_CHARS);

  // parseUnifiedDiff 熔断返回 meta diffTooLarge 行
  const parsed = parseUnifiedDiff(hugeChunk);
  expect(parsed).toStrictEqual([{ kind: "meta", text: "", metaKind: "diffTooLarge" }]);

  // diffStats 在安全切片内快速统计，不抛出异常也不卡死
  const stats = diffStats(hugeChunk);
  expect(stats.added).toBeGreaterThan(0);
});

test("行数超过 MAX_DIFF_PARSE_ROWS 时安全截断并追加熔断标记", () => {
  const manyLines = `diff --git a/many.ts b/many.ts
--- a/many.ts
+++ b/many.ts
@@ -1,1 +1,6000 @@
` + "+line\n".repeat(6000);

  const parsed = parseUnifiedDiff(manyLines);
  expect(parsed.length).toBe(MAX_DIFF_PARSE_ROWS + 1);
  expect(parsed[parsed.length - 1]).toStrictEqual({ kind: "meta", text: "", metaKind: "diffTooLarge" });
});

test("双栏把连续的删除与新增逐行对齐，未改动的行两侧都画，折叠段与说明独占一行", () => {
  const rows = (["fold", "context", "remove", "remove", "add", "context", "add", "meta"] as const).map(
    (kind): ParsedDiffLine => ({ kind, text: "" }),
  );
  expect(layoutDiffLines(rows, true)).toEqual([[0], [1, 1], [2, 4], [3, null], [5, 5], [null, 6], [7]]);
  expect(layoutDiffLines(rows, false)).toEqual(rows.map((_, index) => [index]));
});
