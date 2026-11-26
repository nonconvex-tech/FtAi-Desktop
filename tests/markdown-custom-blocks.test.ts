import { beforeEach, expect, test, vi } from "vitest";
import { createFeatureRegistry } from "@/stores/react/features";
import type { FeatureDefinition } from "@ftai/plugin-sdk/features";

import { logger } from "@/lib/logger";
import { markdownAsText } from "@/composables/react/chat-presentation";
import { featureMeta } from "./helpers/view-feature";

const Stub = () => null;
let registry: ReturnType<typeof createFeatureRegistry>;
const customBlocksAsText = (source: string) => markdownAsText(source, registry.store.getState().markdown);
const findMarkdownBlock = (lang: string) => registry.store.getState().markdown.get(lang);
function setTestFeatures(features: FeatureDefinition[]) { registry?.dispose(); registry = createFeatureRegistry(); features.forEach(feature => registry.register(feature)); }

/** 探针代码块：内容是逗号分隔的词，复制成无序列表；空内容解析失败。 */
const listBlock = {
  lang: "probe-list",
  parse: (content: string) => (content.trim() ? content.split(",").map((word) => word.trim()) : null),
  component: Stub,
  plainText: (words: string[]) => words.map((word) => `- ${word}`).join("\n"),
};

beforeEach(() => {
  setTestFeatures([{ ...featureMeta("probe"), markdownBlocks: [listBlock, { lang: "probe-raw", parse: (content: string) => content, component: Stub }] }]);
});

test("没有注册代码块的消息原样返回", () => {
  const content = "只有文字。\n\n```ts\nconst a = 1;\n```";
  expect(customBlocksAsText(content)).toBe(content);
});

test("顶层闭合的注册块按 plainText 替换，前后正文保留", () => {
  const content = ["前言", "```probe-list", "a, b", "```", "收尾"].join("\n");
  expect(customBlocksAsText(content)).toBe(["前言", "- a", "- b", "收尾"].join("\n"));
});

test("解析失败、未闭合、缩进与没有 plainText 的块都原样保留", () => {
  const failed = ["```probe-list", "   ", "```"].join("\n");
  const unclosed = ["```probe-list", "a, b"].join("\n");
  const indented = ["- 示例：", "  ```probe-list", "  a", "  ```"].join("\n");
  const raw = ["```probe-raw", "a", "```"].join("\n");
  for (const content of [failed, unclosed, indented, raw]) {
    expect(customBlocksAsText(content)).toBe(content);
  }
});

test("更长的开围栏只认同样长或更长的闭围栏", () => {
  const content = ["````probe-list", "a", "```", "b", "````"].join("\n");
  expect(customBlocksAsText(content)).toBe("- a\n```\nb");
});

// 语言名不带功能前缀，第三方功能可能撞名：与功能 id 重复同样处理，不能让后装的顶替已有的渲染。
test("围栏语言重名时保留先装载的并记错误", () => {
  const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  const other = { ...listBlock, plainText: () => "other" };
  setTestFeatures([{ ...featureMeta("first"), markdownBlocks: [listBlock] }, { ...featureMeta("second"), markdownBlocks: [other] }]);
  expect(findMarkdownBlock("probe-list")).toMatchObject(listBlock);
  expect(error).toHaveBeenCalledOnce();
  error.mockRestore();
});
