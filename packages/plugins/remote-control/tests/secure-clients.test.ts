/**
 * 虚拟客户端的端到端加密（对照旧版 Rust 的 e2e/tracker_tests.rs）：明文一律拒绝；没配对的手机握手后等本机确认，
 * 期间收发不了业务消息；允许后加密的 initialize 解开交给 JSON-RPC，回复加密发出；已配对的手机免确认；
 * 移除设备即断开；拒绝、过期、破坏承诺的握手不建连接；加解密出错只关掉出错的那条流，异常不逃出。
 */
import { describe, expect, it, vi } from 'vitest'
import { RemoteClients } from '../src/clients.ts'
import { commitment, E2E_HELLO, E2E_REVEAL, encodeKey, FrameSealer, publicKeyOf, randomSecret } from '../src/e2e.ts'
import type { JsonRpcMessage, ServerEnvelope } from '../src/envelope.ts'
import { PairingRegistry, type PairingDeps, type PairingOutcome, type StoredDevice } from '../src/pairing.ts'
import { expectNothingEscapes, Phone, storedDevice, tick } from './support.ts'

const initialize: JsonRpcMessage = { id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '0' } } }
const ready: JsonRpcMessage = { method: 'e2e/ready', params: {} }
const handshakeFailed: JsonRpcMessage = { method: 'e2e/error', params: { code: 'handshakeFailed' } }

expectNothingEscapes()

/** 模拟 Electron 里的 createCipheriv('chacha20-poly1305')：抛 Unknown cipher。 */
function unknownCipher(): never {
  throw Object.assign(new Error('Unknown cipher'), { code: 'ERR_CRYPTO_UNKNOWN_CIPHER' })
}

function harness(devices: StoredDevice[] = [], save: PairingDeps['save'] = async () => {}, ttlMs?: number) {
  const sent: ServerEnvelope[] = []
  const logs: string[] = []
  const opened: Array<{ received: JsonRpcMessage[], closed: boolean, send: (message: JsonRpcMessage) => void }> = []
  const identity = randomSecret()
  let clients!: RemoteClients
  const pairing = new PairingRegistry({
    devices,
    userId: () => 'u1',
    save,
    replaced: (publicKey) => { clients.disconnectDevice(publicKey) },
    changed: () => {},
    now: () => Date.now(),
    ...ttlMs === undefined ? {} : { ttlMs },
  })
  const outcomes: PairingOutcome[] = []
  clients = new RemoteClients({
    send: (envelope) => { sent.push(envelope) },
    open: (send) => {
      const entry = { received: [] as JsonRpcMessage[], closed: false, send }
      opened.push(entry)
      return { receive: (message) => { entry.received.push(message) }, close: () => { entry.closed = true } }
    },
    log: (level, message) => { logs.push(`${level} ${message}`) },
    now: () => Date.now(),
    security: {
      identity: () => identity,
      isTrusted: (publicKey) => pairing.isTrusted(publicKey),
      seen: (publicKey) => { void pairing.seen(publicKey).catch(() => {}) },
      takeRevocation: (publicKey) => pairing.takeRevocation(publicKey),
      requestPairing: async (candidate, signal) => {
        const outcome = await pairing.request(candidate, signal)
        outcomes.push(outcome)
        return outcome
      },
    },
  })
  let seq = 0
  const deliver = (message: JsonRpcMessage, clientId = 'c1', streamId = 's1'): void => {
    seq += 1
    clients.handle({ type: 'client_message', client_id: clientId, stream_id: streamId, seq_id: seq, message })
  }
  const messages = (): JsonRpcMessage[] => sent.flatMap((envelope) => envelope.type === 'server_message' ? [envelope.message] : [])
  const revoke = async (deviceId: string): Promise<void> => {
    const publicKey = await pairing.revoke(deviceId, (key) => !clients.hasDevice(key))
    if (publicKey !== undefined) clients.disconnectDevice(publicKey)
  }
  return { clients, sent, opened, logs, pairing, outcomes, deliver, messages, revoke }
}

describe('end-to-end encrypted remote clients', () => {
  it('rejects plaintext initialize without opening a connection', () => {
    const h = harness()
    h.deliver(initialize)
    expect(h.messages()).toEqual([{ method: 'e2e/error', params: { code: 'handshakeFailed' } }])
    expect(h.opened).toHaveLength(0)
  })

  it('waits for local approval, then decrypts initialize and encrypts replies', async () => {
    const h = harness()
    const phone = new Phone()
    expect(phone.handshake(h)).toBe(false)
    const [request] = h.pairing.pendingRequests()
    expect(request).toMatchObject({ deviceId: 'phone-1', deviceName: 'Test Phone', verificationCode: phone.verificationCode })

    await h.pairing.respond(request!.requestId, true)
    await tick()
    expect(phone.decrypt(h.messages().at(-1)!)).toEqual({ method: 'e2e/ready', params: {} })
    expect(h.pairing.trustedDevices()).toHaveLength(1)

    h.deliver(phone.encrypt(initialize))
    expect(h.opened).toHaveLength(1)
    expect(h.opened[0]!.received).toEqual([initialize])

    h.opened[0]!.send({ id: 1, result: { secret: 'reply-body' } })
    const frame = h.messages().at(-1)!
    expect(JSON.stringify(frame)).not.toContain('reply-body')
    expect(phone.decrypt(frame)).toEqual({ id: 1, result: { secret: 'reply-body' } })
  })

  it('refuses business frames while approval is pending and cancels the request', async () => {
    const h = harness()
    const phone = new Phone()
    phone.handshake(h)
    h.deliver(phone.encrypt(initialize))
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'handshakeFailed' } })
    await tick()
    expect(h.pairing.pendingRequests()).toEqual([])
    expect(h.outcomes).toEqual(['cancelled'])
    expect(h.opened).toHaveLength(0)
  })

  it('lets a paired phone reconnect without approval and disconnects it when revoked', async () => {
    const h = harness()
    const phone = new Phone()
    phone.handshake(h)
    await h.pairing.respond(h.pairing.pendingRequests()[0]!.requestId, true)
    await tick()

    const again = harness()
    // 同一名单（模拟重启后读回存储）：同一台手机再握手直接就绪
    const device = h.pairing.trustedDevices()[0]!
    again.pairing.request({ deviceId: device.deviceId, deviceName: device.deviceName, publicKey: encodeKey(publicKeyOf(phone.identity)), verificationCode: '000000' }, new AbortController().signal)
    await again.pairing.respond(again.pairing.pendingRequests()[0]!.requestId, true)
    await tick()
    expect(phone.handshake(again)).toBe(true)
    expect(phone.decrypt(again.messages().at(-1)!)).toEqual({ method: 'e2e/ready', params: {} })
    expect(again.pairing.pendingRequests()).toEqual([])

    again.deliver(phone.encrypt(initialize))
    expect(again.opened).toHaveLength(1)
    await again.revoke('phone-1')
    expect(again.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'deviceRevoked' } })
    expect(again.opened[0]!.closed).toBe(true)
  })

  it('closes a trusted phone awaiting reveal when revoked instead of starting a new pairing', async () => {
    const phone = new Phone()
    const h = harness([storedDevice(phone)])
    expect(phone.hello(h)).toBe(true)
    await h.revoke(phone.deviceId)
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'deviceRevoked' } })

    // 已经在途的 reveal 也不能借 hello 时的缓存信任重新进入配对或 ready。
    phone.reveal(h)
    await tick()
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'handshakeFailed' } })
    expect(h.pairing.pendingRequests()).toEqual([])
    expect(h.outcomes).toEqual([])
    expect(h.opened).toHaveLength(0)
  })

  it('tells a phone revoked while offline that it was removed, once, then pairs it normally', async () => {
    const phone = new Phone()
    const h = harness([storedDevice(phone)])
    await h.revoke(phone.deviceId)
    expect(h.messages()).toEqual([])

    // 下次连上来：告知已移除，不弹配对请求
    phone.handshake(h)
    await tick()
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'deviceRevoked' } })
    expect(h.pairing.pendingRequests()).toEqual([])

    // 记录是一次性的：用户再扫码连接时照常申请配对
    phone.handshake(h)
    expect(h.pairing.pendingRequests()).toHaveLength(1)
  })

  it('keeps no removal record for a phone that was connected when revoked', async () => {
    const phone = new Phone()
    const h = harness([storedDevice(phone)])
    phone.handshake(h)
    h.deliver(phone.encrypt(initialize))
    await h.revoke(phone.deviceId)
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'deviceRevoked' } })

    phone.handshake(h)
    expect(h.pairing.pendingRequests()).toHaveLength(1)
  })

  it('rechecks trust at reveal even if the stream was not explicitly disconnected', async () => {
    const phone = new Phone()
    const h = harness([storedDevice(phone)])
    expect(phone.hello(h)).toBe(true)
    await h.pairing.revoke(phone.deviceId)
    phone.reveal(h)
    await tick()
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'deviceRevoked' } })
    expect(h.pairing.pendingRequests()).toEqual([])
    expect(h.outcomes).toEqual([])
  })

  it('disconnects the old key for the same device id only after the replacement is saved', async () => {
    const oldPhone = new Phone()
    let finishSave!: () => void
    const saving = new Promise<void>((resolve) => { finishSave = resolve })
    const writes: StoredDevice[][] = []
    const h = harness([storedDevice(oldPhone)], async (devices) => {
      writes.push(devices)
      await saving
    })
    expect(oldPhone.handshake(h)).toBe(true)
    h.deliver(oldPhone.encrypt(initialize))
    expect(h.opened).toHaveLength(1)

    const newPhone = new Phone(oldPhone.deviceId, 'c2', 's2')
    expect(newPhone.handshake(h)).toBe(false)
    const approval = h.pairing.respond(h.pairing.pendingRequests()[0]!.requestId, true)
    await tick()
    expect(writes).toHaveLength(1)
    expect(h.opened[0]!.closed).toBe(false)
    expect(h.pairing.isTrusted(encodeKey(publicKeyOf(oldPhone.identity)))).toBe(true)

    finishSave()
    await approval
    await tick()
    expect(h.opened[0]!.closed).toBe(true)
    expect(h.pairing.isTrusted(encodeKey(publicKeyOf(oldPhone.identity)))).toBe(false)
    expect(h.pairing.isTrusted(encodeKey(publicKeyOf(newPhone.identity)))).toBe(true)
    expect(newPhone.decrypt(h.messages().at(-1)!)).toEqual({ method: 'e2e/ready', params: {} })
  })

  it('reports a rejection and keeps the phone untrusted', async () => {
    const h = harness()
    new Phone().handshake(h)
    await h.pairing.respond(h.pairing.pendingRequests()[0]!.requestId, false)
    await tick()
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'pairingRejected' } })
    expect(h.pairing.trustedDevices()).toEqual([])
  })

  it('rejects a reveal that breaks the commitment without asking the user', () => {
    const h = harness()
    const nonce = randomSecret()
    h.deliver({ method: E2E_HELLO, params: { version: 1, deviceId: 'p', deviceName: 'P', clientStatic: encodeKey(publicKeyOf(randomSecret())), commitment: encodeKey(commitment(publicKeyOf(randomSecret()), nonce)) } })
    h.deliver({ method: E2E_REVEAL, params: { clientEph: encodeKey(publicKeyOf(randomSecret())), nonce: encodeKey(nonce) } })
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'handshakeFailed' } })
    expect(h.pairing.pendingRequests()).toEqual([])
  })

  it('answers busy beyond three pending approvals', async () => {
    const h = harness()
    for (let index = 0; index < 3; index += 1) {
      void h.pairing.request({ deviceId: `d${String(index)}`, deviceName: '', publicKey: `k${String(index)}`, verificationCode: '0' }, new AbortController().signal)
    }
    new Phone().handshake(h)
    await tick()
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'pairingBusy' } })
  })

  it('reports an expired request and keeps the phone untrusted', async () => {
    const h = harness([], undefined, 5)
    new Phone().handshake(h)
    await new Promise((resolve) => { setTimeout(resolve, 20) })
    expect(h.messages().at(-1)).toEqual({ method: 'e2e/error', params: { code: 'pairingExpired' } })
    expect(h.outcomes).toEqual(['expired'])
    expect(h.pairing.pendingRequests()).toEqual([])
    expect(h.pairing.trustedDevices()).toEqual([])
  })
})

describe('encryption failures', () => {
  it('closes the stream when the ready frame cannot be sealed after approval, keeps the phone trusted and lets it reconnect', async () => {
    const h = harness()
    const phone = new Phone()
    phone.handshake(h)
    vi.spyOn(FrameSealer.prototype, 'seal').mockImplementationOnce(unknownCipher)
    await h.pairing.respond(h.pairing.pendingRequests()[0]!.requestId, true)
    await tick()
    expect(h.messages().at(-1)).toEqual(handshakeFailed)
    expect(h.logs).toContain('warn closing remote client c1: could not encrypt a message (Unknown cipher)')
    expect(h.clients.hasDevice(phone.publicKey)).toBe(false)
    // 名单已落盘，失败的只是这条通道：设备保持已信任
    expect(h.pairing.trustedDevices()).toHaveLength(1)

    // 手机重连按已受信任握手，直接拿到 ready，不再弹配对
    expect(phone.handshake(h)).toBe(true)
    expect(phone.decrypt(h.messages().at(-1)!)).toEqual(ready)
    expect(h.pairing.pendingRequests()).toEqual([])
    phone.send(h, initialize)
    expect(h.opened).toHaveLength(1)
  })

  it('closes only the failing stream when a reply or a trusted ready cannot be sealed', () => {
    const phone = new Phone()
    const other = new Phone('phone-2', 'c2', 's2')
    const h = harness([storedDevice(phone), storedDevice(other)])
    phone.handshake(h)
    phone.send(h, initialize)
    other.handshake(h)
    expect(other.decrypt(h.messages().at(-1)!)).toEqual(ready)
    other.send(h, initialize)
    expect(h.opened).toHaveLength(2)

    const seal = vi.spyOn(FrameSealer.prototype, 'seal').mockImplementationOnce(unknownCipher)
    h.opened[0]!.send({ id: 1, result: {} })
    expect(h.messages().at(-1)).toEqual(handshakeFailed)
    expect(h.opened[0]!.closed).toBe(true)
    h.opened[1]!.send({ id: 1, result: { ok: true } })
    expect(other.decrypt(h.messages().at(-1)!)).toEqual({ id: 1, result: { ok: true } })

    // 已受信任的手机在 reveal 时就收 ready：这一步在长连接的收帧回调里，同样不能抛出
    seal.mockImplementationOnce(unknownCipher)
    expect(() => phone.handshake(h)).not.toThrow()
    expect(h.messages().at(-1)).toEqual(handshakeFailed)
    expect(h.clients.hasDevice(phone.publicKey)).toBe(false)
    expect(h.opened[1]!.closed).toBe(false)
  })

  it('closes the stream with a diagnostic when a frame fails to decrypt', () => {
    const phone = new Phone()
    const h = harness([storedDevice(phone)])
    phone.handshake(h)
    const frame = phone.encrypt(initialize).params as { n: number, ct: string }
    const tampered = Buffer.from(frame.ct, 'base64')
    tampered[0]! ^= 1
    h.deliver({ method: 'e2e/msg', params: { n: frame.n, ct: tampered.toString('base64') } })
    expect(h.messages().at(-1)).toEqual(handshakeFailed)
    expect(h.opened).toHaveLength(0)
    expect(h.logs.at(-1)).toMatch(/^warn rejected an encrypted frame from remote client c1 \(decrypt or sequence failure: .+\)$/)
  })
})
