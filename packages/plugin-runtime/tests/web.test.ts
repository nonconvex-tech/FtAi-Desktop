/**
 * 插件的 HTTP（`ctx.webServer` 与 `ctx.connection` 的宿主一半）：用一个假的宿主驱动真的 runner 进程（要先 `pnpm build`，没有构建产物时
 * 跳过），宿主那一层的转发换成直接连插件进程的内部端口、自己带上暗号与标记（宿主一侧见 crates/host/src/server.rs 的测试）。
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const RUNNER = fileURLToPath(new URL('../lib/runner.js', import.meta.url))
/** 假的对外端口：插件看到的 `ctx.webServer.port`，Host 头里也写它。 */
const PUBLIC_PORT = 41234

interface Message {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
}

let child: ChildProcessWithoutNullStreams | undefined

afterEach(() => {
  child?.kill()
  child = undefined
})

/** 起 runner、激活一个插件，等它报 `web.listening`。 */
async function start(source: string): Promise<{ port: number; secret: string; activated: unknown; send: (message: Message) => void; take: (match: (message: Message) => boolean) => Promise<Message> }> {
  const dir = mkdtempSync(join(tmpdir(), 'ftai-web-'))
  const entry = join(dir, 'plugin.mjs')
  writeFileSync(entry, source)
  child = spawn(process.execPath, [RUNNER], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, FTAI_WEB_PORT: String(PUBLIC_PORT) } })
  const inbox: Message[] = []
  createInterface({ input: child.stdout }).on('line', (line) => { inbox.push(JSON.parse(line) as Message) })
  const running = child
  const send = (message: Message): void => { running.stdin.write(`${JSON.stringify(message)}\n`) }
  const take = async (match: (message: Message) => boolean): Promise<Message> => {
    const deadline = Date.now() + 5000
    for (;;) {
      const index = inbox.findIndex(match)
      if (index !== -1) return inbox.splice(index, 1)[0]!
      if (Date.now() > deadline) throw new Error(`timed out; inbox: ${JSON.stringify(inbox)}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  send({ id: 1, method: 'activate', params: { plugins: [{ name: 'probe', entry }] } })
  const listening = await take((message) => message.method === 'web.listening')
  const activated = (await take((message) => message.id === 1 && message.method === undefined)).result
  const { port, secret } = listening.params as { port: number; secret: string }
  return { port, secret, activated, send, take }
}

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

/** 照宿主转发的样子发一个请求：Host 写对外端口，默认带上暗号。 */
function fetchFrom(port: number, path: string, headers: Record<string, string>, method = 'GET', body?: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host: `127.0.0.1:${String(PUBLIC_PORT)}`, ...headers } }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => { text += chunk })
      res.on('end', () => { resolve({ status: res.statusCode ?? 0, headers: res.headers, body: text }) })
    })
    req.on('error', reject)
    req.end(body)
  })
}

const PLUGIN = `
export const name = 'web-probe'
export const inject = ['webServer', 'connection']
export function apply(ctx) {
  ctx.webServer.register({ kind: 'exact', path: '/probe/hello', handler: (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ port: ctx.webServer.port, host: ctx.webServer.host, secret: req.headers['x-ftai-web-secret'] ?? null, url: req.url }))
  } })
  ctx.webServer.register({ kind: 'prefix', path: '/probe', handler: (req, res) => { res.end('prefix ' + req.url) } })
  ctx.webServer.register({ kind: 'exact', path: '/probe/token', handler: (req, res) => { res.end(ctx.connection.authenticatedUrl('http://127.0.0.1:' + ctx.webServer.port + '/')) } })
  ctx.webServer.register({ kind: 'exact', path: '/probe/guarded', handler: (req, res) => {
    const rejection = ctx.connection.requestRejection(req)
    res.writeHead(rejection ?? 200)
    res.end(String(rejection ?? 'ok'))
  } })
  ctx.webServer.registerUpgrade({ path: '/probe/socket', handler: (req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\\r\\nupgrade: probe\\r\\nconnection: upgrade\\r\\n\\r\\n')
    socket.on('data', (data) => { socket.write('echo ' + data) })
  } })
  ctx.connection.fetch.register({ path: '/api/probe/echo', methods: ['POST'], requestBody: 'buffered', fetch: async (request) => new Response('echo ' + await request.text()) })
  // /api 下只能经 connection 的受鉴权通道
  for (const path of ['/', '/ws', '/client/x', '/assets', '/api', '/api/own']) {
    try { ctx.webServer.register({ kind: 'exact', path, handler: () => {} }) } catch { continue }
    throw new Error('reserved path ' + path + ' was accepted')
  }
  for (const path of ['/api/', '/api//x', '/api/a/../b', '/api/./x', '/api/a b', '/api/a%2Fb', '/api/中']) {
    try { ctx.connection.fetch.register({ path, methods: ['GET'], requestBody: 'buffered', fetch: async () => new Response('x') }) } catch { continue }
    throw new Error('fetch path ' + path + ' was accepted')
  }
}
`

describe.skipIf(!existsSync(RUNNER))('plugin web', () => {
  it('serves plugin routes on the internal port only with the secret, and hides the secret from plugins', async () => {
    const { port, secret, activated } = await start(PLUGIN)
    expect(activated).toEqual({ failed: [] })
    const hello = await fetchFrom(port, '/probe/hello?x=1', { 'x-ftai-web-secret': secret })
    expect(hello.status).toBe(200)
    expect(JSON.parse(hello.body)).toEqual({ port: PUBLIC_PORT, host: '127.0.0.1', secret: null, url: '/probe/hello?x=1' })
    // 精确路径之外落到最长的前缀；都没有时 404
    expect((await fetchFrom(port, '/probe/other', { 'x-ftai-web-secret': secret })).body).toBe('prefix /probe/other')
    expect((await fetchFrom(port, '/nothing', { 'x-ftai-web-secret': secret })).status).toBe(404)
    // 没有暗号或暗号不对：拒绝，不交给插件
    expect((await fetchFrom(port, '/probe/hello', {})).status).toBe(403)
    expect((await fetchFrom(port, '/probe/hello', { 'x-ftai-web-secret': 'x'.repeat(secret.length) })).status).toBe(403)
  })

  it('hands upgrades with the secret to the upgrade route', async () => {
    const { port, secret } = await start(PLUGIN)
    const reply = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(`GET /probe/socket HTTP/1.1\r\nhost: 127.0.0.1:${String(PUBLIC_PORT)}\r\nconnection: upgrade\r\nupgrade: probe\r\nx-ftai-web-secret: ${secret}\r\n\r\n`)
      })
      let text = ''
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        text += chunk
        if (text.includes('\r\n\r\n') && !text.includes('echo')) socket.write('ping')
        if (text.includes('echo ping')) {
          socket.destroy()
          resolve(text)
        }
      })
      socket.on('error', reject)
    })
    expect(reply).toMatch(/^HTTP\/1\.1 101/)
    // 没有暗号的升级直接断开
    const refused = await new Promise<string>((resolve) => {
      const socket = connect(port, '127.0.0.1', () => { socket.write('GET /probe/socket HTTP/1.1\r\nhost: x\r\nconnection: upgrade\r\nupgrade: probe\r\n\r\n') })
      let text = ''
      socket.on('data', (chunk) => { text += String(chunk) })
      socket.on('close', () => { resolve(text) })
    })
    expect(refused).not.toMatch(/101/)
  })

  it('admits /api and plugin-checked requests from the app page or a browser session, behind the Host and origin fences', async () => {
    const { port, secret } = await start(PLUGIN)
    const web = { 'x-ftai-web-secret': secret }
    const echo = (headers: Record<string, string>) => fetchFrom(port, '/api/probe/echo', { ...web, ...headers }, 'POST', 'hi')
    // 应用自己的页面（宿主核对过令牌、加了标记）
    expect(await echo({ 'x-ftai-web-client': 'app' })).toMatchObject({ status: 200, body: 'echo hi' })
    // 没登录、Host 不是本机回环、跨站、别的来源
    expect((await echo({})).status).toBe(401)
    expect((await echo({ 'x-ftai-web-client': 'app', host: 'evil.example:80' })).status).toBe(403)
    expect((await echo({ 'x-ftai-web-client': 'app', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await echo({ 'x-ftai-web-client': 'app', origin: 'https://evil.example' })).status).toBe(403)
    expect((await echo({ 'x-ftai-web-client': 'app', origin: `http://127.0.0.1:${String(PUBLIC_PORT)}` })).status).toBe(200)
    // 方法或路径没有登记的 404
    expect((await fetchFrom(port, '/api/probe/echo', { ...web, 'x-ftai-web-client': 'app' })).status).toBe(404)
    expect((await fetchFrom(port, '/api/none', { ...web, 'x-ftai-web-client': 'app' }, 'POST')).status).toBe(404)
    // 插件自己的路由用同一道关
    expect((await fetchFrom(port, '/probe/guarded', web)).body).toBe('401')
    expect((await fetchFrom(port, '/probe/guarded', { ...web, 'x-ftai-web-client': 'app' })).body).toBe('ok')

    // 令牌换浏览器会话：带令牌的 `/` 发 Cookie 并转到 `./`，之后凭 Cookie 放行；令牌不对 401
    const url = new URL((await fetchFrom(port, '/probe/token', web)).body)
    expect(url.port).toBe(String(PUBLIC_PORT))
    expect((await fetchFrom(port, '/?token=wrong', web)).status).toBe(401)
    const exchanged = await fetchFrom(port, `/${url.search}`, web)
    expect(exchanged.status).toBe(303)
    expect(exchanged.headers.location).toBe('./')
    const cookie = String((exchanged.headers['set-cookie'] as string[])[0]).split(';')[0]!
    expect(cookie).toMatch(/^ftai-auth-/)
    expect(await echo({ cookie })).toMatchObject({ status: 200, body: 'echo hi' })
    // Cookie 按 Host 签名：换个 Host 不认
    expect((await echo({ cookie, host: 'localhost:41234' })).status).toBe(401)
    // 登录之后的首页：没有兜底时 404
    expect((await fetchFrom(port, '/', { ...web, cookie })).status).toBe(404)
  })

  it('withdraws the routes of a disabled plugin', async () => {
    const { port, secret, send, take } = await start(PLUGIN)
    send({ id: 2, method: 'plugins.disable', params: { name: 'probe' } })
    await take((message) => message.id === 2 && message.method === undefined)
    expect((await fetchFrom(port, '/probe/hello', { 'x-ftai-web-secret': secret })).status).toBe(404)
    expect((await fetchFrom(port, '/api/probe/echo', { 'x-ftai-web-secret': secret, 'x-ftai-web-client': 'app' }, 'POST')).status).toBe(404)
  })

  it('rejects a second route on the same path at the registration', async () => {
    const { activated } = await start(`
export const name = 'duplicate-route'
export const inject = ['webServer']
export function apply(ctx) {
  ctx.webServer.register({ kind: 'prefix', path: '/probe', handler: () => {} })
  ctx.webServer.register({ kind: 'prefix', path: '/probe', handler: () => {} })
}
`)
    expect(activated).toMatchObject({ failed: [{ name: 'probe', code: 'load_failed' }] })
    expect((activated as { failed: { message: string }[] }).failed[0]!.message).toContain('duplicate prefix route "/probe"')
  })

  // dsh 0.2.2-rc.1 的写法：路由与兜底给 resource，不给处理函数
  it.each([
    ['route', "ctx.webServer.register({ kind: 'prefix', path: '/probe', resource: { kind: 'directory', path: '.' } })", 'route "/probe" needs a handler'],
    ['fallback', "ctx.webServer.registerFallback({ resource: { kind: 'directory', path: '.' } })", 'the fallback must be a handler'],
  ])('rejects a resource %s at the registration instead of failing the requests', async (_kind, register, message) => {
    const { activated } = await start(`
export const name = 'resource'
export const inject = ['webServer']
export function apply(ctx) {
  ${register}
}
`)
    expect(activated).toMatchObject({ failed: [{ name: 'probe', code: 'load_failed' }] })
    expect((activated as { failed: { message: string }[] }).failed[0]!.message).toContain(message)
  })
})
