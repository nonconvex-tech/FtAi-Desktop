import { describe, expect, it } from "vitest";
import type { ContentBlock } from "@/services/rust/session-events";
import type { ChatSkill } from "@/types";
import { createFileLinesReference, withReferenceComment, createMessageReference } from "@/lib/chat-reference";
import { createReviewComment } from "@/lib/review-comment";
import { promptTexts, userInputFromPrompt } from "@/services/rust/prompt-content";

const skill = (name: string): ChatSkill => ({ id: `/s/${name}/SKILL.md`, name, displayName: name, path: `/s/${name}/SKILL.md` });

const quote = withReferenceComment(createMessageReference({ messageId: "m-1", role: "assistant", content: "上一段回答" }), "展开说说");
const lines = createFileLinesReference({ path: "/repo/a.ts", startLine: 1, endLine: 2, content: "code" });
const review = createReviewComment({
  origin: "review",
  path: "/repo/b.ts",
  side: "right",
  startLine: 9,
  endLine: 9,
  comment: "改成常量",
  snapshot: "let x = 1",
  sourceIdentity: "src",
  scopeId: "git:/repo:unstaged:",
  contextIdentity: "ctx",
})!;

describe("发送：提示词的文本块", () => {
  it("正文缺少的 Skill 补到正文前；已按原位写在正文里的不重复添加；引用与行评论各成一块", () => {
    const texts = promptTexts({ content: "看一下", references: [quote, lines], reviewComments: [review], skills: [skill("review"), skill("lint")] }, "zh-CN");
    expect(texts[0]).toBe("/review /lint\n看一下");
    expect(texts.slice(1).map((text) => JSON.parse(text).type)).toEqual([
      "user_quoted_references",
      "user_reference_comments",
      "user_review_comment_context",
      "user_review_comments",
    ]);
    expect(promptTexts({ content: "帮我用 /review 看一下", references: [], reviewComments: [], skills: [skill("review")] }, "zh-CN")).toEqual([
      "帮我用 /review 看一下",
    ]);
    expect(promptTexts({ content: "先用 /review 再看", references: [], reviewComments: [], skills: [skill("review"), skill("lint")] }, "zh-CN")).toEqual([
      "/lint\n先用 /review 再看",
    ]);
  });

  it("只有正文时只有一块；只有 Skill 时正文就是手势", () => {
    expect(promptTexts({ content: "你好", references: [], reviewComments: [], skills: [] }, "en-US")).toEqual(["你好"]);
    expect(promptTexts({ content: "", references: [], reviewComments: [], skills: [skill("review")] }, "en-US")).toEqual(["/review"]);
    expect(promptTexts({ content: "/review", references: [], reviewComments: [], skills: [skill("review")] }, "en-US")).toEqual(["/review"]);
  });
});

describe("还原：用户消息里的输入", () => {
  const texts = promptTexts({ content: "帮我用 /review 看一下", references: [quote, lines], reviewComments: [review], skills: [skill("review")] }, "zh-CN");
  const blocks = [
    ...texts.map((text) => ({ type: "text", text })),
    { type: "image", attachment: { attachmentId: "sha256:img", mediaType: "image/png", bytes: 10, width: 1, height: 1, name: "shot.png" } },
    { type: "file", attachment: { attachmentId: "sha256:file", name: "notes.txt", bytes: 5 } },
    { type: "file", attachment: { path: "/tmp/broker.tar.gz", name: "broker.tar.gz", bytes: 90_000_000 } },
  ] as ContentBlock[];

  it("正文保留行内 Skill 手势，引用、行评论与附件按发送时的约定还原", () => {
    const input = userInputFromPrompt(blocks, { sessionId: "s1", idPrefix: "user:3:", createdAt: 5, skills: ["review"] });
    expect(input.content).toBe("帮我用 /review 看一下");
    expect(input.skills).toEqual([{ id: "review", name: "review", displayName: "review", path: "" }]);
    expect(input.references.map((reference) => [reference.origin.type, reference.content, reference.comment])).toEqual([
      ["message", "上一段回答", "展开说说"],
      ["file", "code", undefined],
    ]);
    expect(input.reviewComments).toEqual([{ ...review, createdAt: 5 }]);
    expect(input.attachments).toEqual([
      { id: "user:3:0", kind: "image", name: "shot.png", path: "", size: 10, mimeType: "image/png", hostAttachment: { sessionId: "s1", attachmentId: "sha256:img" }, createdAt: 5 },
      { id: "user:3:1", kind: "file", name: "notes.txt", path: "", size: 5, hostAttachment: { sessionId: "s1", attachmentId: "sha256:file" }, createdAt: 5 },
      { id: "user:3:2", kind: "file", name: "broker.tar.gz", path: "/tmp/broker.tar.gz", size: 90_000_000, createdAt: 5 },
    ]);
  });

  it("无论宿主是否注入 Skill，正文原文与斜杠前缀都完整保留", () => {
    const plain = (text: string) => [{ type: "text", text }] as ContentBlock[];
    expect(userInputFromPrompt(plain("/review 看一下"), { sessionId: "s1", idPrefix: "u:", createdAt: 0, skills: [] }).content).toBe("/review 看一下");
    expect(userInputFromPrompt(plain("/reviewer 看一下"), { sessionId: "s1", idPrefix: "u:", createdAt: 0, skills: ["review"] }).content).toBe("/reviewer 看一下");
  });

  it("看起来像 JSON 的用户正文仍是正文", () => {
    const text = JSON.stringify({ type: "other", value: 1 });
    expect(userInputFromPrompt([{ type: "text", text }] as ContentBlock[], { sessionId: "s1", idPrefix: "u:", createdAt: 0, skills: [] }).content).toBe(text);
  });
});
