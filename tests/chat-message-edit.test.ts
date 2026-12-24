import { test, expect } from "vitest";
import {
  cloneRetainedEditAttachments,
  canReferenceMessageBeforeEdit,
  createMessageEditDraft,
  getForkableAssistantMessageIds,
  isLastUserMessage,
  nextForkSessionTitle,
} from "@/lib/chat-message-edit.ts";
import { createMessageReference, withReferenceComment } from "@/lib/chat-reference.ts";
import { hasInput } from "@/lib/input-draft.ts";
import type { Message } from "@/types/index.ts";

function message(id: string, role: Message["role"]): Message {
  return {
    id,
    sessionId: "session-1",
    role,
    content: id,
    createdAt: 1_000,
    status: "done",
  };
}

test("仅最后一条用户消息可编辑", () => {
  const messages = [
    message("user-1", "user"),
    message("assistant-1", "assistant"),
    message("user-2", "user"),
    message("assistant-2", "assistant"),
  ];

  expect(isLastUserMessage(messages, "user-1")).toBe(false);
  expect(isLastUserMessage(messages, "user-2")).toBe(true);
});

test("不存在用户消息或消息不属于当前会话时不可编辑", () => {
  expect(isLastUserMessage([message("assistant-1", "assistant")], "assistant-1")).toBe(false);
  expect(isLastUserMessage([message("user-1", "user")], "user-missing")).toBe(false);
});

test("编辑消息时只读保留原附件，并返回隔离副本", () => {
  const source = message("user-attachment", "user");
  source.attachments = [{
    id: "attachment-1",
    kind: "file",
    name: "report.pdf",
    path: "/tmp/report.pdf",
    canonicalPath: "/private/tmp/report.pdf",
    size: 128,
    mimeType: "application/pdf",
    createdAt: 1_000,
  }];

  const retained = cloneRetainedEditAttachments(source);

  expect(retained).toStrictEqual(source.attachments);
  expect(retained).not.toBe(source.attachments);
  expect(retained[0]).not.toBe(source.attachments[0]);
  retained[0].name = "changed.pdf";
  expect(source.attachments[0].name).toBe("report.pdf");
});

test("编辑引用只能来自目标消息之前的历史", () => {
  const messages = [
    message("user-1", "user"),
    message("assistant-1", "assistant"),
    message("user-2", "user"),
    message("assistant-2", "assistant"),
  ];

  expect(canReferenceMessageBeforeEdit(messages, "user-2", "user-1")).toBe(true);
  expect(canReferenceMessageBeforeEdit(messages, "user-2", "assistant-1")).toBe(true);
  expect(canReferenceMessageBeforeEdit(messages, "user-2", "user-2")).toBe(false);
  expect(canReferenceMessageBeforeEdit(messages, "user-2", "assistant-2")).toBe(false);
});

test("编辑 references 使用独立草稿，删除和新增均不污染原消息或主输入框", () => {
  const originalReference = withReferenceComment(createMessageReference({
    messageId: "assistant-1",
    role: "assistant",
    content: "原始快照",
    selection: { segmentId: "text:item-1:html:0", start: 1, end: 5 },
  }), "原始评论");
  const original = {
    ...message("user-2", "user"),
    content: "原始正文",
    references: [originalReference],
  };
  const mainComposerReferences = [createMessageReference({
    messageId: "assistant-main",
    role: "assistant",
    content: "主输入框引用",
  })];
  const draft = createMessageEditDraft(original);

  if (draft.draftReferences[0]?.origin.type === "message" && draft.draftReferences[0].origin.selection) {
    draft.draftReferences[0].origin.selection.start = 0;
  }
  if (draft.draftReferences[0]) {
    draft.draftReferences[0] = withReferenceComment(draft.draftReferences[0], "编辑后的评论");
  }
  expect(original.references?.[0]?.origin).toStrictEqual({
    type: "message",
    messageId: "assistant-1",
    role: "assistant",
    selection: { segmentId: "text:item-1:html:0", start: 1, end: 5 },
  });
  draft.draftReferences.splice(0, 1);
  draft.draftReferences.push(createMessageReference({
    messageId: "user-1",
    role: "user",
    content: "新增历史引用",
  }));

  expect(original.references?.length).toBe(1);
  expect(original.references?.[0]?.content).toBe("原始快照");
  expect(original.references?.[0]?.comment).toBe("原始评论");
  expect(mainComposerReferences.length).toBe(1);
  expect(draft.draftReferences[0]?.content).toBe("新增历史引用");
});

test("编辑消息允许正文为空且只有引用", () => {
  const draft = createMessageEditDraft(message("user-1", "user"));
  expect(hasInput(draft)).toBe(true);
  draft.draft = "";
  expect(hasInput(draft)).toBe(false);
  draft.draftReferences.push(createMessageReference({
    messageId: "assistant-0",
    role: "assistant",
    content: "仅引用",
  }));
  expect(hasInput(draft)).toBe(true);
});

test("编辑消息克隆独立评论草稿，正文为空且只有评论也允许重发", () => {
  const original = {
    ...message("user-1", "user"),
    content: "",
    reviewComments: [{
      id: "review-comment-1",
      origin: "review" as const,
      path: "/repo/src/main.ts",
      side: "right" as const,
      startLine: 4,
      endLine: 4,
      comment: "请处理空值",
      snapshot: "value.name",
      sourceIdentity: "source-1",
      scopeId: "git:/repo:unstaged:",
      contextIdentity: "context-1",
      createdAt: 1,
    }],
  };
  const draft = createMessageEditDraft(original);

  expect(hasInput(draft)).toBe(true);
  draft.draftReviewComments[0]!.comment = "编辑后的评论";
  expect(original.reviewComments[0]?.comment).toBe("请处理空值");
  draft.draftReviewComments.splice(0, 1);
  expect(hasInput(draft)).toBe(false);
  expect(original.reviewComments.length).toBe(1);
});

test("App 重启后的编辑重发草稿保留并可更新 comment、snapshot、role 与顺序", () => {
  const first = withReferenceComment(createMessageReference({
    messageId: "assistant-0",
    role: "assistant",
    content: "第一处 snapshot",
  }), "原评论");
  const second = createMessageReference({
    messageId: "user-0",
    role: "user",
    content: "第二处 snapshot",
  });
  const reloaded = JSON.parse(JSON.stringify({
    ...message("user-1", "user"),
    content: "原始正文",
    references: [first, second],
  })) as Message;
  const draft = createMessageEditDraft(reloaded);
  draft.draftReferences[0] = withReferenceComment(draft.draftReferences[0]!, "重启后修改的评论");

  expect(reloaded.references?.[0]?.comment).toBe("原评论");
  expect(draft.draftReferences.map((reference) => ({
    role: reference.origin.type === "message" ? reference.origin.role : null,
    content: reference.content,
    comment: reference.comment,
  }))).toStrictEqual([
    { role: "assistant", content: "第一处 snapshot", comment: "重启后修改的评论" },
    { role: "user", content: "第二处 snapshot", comment: undefined },
  ]);
});

test("任何已完成的回答都可分叉，最新回答也可以", () => {
  const messages = [
    message("user-1", "user"),
    message("assistant-1", "assistant"),
    message("user-2", "user"),
    message("assistant-2", "assistant"),
  ];

  expect([...getForkableAssistantMessageIds(messages)]).toStrictEqual(["assistant-2", "assistant-1"]);
});

test("未完成的助手回答不可分叉", () => {
  const streaming = { ...message("assistant-streaming", "assistant"), status: "streaming" as const };

  expect([...getForkableAssistantMessageIds([streaming])]).toStrictEqual([]);
});

test("手动压缩不是一轮回答，不可分叉", () => {
  const compaction = { ...message("compaction", "assistant"), turnId: "session-1:compact:cmd", operation: "compaction" as const };

  expect([...getForkableAssistantMessageIds([message("assistant-1", "assistant"), compaction])]).toStrictEqual(["assistant-1"]);
});

test("分叉会话标题按同名组递增编号", () => {
  expect(nextForkSessionTitle("修复登录问题", ["修复登录问题"])).toBe("修复登录问题（1）");
  expect(nextForkSessionTitle("修复登录问题", [
      "修复登录问题",
      "修复登录问题（1）",
      "修复登录问题（2）",
      "别的对话（8）",
    ])).toBe("修复登录问题（3）");
});

test("从已编号的分叉再次分叉时沿用根标题", () => {
  expect(nextForkSessionTitle("修复登录问题（1）", [
      "修复登录问题",
      "修复登录问题（1）",
      "修复登录问题（3）",
    ])).toBe("修复登录问题（4）");
});
