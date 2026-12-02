import { expect, test } from "vitest";
import {
  highlightSource,
  parseHighlightedHtml,
  splitSyntaxLines,
  tokenizeLines,
  type SyntaxNode,
} from "@/lib/syntax-highlight";

/** 树的文本拼接 */
function textOf(nodes: readonly SyntaxNode[]): string {
  return nodes
    .map((node) => (typeof node === "string" ? node : textOf(node.children)))
    .join("");
}

test("hljs 的 HTML 还原成嵌套 span 树，实体还原、文本拼接等于原文", () => {
  expect(
    parseHighlightedHtml(
      '<span class="hljs-string">`a <span class="hljs-subst">${b}</span>`</span> &lt; &amp;&gt;&quot;&#x27;',
    ),
  ).toEqual([
    {
      className: "hljs-string",
      children: ["`a ", { className: "hljs-subst", children: ["${b}"] }, "`"],
    },
    ` < &>"'`,
  ]);
  // 不认识的标签按文本显示，不当作 HTML
  expect(parseHighlightedHtml("<b>x</b>")).toEqual(["<", "b>x", "<", "/b>"]);
});

test("跨行的 span 在行尾闭合、下一行按原嵌套重新打开", () => {
  const nodes = parseHighlightedHtml(
    '<span class="hljs-comment">/* a\nb */</span>\n' +
      '<span class="hljs-string">`x\n<span class="hljs-subst">${y\nz}</span>`</span>;',
  );
  const lines = splitSyntaxLines(nodes);
  expect(lines).toEqual([
    [{ className: "hljs-comment", children: ["/* a"] }],
    [{ className: "hljs-comment", children: ["b */"] }],
    [{ className: "hljs-string", children: ["`x"] }],
    [
      {
        className: "hljs-string",
        children: [{ className: "hljs-subst", children: ["${y"] }],
      },
    ],
    [
      {
        className: "hljs-string",
        children: [{ className: "hljs-subst", children: ["z}"] }, "`"],
      },
      ";",
    ],
  ]);
});

test("整段高亮：多行注释的后续行仍是注释，空行与 \\r 保留", async () => {
  const text = "/* a\n\nb */\r\nconst s = 1;\n";
  const nodes = (await highlightSource(text, "typescript"))!;
  expect(textOf(nodes)).toBe(text);
  const lines = splitSyntaxLines(nodes);
  expect(lines.map(textOf)).toEqual(text.split("\n"));
  expect(lines[2]).toEqual([
    { className: "hljs-comment", children: ["b */"] },
    "\r",
  ]);
  expect(lines[3][0]).toEqual({ className: "hljs-keyword", children: ["const"] });
  expect(await highlightSource(text, "no-such-language")).toBeNull();
});

test("diff 逐行着色仍取最内层类名", async () => {
  expect(await tokenizeLines(["const s = `${a}`", ""], "typescript")).toEqual([
    [
      { text: "const", className: "hljs-keyword" },
      { text: " s = ", className: "" },
      { text: "`", className: "hljs-string" },
      { text: "${a}", className: "hljs-subst" },
      { text: "`", className: "hljs-string" },
    ],
    [],
  ]);
});
