import { test, expect } from "vitest";
import {
  buildReferenceTurnPayload,
  referencesFromTurnPayload,
  cloneChatReferences,
  createFileLinesReference,
  createFilePointerReference,
  createMessageReference,
  referenceExcerpt,
  fileSelectionPreview,
  referencePlaceholder,
  referenceTooltipContent,
  normalizeReferenceComment,
  presentReferenceAsSelectedText,
  withReferenceComment,
} from "@/lib/chat-reference.ts"
import {
  fileSelectionReferences,
  numberMessageAnnotations,
  otherNonMessageReferences,
} from "@/lib/chat-annotation.ts"

const MESSAGE_LABEL = "引用回答"

test("message reference freezes content as snapshot", () => {
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "fn main() {}",
  })
  expect(reference.kind).toBe("snapshot")
  expect(reference.content).toBe("fn main() {}")
  expect(reference.origin).toStrictEqual({
    type: "message",
    messageId: "m-1",
    role: "assistant",
  })
})

test("message reference persists an exact render anchor and edit drafts deep-clone it", () => {
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "精确片段",
    selection: { segmentId: "text:item-1:html:0", start: 2, end: 6 },
  })
  const cloned = cloneChatReferences([reference])

  expect(reference.origin).toStrictEqual({
    type: "message",
    messageId: "m-1",
    role: "assistant",
    selection: { segmentId: "text:item-1:html:0", start: 2, end: 6 },
  })
  expect(cloned[0]!.origin).not.toBe(reference.origin)
  if (cloned[0]!.origin.type !== "message" || !cloned[0]!.origin.selection) {
    throw new Error("cloned message selection is missing")
  }
  cloned[0]!.origin.selection.start = 0
  expect(reference.origin.type === "message" && reference.origin.selection?.start).toBe(2)
})

test("reference comment 新增、修改和清空只更新独立结构化字段", () => {
  const original = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "冻结 snapshot",
  })
  const added = withReferenceComment(original, "请解释这里")
  const modified = withReferenceComment(added, "请改成更安全的写法\n并补测试")
  const cleared = withReferenceComment(modified, " \n ")

  expect(original.comment).toBe(undefined)
  expect(added.comment).toBe("请解释这里")
  expect(modified.comment).toBe("请改成更安全的写法\n并补测试")
  expect(modified.content).toBe("冻结 snapshot")
  expect(cleared.comment).toBe(undefined)
  expect(Object.hasOwn(cleared, "comment")).toBe(false)
  expect(normalizeReferenceComment(" \n ")).toBe(undefined)
})

test("file lines reference stores snapshot, not pointer", () => {
  const reference = createFileLinesReference({
    path: "/repo/src/lib.rs",
    startLine: 12,
    endLine: 17,
    content: "let x = 1;",
  })
  // 行号会在文件被改后错位，所以细粒度选区必须冻结内容
  expect(reference.kind).toBe("snapshot")
  expect(reference.content).toBe("let x = 1;")
})

test("whole-file reference stays a pointer with no content", () => {
  const reference = createFilePointerReference("/repo/README.md")
  expect(reference.kind).toBe("pointer")
  expect(reference.content).toBe(undefined)
})

test("placeholder shows file name with line range", () => {
  const multi = createFileLinesReference({
    path: "/repo/src/lib.rs",
    startLine: 12,
    endLine: 17,
    content: "x",
  })
  expect(referencePlaceholder(multi, MESSAGE_LABEL)).toBe("@lib.rs:12-17")

  const single = createFileLinesReference({
    path: "/repo/src/lib.rs",
    startLine: 12,
    endLine: 12,
    content: "x",
  })
  expect(referencePlaceholder(single, MESSAGE_LABEL)).toBe("@lib.rs:12")
})

test("transcript placeholder shows content excerpt, not a generic label", () => {
  // 同一条消息里选不同段落时，只靠「引用回答」分不清是哪一段，故用摘录
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "这个仓库安装未能成功",
  })
  expect(referencePlaceholder(reference, MESSAGE_LABEL)).toBe("@这个仓库安装未能成功")
})

test("long excerpt is truncated with ellipsis", () => {
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "x".repeat(40),
  })
  const placeholder = referencePlaceholder(reference, MESSAGE_LABEL)
  expect(placeholder).toBe(`@${"x".repeat(16)}…`)
})

test("excerpt flattens newlines so pill stays single-line", () => {
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "第一行\n\n第二行",
  })
  expect(referenceExcerpt("第一行\n\n第二行")).toBe("第一行 第二行")
  expect(!referencePlaceholder(reference, MESSAGE_LABEL).includes("\n")).toBeTruthy()
})

test("tooltip removes trailing line breaks without changing the exact snapshot", () => {
  const snapshot = "  第一行\n第二行\n  \n"
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: snapshot,
  })

  expect(referenceTooltipContent(reference.content!)).toBe("  第一行\n第二行")
  expect(reference.content).toBe(snapshot)
})

test("文件已选文本预览压平换行并只裁剪展示副本", () => {
  const snapshot = "  第一行\n\n  第二行内容很长  "
  expect(fileSelectionPreview(snapshot)).toBe("第一行 第二行内容很长")
  expect(fileSelectionPreview(snapshot, 7)).toBe("第一行 第二行…")
  expect(snapshot).toBe("  第一行\n\n  第二行内容很长  ")
})

test("同一文件的多个文本选区保持独立、按添加顺序聚合", () => {
  const first = createFileLinesReference({
    path: "/repo/src/main.ts",
    startLine: 2,
    endLine: 3,
    content: "第一处\n内容",
  })
  const message = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "消息引用",
  })
  const pointer = createFilePointerReference("/repo/README.md")
  const second = createFileLinesReference({
    path: "/repo/src/main.ts",
    startLine: 20,
    endLine: 20,
    content: "第二处",
  })
  const references = [first, message, pointer, second]

  expect(fileSelectionReferences(references)).toStrictEqual([first, second])
  expect(otherNonMessageReferences(references)).toStrictEqual([pointer])
  expect(first.id).not.toBe(second.id)
})

test("Side Chat 消息选区使用已选文本外观但仍按 transcript 来源发送", () => {
  const selectedText = presentReferenceAsSelectedText(createMessageReference({
    messageId: "m-side-chat",
    role: "assistant",
    content: "<meta charset=\"UTF-8\">",
  }))

  expect(fileSelectionReferences([selectedText])).toStrictEqual([selectedText])
  expect(numberMessageAnnotations([selectedText])).toStrictEqual([])

  const payload = buildReferenceTurnPayload([selectedText], "zh-CN")
  const context = JSON.parse(payload.referenceText!)
  expect(context.references[0]).toStrictEqual({
    source: { kind: "transcript", role: "assistant" },
    content: "<meta charset=\"UTF-8\">",
  })
  expect(JSON.stringify(context).includes("presentation")).toBe(false)
})

test("文件选区对模型保留完整快照、路径、行范围和添加顺序", () => {
  const references = [
    createFileLinesReference({
      path: "/repo/a.ts",
      startLine: 4,
      endLine: 8,
      content: "  第一处\n完整 snapshot  ",
    }),
    createFileLinesReference({
      path: "/repo/b.ts",
      startLine: 12,
      endLine: 12,
      content: "第二处",
    }),
  ]
  const payload = buildReferenceTurnPayload(references, "zh-CN")
  const parsed = JSON.parse(payload.referenceText!)

  expect(parsed.references).toStrictEqual([
    {
      source: { kind: "file_lines", path: "/repo/a.ts", startLine: 4, endLine: 8 },
      content: "  第一处\n完整 snapshot  ",
    },
    {
      source: { kind: "file_lines", path: "/repo/b.ts", startLine: 12, endLine: 12 },
      content: "第二处",
    },
  ])
})

test("blank selection falls back to the provided label", () => {
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "   ",
  })
  expect(referencePlaceholder(reference, MESSAGE_LABEL)).toBe("@引用回答")
})

test("no references produce no supplemental text", () => {
  const payload = buildReferenceTurnPayload([], "zh-CN")
  expect(payload).toStrictEqual({})
})

test("empty body with multiple message annotations still builds an ordered model payload", () => {
  const first = createMessageReference({
    messageId: "assistant-1",
    role: "assistant",
    content: "第一处精确片段",
    selection: { segmentId: "text:item-1:html:0", start: 0, end: 7 },
  })
  const second = createMessageReference({
    messageId: "user-1",
    role: "user",
    content: "第二处精确片段",
    selection: { segmentId: "content:html:0", start: 2, end: 9 },
  })
  const payload = buildReferenceTurnPayload([first, second], "zh-CN")
  const parsed = JSON.parse(payload.referenceText!)

  expect(parsed.references.map((item: { content: string }) => item.content)).toStrictEqual([
    "第一处精确片段",
    "第二处精确片段",
  ])
})

test("reference text declares quoted content as data", () => {
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "fn main() {}",
    selection: { segmentId: "text:item-1:html:0", start: 0, end: 12 },
  })
  const payload = buildReferenceTurnPayload([reference], "zh-CN")

  const parsed = JSON.parse(payload.referenceText!)
  expect(parsed.type).toBe("user_quoted_references")
  expect(parsed.instruction.length > 0).toBeTruthy()
  expect(parsed.references).toStrictEqual([
    { source: { kind: "transcript", role: "assistant" }, content: "fn main() {}" },
  ])
})

test("用户评论不进入 snapshot 文本，作为独立的可信文本", () => {
  const first = withReferenceComment(createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "第一处 snapshot",
  }), "按这里的思路修改")
  const second = createMessageReference({
    messageId: "m-2",
    role: "user",
    content: "第二处 snapshot",
  })
  const third = withReferenceComment(createMessageReference({
    messageId: "m-3",
    role: "assistant",
    content: "第三处 snapshot",
  }), "只解释，不要改代码")
  const payload = buildReferenceTurnPayload([first, second, third], "zh-CN")
  const untrusted = JSON.parse(payload.referenceText!)
  const trusted = JSON.parse(payload.commentText!)

  expect(JSON.stringify(untrusted).includes("按这里的思路修改")).toBe(false)
  expect(JSON.stringify(untrusted).includes("只解释，不要改代码")).toBe(false)
  expect(untrusted.references[0].content).toBe("第一处 snapshot")
  expect(trusted.type).toBe("user_reference_comments")
  expect(trusted.comments).toStrictEqual([
    { referenceIndex: 1, comment: "按这里的思路修改" },
    { referenceIndex: 3, comment: "只解释，不要改代码" },
  ])
})

test("对话消息引用通过双语 prompt 强制编号回复，文件选区只作为上下文", () => {
  const references = [
    createFileLinesReference({
      path: "/repo/context.ts",
      startLine: 1,
      endLine: 1,
      content: "仅作为上下文",
    }),
    withReferenceComment(createMessageReference({
      messageId: "m-1",
      role: "assistant",
      content: "第一处",
    }), "先解释风险"),
    createMessageReference({
      messageId: "m-2",
      role: "user",
      content: "第二处",
    }),
  ]
  const zhPayload = buildReferenceTurnPayload(references, "zh-CN")
  const enPayload = buildReferenceTurnPayload(references, "en-US")
  const zhContext = JSON.parse(zhPayload.referenceText!)
  const zhComments = JSON.parse(zhPayload.commentText!)
  const enContext = JSON.parse(enPayload.referenceText!)
  const enComments = JSON.parse(enPayload.commentText!)

  expect(zhContext.instruction).toMatch(/文件选区和整文件引用只作为.*上下文/)
  expect(zhContext.instruction).toMatch(/不需要为它们单独生成“引用 N：…”/)
  expect(zhContext.instruction).toMatch(/source\.kind 为 transcript/)
  expect(zhContext.instruction).toMatch(/忽略其他来源/)
  expect(zhContext.instruction).toMatch(/回复开头/)
  expect(zhContext.instruction).toMatch(/引用 1：…/)
  expect(zhComments.instruction).toMatch(/从 1 开始/)
  expect(zhComments.instruction).toMatch(/按 transcript 相对顺序编号/)
  expect(zhComments.instruction).toMatch(/其他来源仍只作为上下文，不单独编号/)
  expect(enContext.instruction).toMatch(/File selections and whole-file references are context/)
  expect(enContext.instruction).toMatch(/do not create separate ‘Reference N: …’ entries for them/)
  expect(enContext.instruction).toMatch(/source\.kind is transcript/)
  expect(enContext.instruction).toMatch(/ignoring other source kinds when numbering/)
  expect(enContext.instruction).toMatch(/begin the response/i)
  expect(enContext.instruction).toMatch(/Reference 1: …/)
  expect(enComments.instruction).toMatch(/1-based/)
  expect(enComments.instruction).toMatch(/relative transcript order/)
  expect(enComments.instruction).toMatch(/other source kinds remain context/)
})

test("仅文件引用的轮次不要求生成引用编号回复", () => {
  const payload = buildReferenceTurnPayload([
    createFileLinesReference({
      path: "/repo/a.ts",
      startLine: 4,
      endLine: 8,
      content: "文件选区",
    }),
    createFilePointerReference("/repo/README.md"),
  ], "zh-CN")
  const context = JSON.parse(payload.referenceText!)

  expect(context.instruction).toMatch(/只作为理解并完成用户要求的上下文/)
  expect(context.instruction).not.toMatch(/source\.kind 为 transcript/)
  expect(context.instruction).not.toMatch(/你必须在回复开头/)
})

test("空评论 annotation 保留引用但不生成评论 transport", () => {
  const reference = withReferenceComment(createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "仍需保留的 snapshot",
  }), "   ")
  const payload = buildReferenceTurnPayload([reference], "zh-CN")

  expect(reference.comment).toBe(undefined)
  expect(payload.commentText).toBe(undefined)
  expect(JSON.parse(payload.referenceText!).references.length).toBe(1)
})

test("引用文本保留完整的 snapshot，不改动引用本身", () => {
  const reference = createMessageReference({
    messageId: "m-1",
    role: "assistant",
    content: "  精确片段\n第二行  ",
  })
  const payload = buildReferenceTurnPayload([reference], "zh-CN")
  const parsed = JSON.parse(payload.referenceText!)

  expect(reference.content).toBe("  精确片段\n第二行  ")
  expect(parsed.references[0].content).toBe("  精确片段\n第二行  ")
})

test("pointer reference serializes without content", () => {
  const payload = buildReferenceTurnPayload([createFilePointerReference("/repo/README.md")], "en-US")
  const parsed = JSON.parse(payload.referenceText!)
  expect(parsed.references).toStrictEqual([
    { source: { kind: "file", path: "/repo/README.md" } },
  ])
})

test("已发送的引用文本还原成引用：评论按序号对回，消息引用以已选文本形态展示", () => {
  const references = [
    withReferenceComment(createMessageReference({ messageId: "m-1", role: "assistant", content: "第一处" }), "解释一下"),
    createFileLinesReference({ path: "/repo/a.ts", startLine: 3, endLine: 5, content: "code" }),
    createFilePointerReference("/repo/README.md"),
  ]
  const payload = buildReferenceTurnPayload(references, "zh-CN")
  expect(referencesFromTurnPayload(payload.referenceText!, payload.commentText, { idPrefix: "u:", createdAt: 7 })).toStrictEqual([
    {
      id: "u:0",
      kind: "snapshot",
      origin: { type: "message", messageId: "", role: "assistant" },
      content: "第一处",
      comment: "解释一下",
      presentation: "selectedText",
      createdAt: 7,
    },
    { id: "u:1", kind: "snapshot", origin: { type: "file", path: "/repo/a.ts", startLine: 3, endLine: 5 }, content: "code", createdAt: 7 },
    { id: "u:2", kind: "pointer", origin: { type: "filePointer", path: "/repo/README.md" }, createdAt: 7 },
  ])
  expect(referencesFromTurnPayload("普通正文", undefined, { idPrefix: "u:", createdAt: 7 })).toBe(null)
})
