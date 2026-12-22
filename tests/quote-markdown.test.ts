// @vitest-environment jsdom
import { beforeAll, expect, test } from "vitest";
import { createMarkdown, markdownDisplayText } from "@/composables/react/markdown.ts";
import { resolveQuoteSelection } from "@/lib/chat-quote-selection.ts";

const SOURCE = `先看 **运行日志** 和 \`snake_case\`，详见 [配置](/etc/app.toml:12)。
第二行 $E=mc^2$ 结束

## 步骤

1. 检查配置
2. 重启服务
   - 子项甲
   - 子项乙

\`\`\`ts
const a = 1
  restart(a)
\`\`\`

| 机器 | 状态 |
| --- | --- |
| node-1 | 正常 |
| node-2 | 待查 |

> 引用一
> 引用二

$$
\\frac{a}{b}
$$

收尾段落`;

const root = document.createElement("div");
root.className = "text-selectable";
root.dataset.quoteMessageId = "m-1";
root.dataset.quoteMessageRole = "assistant";

beforeAll(async () => {
  const nodes = await createMarkdown((key) => key).render(SOURCE, {
    cwd: "/", locale: "zh-CN", allowRemoteImages: false, readImage: async () => undefined,
  });
  for (const node of nodes) {
    if (node.type === "stock-card") continue;
    const block = document.createElement("div");
    block.dataset.quoteSegmentId = node.key;
    block.innerHTML = node.html;
    root.append(block);
  }
  document.body.append(root);
});

/** 从 `start` 的第一个字选到 `end` 的最后一个字。 */
function quote(start: string, end = start): string | undefined {
  const find = (text: string) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const index = (node as Text).data.indexOf(text);
      if (index >= 0) return { node, index };
    }
    throw new Error(`not found: ${text}`);
  };
  const from = find(start), to = find(end), range = document.createRange();
  range.setStart(from.node, from.index);
  range.setEnd(to.node, to.index + end.length);
  return resolveQuoteSelection(range)?.text;
}

test("全选时还原出原文的结构", () => {
  expect(quote("先看", "收尾段落")).toBe(SOURCE);
});

test("只选一段、一个列表项或一个单元格的内容时不带外层符号，行内标记保留", () => {
  expect(quote("步骤")).toBe("步骤");
  expect(quote("检查配置")).toBe("检查配置");
  expect(quote("待查")).toBe("待查");
  expect(quote("日志", "，详见")).toBe("**日志** 和 `snake_case`，详见");
});

test("选中部分列表项时保留原来的序号与层级", () => {
  expect(quote("重启服务", "子项甲")).toBe("重启服务\n- 子项甲");
  expect(quote("子项甲", "子项乙")).toBe("- 子项甲\n- 子项乙");
  expect(quote("配置", "服务")).toBe("[配置](/etc/app.toml:12)。\n第二行 $E=mc^2$ 结束\n\n## 步骤\n\n1. 检查配置\n2. 重启服务");
});

test("代码块多行时带围栏，单行只取代码", () => {
  expect(quote("const", "restart")).toBe("```ts\nconst a = 1\n  restart\n```");
  expect(quote("restart")).toBe("restart");
});

test("表格没选到表头时只列出选中的行，未选的单元格留空", () => {
  expect(quote("正常", "node-2")).toBe("|  | 正常 |\n| node-2 |  |");
  expect(quote("状态", "node-1")).toBe("|  | 状态 |\n| --- | --- |\n| node-1 |  |");
});

test("摘录去掉标记，保留换行、列表符号与代码缩进", () => {
  expect(markdownDisplayText(SOURCE)).toBe([
    "先看 运行日志 和 snake_case，详见 配置。", "第二行 E=mc^2 结束", "步骤", "1. 检查配置", "2. 重启服务", "  • 子项甲", "  • 子项乙",
    "const a = 1", "  restart(a)", "机器  状态", "node-1  正常", "node-2  待查", "引用一", "引用二", "\\frac{a}{b}", "收尾段落",
  ].join("\n"));
});
