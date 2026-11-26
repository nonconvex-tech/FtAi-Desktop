/**
 * documents 工具的格式与交给模型的失败，移植自旧版 Rust `ext/documents/src/tool.rs` 的 `DocumentFormat` 与 `model_error`。
 * @module
 */
import { extname } from 'node:path'

/** 单个文档的读写上限，同旧版：读取、新建、转换与写回都按它。 */
export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024

export type DocumentFormat = 'markdown' | 'text' | 'html' | 'docx' | 'xlsx' | 'pptx' | 'pdf'
export type PlainTextFormat = 'markdown' | 'text' | 'html'
export type OfficeFormat = 'docx' | 'xlsx' | 'pptx'

const BY_EXTENSION: Readonly<Record<string, DocumentFormat>> = {
  '.md': 'markdown', '.markdown': 'markdown', '.txt': 'text', '.html': 'html', '.htm': 'html',
  '.docx': 'docx', '.xlsx': 'xlsx', '.pptx': 'pptx', '.pdf': 'pdf',
}

/** 生成文件时用的扩展名（临时副本、转换目标）。 */
export const EXTENSIONS: Readonly<Record<DocumentFormat, string>> = {
  markdown: 'md', text: 'txt', html: 'html', docx: 'docx', xlsx: 'xlsx', pptx: 'pptx', pdf: 'pdf',
}

/**
 * 交给模型的失败：消息是 `{"code","details"}` 的 JSON，同旧版。模型与内置 Skill 按 code 处理（如 `revision_conflict` 时重新读取）。
 */
export class DocumentError extends Error {
  override readonly name = 'DocumentError'
  readonly code: string
  readonly details: Readonly<Record<string, unknown>>

  constructor(code: string, details: Readonly<Record<string, unknown>> = {}) {
    super(JSON.stringify({ code, details }))
    this.code = code
    this.details = details
  }
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 按扩展名（大小写不敏感）定格式。
 * @throws DocumentError `unsupported_document_format`。
 */
export function formatOf(path: string): DocumentFormat {
  const format = BY_EXTENSION[extname(path).toLowerCase()]
  if (format === undefined) throw new DocumentError('unsupported_document_format', { path })
  return format
}

export function isPlainText(format: DocumentFormat): format is PlainTextFormat {
  return format === 'markdown' || format === 'text' || format === 'html'
}

export function isOffice(format: DocumentFormat): format is OfficeFormat {
  return format === 'docx' || format === 'xlsx' || format === 'pptx'
}

/** 页码超出文档总页数时的统一报错，附带合法 1 起页码范围提示。 */
export function pageOutOfRangeError(pageCount: number): DocumentError {
  return new DocumentError('invalid_document_pages', {
    pageCount,
    hint: `Requested pages are out of range; valid 1-based pages are 1..${String(pageCount)}.`,
  })
}
