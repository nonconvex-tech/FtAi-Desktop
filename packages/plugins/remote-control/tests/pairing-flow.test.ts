/**
 * 插件装配层的配对全链路（编译产物，与宿主加载的同一份）：只把到服务端的长连接换成直接调虚拟客户端，
 * 其余照真实装配——配对名单经存储域落盘、桌面端身份经凭据、本机经 respondPairing / revokeDevice 答复、
 * 手机的 JSON-RPC 经宿主一侧的操作作答。覆盖批准后就绪并走业务调用、可信重连、移除即断开并要求重新配对、
 * 拒绝，以及 ready 加密失败后宿主照常运行、手机按可信重连。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { FrameSealer } from '../lib/e2e.js'
import FtaiRemoteControl from '../lib/index.js'
import type { JsonRpcMessage, ServerEnvelope } from '../src/envelope.ts'
import type { StoredDevice } from '../src/pairing.ts'
import { expectNothingEscapes, Phone, tick, type PhoneLink } from './support.ts'

const initialize: JsonRpcMessage = { id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '0' } } }
const ready: JsonRpcMessage = { method: 'e2e/ready', params: {} }

expectNothingEscapes()

const contexts: Context[] = []
const dirs: string[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

interface Internals {
  clients: { handle(envelope: unknown): void }
  relay: { send(envelope: ServerEnvelope): void }
  pairing: { pendingRequests(): Array<{ requestId: string, verificationCode: string }> }
}

async function plugin() {
  const dir = await mkdtemp(join(tmpdir(), 'ftai-remote-control-pairing-'))
  dirs.push(dir)
  const ctx = new Context()
  contexts.push(ctx)
  let devices: StoredDevice[] = []
  const identities: string[] = []
  const storageDomain = {
    open: async (spec: { name: string }) => ({
      global: spec.name === 'ftai_remote_control_devices'
        ? { get: () => ({ devices }), set: async (value: { devices: StoredDevice[] }) => { devices = value.devices } }
        : { get: () => ({ enabled: false, accessUserId: 'u1', accessAllowed: true }), set: async () => {} },
      table: () => ({ get: () => undefined, put: async () => {} }),
      close: async () => {},
    }),
  }
  ctx.provide('ftaiAccount', { restored: Promise.resolve(), ftaiConnection: () => ({ baseUrl: 'https://remote.test', userId: 'u1', headers: {} }) } as never)
  ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  ctx.provide('sessionController', { list: async () => ({ items: [] }) } as never)
  ctx.provide('ftaiSessions', { isSideChat: () => false } as never)
  for (const name of ['commands', 'agents']) ctx.provide(name, {} as never)
  ctx.provide('storageDomain', storageDomain as never)
  ctx.provide('credentials', { resolve: async () => undefined, set: async (_ref: unknown, value: string) => { identities.push(value) } } as never)
  // 白名单查询：不放行，插件就不会去连真实的服务端
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ allowed: false }), { headers: { 'content-type': 'application/json' } })))
  await ctx.plugin(FtaiRemoteControl, { appVersion: '0.0.0', installationIdPath: join(dir, 'installation_id') })
  const service = ctx.get('ftaiRemoteControl') as FtaiRemoteControl
  await service.refreshAccess()

  const internals = service as unknown as Internals
  const sent: ServerEnvelope[] = []
  internals.relay.send = (envelope) => { sent.push(envelope) }
  let seq = 0
  const link: PhoneLink = {
    deliver: (message, clientId, streamId) => {
      seq += 1
      internals.clients.handle({ type: 'client_message', client_id: clientId, stream_id: streamId, seq_id: seq, message })
    },
    messages: () => sent.flatMap((envelope) => envelope.type === 'server_message' ? [envelope.message] : []),
  }
  return {
    service,
    link,
    last: () => link.messages().at(-1)!,
    pending: () => internals.pairing.pendingRequests(),
    devices: () => devices,
    identities,
  }
}

async function pair(h: Awaited<ReturnType<typeof plugin>>, phone: Phone): Promise<void> {
  expect(phone.handshake(h.link)).toBe(false)
  const [request] = h.pending()
  expect(request?.verificationCode).toBe(phone.verificationCode)
  await h.service.respondPairing(request!.requestId, true)
  await tick()
  expect(phone.decrypt(h.last())).toEqual(ready)
}

it('pairs a new phone after local approval and serves its JSON-RPC calls', async () => {
  const h = await plugin()
  const phone = new Phone()
  await pair(h, phone)
  expect(h.devices()).toMatchObject([{ userId: 'u1', deviceId: 'phone-1', publicKey: phone.publicKey }])
  expect(h.identities).toHaveLength(1)

  phone.send(h.link, initialize)
  await tick()
  expect(phone.decrypt(h.last())).toEqual({ id: 1, result: { userAgent: 'FtAi Desktop/0.0.0' } })
  phone.send(h.link, { id: 2, method: 'remoteControl/desktopIndex/read', params: {} })
  await tick()
  expect(phone.decrypt(h.last())).toEqual({ id: 2, result: { projects: [], sessions: [], permissionMode: null, available: true } })

  // 可信重连：新的一条流，握手即就绪，不再弹配对
  const again = new Phone(phone.deviceId, 'c1', 's2', phone.identity)
  expect(again.handshake(h.link)).toBe(true)
  expect(again.decrypt(h.last())).toEqual(ready)
  expect(h.pending()).toEqual([])
})

it('keeps the approved phone trusted when the ready frame cannot be sealed, and lets it reconnect', async () => {
  const h = await plugin()
  const phone = new Phone()
  phone.handshake(h.link)
  // 修复前这里是 createCipheriv('chacha20-poly1305') 在 Electron 里抛的 Unknown cipher，经配对结论的异步链让宿主退出
  vi.spyOn(FrameSealer.prototype, 'seal').mockImplementationOnce(() => {
    throw Object.assign(new Error('Unknown cipher'), { code: 'ERR_CRYPTO_UNKNOWN_CIPHER' })
  })
  await h.service.respondPairing(h.pending()[0]!.requestId, true)
  await tick()
  expect(h.last()).toEqual({ method: 'e2e/error', params: { code: 'handshakeFailed' } })
  expect(h.devices()).toHaveLength(1)

  expect(phone.handshake(h.link)).toBe(true)
  expect(phone.decrypt(h.last())).toEqual(ready)
  phone.send(h.link, initialize)
  await tick()
  expect(phone.decrypt(h.last())).toEqual({ id: 1, result: { userAgent: 'FtAi Desktop/0.0.0' } })
})

it('disconnects a removed phone at once and asks for pairing again', async () => {
  const h = await plugin()
  const phone = new Phone()
  await pair(h, phone)
  phone.send(h.link, initialize)
  await tick()

  await h.service.revokeDevice('phone-1')
  expect(h.last()).toEqual({ method: 'e2e/error', params: { code: 'deviceRevoked' } })
  expect(h.devices()).toEqual([])
  phone.send(h.link, { id: 2, method: 'remoteControl/desktopIndex/read', params: {} })
  expect(h.last()).toEqual({ method: 'e2e/error', params: { code: 'handshakeFailed' } })

  expect(phone.handshake(h.link)).toBe(false)
  expect(h.pending()).toHaveLength(1)
})

it('reports a rejection without trusting the phone and keeps accepting new handshakes', async () => {
  const h = await plugin()
  const phone = new Phone()
  phone.handshake(h.link)
  await h.service.respondPairing(h.pending()[0]!.requestId, false)
  await tick()
  expect(h.last()).toEqual({ method: 'e2e/error', params: { code: 'pairingRejected' } })
  expect(h.devices()).toEqual([])

  await pair(h, new Phone('phone-2', 'c2', 's2'))
})
