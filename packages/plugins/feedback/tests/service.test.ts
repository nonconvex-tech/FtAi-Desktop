/**
 * 服务层（编译产物，含 @Remote 装饰器）：宿主的会话日志导出与账号服务用替身。
 * - 提交：打日志包并上传（multipart），再提交正文与附件 id；应用版本、平台与登录用户 id 由宿主补上。
 * - 会话历史是宿主导出的会话日志原文；勾选了却没有会话 id、会话不存在、读失败都以稳定错误码失败；校验不过时不打包也不发请求。
 * - 图片：逐张上传，超限的不发请求；失败归类为未登录、拒绝（带业务码）与不可用。
 * - 会话预览：读同一份会话日志，不发请求；读不到时的错误码同提交。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context, Service } from 'cordis'
import type { FtaiFormPart, FtaiRequest } from '@ftai/plugin-sdk-internal/host'
import FtaiFeedback, { FEEDBACK_IMAGE_MAX_BYTES, type FeedbackSubmitRequest } from '../lib/index.js'
import { untar } from './helpers.ts'

let current: Context | undefined
const dirs: string[] = []
afterEach(async () => {
  await current?.fiber.dispose()
  current = undefined
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 经账号服务发出的一个请求；multipart 的请求体拆成字段，文件解成字节。 */
interface SentRequest {
  path: string
  method: string | undefined
  json?: unknown
  form?: Record<string, string | { name: string; type: string; bytes: Buffer }>
  timeoutMs: number | undefined
}

/** 账号服务的替身：`userId` 为 null 时是未登录；按 `answer` 作答（转成宿主答复的 `{ status, body }`），记下经它发的请求。 */
interface FakeAccount {
  userId: string | null
  requests: SentRequest[]
  answer(path: string): Response | Promise<Response>
}

function readForm(form: FtaiFormPart[]): SentRequest['form'] {
  return Object.fromEntries(form.map((part) => [part.name, part.kind === 'text'
    ? part.value
    : { name: part.fileName, type: part.contentType, bytes: Buffer.from(part.dataBase64, 'base64') }]))
}

/** 按路径作答：附件接口依次给 a1、a2…，提交接口给反馈 id 42。 */
function serverAnswer(): FakeAccount['answer'] {
  let attachments = 0
  return (path) => path.endsWith('/attachments') ? Response.json({ id: `a${String(++attachments)}` }) : Response.json({ id: 42 })
}

/**
 * @param logs - 宿主能导出的会话日志正文；`failing` 里的会话读失败。
 * @param answer - 账号服务的作答；为 null 时不提供账号服务。
 */
async function harness(logs: Record<string, string> = {}, failing: string[] = [], answer: FakeAccount['answer'] | null = serverAnswer()) {
  const home = mkdtempSync(join(tmpdir(), 'ftai-feedback-service-'))
  dirs.push(home)
  const ctx = current = new Context()
  const order: string[] = []
  await ctx.plugin(class extends Service {
    constructor(ctx: Context) {
      super(ctx, 'sessionLog')
    }

    async read(sessionId: string) {
      order.push(`read:${sessionId}`)
      if (failing.includes(sessionId)) throw new Error('disk on fire')
      return logs[sessionId] ?? null
    }
  })
  const account: FakeAccount = { userId: 'u1', requests: [], answer: answer ?? serverAnswer() }
  if (answer !== null) {
    await ctx.plugin(class extends Service {
      constructor(ctx: Context) {
        super(ctx, 'ftaiAccount')
      }

      async currentUserId() {
        return account.userId
      }

      async request(path: string, init: FtaiRequest) {
        const body = init.form !== undefined ? { form: readForm(init.form) } : init.body === undefined ? {} : { json: init.body }
        account.requests.push({ path, method: init.method, ...body, timeoutMs: init.timeoutMs })
        const response = await account.answer(path)
        return { status: response.status, body: await response.text() }
      }
    })
  }
  mkdirSync(join(home, 'logs'))
  writeFileSync(join(home, 'logs', `${localDate(new Date())}.log`), 'today\n')
  await ctx.plugin(FtaiFeedback, { appVersion: '0.12.0', logDir: join(home, 'logs'), auditFile: join(home, 'audit.jsonl') })
  return { ctx, service: ctx.ftaiFeedback, order, account }
}

function localDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

const signal = new AbortController().signal
const request: FeedbackSubmitRequest = {
  details: '  卡住了  ',
  includeSession: false,
  sessionId: 's1',
  contact: { email: 'me@example.com' },
  imageIds: ['img1'],
}

/** 上传的日志包解开后的文件。 */
function uploadedBundle(sent: SentRequest | undefined) {
  const file = sent?.form?.['file']
  if (typeof file !== 'object') throw new Error('no bundle uploaded')
  return untar(file.bytes)
}

describe('提交反馈', () => {
  it('打日志包上传，再提交正文与附件 id；版本、平台与用户 id 由宿主补上', async () => {
    const { service, account } = await harness()
    await expect(service.submit(request, signal)).resolves.toBe(42)
    const [upload, submit] = account.requests
    expect(upload).toMatchObject({ path: '/api/v1/desktop/feedback/attachments', method: 'POST', timeoutMs: 120_000 })
    expect(upload?.form?.['kind']).toBe('bundle')
    expect(upload?.form?.['file']).toMatchObject({ name: 'ftai-feedback.tar.gz', type: 'application/gzip' })
    expect(submit).toEqual({
      path: '/api/v1/desktop/feedback',
      method: 'POST',
      json: {
        content: '卡住了',
        attachment_ids: ['a1', 'img1'],
        contact: { email: 'me@example.com' },
        app_version: '0.12.0',
        platform: `${process.platform}-${process.arch}`,
      },
      timeoutMs: 30_000,
    })
    const files = uploadedBundle(upload)
    expect([...files.keys()]).toEqual(['feedback.md', `logs/${localDate(new Date())}.log`])
    const markdown = files.get('feedback.md')?.text ?? ''
    expect(markdown).toContain('- App version: 0.12.0\n')
    expect(markdown).toContain('- User ID: u1\n')
    expect(markdown).toContain('- Session ID: s1\n')
    expect(markdown).toContain('- Current session history: not included\n')
    expect(markdown.endsWith('## Details\n\n卡住了\n')).toBe(true)
  })

  it('附带会话历史：包里是宿主导出的会话日志原文', async () => {
    const log = '{"type":"session","version":4,"id":"s1"}\n{"type":"turn/start","seq":0,"time":2,"data":{"turn":1}}\n'
    const { service, order, account } = await harness({ s1: log })
    await service.submit({ ...request, includeSession: true }, signal)
    expect(order).toEqual(['read:s1'])
    const files = uploadedBundle(account.requests[0])
    expect(files.get('session/current-session.jsonl')?.text).toBe(log)
    expect(files.get('feedback.md')?.text).toContain('- Current session history: included\n')
  })

  it('勾选了会话历史却没有会话 id、会话不存在、读失败时以稳定错误码失败，不发请求', async () => {
    const { service, account } = await harness({}, ['broken'])
    await expect(service.submit({ ...request, includeSession: true, sessionId: ' ' }, signal)).rejects.toMatchObject({ code: 'ftai-feedback/session-required' })
    await expect(service.submit({ ...request, includeSession: true, sessionId: 'ghost' }, signal)).rejects.toMatchObject({ code: 'ftai-feedback/session-not-found' })
    await expect(service.submit({ ...request, includeSession: true, sessionId: 'broken' }, signal))
      .rejects.toMatchObject({ code: 'ftai-feedback/session-read-failed', details: { message: 'disk on fire' } })
    expect(account.requests).toEqual([])
  })

  it('校验不过时不读会话、不打包、不发请求', async () => {
    const { service, order, account } = await harness({ s1: '' })
    await expect(service.submit({ ...request, details: ' ', includeSession: true }, signal)).rejects.toMatchObject({ code: 'ftai-feedback/details-required' })
    await expect(service.submit({ ...request, sessionId: 'x'.repeat(1025) }, signal)).rejects.toMatchObject({ code: 'ftai-feedback/metadata-too-long' })
    await expect(service.submit({ ...request, imageIds: Array.from({ length: 11 }, (_, i) => `img${String(i)}`) }, signal))
      .rejects.toMatchObject({ code: 'ftai-feedback/rejected', details: { code: 'FEEDBACK_ATTACHMENT_COUNT_EXCEEDED' } })
    expect(order).toEqual([])
    expect(account.requests).toEqual([])
  })

  it('未登录时不打包也不发请求；账号服务不在时不可用', async () => {
    const signedOut = await harness()
    signedOut.account.userId = null
    await expect(signedOut.service.submit(request, signal)).rejects.toMatchObject({ code: 'ftai-feedback/signed-out' })
    expect(signedOut.account.requests).toEqual([])
    await current?.fiber.dispose()

    const { service } = await harness({}, [], null)
    await expect(service.submit(request, signal)).rejects.toMatchObject({ code: 'ftai-feedback/unavailable' })
  })

  it('失败归类：401 为未登录，400 带业务码为拒绝，其余为不可用；响应原文不进错误', async () => {
    const cases: Array<[Response, object]> = [
      [new Response('', { status: 401 }), { code: 'ftai-feedback/signed-out' }],
      [Response.json({ code: 'FEEDBACK_CONTACT_EMAIL_INVALID', msg: '邮箱无效' }, { status: 400 }), { code: 'ftai-feedback/rejected', details: { code: 'FEEDBACK_CONTACT_EMAIL_INVALID' } }],
      [Response.json({ msg: '参数错误' }, { status: 400 }), { code: 'ftai-feedback/unavailable' }],
      [new Response('<html>bad gateway</html>', { status: 502 }), { code: 'ftai-feedback/unavailable' }],
      [new Response('<html>ok?</html>', { status: 200 }), { code: 'ftai-feedback/unavailable' }],
      [Response.json({ id: 'not-a-number' }), { code: 'ftai-feedback/unavailable' }],
    ]
    for (const [response, expected] of cases) {
      // 附件照常上传，失败出在提交这一步
      const { service } = await harness({}, [], (path) => path.endsWith('/attachments') ? Response.json({ id: 'a1' }) : response)
      await expect(service.submit(request, signal)).rejects.toMatchObject(expected)
      await current?.fiber.dispose()
    }
    const { service } = await harness({}, [], () => { throw new Error('timeout') })
    await expect(service.submit(request, signal)).rejects.toMatchObject({ code: 'ftai-feedback/unavailable' })
  })
})

describe('上传图片', () => {
  it('按 multipart 上传，返回附件 id', async () => {
    const { service, account } = await harness()
    const bytes = Buffer.from('png bytes')
    await expect(service.uploadImage({ name: 'shot.png', type: 'image/png', dataBase64: bytes.toString('base64') }, signal)).resolves.toBe('a1')
    const [upload] = account.requests
    expect(upload?.form?.['kind']).toBe('image')
    expect(upload?.form?.['file']).toEqual({ name: 'shot.png', type: 'image/png', bytes })
  })

  it('超过 5 MiB 或是空的不发请求，用服务端的业务码拒绝', async () => {
    const { service, account } = await harness()
    const tooLarge = Buffer.alloc(FEEDBACK_IMAGE_MAX_BYTES + 1).toString('base64')
    await expect(service.uploadImage({ name: 'big.png', type: 'image/png', dataBase64: tooLarge }, signal))
      .rejects.toMatchObject({ code: 'ftai-feedback/rejected', details: { code: 'FEEDBACK_ATTACHMENT_TOO_LARGE' } })
    await expect(service.uploadImage({ name: 'empty.png', type: 'image/png', dataBase64: '' }, signal))
      .rejects.toMatchObject({ code: 'ftai-feedback/rejected', details: { code: 'FEEDBACK_ATTACHMENT_TYPE_INVALID' } })
    expect(account.requests).toEqual([])
  })
})

describe('会话预览', () => {
  it('读提交时同一份会话日志，整理成条目；每次都重读；会话不在或读失败以稳定错误码失败', async () => {
    const log = '{"type":"session","version":4,"id":"s1"}\n{"type":"user/message","seq":0,"time":1,"data":{"content":[{"type":"text","text":"卡住了"}],"source":{"kind":"user"}}}\n'
    const { service, order, account } = await harness({ s1: log }, ['broken'])
    const preview = { title: null, bytes: Buffer.byteLength(log), items: [{ kind: 'user', text: '卡住了', images: 0, truncated: false }] }
    await expect(service.previewSession(' s1 ')).resolves.toEqual(preview)
    await expect(service.previewSession('s1')).resolves.toEqual(preview)
    expect(order).toEqual(['read:s1', 'read:s1'])
    await expect(service.previewSession(' ')).rejects.toMatchObject({ code: 'ftai-feedback/session-required' })
    await expect(service.previewSession('ghost')).rejects.toMatchObject({ code: 'ftai-feedback/session-not-found' })
    await expect(service.previewSession('broken')).rejects.toMatchObject({ code: 'ftai-feedback/session-read-failed', details: { message: 'disk on fire' } })
    expect(account.requests).toEqual([])
  })
})
