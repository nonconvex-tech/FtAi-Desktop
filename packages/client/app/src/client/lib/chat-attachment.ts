import type { ChatAttachment, ChatAttachmentKind } from "../types"

const DOCUMENT_EXTENSIONS = new Set(["doc", "docx", "odt", "pages", "rtf"])
const SPREADSHEET_EXTENSIONS = new Set(["csv", "numbers", "ods", "tsv", "xls", "xlsm", "xlsx"])
const PRESENTATION_EXTENSIONS = new Set(["key", "odp", "ppt", "pptx"])
const TEXT_EXTENSIONS = new Set(["log", "markdown", "md", "rst", "text", "txt"])
const CODE_EXTENSIONS = new Set([
  "asm", "bat", "c", "cc", "cmake", "conf", "cpp", "cs", "css", "cxx", "dart", "diff",
  "dockerfile", "ex", "exs", "go", "graphql", "h", "hcl", "hh", "hpp", "html", "ini", "java",
  "js", "json", "jsx", "kt", "kts", "less", "lua", "m", "mjs", "mm", "php", "pl", "proto",
  "py", "rb", "rs", "sass", "scala", "scss", "sh", "sql", "swift", "toml", "ts", "tsx", "vue",
  "xml", "yaml", "yml", "zsh",
])
const ARCHIVE_EXTENSIONS = new Set(["7z", "bz2", "dmg", "gz", "iso", "rar", "tar", "tgz", "xz", "zip"])
const AUDIO_EXTENSIONS = new Set(["aac", "flac", "m4a", "mp3", "ogg", "opus", "wav"])
const VIDEO_EXTENSIONS = new Set(["avi", "m4v", "mkv", "mov", "mp4", "webm"])

/** 作为图片发给模型的格式，与宿主接受的一致；BMP 等其余图片按普通文件附加。 */
const IMAGE_MIME_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
}

export function fileExtension(path: string): string {
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? ""
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
}

export function attachmentKindForPath(path: string): ChatAttachmentKind {
  return Object.prototype.hasOwnProperty.call(IMAGE_MIME_TYPES, fileExtension(path)) ? "image" : "file"
}

export function imageMimeTypeForPath(path: string): string | undefined {
  const extension = fileExtension(path)
  return Object.prototype.hasOwnProperty.call(IMAGE_MIME_TYPES, extension) ? IMAGE_MIME_TYPES[extension] : undefined
}

export type AttachmentFileCategory =
  | "pdf"
  | "document"
  | "spreadsheet"
  | "presentation"
  | "text"
  | "code"
  | "archive"
  | "audio"
  | "video"
  | "generic"

export function attachmentFileCategory(path: string): AttachmentFileCategory {
  const extension = fileExtension(path)
  if (extension === "pdf") return "pdf"
  if (DOCUMENT_EXTENSIONS.has(extension)) return "document"
  if (SPREADSHEET_EXTENSIONS.has(extension)) return "spreadsheet"
  if (PRESENTATION_EXTENSIONS.has(extension)) return "presentation"
  if (TEXT_EXTENSIONS.has(extension)) return "text"
  if (CODE_EXTENSIONS.has(extension)) return "code"
  if (ARCHIVE_EXTENSIONS.has(extension)) return "archive"
  if (AUDIO_EXTENSIONS.has(extension)) return "audio"
  if (VIDEO_EXTENSIONS.has(extension)) return "video"
  return "generic"
}

export function attachmentIdentity(attachment: Pick<ChatAttachment, "path" | "canonicalPath">): string {
  return attachment.canonicalPath || attachment.path
}

/** 保持首次加入的顺序，忽略指向同一个规范路径的重复附件。 */
export function mergeChatAttachments(
  current: readonly ChatAttachment[],
  incoming: readonly ChatAttachment[],
): { attachments: ChatAttachment[]; duplicateCount: number } {
  const identities = new Set(current.map(attachmentIdentity))
  const attachments = [...current]
  let duplicateCount = 0
  for (const attachment of incoming) {
    const identity = attachmentIdentity(attachment)
    if (identities.has(identity)) {
      duplicateCount += 1
      continue
    }
    identities.add(identity)
    attachments.push(attachment)
  }
  return { attachments, duplicateCount }
}
