/**
 * 端到端加密的密码学部分：与小程序（scripts/remote-e2e-vector.test.mts）及旧版 Rust 实现共用同一组固定向量，
 * 两端线上格式一旦漂移就会在这里或小程序那边失败；另测帧的重复、跳号、篡改与承诺校验。
 */
import { describe, expect, it } from 'vitest'
import {
  commitment,
  deriveClientSession,
  deriveDesktopSession,
  E2eHandshakeError,
  encodeKey,
  finishHandshake,
  FrameOpener,
  FrameSealer,
  publicKeyOf,
  randomSecret,
  sanitizeDeviceField,
  startHandshake,
  type Transcript,
} from '../src/e2e.ts'

const fill = (byte: number): Buffer => Buffer.alloc(32, byte)

// 宿主跑在 Electron 的 Node 模式下，算法支持与普通 Node 不同（chacha20-poly1305 只有普通 Node 有），
// 所以 test 脚本（scripts/test.mjs）用项目的 Electron 跑；直接用 vitest 跑时这一条失败，提醒改用 pnpm test。
it('runs on the host runtime: Electron in Node mode', () => {
  expect(process.versions.electron).toBeDefined()
})

function vectorTranscript(): Transcript {
  return {
    deviceId: 'dev-1',
    deviceName: 'iPhone',
    clientStatic: publicKeyOf(fill(1)),
    commitment: commitment(publicKeyOf(fill(2)), fill(5)),
    desktopStatic: publicKeyOf(fill(3)),
    desktopEph: publicKeyOf(fill(4)),
    desktopNonce: fill(6),
    clientEph: publicKeyOf(fill(2)),
    clientNonce: fill(5),
  }
}

describe('fixed vectors shared with the mini program', () => {
  it('derives the same commitment, keys, code and first frame', () => {
    const transcript = vectorTranscript()
    expect(encodeKey(transcript.commitment)).toBe('SoqAXc3xgfA0ylMdl3HvOgnWwjoSybfQbddtpaH1Bpo=')
    const desktop = deriveDesktopSession(fill(3), fill(4), transcript)
    expect(encodeKey(desktop.clientToDesktop)).toBe('q+xcwtM+t81LThcV+IJzax9MtMlkzcvXVjIF86YknHI=')
    expect(encodeKey(desktop.desktopToClient)).toBe('+/mzbj60zZVrMygrDhvEmZrA3qlldtKSShskE4dGG1c=')
    expect(desktop.verificationCode).toBe('390257')
    const frame = new FrameSealer(desktop.desktopToClient, 'desktopToClient').seal(Buffer.from('{"method":"e2e/ready"}'))
    expect(frame).toEqual({ n: 0, ct: 'ZvFvWSmPW+lIEzL7LYemBEQtd3df0u8bFxGOFe3vGsELBiWXfl8=' })
    const client = deriveClientSession(fill(1), fill(2), transcript)
    expect(client).toEqual(desktop)
  })
})

describe('frames', () => {
  const key = randomSecret()

  it('round-trips, drops duplicates and rejects gaps, tampering and the wrong direction', () => {
    const sealer = new FrameSealer(key, 'clientToDesktop')
    const opener = new FrameOpener(key, 'clientToDesktop')
    const first = sealer.seal(Buffer.from('one'))
    const second = sealer.seal(Buffer.from('two'))
    const third = sealer.seal(Buffer.from('three'))
    expect(opener.open(first)?.toString()).toBe('one')
    expect(opener.open(first)).toBeNull()
    expect(() => opener.open(third)).toThrow()
    expect(() => new FrameOpener(key, 'desktopToClient').open(first)).toThrow()
    expect(() => opener.open({ n: 1, ct: Buffer.alloc(24).toString('base64') })).toThrow()
    expect(opener.open(second)?.toString()).toBe('two')
  })
})

describe('desktop handshake steps', () => {
  function clientHello(identity: Buffer, eph: Buffer, nonce: Buffer, version = 1): Record<string, unknown> {
    return {
      version,
      deviceId: 'dev-1',
      deviceName: '  iPhone\n15 ',
      clientStatic: encodeKey(publicKeyOf(identity)),
      commitment: encodeKey(commitment(publicKeyOf(eph), nonce)),
    }
  }

  it('agrees on the code with the phone and encrypts both ways', () => {
    const desktopIdentity = randomSecret()
    const phone = randomSecret()
    const eph = randomSecret()
    const nonce = fill(9)
    const { pending, reply } = startHandshake(desktopIdentity, clientHello(phone, eph, nonce), () => false)
    const params = reply.params as Record<string, string>
    expect(pending.hello.deviceName).toBe('iPhone15')
    const channel = finishHandshake(desktopIdentity, pending, { clientEph: encodeKey(publicKeyOf(eph)), nonce: encodeKey(nonce) })
    const phoneKeys = deriveClientSession(phone, eph, {
      deviceId: 'dev-1',
      deviceName: 'iPhone15',
      clientStatic: publicKeyOf(phone),
      commitment: commitment(publicKeyOf(eph), nonce),
      desktopStatic: Buffer.from(params.desktopStatic!, 'base64'),
      desktopEph: Buffer.from(params.desktopEph!, 'base64'),
      desktopNonce: Buffer.from(params.nonce!, 'base64'),
      clientEph: publicKeyOf(eph),
      clientNonce: nonce,
    })
    expect(phoneKeys.verificationCode).toBe(channel.verificationCode)
    const toPhone = channel.sealer.seal(Buffer.from('hi'))
    expect(new FrameOpener(phoneKeys.desktopToClient, 'desktopToClient').open(toPhone)?.toString()).toBe('hi')
    const toDesktop = new FrameSealer(phoneKeys.clientToDesktop, 'clientToDesktop').seal(Buffer.from('hello'))
    expect(channel.opener.open(toDesktop)?.toString()).toBe('hello')
  })

  it('rejects a reveal that breaks the commitment and unsupported versions', () => {
    const identity = randomSecret()
    const eph = randomSecret()
    const { pending } = startHandshake(identity, clientHello(randomSecret(), eph, fill(1)), () => false)
    expect(() => finishHandshake(identity, pending, { clientEph: encodeKey(publicKeyOf(randomSecret())), nonce: encodeKey(fill(1)) }))
      .toThrow(E2eHandshakeError)
    expect(() => startHandshake(identity, clientHello(randomSecret(), eph, fill(1), 2), () => false))
      .toThrow(expect.objectContaining({ code: 'unsupportedVersion' }))
  })

  it('rejects a low-order public key', () => {
    expect(() => deriveDesktopSession(fill(3), fill(4), { ...vectorTranscript(), clientEph: Buffer.alloc(32), clientStatic: Buffer.alloc(32) }))
      .toThrow(E2eHandshakeError)
  })

  it('sanitizes device fields like the mini program', () => {
    expect(sanitizeDeviceField('a\u0000b\u009fc')).toBe('abc')
    expect(sanitizeDeviceField('x'.repeat(80))).toHaveLength(64)
  })
})
