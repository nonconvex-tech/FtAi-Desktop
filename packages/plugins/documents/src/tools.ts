/**
 * documents 工具：模型读写 Markdown、文本、HTML、DOCX、XLSX、PPTX 与 PDF，翻译自旧版 Rust `ext/documents/src/tool.rs`。
 *
 * - **名字**：旧版在 `documents` 命名空间下叫 `documents.read` 等，0.12 的工具没有命名空间，改用下划线。参数、错误（`{"code","details"}`）
 *   与上限照旧；`list`、`move`、`delete` 与从文本生成 PDF 不迁（宿主有 glob 与命令执行）。
 * - **读**经 `ctx.fs`，相对路径按会话的工作目录解析（同 0.12 的 read）。修改都要带上次读到的 sha256，防止覆盖其间别人写入的内容；
 *   新建与转换不覆盖已有文件。
 * - **写回**：新内容先在内存或临时副本里算好，最后经 `ctx.fs.writeBytes` 整份写回。宿主写之前先让本轮改动记录存下原文件，
 *   按会话的沙箱围住，在目标目录里原子发布。修改带上读到时的版本、新建与转换只许新建，读与写之间文件被改了也不会覆盖。
 * - **提权**：写入类工具（新建、修改、批量、转换）声明 `sandboxEscalation`，同 0.12 可以带 `sandbox_permissions` 与
 *   `justification` 申请更宽的模式。参数由宿主加上，执行之前由宿主审批并定下这一次的模式，写回时沿用；没申请或没批准时越界
 *   被拒，宿主的说明原样交给模型（带被拒标记与提权提示）。
 * - **看图**：Office 截图、PDF 渲染的页存成附件，作为图片块交给模型；当前模型不收图时视觉模式直接报错，让模型改用文本模式。
 *   PDF 的文本模式交出文字层；整份没有文字层（扫描件）时才 OCR（需账号托管扩展提供识别模型），不可用或失败时照样交出文字层。
 * @module
 */
import { createHash } from 'node:crypto'
import type { Context } from 'cordis'
import {
  defineTool, FsError, type FsTarget, type FsWriteIntent, type ImageAttachmentRef, type ToolContent, type ToolDefinition, type ToolExecution,
} from '@ftai/plugin-sdk/host'
import type {} from '@ftai/plugin-sdk-internal/host'
import { DocumentError, formatOf, isOffice, isPlainText, MAX_DOCUMENT_BYTES, messageOf, type DocumentFormat } from './formats.ts'
import { recognizePages } from './ocr.ts'
import {
  batchOffice, decodeOffice, encodeOffice, exportOfficeHtml, inspectOffice, officeHelp, renderOffice, replaceOfficeText, validateOffice,
  type BatchAsset, type HelpOperation, type InspectMode, type OfficeEngine,
} from './office.ts'
import { runPdfJob } from './pdf-thread.ts'
import { validPageRequest, MAX_VISUAL_PAGE_COUNT, type VisualDocument } from './visual.ts'

const DEFAULT_MAX_READ_CHARS = 100_000
const MAX_READ_CHARS = 200_000

export const DOCUMENT_TOOLS = {
  read: 'documents_read',
  create: 'documents_create',
  update: 'documents_update',
  inspect: 'documents_inspect',
  batch: 'documents_batch',
  validate: 'documents_validate',
  help: 'documents_help',
  convert: 'documents_convert',
} as const

/** XLSX 的 `content` 是对象序列化后的字符串，不是嵌套对象；PPTX 创建与编辑已移至 Slides artifact。 */
const CONTENT_DESCRIPTION = 'For XLSX, a JSON string such as {"sheets":[{"name":"Sheet1","rows":[["Name","Value"],["A",1]]}]}. Pass a string, not a nested object. DOCX takes plain text (one paragraph per line); Markdown, TXT, and HTML take UTF-8 text or markup.'

const PPTX_CREATION_HINT =
  'PPTX file creation has been removed. Use artifact_describe with type "slides" and artifact_create to build an interactive Slides artifact instead.'

const PPTX_EDITING_HINT =
  'PPTX file editing has been removed. Read the existing deck with documents_read and create an interactive Slides artifact via artifact_describe and artifact_create instead.'

export interface DocumentToolDeps {
  readonly ctx: Context
  /** 随包的 officecli；找不到时抛 `office_engine_failed`。 */
  readonly engine: () => OfficeEngine
}

/** 一个解析好的路径：给 `ctx.fs` 的目标，与给模型看、给 officecli 与写回用的绝对路径。 */
interface Located {
  readonly target: FsTarget
  readonly path: string
}

/** 读到的一份文件：内容与读之前的版本（写回时据此核对其间没被改过）。 */
interface Read {
  readonly bytes: Uint8Array
  readonly version: string
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

function json(value: unknown): JsonValue {
  return value as JsonValue
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** 修改必须基于刚读到的版本，防止覆盖用户或其他任务在其间写入的内容。 */
function verifyRevision(bytes: Uint8Array, expected: string): void {
  const actual = sha256(bytes)
  if (actual !== expected.trim().toLowerCase()) {
    throw new DocumentError('revision_conflict', {
      expectedSha256: expected,
      actualSha256: actual,
      hint: 'Re-read the file with documents_read to get the current sha256 before retrying.',
    })
  }
}

/** 按字符（码点）截断，同旧版的 `chars()`。 */
function truncateChars(content: string, maxChars: number): { content: string; truncated: boolean } {
  const characters = Array.from(content)
  return characters.length > maxChars ? { content: characters.slice(0, maxChars).join(''), truncated: true } : { content, truncated: false }
}

function decodeUtf8(bytes: Uint8Array, format: DocumentFormat): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new DocumentError('invalid_utf8', { format })
  }
}

/** PDF 任务的失败统一成 `document_processing_failed`（同旧版 blocking 任务的失败）；工具调用中止时原样抛出。 */
async function pdfJob<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (signal.aborted) throw error
    throw new DocumentError('document_processing_failed', { message: messageOf(error) })
  }
}

/** 文件系统的失败带上路径与错误码交给模型，同旧版的 `file_system_error`。 */
function fileSystemError(code: string, path: string, error: unknown): DocumentError {
  return new DocumentError(code, { path, kind: error instanceof FsError ? error.code : messageOf(error) })
}

export function documentTools({ ctx, engine }: DocumentToolDeps): ToolDefinition[] {
  /** 相对路径按会话的工作目录解析，同 0.12 的 read 与 write。 */
  const locate = async (path: string, exec: ToolExecution): Promise<Located> => {
    if (path.trim() === '') throw new DocumentError('empty_path')
    const cwd = exec.agent.session.header.cwd
    const target = await ctx.fs.resolve(path, { ...cwd === undefined ? {} : { cwd }, signal: exec.signal })
    return { target, path: ctx.fs.processPath(target) }
  }

  // 版本取自读之前：读的途中文件被改了，写回时按这个版本核对会失败，不会盖掉新内容
  const readBytes = async ({ target, path }: Located, signal: AbortSignal): Promise<Read> => {
    const info = await ctx.fs.stat(target, signal).catch((error: unknown) => { throw fileSystemError('metadata_failed', path, error) })
    if (info === undefined) throw new DocumentError('metadata_failed', { path, kind: 'FS_NOT_FOUND' })
    if (info.type !== 'file') throw new DocumentError('path_is_not_file', { path })
    if (info.size > MAX_DOCUMENT_BYTES) throw new DocumentError('document_too_large', { sizeBytes: info.size, maxBytes: MAX_DOCUMENT_BYTES })
    try {
      return { bytes: await ctx.fs.readBytes(target, signal, MAX_DOCUMENT_BYTES), version: info.version }
    } catch (error) {
      if (signal.aborted) throw error
      if (error instanceof FsError && error.code === 'FS_TOO_LARGE') throw new DocumentError('document_too_large', { maxBytes: MAX_DOCUMENT_BYTES })
      throw fileSystemError('read_failed', path, error)
    }
  }

  /** 新建与转换不覆盖已有文件。 */
  const ensureMissing = async ({ target, path }: Located, signal: AbortSignal): Promise<void> => {
    const info = await ctx.fs.stat(target, signal).catch((error: unknown) => { throw fileSystemError('destination_check_failed', path, error) })
    if (info !== undefined) throw new DocumentError('destination_exists', { path })
  }

  /**
   * 写回整份文件。`expected` 是写入条件：修改给读到时的版本，新建与转换只许新建；不满足时按版本冲突或已存在报给模型，
   * 同写之前的核对。沙箱拒绝原样抛出：宿主的说明就是给模型看的，里面有怎样申请提权。
   */
  const writeBytes = async ({ target, path }: Located, bytes: Uint8Array, expected: FsWriteIntent, exec: ToolExecution): Promise<void> => {
    // 所有写入同一个大小边界，新建与转换不能绕过读取侧的 64 MiB
    if (bytes.length > MAX_DOCUMENT_BYTES) throw new DocumentError('document_too_large', { sizeBytes: bytes.length, maxBytes: MAX_DOCUMENT_BYTES })
    try {
      await ctx.fs.writeBytes(target, bytes, { execution: exec, expected, signal: exec.signal })
    } catch (error) {
      if (exec.signal.aborted) throw error
      if (error instanceof FsError && error.code === 'FS_SANDBOX_DENIED') throw error
      if (error instanceof FsError && error.code === 'FS_STALE_VERSION') {
        throw new DocumentError('revision_conflict', {
          path,
          hint: 'The file changed during the operation; re-read with documents_read and retry with the new sha256.',
        })
      }
      if (error instanceof FsError && error.code === 'FS_NOT_OBSERVED') throw new DocumentError('destination_exists', { path })
      throw fileSystemError('write_failed', path, error)
    }
  }

  const mutated = (status: string, { path }: Located, format: DocumentFormat, bytes: Uint8Array): JsonValue =>
    ({ status, path, format, sha256: sha256(bytes), sizeBytes: bytes.length })

  const decode = async (format: DocumentFormat, bytes: Uint8Array, signal: AbortSignal): Promise<string> => {
    if (isPlainText(format)) return decodeUtf8(bytes, format)
    if (isOffice(format)) return await decodeOffice(engine(), format, bytes, signal)
    return await pdfJob(() => runPdfJob({ kind: 'text', bytes }, signal), signal)
  }

  const encode = async (format: DocumentFormat, content: string, signal: AbortSignal): Promise<Uint8Array> => {
    if (isPlainText(format)) return Buffer.from(content, 'utf8')
    if (isOffice(format)) return await encodeOffice(engine(), format, content, signal)
    // 旧版用 rdocx 从文本排出 PDF；Node 里没有轻量又能嵌中文字体的做法，不迁
    throw new DocumentError('pdf_generation_unsupported')
  }

  /** 视觉渲染；失败时返回 undefined，读取改走文本（同旧版）。 */
  const render = async (format: DocumentFormat, bytes: Uint8Array, pages: readonly number[] | undefined, signal: AbortSignal): Promise<VisualDocument | undefined> => {
    try {
      if (isOffice(format)) return await renderOffice(engine(), format, bytes, pages, signal)
      if (format === 'pdf') return await runPdfJob({ kind: 'render', bytes, pages }, signal)
      return undefined
    } catch (error) {
      if (signal.aborted) throw error
      // 保留回退原因，避免用户只拿到文字结果时无法区分引擎、浏览器与附件链路的问题。
      ctx.logger.warn('Document visual rendering failed (%s): %s', format, messageOf(error))
      return undefined
    }
  }

  /** 这一步用的模型收不收图（同浏览器截图的判断）；不是模型发起的调用不收。 */
  const acceptsImages = async (exec: ToolExecution): Promise<{ accepts: boolean; model: string | undefined }> => {
    if (exec.model === undefined) return { accepts: false, model: undefined }
    const info = await ctx.llm.resolveModelInfo(exec.model.provider, exec.model.model, exec.signal)
    return { accepts: info.inputModalities.includes('image'), model: exec.model.model }
  }

  const saveImages = async (visual: VisualDocument): Promise<ImageAttachmentRef[]> =>
    [...await ctx.attachments.saveImages(visual.pages.map(page => ({ data: page.png, mediaType: 'image/png' as const })))]

  /** 识别模型（由可选账号托管扩展提供）；账号服务不在、未提供或查询失败时当作没有，读取照样交出文字层。 */
  const ocrModel = async (): Promise<{ provider: string; model: string } | undefined> => {
    try {
      return await ctx.get('ftaiAccount')?.ocrModel() ?? undefined
    } catch (error) {
      ctx.logger.warn(`documents: could not look up the OCR model: ${messageOf(error)}`)
      return undefined
    }
  }

  const read = defineTool({
    name: DOCUMENT_TOOLS.read,
    description: 'Read DOCX, XLSX, PPTX, or PDF (or Markdown, text, and HTML when a SHA-256 revision is needed for documents_update); prefer read for plain text, Markdown, HTML, and code. Set mode=visual only when you can inspect image input; if the current model does not accept images the call fails and you should retry the same file with mode=text instead of stopping. Text-mode PDF returns the text layer; a scanned PDF without one is read with OCR when available. Returns a SHA-256 revision for guarded mutations.',
    parameters: {
      path: { type: 'string', required: true },
      mode: { type: 'string', enum: ['visual', 'text'], required: true },
      max_chars: { type: 'integer', description: 'Maximum characters of text content to return (default 100000, at most 200000).' },
      pages: { type: 'array', items: { type: 'integer' }, description: '1-based pages (1–16 items) for visual reads or scanned-PDF OCR in mode="text"; defaults to the first 8 (or page 1 for DOCX if page count is unknown). XLSX treats these as sheet positions.' },
    },
    output: {
      schema: { type: 'json' },
      // 先说明再逐页「标签 + 图」，同旧版
      render: (_args, value) => {
        const { result, images } = value as unknown as { result: JsonValue; images?: { label: string; attachment: ImageAttachmentRef }[] }
        return [
          { type: 'text', text: JSON.stringify(result) },
          ...(images ?? []).flatMap((image): ToolContent[] => [{ type: 'text', text: image.label }, { type: 'image', attachment: image.attachment }]),
        ]
      },
    },
    isConcurrencySafe: true,
    execute: async (args, exec) => {
      if (!validPageRequest(args.pages)) {
        throw new DocumentError('invalid_document_pages', {
          maxPages: MAX_VISUAL_PAGE_COUNT,
          hint: `Pass 1 to ${String(MAX_VISUAL_PAGE_COUNT)} positive 1-based integers for pages, or omit pages for the default range.`,
        })
      }
      const located = await locate(args.path, exec)
      const { bytes } = await readBytes(located, exec.signal)
      const format = formatOf(args.path)
      const revision = sha256(bytes)
      const maxChars = Math.min(args.max_chars ?? DEFAULT_MAX_READ_CHARS, MAX_READ_CHARS)
      const base = { path: located.path, format, sha256: revision, sizeBytes: bytes.length }

      if (args.mode === 'visual' && !isPlainText(format)) {
        const { accepts, model } = await acceptsImages(exec)
        if (!accepts) throw new DocumentError('visual_unavailable', { model: model ?? null, retry: 'mode=text' })
        const visual = await render(format, bytes, args.pages, exec.signal)
        if (visual !== undefined) {
          const refs = await saveImages(visual)
          return json({
            result: { ...base, contentMode: 'visual', renderedPages: visual.pages.map(page => page.number), pageCount: visual.totalUnits ?? null, truncated: visual.hasMore },
            images: visual.pages.map((page, index) => ({ label: page.label, attachment: refs[index] })),
          })
        }
      }

      const text = await decode(format, bytes, exec.signal)
      // PDF 的文本模式先取文字层（准确）；整份没有文字层（扫描件）时才渲染页面交给 OCR（若账号托管扩展提供了识别模型）
      const model = format === 'pdf' && args.mode === 'text' && text.trim() === '' ? await ocrModel() : undefined
      if (model !== undefined) {
        const visual = await render(format, bytes, args.pages, exec.signal)
        const refs = visual === undefined ? [] : await saveImages(visual).catch(() => [])
        const pages = visual === undefined ? [] : visual.pages.flatMap((page, index) => (refs[index] === undefined ? [] : [{ number: page.number, attachment: refs[index] }]))
        const recognized = visual === undefined ? undefined : await recognizePages(ctx.llm, model, pages, exec.signal, message => ctx.logger.warn(message))
        if (visual !== undefined && recognized !== undefined) {
          const { content, truncated } = truncateChars(recognized, maxChars)
          return json({
            result: { ...base, contentMode: 'ocr', content, renderedPages: visual.pages.map(page => page.number), pageCount: visual.totalUnits ?? null, truncated: visual.hasMore || truncated },
          })
        }
      }

      // OCR 不可用或失败时照样交出文字层（可能为空），专用模型的故障不让文档读取失败
      const { content, truncated } = truncateChars(text, maxChars)
      return json({ result: { path: located.path, format, content, sha256: revision, sizeBytes: bytes.length, truncated } })
    },
  })

  const create = defineTool({
    name: DOCUMENT_TOOLS.create,
    description: 'Create a new DOCX, XLSX, Markdown, text, or HTML document; prefer write for plain text, Markdown, HTML, and code. Existing files are never overwritten. PDF and PPTX cannot be generated here (use artifact_describe and artifact_create for Slides presentations).',
    parameters: {
      path: { type: 'string', required: true },
      content: { type: 'string', required: true, description: CONTENT_DESCRIPTION },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    sandboxEscalation: true,
    execute: async (args, exec) => {
      const located = await locate(args.path, exec)
      const format = formatOf(args.path)
      // PPTX 创建已下线，引导模型改用 Slides 文档产物框架
      if (format === 'pptx') {
        throw new DocumentError('pptx_creation_removed', { path: located.path, hint: PPTX_CREATION_HINT })
      }
      await ensureMissing(located, exec.signal)
      const bytes = await encode(format, args.content, exec.signal)
      await writeBytes(located, bytes, { kind: 'createIfAbsent' }, exec)
      return mutated('created', located, format, bytes)
    },
  })

  const update = defineTool({
    name: DOCUMENT_TOOLS.update,
    description: 'Update a DOCX, XLSX, PDF, or text document only when its current SHA-256 matches expected_sha256; prefer write or edit for plain text, Markdown, HTML, and code. Supports full replacement (replace_content with content), exact text replacement (replace_text with replacements), and PDF page deletion (delete_pdf_pages with pages); PDFs only support delete_pdf_pages. PPTX editing is not supported.',
    parameters: {
      operation: { type: 'string', enum: ['replace_content', 'replace_text', 'delete_pdf_pages'], required: true },
      path: { type: 'string', required: true },
      expected_sha256: { type: 'string', required: true },
      content: { type: 'string', description: `replace_content only. ${CONTENT_DESCRIPTION}` },
      replacements: { type: 'object', additionalProperties: true, description: 'replace_text only: each key is exact text to find, its string value the replacement.' },
      pages: { type: 'array', items: { type: 'integer' }, description: 'delete_pdf_pages only: non-empty list of 1-based PDF pages to delete; cannot delete all pages.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    sandboxEscalation: true,
    execute: async (args, exec) => {
      // 三种操作各自的参数（旧版是带 operation 标签的联合类型）
      const invalid = (message: string): DocumentError => new DocumentError('invalid_arguments', { message })
      if (args.operation === 'replace_content' && args.content === undefined) throw invalid('replace_content requires content')
      const replacements = args.replacements
      if (args.operation === 'replace_text' && (replacements === undefined || Object.values(replacements).some(value => typeof value !== 'string'))) {
        throw invalid('replace_text requires replacements mapping each find string to a replacement string')
      }
      if (args.operation === 'delete_pdf_pages' && args.pages === undefined) throw invalid('delete_pdf_pages requires pages')
      const located = await locate(args.path, exec)
      const format = formatOf(args.path)
      if (format === 'pptx') {
        throw new DocumentError('pptx_editing_removed', { path: located.path, hint: PPTX_EDITING_HINT })
      }
      const { bytes: current, version } = await readBytes(located, exec.signal)
      verifyRevision(current, args.expected_sha256)
      let bytes: Uint8Array
      if (args.operation === 'replace_content') {
        bytes = await encode(format, args.content as string, exec.signal)
      } else if (args.operation === 'replace_text') {
        bytes = await replaceText(format, current, replacements as Record<string, string>, exec.signal)
      } else {
        const pages = [...new Set(args.pages)].sort((a, b) => a - b)
        // 区分格式不支持与页码为空，避免模型重复传入空列表或对 Office 文件调 delete_pdf_pages
        if (format !== 'pdf') {
          throw new DocumentError('invalid_pdf_page_update', {
            path: located.path,
            format,
            hint: 'delete_pdf_pages only supports PDF files; use documents_batch or replace_content/replace_text for other formats.',
          })
        }
        if (pages.length === 0) {
          throw new DocumentError('invalid_pdf_page_update', {
            path: located.path,
            hint: 'Pass a non-empty array of 1-based page numbers to delete (cannot delete all pages).',
          })
        }
        bytes = await pdfJob(() => runPdfJob({ kind: 'delete-pages', bytes: current, pages }, exec.signal), exec.signal)
      }
      await writeBytes(located, bytes, { kind: 'replaceIfVersion', version }, exec)
      return mutated('updated', located, format, bytes)
    },
  })

  /** 全文查找替换：纯文本直接换，Office 交给引擎，PDF 不支持。按查找串排序依次替换（旧版的 BTreeMap 顺序）。 */
  const replaceText = async (format: DocumentFormat, bytes: Uint8Array, replacements: Record<string, string>, signal: AbortSignal): Promise<Uint8Array> => {
    if (Object.keys(replacements).length === 0) throw new DocumentError('empty_replacements')
    if (isPlainText(format)) {
      const content = Object.keys(replacements).sort().reduce((text, find) => text.replaceAll(find, replacements[find] as string), decodeUtf8(bytes, format))
      return Buffer.from(content, 'utf8')
    }
    if (!isOffice(format)) throw new DocumentError('text_replacement_unsupported', { format })
    return await replaceOfficeText(engine(), format, bytes, replacements, signal)
  }

  const officeTarget = async (path: string, exec: ToolExecution) => {
    const located = await locate(path, exec)
    const { bytes, version } = await readBytes(located, exec.signal)
    const format = formatOf(path)
    if (!isOffice(format)) throw new DocumentError('office_operation_unsupported', { format })
    return { located, bytes, version, format }
  }

  const inspect = defineTool({
    name: DOCUMENT_TOOLS.inspect,
    description: 'Inspect DOCX, XLSX, or PPTX structure using outline, text, annotated, issues, stats, forms, get, or query.',
    parameters: {
      path: { type: 'string', required: true },
      mode: { type: 'string', enum: ['outline', 'text', 'annotated', 'issues', 'stats', 'forms', 'get', 'query'], required: true },
      target: { type: 'string', description: 'Required for get and query: `get` takes an Office DOM path; `query` takes an element name such as paragraph or table-cell, never an XPath.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: true,
    execute: async (args, exec) => {
      const { located, bytes, format } = await officeTarget(args.path, exec)
      const result = await inspectOffice(engine(), format, bytes, args.mode as InspectMode, args.target, exec.signal)
      return json({ path: located.path, format, sha256: sha256(bytes), result })
    },
  })

  const batch = defineTool({
    name: DOCUMENT_TOOLS.batch,
    description: 'Atomically apply 1 to 500 JSON operations to DOCX or XLSX matching expected_sha256. PPTX editing is not supported. Each commands item must be an object with a bare command verb plus sibling fields (path, parent, type, props), not a CLI string.',
    parameters: {
      path: { type: 'string', required: true },
      commands: {
        type: 'array',
        required: true,
        description: '1 to 500 operation objects to execute in order.',
        items: {
          type: 'object',
          // 引擎的扩展命令还有别的字段，原样交给它
          additionalProperties: true,
          properties: {
            command: { type: 'string', enum: ['meta', 'add', 'set', 'remove', 'move', 'swap', 'get', 'query', 'raw-set', 'add-part'], required: true, description: 'Bare operation verb such as add or set.' },
            path: { type: 'string' },
            parent: { type: 'string' },
            selector: { type: 'string' },
            path2: { type: 'string' },
            to: { type: 'string' },
            after: { type: 'string' },
            before: { type: 'string' },
            part: { type: 'string' },
            type: { type: 'string' },
            props: { type: 'object', additionalProperties: true, description: 'Property key-value object matching the --prop entries in help output.' },
          },
        },
      },
      assets: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true, description: '1–64 chars [A-Za-z0-9_-]; referenced in commands as asset://<name>.' },
            path: { type: 'string', required: true },
          },
        },
      },
      expected_sha256: { type: 'string', required: true },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    sandboxEscalation: true,
    execute: async (args, exec) => {
      const located = await locate(args.path, exec)
      const format = formatOf(args.path)
      if (format === 'pptx') {
        throw new DocumentError('pptx_editing_removed', { path: located.path, hint: PPTX_EDITING_HINT })
      }
      if (!isOffice(format)) throw new DocumentError('office_operation_unsupported', { format })
      const { bytes: current, version } = await readBytes(located, exec.signal)
      verifyRevision(current, args.expected_sha256)
      const assets: BatchAsset[] = (args.assets ?? []).map(asset => ({ name: asset.name, path: asset.path }))
      const readAsset = async (path: string): Promise<Uint8Array> => (await readBytes(await locate(path, exec), exec.signal)).bytes
      const outcome = await batchOffice(engine(), format, current, args.commands, assets, readAsset, exec.signal)
      await writeBytes(located, outcome.bytes, { kind: 'replaceIfVersion', version }, exec)
      return json({
        status: 'updated', path: located.path, format, sha256: sha256(outcome.bytes), sizeBytes: outcome.bytes.length,
        result: outcome.result, validation: outcome.validation,
      })
    },
  })

  const validate = defineTool({
    name: DOCUMENT_TOOLS.validate,
    description: 'Validate DOCX, XLSX, or PPTX against the OpenXML schema without changing the file.',
    parameters: { path: { type: 'string', required: true } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: true,
    execute: async (args, exec) => {
      const { located, bytes, format } = await officeTarget(args.path, exec)
      const validation = await validateOffice(engine(), format, bytes, exec.signal)
      return json({ path: located.path, format, sha256: sha256(bytes), validation })
    },
  })

  const help = defineTool({
    name: DOCUMENT_TOOLS.help,
    description: 'Read the built-in schema for a DOCX, XLSX, or PPTX (read-only get/query) element and optional operation.',
    parameters: {
      format: { type: 'string', enum: ['docx', 'xlsx', 'pptx'], required: true },
      operation: { type: 'string', enum: ['add', 'set', 'get', 'query', 'remove'] },
      element: { type: 'string', description: 'Optional element name (1–80 chars [A-Za-z0-9_-]), such as paragraph, table, sheet, or slide.' },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    isConcurrencySafe: true,
    execute: async (args, exec) => json({
      result: await officeHelp(engine(), args.format, args.operation as HelpOperation | undefined, args.element, exec.signal),
    }),
  })

  /** 格式之间的转换：Office 只能导出 HTML，不做有损的 Office 互转，也不生成 PDF。 */
  const convertBytes = async (source: DocumentFormat, destination: DocumentFormat, bytes: Uint8Array, signal: AbortSignal): Promise<Uint8Array> => {
    if (source === destination) return bytes
    if (isOffice(source) && isOffice(destination)) throw new DocumentError('office_cross_format_conversion_unsupported', { source, destination })
    if (isOffice(source) && destination === 'pdf') throw new DocumentError('office_pdf_export_unsupported', { source })
    if (isOffice(source) && destination === 'html') return await exportOfficeHtml(engine(), source, bytes, signal)
    return await encode(destination, await decode(source, bytes, signal), signal)
  }

  const convert = defineTool({
    name: DOCUMENT_TOOLS.convert,
    description: 'Convert between supported document formats without overwriting the destination. Office documents export to HTML only; PDF can be converted to text formats but never generated.',
    parameters: {
      source_path: { type: 'string', required: true },
      destination_path: { type: 'string', required: true },
    },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    sandboxEscalation: true,
    execute: async (args, exec) => {
      const source = await locate(args.source_path, exec)
      const destination = await locate(args.destination_path, exec)
      const destinationFormat = formatOf(args.destination_path)
      if (destinationFormat === 'pptx') {
        throw new DocumentError('pptx_creation_removed', { path: destination.path, hint: PPTX_CREATION_HINT })
      }
      await ensureMissing(destination, exec.signal)
      const { bytes: sourceBytes } = await readBytes(source, exec.signal)
      const bytes = await convertBytes(formatOf(args.source_path), destinationFormat, sourceBytes, exec.signal)
      await writeBytes(destination, bytes, { kind: 'createIfAbsent' }, exec)
      return mutated('converted', destination, destinationFormat, bytes)
    },
  })

  return [read, create, update, inspect, batch, validate, help, convert]
}
