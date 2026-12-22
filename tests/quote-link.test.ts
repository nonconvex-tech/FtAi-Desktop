// @vitest-environment jsdom
import { describe, expect, test } from "vitest";
import { createMarkdown, markdownDisplayText } from "@/composables/react/markdown.ts";
import { numberMessageAnnotations } from "@/lib/chat-annotation.ts";
import {
  buildReferenceTurnPayload,
  carryReferences,
  createFilePointerReference,
  createMessageReference,
  withReferenceComment,
  type ChatReference,
} from "@/lib/chat-reference.ts";
import { parseQuoteLink, quoteLink, quoteLinksAsText, withoutPartialQuoteLink } from "@/lib/quote-link.ts";
import { chatTurnId, messagePosition, referenceSourceMessage } from "@/services/chat.service.ts";
import { messagesFromSessionEvents } from "@/services/rust/chat-history.ts";
import type { SessionEvent } from "@/services/rust/session-events.ts";
import type { Message } from "@/types";

const SESSION = "session-1";

/** 实时对话里的消息：id 由界面生成，与历史还原的不同。 */
const live = (id: string, role: "user" | "assistant", turn: number, content: string, sessionId = SESSION): Message =>
  ({ id, sessionId, role, content, createdAt: 0, status: "done", turnId: chatTurnId(sessionId, turn) });

const LIVE = [
  live("m-u1", "user", 1, "第一问"),
  live("m-a1", "assistant", 1, "第一段"),
  live("m-u2", "user", 1, "插话"),
  live("m-a2", "assistant", 1, "第二段"),
];

function referenceTo(messageId: string, content: string): ChatReference {
  const source = LIVE.find((message) => message.id === messageId)!;
  return createMessageReference({
    messageId, role: source.role as "user" | "assistant", content,
    selection: { segmentId: "text-0:html:0", start: 0, end: content.length },
    position: messagePosition(LIVE, messageId),
  });
}

/** 与 LIVE 相同的对话加上一条带引用的新消息，按宿主落盘的事件给出。 */
function savedEvents(references: readonly ChatReference[], sessionId = SESSION): Message[] {
  let seq = 0;
  const event = (type: string, data: unknown) => ({ type, seq: ++seq, time: seq, data }) as unknown as SessionEvent;
  const user = (...texts: string[]) => event("user/message", { role: "user", content: texts.map((text) => ({ type: "text", text })), source: { kind: "user" } });
  const assistant = (turn: number, text: string) => event("assistant/message", { turn, step: 1, message: { content: [{ type: "text", text }] }, stream: [] });
  const payload = buildReferenceTurnPayload(references, "zh-CN");
  return messagesFromSessionEvents(sessionId, "/w", [
    event("turn/start", { turn: 1 }), user("第一问"), assistant(1, "第一段"), user("插话"), assistant(1, "第二段"),
    event("turn/end", { turn: 1, reason: { kind: "completed" } }),
    event("turn/start", { turn: 2 }), user(...["再说说", payload.referenceText, payload.commentText].filter((text) => text !== undefined)),
    event("turn/end", { turn: 2, reason: { kind: "completed" } }),
  ]);
}

describe("引用链接", () => {
  test("生成与解析互逆，其他链接不认", () => {
    const link = quoteLink("引用 1", "ref-abc-1");
    expect(parseQuoteLink(`${link}后文`)).toEqual({ length: link.length, label: "引用 1", referenceId: "ref-abc-1" });
    expect(parseQuoteLink("[文档](https://a.com)")).toBeNull();
    expect(parseQuoteLink("[引用](ftai-quote:a b)")).toBeNull();
  });

  test("复制与摘录只留文字", () => {
    const source = `结论见${quoteLink("引用 1", "ref-a-1")}与[文档](https://a.com)`;
    expect(quoteLinksAsText(source)).toBe("结论见引用 1与[文档](https://a.com)");
    expect(markdownDisplayText(source)).toBe("结论见引用 1与文档");
  });

  test("流式时藏起末尾没写完的引用链接，不动其他内容", () => {
    for (const tail of ["[引用 1](", "[引用 1](ftai-", "[引用 1](ftai-quote:ref-a"]) expect(withoutPartialQuoteLink(`见 ${tail}`)).toBe("见 ");
    for (const kept of ["见 [引用 1", "见 [文档](https:", `见 ${quoteLink("引用 1", "ref-a-1")}`]) expect(withoutPartialQuoteLink(kept)).toBe(kept);
  });

  test("只有对话里的回复画成可点的标记，代码里的保持原文", async () => {
    const source = `${quoteLink("引用 1", "ref-a-1")} \`${quoteLink("引用 2", "ref-b-2")}\``;
    const render = async (quoteLinks: boolean) => {
      const nodes = await createMarkdown((key) => key).render(source, { locale: "zh-CN", quoteLinks, readImage: async () => undefined });
      const root = document.createElement("div");
      root.innerHTML = nodes.map((node) => "html" in node ? node.html : "").join("");
      return { links: [...root.querySelectorAll<HTMLElement>("[data-quote-link]")].map((link) => [link.dataset.quoteLink, link.textContent]), text: root.textContent?.trim() };
    };
    const text = `引用 1 ${quoteLink("引用 2", "ref-b-2")}`;
    expect(await render(true)).toEqual({ links: [["ref-a-1", "引用 1"]], text });
    expect(await render(false)).toEqual({ links: [], text });
  });
});

describe("发给模型的引用", () => {
  test("每条对话引用带可直接抄写的链接，编号只数对话引用，来源位置一起保存", () => {
    const first = referenceTo("m-a1", "第一段"), second = referenceTo("m-u2", "插话");
    const parsed = JSON.parse(buildReferenceTurnPayload([first, createFilePointerReference("/repo/a.md"), second], "zh-CN").referenceText!);
    expect(parsed.references.map((item: { link?: string }) => item.link && parseQuoteLink(item.link)?.referenceId)).toEqual([first.id, undefined, second.id]);
    expect(parsed.references.map((item: { link?: string }) => item.link && parseQuoteLink(item.link)?.label)).toEqual(["引用 1", undefined, "引用 2"]);
    expect(parsed.references[2].source.anchor).toEqual({ turn: 1, index: 1, segmentId: "text-0:html:0", start: 0, end: 2 });
  });

  test("从主对话带进侧聊的引用记住原会话，不带只在原会话成立的位置", () => {
    const [carried] = carryReferences([referenceTo("m-a1", "第一段")], SESSION);
    expect(carried!.origin).toMatchObject({ sessionId: SESSION, messageId: "m-a1" });
    expect(JSON.parse(buildReferenceTurnPayload([carried!], "zh-CN").referenceText!).references[0].source).toEqual({ kind: "transcript", role: "assistant" });
  });
});

describe("重开会话", () => {
  test("引用保留 id 与评论，接回来源消息并照常编号；插话切开的几段不会认错", () => {
    const sent = [withReferenceComment(referenceTo("m-a2", "第二段"), "展开"), referenceTo("m-u1", "第一问")];
    const messages = savedEvents(sent), references = messages[messages.length - 2]!.references!;
    expect(references.map((item) => [item.id, item.content, item.comment])).toEqual(sent.map((item) => [item.id, item.content, item.comment]));
    expect(numberMessageAnnotations(references).map((item) => item.number)).toEqual([1, 2]);
    expect(references.map((item) => messages.find((message) => item.origin.type === "message" && message.id === item.origin.messageId)?.content)).toEqual(["第二段", "第一问"]);
    expect(references[0]!.origin).toMatchObject({ selection: { segmentId: "text-0:html:0", start: 0, end: 3 } });
  });

  test("分叉出的会话 id 不同，仍能按位置找到来源", () => {
    const messages = savedEvents([referenceTo("m-a2", "第二段")], "fork-1"), origin = messages[messages.length - 2]!.references![0]!.origin;
    expect(origin.type === "message" && referenceSourceMessage(messages, origin)?.content).toBe("第二段");
  });

  test("来源位置不存在，或旧消息没有保存位置时，保持已选文本形态", () => {
    const missing = referenceTo("m-a2", "第二段");
    if (missing.origin.type === "message") missing.origin.position = { turn: 9, index: 0 };
    const legacy = createMessageReference({ messageId: "m-a1", role: "assistant", content: "第一段" });
    const messages = savedEvents([missing, legacy]);
    expect(messages[messages.length - 2]!.references!.map((item) => item.presentation)).toEqual(["selectedText", "selectedText"]);
  });
});

test("还没有轮次的消息没有稳定位置", () => {
  const { turnId: _turnId, ...pending } = LIVE[0]!;
  expect(messagePosition([pending], "m-u1")).toBeUndefined();
  expect(messagePosition(LIVE, "m-a2")).toEqual({ turn: 1, index: 1 });
});
