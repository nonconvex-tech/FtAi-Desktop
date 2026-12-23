import { expect, test } from "vitest";
import { parseHighlightedHtml, tokenizeLines } from "@/lib/syntax-highlight";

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
