import { test, expect } from "vitest";
import {
  attachmentKindForPath,
  imageMimeTypeForPath,
  mergeChatAttachments,
} from "@/lib/chat-attachment.ts"
import { isSupplementalTurnText } from "@/lib/chat-turn-text.ts"
import type { ChatAttachment } from "@/types/index.ts"

function attachment(
  id: string,
  kind: ChatAttachment["kind"],
  path: string,
  canonicalPath?: string,
): ChatAttachment {
  return {
    id,
    kind,
    name: path.split(/[\\/]/).pop() || path,
    path,
    canonicalPath,
    createdAt: 1_000,
  }
}

test("PNG、JPEG、WebP、GIF 按图片分类，宿主不收的 BMP 等按普通文件", () => {
  expect(attachmentKindForPath("/tmp/photo.PNG")).toBe("image")
  expect(attachmentKindForPath("C:\\tmp\\photo.jpeg")).toBe("image")
  expect(attachmentKindForPath("/tmp/photo.webp")).toBe("image")
  expect(attachmentKindForPath("/tmp/photo.GIF")).toBe("image")
  expect(attachmentKindForPath("/tmp/photo.bmp")).toBe("file")
  expect(attachmentKindForPath("/tmp/vector.svg")).toBe("file")
  expect(attachmentKindForPath("/tmp/photo.heic")).toBe("file")
  expect(imageMimeTypeForPath("/tmp/photo.JPG")).toBe("image/jpeg")
  expect(imageMimeTypeForPath("/tmp/photo.BMP")).toBe(undefined)
})

test("附件按规范路径去重并保持首次加入顺序", () => {
  const first = attachment("first", "file", "/tmp/link.txt", "/private/tmp/file.txt")
  const duplicate = attachment("duplicate", "file", "/private/tmp/file.txt", "/private/tmp/file.txt")
  const second = attachment("second", "image", "/tmp/image.png")
  const result = mergeChatAttachments([first], [duplicate, second])
  expect(result.attachments.map((item) => item.id)).toStrictEqual(["first", "second"])
  expect(result.duplicateCount).toBe(1)
})

test("历史重建只剔除补充载荷 Text，保留看起来像 JSON 的用户正文", () => {
  expect(isSupplementalTurnText(JSON.stringify({ type: "user_quoted_references", references: [] }))).toBe(true)
  expect(isSupplementalTurnText(JSON.stringify({ type: "user_review_comment_context", comments: [] }))).toBe(true)
  expect(isSupplementalTurnText(JSON.stringify({ type: "other", value: 1 }))).toBe(false)
  expect(isSupplementalTurnText('{"type":"user_quoted_references"')).toBe(false)
  expect(isSupplementalTurnText("看下这个引用")).toBe(false)
})
