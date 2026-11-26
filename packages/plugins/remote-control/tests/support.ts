/**
 * 虚拟客户端层（secure-clients.test.ts）与插件装配层（pairing-flow.test.ts）共用的手机替身与检查。
 */
import { afterEach, beforeEach, expect, vi } from 'vitest'
import {
  commitment, deriveClientSession, E2E_HELLO, E2E_MSG, E2E_REVEAL, encodeKey, FrameOpener, FrameSealer, publicKeyOf, randomSecret,
} from '../src/e2e.ts'
import type { JsonRpcMessage } from '../src/envelope.ts'
import type { StoredDevice } from '../src/pairing.ts'

/** 手机经它与桌面端往来：`deliver` 把一条消息交给桌面端（同步处理），`messages` 是桌面端至今发出的全部消息。 */
export interface PhoneLink {
  deliver(message: JsonRpcMessage, clientId: string, streamId: string): void
  messages(): JsonRpcMessage[]
}

/** 测试用手机（小程序一侧的替身）：持有长期身份，握手后收发加密帧；hello 与 reveal 可分开以覆盖撤销竞态。 */
export class Phone {
  sealer: FrameSealer | undefined
  opener: FrameOpener | undefined
  verificationCode: string | undefined
  private pending: { eph: Buffer, nonce: Buffer, commit: Buffer, desktop: Record<string, string | boolean> } | undefined

  constructor(
    readonly deviceId = 'phone-1',
    private readonly clientId = 'c1',
    private readonly streamId = 's1',
    /** 长期私钥；同一台手机换一条流重连时传入原来的。 */
    readonly identity: Buffer = randomSecret(),
  ) {}

  get publicKey(): string {
    return encodeKey(publicKeyOf(this.identity))
  }

  hello(h: PhoneLink): boolean {
    const eph = randomSecret()
    const nonce = randomSecret()
    const commit = commitment(publicKeyOf(eph), nonce)
    const before = h.messages().length
    h.deliver({
      method: E2E_HELLO,
      params: { version: 1, deviceId: this.deviceId, deviceName: 'Test Phone', clientStatic: this.publicKey, commitment: encodeKey(commit) },
    }, this.clientId, this.streamId)
    const reply = h.messages()[before]!
    expect(reply.method).toBe(E2E_HELLO)
    const desktop = reply.params as Record<string, string | boolean>
    this.pending = { eph, nonce, commit, desktop }
    return desktop.deviceTrusted as boolean
  }

  reveal(h: PhoneLink): void {
    const pending = this.pending!
    h.deliver({
      method: E2E_REVEAL,
      params: { clientEph: encodeKey(publicKeyOf(pending.eph)), nonce: encodeKey(pending.nonce) },
    }, this.clientId, this.streamId)
    const keys = deriveClientSession(this.identity, pending.eph, {
      deviceId: this.deviceId,
      deviceName: 'Test Phone',
      clientStatic: publicKeyOf(this.identity),
      commitment: pending.commit,
      desktopStatic: Buffer.from(pending.desktop.desktopStatic as string, 'base64'),
      desktopEph: Buffer.from(pending.desktop.desktopEph as string, 'base64'),
      desktopNonce: Buffer.from(pending.desktop.nonce as string, 'base64'),
      clientEph: publicKeyOf(pending.eph),
      clientNonce: pending.nonce,
    })
    this.sealer = new FrameSealer(keys.clientToDesktop, 'clientToDesktop')
    this.opener = new FrameOpener(keys.desktopToClient, 'desktopToClient')
    this.verificationCode = keys.verificationCode
  }

  handshake(h: PhoneLink): boolean {
    const trusted = this.hello(h)
    this.reveal(h)
    return trusted
  }

  /** 发一条加密的 JSON-RPC 消息。 */
  send(h: PhoneLink, message: JsonRpcMessage): void {
    h.deliver(this.encrypt(message), this.clientId, this.streamId)
  }

  encrypt(message: JsonRpcMessage): JsonRpcMessage {
    return { method: E2E_MSG, params: { ...this.sealer!.seal(Buffer.from(JSON.stringify(message))) } }
  }

  decrypt(message: JsonRpcMessage): JsonRpcMessage {
    expect(message.method).toBe(E2E_MSG)
    return JSON.parse(this.opener!.open(message.params)!.toString()) as JsonRpcMessage
  }
}

export function storedDevice(phone: Phone, userId = 'u1'): StoredDevice {
  const now = Date.now()
  return {
    userId,
    deviceId: phone.deviceId,
    deviceName: 'Test Phone',
    publicKey: phone.publicKey,
    pairedAt: now,
    lastSeenAt: now,
  }
}

export const tick = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0) })

/**
 * 每个用例结束时核对没有异常逃出：宿主里未处理的拒绝与未捕获异常都会让宿主进程退出，配对、加解密出错只能关掉出错的那条流。
 * 在测试文件顶层调用；顺带还原 `vi.spyOn` 的替身。
 */
export function expectNothingEscapes(): void {
  const escaped: unknown[] = []
  const onEscape = (error: unknown): void => { escaped.push(error) }
  beforeEach(() => {
    process.on('unhandledRejection', onEscape)
    process.on('uncaughtException', onEscape)
  })
  afterEach(async () => {
    // 未处理的拒绝在微任务清空后才报出，等一轮宏任务
    await tick()
    process.off('unhandledRejection', onEscape)
    process.off('uncaughtException', onEscape)
    vi.restoreAllMocks()
    expect(escaped.splice(0)).toEqual([])
  })
}
