/**
 * documents 工具：对临时目录里的真实文件执行，文件系统、模型、附件与账号用替身。文件系统的替身照宿主的 `writeBytes`：
 * 核对写入条件（只许新建、按版本替换），按会话的沙箱模式拒绝，记下每次写入带的工具调用（宿主据此先存下原文件）。
 * 覆盖版本校验与不覆盖、读与写之间被改、拒绝 .pptx。
 */
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FsError, type FsTarget, type FsWriteBytesOptions, type ToolDefinition } from '@ftai/plugin-sdk/host'
import { DocumentError } from '../src/formats.ts'
import { DOCUMENT_TOOLS, documentTools } from '../src/tools.ts'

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
