/**
 * documents 工具：对临时目录里的真实文件执行，文件系统、模型、附件与账号用替身。文件系统的替身照宿主的 `writeBytes`：
 * 核对写入条件（只许新建、按版本替换），按会话的沙箱模式拒绝，记下每次写入带的工具调用（宿主据此先存下原文件）。
 * 覆盖版本校验与不覆盖、读与写之间被改、PDF 的视觉读取与 OCR 及回退、删页、沙箱拒绝；Office 的部分在 office.test.ts 对真引擎测。
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FsError, type FsTarget, type FsWriteBytesOptions, type ToolDefinition } from '@ftai/plugin-sdk/host'
import { DocumentError } from '../src/formats.ts'
import { OCR_INSTRUCTIONS } from '../src/ocr.ts'
import { DOCUMENT_TOOLS, documentTools } from '../src/tools.ts'
import { minimalPdf } from './fixtures.ts'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

interface Options {
  mode?: 'read-only' | 'workspace-write' | 'danger-full-access'
  images?: boolean
  ocr?: string | Error
  /** 这一步用的模型；null 表示不是模型发起的调用。 */
  model?: null
  /** 宿主核对写入条件之前：模拟读与写之间有人改了文件。 */
  beforeWrite?: (path: string) => Promise<void>
}

/** 一次写入：路径、写入条件与是否带着工具调用。 */
interface Written {
  readonly path: string
  readonly expected: string | undefined
  readonly execution: string | undefined
}

async function harness(options: Options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ftai-documents-tools-'))
  roots.push(root)
  const target = (path: string): FsTarget => ({ targetKey: path, displayPath: path })
  const version = async (path: string): Promise<string | undefined> => {
    const info = await stat(path).catch(() => undefined)
    return info === undefined ? undefined : `${String(info.mtimeMs)}:${String(info.size)}`
  }
  const writes: Written[] = []
  const mode = options.mode ?? 'workspace-write'
  const fs = {
    resolve: async (path: string, opts?: { cwd?: string }) => target(resolve(opts?.cwd ?? root, path)),
    processPath: (fsTarget: FsTarget) => fsTarget.targetKey,
    stat: async (fsTarget: FsTarget) => {
      const info = await stat(fsTarget.targetKey).catch(() => undefined)
      return info === undefined ? undefined : { version: (await version(fsTarget.targetKey))!, type: info.isFile() ? 'file' : 'directory', size: info.size }
    },
    readBytes: async (fsTarget: FsTarget) => await readFile(fsTarget.targetKey),
    writeBytes: async (fsTarget: FsTarget, data: Uint8Array, write: FsWriteBytesOptions = {}) => {
      const path = fsTarget.targetKey
      await options.beforeWrite?.(path)
      const inside = !relative(root, path).startsWith('..')
      if (mode === 'read-only' || (mode === 'workspace-write' && !inside)) {
        throw new FsError(`cannot write "${path}": file access denied under ${mode} mode`, 'FS_SANDBOX_DENIED')
      }
      const current = await version(path)
      if (write.expected?.kind === 'createIfAbsent' && current !== undefined) throw new FsError('already exists', 'FS_NOT_OBSERVED')
      if (write.expected?.kind === 'replaceIfVersion' && current !== write.expected.version) throw new FsError('changed', 'FS_STALE_VERSION')
      writes.push({ path, expected: write.expected?.kind, execution: write.execution?.callId })
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, data)
      return { operation: current === undefined ? 'created' : 'replaced', version: (await version(path))! }
    },
  }
  const ocrRequests: unknown[] = []
  const llm = {
    resolveModelInfo: async () => ({ inputModalities: options.images === false ? ['text'] : ['text', 'image'] }),
    stream: async function* (request: unknown) {
      ocrRequests.push(request)
      if (options.ocr instanceof Error) throw options.ocr
      const text = options.ocr ?? '## Page 1\n识别出的文字'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  let saved = 0
  const attachments = {
    saveImages: async (inputs: unknown[]) => inputs.map(() => ({ attachmentId: `img-${String(saved += 1)}`, mediaType: 'image/png', width: 1, height: 1, bytes: 1 })),
  }
  const ftaiAccount = { ocrModel: async () => (options.ocr === undefined ? null : { provider: 'managed-ext', model: 'managed-ext/unlimited-ocr' }) }
  const ctx = {
    fs, llm, attachments,
    get: (name: string) => (name === 'ftaiAccount' ? ftaiAccount : undefined),
    logger: { warn: () => {} },
  } as never

  const tools = new Map(documentTools({ ctx, engine: () => { throw new DocumentError('office_engine_failed') } }).map(tool => [tool.name, tool]))
  const exec = (name: string, args: unknown) => ({
    token: 'token-1', callId: 'call-1', name, arguments: args, signal: AbortSignal.timeout(60_000),
    agent: { id: 'agent-1', session: { id: 'session-1', header: { cwd: root } } },
    ...options.model === null ? {} : { model: { provider: 'ftai', model: 'm' } },
  }) as never
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name) as ToolDefinition
    const value = await tool.execute(args as never, exec(name, args))
    return { value: value as Record<string, unknown>, content: tool.output.render(args as never, value as never) }
  }
  return { root, call, writes, ocrRequests, tools }
}

async function failureOf(run: Promise<unknown>): Promise<{ code?: string; details?: Record<string, unknown>; message: string }> {
  try {
    await run
  } catch (error) {
    const message = (error as Error).message
    try {
      return { ...(JSON.parse(message) as { code: string; details?: Record<string, unknown> }), message }
    } catch {
      return { message, ...'code' in (error as object) ? { code: (error as { code: string }).code } : {} }
    }
  }
  throw new Error('expected a failure')
}

describe('documents 工具', () => {
  it('新建不覆盖；修改要带刚读到的 sha256；写回经宿主，带着这次工具调用与写入条件', async () => {
    const { root, call, writes } = await harness()
    const created = await call(DOCUMENT_TOOLS.create, { path: 'notes.md', content: '# 标题\n旧内容' })
    expect(created.value).toMatchObject({ status: 'created', path: join(root, 'notes.md'), format: 'markdown' })
    expect((await failureOf(call(DOCUMENT_TOOLS.create, { path: 'notes.md', content: 'x' }))).code).toBe('destination_exists')

    const read = await call(DOCUMENT_TOOLS.read, { path: 'notes.md', mode: 'text' })
    const result = read.value.result as { content: string; sha256: string }
    expect(result.content).toBe('# 标题\n旧内容')
    expect(result.sha256).toBe(created.value.sha256)

    const stale = await failureOf(call(DOCUMENT_TOOLS.update, { operation: 'replace_text', path: 'notes.md', expected_sha256: '0'.repeat(64), replacements: { 旧: '新' } }))
    expect(stale.code).toBe('revision_conflict')
    expect(String(stale.details?.hint ?? '')).toContain('documents_read')
    await call(DOCUMENT_TOOLS.update, { operation: 'replace_text', path: 'notes.md', expected_sha256: result.sha256.toUpperCase(), replacements: { 旧: '新' } })
    expect(await readFile(join(root, 'notes.md'), 'utf8')).toBe('# 标题\n新内容')
    expect(writes).toEqual([
      { path: join(root, 'notes.md'), expected: 'createIfAbsent', execution: 'call-1' },
      { path: join(root, 'notes.md'), expected: 'replaceIfVersion', execution: 'call-1' },
    ])
  })

  it('读与写之间文件被改了：按版本冲突报给模型，不覆盖别人写进去的；新建时已经有了按已存在报', async () => {
    let interfere: ((path: string) => Promise<void>) | undefined
    const { root, call } = await harness({ beforeWrite: async path => { await interfere?.(path) } })
    await call(DOCUMENT_TOOLS.create, { path: 'n.md', content: '原文' })
    const { sha256 } = (await call(DOCUMENT_TOOLS.read, { path: 'n.md', mode: 'text' })).value.result as { sha256: string }
    interfere = async path => { await writeFile(path, '别人刚写的内容') }
    const conflict = await failureOf(call(DOCUMENT_TOOLS.update, { operation: 'replace_content', path: 'n.md', expected_sha256: sha256, content: '新' }))
    expect(conflict.code).toBe('revision_conflict')
    expect(String(conflict.details?.hint ?? '')).toContain('documents_read')
    expect(await readFile(join(root, 'n.md'), 'utf8')).toBe('别人刚写的内容')

    interfere = async path => { await writeFile(path, '抢先建的') }
    expect((await failureOf(call(DOCUMENT_TOOLS.create, { path: 'm.md', content: 'x' }))).code).toBe('destination_exists')
    expect(await readFile(join(root, 'm.md'), 'utf8')).toBe('抢先建的')
  })

  it('不生成 PDF；不认的扩展名报错；操作缺参数报错', async () => {
    const { call } = await harness()
    expect((await failureOf(call(DOCUMENT_TOOLS.create, { path: 'a.pdf', content: 'x' }))).code).toBe('pdf_generation_unsupported')
    expect((await failureOf(call(DOCUMENT_TOOLS.create, { path: 'a.rtf', content: 'x' }))).code).toBe('unsupported_document_format')
    await call(DOCUMENT_TOOLS.create, { path: 'a.txt', content: 'x' })
    expect((await failureOf(call(DOCUMENT_TOOLS.convert, { source_path: 'a.txt', destination_path: 'a.pdf' }))).code).toBe('pdf_generation_unsupported')
    expect((await failureOf(call(DOCUMENT_TOOLS.update, { operation: 'replace_content', path: 'a.txt', expected_sha256: 'x' }))).code).toBe('invalid_arguments')

    const txtRead = await call(DOCUMENT_TOOLS.read, { path: 'a.txt', mode: 'text' })
    const txtSha = (txtRead.value.result as { sha256: string }).sha256
    const badPdfFormat = await failureOf(call(DOCUMENT_TOOLS.update, { operation: 'delete_pdf_pages', path: 'a.txt', expected_sha256: txtSha, pages: [1] }))
    expect(badPdfFormat.code).toBe('invalid_pdf_page_update')
    expect(String(badPdfFormat.details?.hint ?? '')).toContain('only supports PDF')

    const badPages = await failureOf(call(DOCUMENT_TOOLS.read, { path: 'a.txt', mode: 'text', pages: [] }))
    expect(badPages.code).toBe('invalid_document_pages')
    expect(String(badPages.details?.hint ?? '')).toContain('1 to 16')
  })

  it('PDF 视觉读取：每页先标签后图片；模型不收图时报错让模型改用文本', async () => {
    const { root, call } = await harness()
    await writeFile(join(root, 'r.pdf'), minimalPdf(['one', 'two']))
    const visual = await call(DOCUMENT_TOOLS.read, { path: 'r.pdf', mode: 'visual' })
    expect(visual.value.result).toMatchObject({ contentMode: 'visual', renderedPages: [1, 2], pageCount: 2, truncated: false })
    expect(visual.content.map(block => block.type)).toEqual(['text', 'text', 'image', 'text', 'image'])
    expect(visual.content[1]).toEqual({ type: 'text', text: 'Page 1 of 2' })

    // 模型不收图，或不是模型发起的调用
    for (const options of [{ images: false }, { model: null }]) {
      const { root: other, call: callText } = await harness(options)
      await writeFile(join(other, 'r.pdf'), minimalPdf(['one']))
      expect((await failureOf(callText(DOCUMENT_TOOLS.read, { path: 'r.pdf', mode: 'visual' }))).code).toBe('visual_unavailable')
    }
  })

  it('PDF 文本读取：有文字层时直接交出；没有文字层的扫描件才 OCR，每页一次请求；识别失败或没有识别模型时交出文字层', async () => {
    const withLayer = await harness({ ocr: '不该用到' })
    await writeFile(join(withLayer.root, 't.pdf'), minimalPdf(['native']))
    const native = await withLayer.call(DOCUMENT_TOOLS.read, { path: 't.pdf', mode: 'text' })
    expect((native.value.result as { content: string }).content.trim()).toBe('native')
    expect(withLayer.ocrRequests).toHaveLength(0)

    const scanned = await harness({ ocr: '扫描件里的字' })
    await writeFile(join(scanned.root, 's.pdf'), minimalPdf(['', '']))
    const ocr = await scanned.call(DOCUMENT_TOOLS.read, { path: 's.pdf', mode: 'text' })
    expect(ocr.value.result).toMatchObject({ contentMode: 'ocr', content: '## Page 1\n扫描件里的字\n\n## Page 2\n扫描件里的字', renderedPages: [1, 2] })
    // 网关一次只收一张图，OCR 指令仅在 system 发送，不在 user 消息里重复
    expect(scanned.ocrRequests).toHaveLength(2)
    expect(OCR_INSTRUCTIONS).toContain('from this document page')
    expect(scanned.ocrRequests[0]).toMatchObject({ provider: 'managed-ext', model: 'managed-ext/unlimited-ocr', system: OCR_INSTRUCTIONS, maxTokens: 8192 })
    expect((scanned.ocrRequests[0] as { messages: { content: { type: string; text?: string }[] }[] }).messages[0]!.content.filter(part => part.type === 'text')).toEqual([{ type: 'text', text: 'Transcribe page 1.' }])
    expect(scanned.ocrRequests[0]).not.toHaveProperty('reasoningEffort')

    for (const options of [{ ocr: new Error('gateway down') }, {}]) {
      const { root, call } = await harness(options)
      await writeFile(join(root, 's.pdf'), minimalPdf(['']))
      const fallback = await call(DOCUMENT_TOOLS.read, { path: 's.pdf', mode: 'text' })
      expect(fallback.value.result).toMatchObject({ format: 'pdf', truncated: false })
      expect(fallback.value.result).not.toHaveProperty('contentMode')
    }
  })

  it('删 PDF 的页；PDF 转文本', async () => {
    const { root, call } = await harness()
    await writeFile(join(root, 'd.pdf'), minimalPdf(['one', 'two', 'three']))
    const { sha256 } = (await call(DOCUMENT_TOOLS.read, { path: 'd.pdf', mode: 'text' })).value.result as { sha256: string }
    const emptyDelete = await failureOf(call(DOCUMENT_TOOLS.update, { operation: 'delete_pdf_pages', path: 'd.pdf', expected_sha256: sha256, pages: [] }))
    expect(emptyDelete.code).toBe('invalid_pdf_page_update')
    expect(String(emptyDelete.details?.hint ?? '')).toContain('non-empty array')
    await call(DOCUMENT_TOOLS.update, { operation: 'delete_pdf_pages', path: 'd.pdf', expected_sha256: sha256, pages: [2, 2] })
    await call(DOCUMENT_TOOLS.convert, { source_path: 'd.pdf', destination_path: 'd.md' })
    expect((await readFile(join(root, 'd.md'), 'utf8')).split('\n').map(line => line.trim()).filter(Boolean)).toEqual(['one', 'three'])
  })

  it('沙箱拒绝时把宿主的说明交给模型；写入类工具声明提权、参数由宿主加', async () => {
    const readOnly = await harness({ mode: 'read-only' })
    const denied = await failureOf(readOnly.call(DOCUMENT_TOOLS.create, { path: 'a.md', content: 'x' }))
    expect(denied).toMatchObject({ code: 'FS_SANDBOX_DENIED', message: expect.stringContaining('denied under read-only mode') })

    const workspace = await harness()
    const outside = join(tmpdir(), `ftai-documents-outside-${String(process.pid)}.md`)
    expect((await failureOf(workspace.call(DOCUMENT_TOOLS.create, { path: outside, content: 'x' }))).code).toBe('FS_SANDBOX_DENIED')
    await expect(stat(outside)).rejects.toThrow()
    // 参数表里自带这两个参数时宿主拒绝注册
    for (const tool of workspace.tools.values()) {
      expect(tool.parameters).not.toHaveProperty('sandbox_permissions')
      expect(tool.parameters).not.toHaveProperty('justification')
    }
    const escalating = [...workspace.tools.values()].filter(tool => tool.sandboxEscalation === true).map(tool => tool.name)
    expect(escalating).toEqual([DOCUMENT_TOOLS.create, DOCUMENT_TOOLS.update, DOCUMENT_TOOLS.batch, DOCUMENT_TOOLS.convert])
  })

  it('只读工具可以并行', async () => {
    const { tools } = await harness()
    const concurrent = [...tools.values()].filter(tool => tool.isConcurrencySafe === true).map(tool => tool.name)
    expect(concurrent).toEqual([DOCUMENT_TOOLS.read, DOCUMENT_TOOLS.inspect, DOCUMENT_TOOLS.validate, DOCUMENT_TOOLS.help])
  })

  it('工具说明与参数约束和运行时一致', async () => {
    const { tools } = await harness()
    const read = tools.get(DOCUMENT_TOOLS.read)!
    expect(JSON.stringify(read.parameters)).toContain('1–16')
    expect(JSON.stringify(read.parameters)).toContain('scanned-PDF OCR')

    const create = tools.get(DOCUMENT_TOOLS.create)!
    const createParams = JSON.stringify(create.parameters)
    expect(createParams).not.toContain('"title":"Deck"')
    expect(createParams).toContain('one paragraph per line')
    expect(createParams).toContain('UTF-8 text or markup')

    const update = tools.get(DOCUMENT_TOOLS.update)!
    expect(update.description).toContain('PDFs only support delete_pdf_pages')
    expect(JSON.stringify(update.parameters)).toContain('cannot delete all pages')

    const inspect = tools.get(DOCUMENT_TOOLS.inspect)!
    expect(JSON.stringify(inspect.parameters)).toContain('Required for get and query')

    const batch = tools.get(DOCUMENT_TOOLS.batch)!
    const batchParams = JSON.stringify(batch.parameters)
    expect(batch.description).toContain('1 to 500')
    expect(batchParams).toContain('1–64 chars [A-Za-z0-9_-]')
    expect(batchParams).not.toContain('private temporary directory')

    const help = tools.get(DOCUMENT_TOOLS.help)!
    expect(JSON.stringify(help.parameters)).toContain('1–80 chars [A-Za-z0-9_-]')
  })

  it('拒绝创建、编辑或转出 .pptx，并引导改用 Slides artifact', async () => {
    const { root, call } = await harness()

    const createErr = await failureOf(call(DOCUMENT_TOOLS.create, {
      path: 'deck.pptx',
      content: JSON.stringify({ slides: [{ title: 'Cover' }] }),
    }))
    expect(createErr.code).toBe('pptx_creation_removed')
    expect(String(createErr.details?.hint ?? '')).toContain('artifact_describe')

    await writeFile(join(root, 'existing.pptx'), Buffer.from('placeholder'))
    const updateErr = await failureOf(call(DOCUMENT_TOOLS.update, {
      operation: 'replace_text',
      path: 'existing.pptx',
      expected_sha256: '0'.repeat(64),
      replacements: { old: 'new' },
    }))
    expect(updateErr.code).toBe('pptx_editing_removed')
    expect(String(updateErr.details?.hint ?? '')).toContain('artifact_create')

    const batchErr = await failureOf(call(DOCUMENT_TOOLS.batch, {
      path: 'existing.pptx',
      expected_sha256: '0'.repeat(64),
      commands: [{ command: 'set', path: '/slide[1]', props: { title: 'x' } }],
    }))
    expect(batchErr.code).toBe('pptx_editing_removed')

    await writeFile(join(root, 'notes.md'), '# hello')
    const convertErr = await failureOf(call(DOCUMENT_TOOLS.convert, {
      source_path: 'notes.md',
      destination_path: 'out.pptx',
    }))
    expect(convertErr.code).toBe('pptx_creation_removed')
  })
})
