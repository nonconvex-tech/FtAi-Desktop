// @vitest-environment jsdom
import { beforeEach, expect, test } from "vitest";
import { annotationTextFragments } from "@/lib/chat-annotation.ts";
import { resolveQuoteSelection } from "@/lib/chat-quote-selection.ts";

const body = (messageId: string, blocks: Record<string, string>) =>
  `<div class="text-selectable" data-quote-message-id="${messageId}" data-quote-message-role="assistant">${
    Object.entries(blocks).map(([id, html]) => `<div data-quote-segment-id="${id}">${html}</div>`).join("")
  }</div>`;

beforeEach(() => {
  document.body.innerHTML =
    body("m-1", {
      "text:a:html:0": `<p id="p1">第一段<code>代码</code>结尾</p>\n`,
      "text:a:html:2": "<hr>",
      "text:a:html:4": `<ul>\n<li id="li1">第一项</li>\n<li id="li2">第二项</li>\n</ul>\n`,
    })
    + `<div id="actions"><span id="time">昨天 12:00</span></div>`
    + body("m-2", { "text:b:html:0": `<p id="p2">另一段正文</p>` });
});

const at = (id: string) => document.getElementById(id)!;
function range(start: [Node, number], end: [Node, number]): Range {
  const value = document.createRange();
  value.setStart(...start);
  value.setEnd(...end);
  return value;
}
/** 解析后再按锚点还原文字，核对两个方向一致。 */
function roundTrip(value: Range) {
  const resolved = resolveQuoteSelection(value);
  return resolved && {
    ...resolved.selection,
    texts: annotationTextFragments(document.body, resolved.selection).map(({ node, start, end }) => node.data.slice(start, end)),
  };
}

test("同一块内的选区只记一个块，格式与已保存的草稿引用一致", () => {
  expect(roundTrip(range([at("p1").firstChild!, 1], [at("p1").lastChild!, 1]))).toStrictEqual({
    segmentId: "text:a:html:0", start: 1, end: 6, texts: ["一段", "代码", "结"],
  });
});

test("跨块选区两端各自以所在块为基准，中间没有文字的块不影响还原", () => {
  expect(roundTrip(range([at("p1").lastChild!, 0], [at("li2").firstChild!, 2]))).toStrictEqual({
    segmentId: "text:a:html:0", start: 5, endSegmentId: "text:a:html:4", end: 7, texts: ["结尾", "第一项", "第二"],
  });
});

test("终点没有盖住文字时不算选到那里：下一段开头、正文之外", () => {
  const paragraph = { segmentId: "text:a:html:0", start: 0, end: 7, texts: ["第一段", "代码", "结尾"] };
  expect(roundTrip(range([at("p1").firstChild!, 0], [at("li1"), 0]))).toStrictEqual(paragraph);
  const lastItem = { segmentId: "text:a:html:4", start: 5, end: 8, texts: ["第二项"] };
  expect(roundTrip(range([at("li2").firstChild!, 0], [at("actions"), 0]))).toStrictEqual(lastItem);
  expect(roundTrip(range([at("li2").firstChild!, 0], [at("time").firstChild!, 2]))).toStrictEqual(lastItem);
  expect(roundTrip(range([at("li2").firstChild!, 0], [at("p2"), 0]))).toStrictEqual(lastItem);
});

test("选中的文字不全在同一段正文里时不能引用", () => {
  expect(resolveQuoteSelection(range([at("li2").firstChild!, 0], [at("p2").firstChild!, 2]))).toBeNull();
  expect(resolveQuoteSelection(range([at("time").firstChild!, 0], [at("time").firstChild!, 2]))).toBeNull();
});

test("锚点对不上当前正文时不还原", () => {
  const anchor = { segmentId: "text:a:html:0", start: 0, endSegmentId: "text:a:html:4", end: 9 };
  expect(annotationTextFragments(document.body, { ...anchor, endSegmentId: "text:a:html:9" })).toStrictEqual([]);
  expect(annotationTextFragments(document.body, { ...anchor, end: 99 })).toStrictEqual([]);
  expect(annotationTextFragments(document.body, { segmentId: "text:a:html:4", start: 0, endSegmentId: "text:a:html:0", end: 3 })).toStrictEqual([]);
});
