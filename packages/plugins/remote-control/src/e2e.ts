/**
 * 远程控制的端到端加密：握手报文、会话密钥派生、6 位验证码与帧加解密（桌面端一侧）。
 *
 * 线上格式与小程序 `src/services/remoteE2e.ts` 逐字节一致（tests/e2e.test.ts 与小程序的
 * `scripts/remote-e2e-vector.test.mts` 用同一组固定向量）；改动常量、拼接顺序或编码时两端同步修改。
 *
 * 握手（三条报文，都伪装成 JSON-RPC 通知，中转服务端原样转发、看不到内容）：
 *
 * 1. 手机 → 桌面 `e2e/hello`：设备标识、长期公钥 C、对临时公钥 c 与随机数 nc 的承诺 H(c ‖ nc)；
 * 2. 桌面 → 手机 `e2e/hello`：桌面端长期公钥 D、临时公钥 d、随机数 nd、该设备是否已受信任；
 * 3. 手机 → 桌面 `e2e/reveal`：揭示 c 与 nc，桌面端校验承诺。
 *
 * 双方算 ee = DH(c, d)、es = DH(c, D)、se = DH(C, d)，以全部报文字段的哈希为盐做 HKDF，得到两个方向的
 * ChaCha20-Poly1305 密钥与验证码。es/se 把双方长期身份绑进密钥：只有真正持有长期私钥的一方才解得开后续帧。
 * 承诺让冒充两端的中转无法挑选随机数去凑出相同的验证码，只剩百万分之一的碰运气概率。
 *
 * 加密帧 `e2e/msg { n, ct }`：每个方向独立的计数器 n 从 0 递增，nonce = 4 字节 0 ‖ n 的 8 字节大端；
 * 接收方丢弃重复（n 小于期望，中转重发）、拒绝跳号（n 大于期望，帧被丢弃或篡改）。
 *
 * ChaCha20-Poly1305 用 @noble/ciphers 而不是 node:crypto：宿主跑在 Electron 自带的 Node 里（BoringSSL），
 * `createCipheriv('chacha20-poly1305')` 会抛 Unknown cipher；测试用的系统 Node（OpenSSL）却支持，测试发现不了。
 * X25519 与 HKDF 在 Electron 里可用，仍用 node:crypto。
 */
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from 'node:crypto'
import type { JsonRpcMessage } from './envelope.ts'

export const E2E_VERSION = 1
export const E2E_HELLO = 'e2e/hello'
export const E2E_REVEAL = 'e2e/reveal'
export const E2E_MSG = 'e2e/msg'
export const E2E_ERROR = 'e2e/error'
/** 通道就绪（已受信任或本机已允许）后桌面端发出的第一条加密消息。 */
export const E2E_READY = 'e2e/ready'

const LABEL = 'ftai-remote-e2e-v1'
const COMMIT_INFO = 'ftai-remote-e2e-v1 commit'
const SESSION_INFO = 'ftai-remote-e2e-v1 session'
const AAD_CLIENT_TO_DESKTOP = Buffer.from('ftai-remote-e2e-v1 c2s')
const AAD_DESKTOP_TO_CLIENT = Buffer.from('ftai-remote-e2e-v1 s2c')
/** 设备标识与名称最多 64 个字符：设备名会显示在本机确认框里。 */
const MAX_DEVICE_FIELD_CHARS = 64

/** 发给手机的明文错误码：只是枚举值，不带自然语言与任何敏感信息。 */
export type E2eErrorCode =
  | 'unsupportedVersion'
  | 'handshakeFailed'
  | 'pairingRejected'
  | 'pairingExpired'
  | 'pairingBusy'
  | 'deviceRevoked'

export class E2eHandshakeError extends Error {
  constructor(readonly code: E2eErrorCode) {
    super(code)
  }
}

export interface EncryptedFrame {
  n: number
  ct: string
}

// ---- X25519：Node 只认 DER 封装的密钥，原始 32 字节前面补上固定的 PKCS#8 / SPKI 头 ----

const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')

function privateKeyObject(secret: Uint8Array): KeyObject {
  return createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, secret]), format: 'der', type: 'pkcs8' })
}

function publicKeyObject(publicKey: Uint8Array): KeyObject {
  return createPublicKey({ key: Buffer.concat([SPKI_X25519_PREFIX, publicKey]), format: 'der', type: 'spki' })
}

export function randomSecret(): Buffer {
  return randomBytes(32)
}

export function publicKeyOf(secret: Uint8Array): Buffer {
  return createPublicKey(privateKeyObject(secret)).export({ format: 'der', type: 'spki' }).subarray(-32)
}

function dh(secret: Uint8Array, publicKey: Uint8Array): Buffer {
  let shared: Buffer
  try {
    shared = diffieHellman({ privateKey: privateKeyObject(secret), publicKey: publicKeyObject(publicKey) })
  } catch {
    throw new E2eHandshakeError('handshakeFailed')
  }
  // 低阶点会让共享密钥退化为全零，中转借此能强制已知密钥，必须拒绝
  if (shared.every((byte) => byte === 0)) throw new E2eHandshakeError('handshakeFailed')
  return shared
}

export function encodeKey(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

export function decodeKey(value: unknown): Buffer {
  if (typeof value !== 'string') throw new E2eHandshakeError('handshakeFailed')
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== 32 || encodeKey(bytes) !== value) throw new E2eHandshakeError('handshakeFailed')
  return bytes
}

/** 与小程序一致：去掉控制字符、取前 64 个字符、去首尾空白。握手哈希用清洗后的值，两端必须一致。 */
export function sanitizeDeviceField(value: unknown): string {
  if (typeof value !== 'string') return ''
  return Array.from(value)
    .filter((char) => {
      const code = char.codePointAt(0)!
      return !(code <= 0x1f || (code >= 0x7f && code <= 0x9f))
    })
    .slice(0, MAX_DEVICE_FIELD_CHARS)
    .join('')
    .trim()
}

export function commitment(clientEph: Uint8Array, nonce: Uint8Array): Buffer {
  return createHash('sha256').update(COMMIT_INFO).update(clientEph).update(nonce).digest()
}

export interface Transcript {
  deviceId: string
  deviceName: string
  clientStatic: Uint8Array
  commitment: Uint8Array
  desktopStatic: Uint8Array
  desktopEph: Uint8Array
  desktopNonce: Uint8Array
  clientEph: Uint8Array
  clientNonce: Uint8Array
}

function lengthPrefixed(value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length, bytes])
}

function transcriptHash(t: Transcript): Buffer {
  return createHash('sha256')
    .update(LABEL)
    .update(lengthPrefixed(t.deviceId))
    .update(lengthPrefixed(t.deviceName))
    .update(t.clientStatic)
    .update(t.commitment)
    .update(t.desktopStatic)
    .update(t.desktopEph)
    .update(t.desktopNonce)
    .update(t.clientEph)
    .update(t.clientNonce)
    .digest()
}

export interface SessionKeys {
  clientToDesktop: Buffer
  desktopToClient: Buffer
  verificationCode: string
}

function deriveSession(t: Transcript, ee: Buffer, es: Buffer, se: Buffer): SessionKeys {
  const okm = Buffer.from(hkdfSync('sha256', Buffer.concat([ee, es, se]), transcriptHash(t), SESSION_INFO, 68))
  return {
    clientToDesktop: okm.subarray(0, 32),
    desktopToClient: okm.subarray(32, 64),
    verificationCode: String(okm.readUInt32BE(64) % 1_000_000).padStart(6, '0'),
  }
}

/** 桌面端视角：自己的长期 / 临时私钥配手机的公钥。 */
export function deriveDesktopSession(desktopStatic: Uint8Array, desktopEph: Uint8Array, t: Transcript): SessionKeys {
  return deriveSession(t, dh(desktopEph, t.clientEph), dh(desktopStatic, t.clientEph), dh(desktopEph, t.clientStatic))
}

/** 手机视角，只给测试与固定向量用（真实手机端在小程序里）。 */
export function deriveClientSession(clientStatic: Uint8Array, clientEph: Uint8Array, t: Transcript): SessionKeys {
  return deriveSession(t, dh(clientEph, t.desktopEph), dh(clientEph, t.desktopStatic), dh(clientStatic, t.desktopEph))
}

// ---- 帧加解密 ----

export type Direction = 'clientToDesktop' | 'desktopToClient'

function frameNonce(counter: number): Buffer {
  const nonce = Buffer.alloc(12)
  nonce.writeBigUInt64BE(BigInt(counter), 4)
  return nonce
}

function aadOf(direction: Direction): Buffer {
  return direction === 'clientToDesktop' ? AAD_CLIENT_TO_DESKTOP : AAD_DESKTOP_TO_CLIENT
}

/** 单向发送端：计数器只增不减，同一密钥下 nonce 永不重复。 */
export class FrameSealer {
  private counter = 0

  constructor(private readonly key: Buffer, private readonly direction: Direction) {}

  seal(plaintext: Uint8Array): EncryptedFrame {
    const n = this.counter
    if (!Number.isSafeInteger(n + 1)) throw new Error('frame counter exhausted')
    this.counter += 1
    const ct = chacha20poly1305(this.key, frameNonce(n), aadOf(this.direction)).encrypt(plaintext)
    return { n, ct: Buffer.from(ct).toString('base64') }
  }
}

/** 单向接收端。 */
export class FrameOpener {
  private counter = 0

  constructor(private readonly key: Buffer, private readonly direction: Direction) {}

  /**
   * 解开一帧。
   * @returns 明文；重复帧（中转重发）返回 null，调用方直接丢弃。
   * @throws 跳号、格式不对或认证失败（密钥不符、被篡改）。
   */
  open(frame: unknown): Buffer | null {
    const { n, ct } = (frame ?? {}) as Partial<EncryptedFrame>
    if (typeof n !== 'number' || !Number.isSafeInteger(n) || typeof ct !== 'string') throw new Error('invalid frame')
    if (n < this.counter) return null
    if (n > this.counter) throw new Error('frame sequence gap')
    const bytes = Buffer.from(ct, 'base64')
    if (bytes.length < 16) throw new Error('invalid frame')
    const plaintext = Buffer.from(chacha20poly1305(this.key, frameNonce(n), aadOf(this.direction)).decrypt(bytes))
    this.counter += 1
    return plaintext
  }
}

// ---- 桌面端握手步骤 ----

export interface ClientHello {
  deviceId: string
  deviceName: string
  clientStatic: Buffer
  commitment: Buffer
}

/** 回了 hello、等 reveal 的中间态。 */
export interface PendingHandshake {
  hello: ClientHello
  desktopStatic: Buffer
  desktopEphSecret: Buffer
  desktopEph: Buffer
  desktopNonce: Buffer
  deviceTrusted: boolean
}

export interface EstablishedChannel {
  hello: ClientHello
  deviceTrusted: boolean
  verificationCode: string
  sealer: FrameSealer
  opener: FrameOpener
}

export function notification(method: string, params: Record<string, unknown>): JsonRpcMessage {
  return { method, params }
}

export function errorFrame(code: E2eErrorCode): JsonRpcMessage {
  return notification(E2E_ERROR, { code })
}

export function isE2eHello(message: JsonRpcMessage): boolean {
  return message.method === E2E_HELLO && message.id === undefined
}

/**
 * 处理手机的 hello。
 * @param identity - 桌面端长期私钥。
 * @param isTrusted - 按设备长期公钥（base64）判断是否已配对。
 * @returns 中间态与要回给手机的 hello。
 * @throws E2eHandshakeError 版本不支持或报文不合法。
 */
export function startHandshake(
  identity: Uint8Array,
  params: unknown,
  isTrusted: (publicKey: string) => boolean,
): { pending: PendingHandshake, reply: JsonRpcMessage } {
  const p = (params ?? {}) as Record<string, unknown>
  if (p.version !== E2E_VERSION) throw new E2eHandshakeError('unsupportedVersion')
  const deviceId = sanitizeDeviceField(p.deviceId)
  if (deviceId === '') throw new E2eHandshakeError('handshakeFailed')
  const hello: ClientHello = {
    deviceId,
    deviceName: sanitizeDeviceField(p.deviceName),
    clientStatic: decodeKey(p.clientStatic),
    commitment: decodeKey(p.commitment),
  }
  const desktopEphSecret = randomSecret()
  const pending: PendingHandshake = {
    hello,
    desktopStatic: publicKeyOf(identity),
    desktopEphSecret,
    desktopEph: publicKeyOf(desktopEphSecret),
    desktopNonce: randomBytes(32),
    deviceTrusted: isTrusted(encodeKey(hello.clientStatic)),
  }
  const reply = notification(E2E_HELLO, {
    version: E2E_VERSION,
    desktopStatic: encodeKey(pending.desktopStatic),
    desktopEph: encodeKey(pending.desktopEph),
    nonce: encodeKey(pending.desktopNonce),
    deviceTrusted: pending.deviceTrusted,
  })
  return { pending, reply }
}

/**
 * 处理手机的 reveal：校验承诺并派生会话。
 * @throws E2eHandshakeError 承诺不符（看到桌面端随机数之后换了临时公钥）或报文不合法。
 */
export function finishHandshake(identity: Uint8Array, pending: PendingHandshake, params: unknown): EstablishedChannel {
  const p = (params ?? {}) as Record<string, unknown>
  const clientEph = decodeKey(p.clientEph)
  const clientNonce = decodeKey(p.nonce)
  if (!timingSafeEqual(commitment(clientEph, clientNonce), pending.hello.commitment)) throw new E2eHandshakeError('handshakeFailed')
  const keys = deriveDesktopSession(identity, pending.desktopEphSecret, {
    deviceId: pending.hello.deviceId,
    deviceName: pending.hello.deviceName,
    clientStatic: pending.hello.clientStatic,
    commitment: pending.hello.commitment,
    desktopStatic: pending.desktopStatic,
    desktopEph: pending.desktopEph,
    desktopNonce: pending.desktopNonce,
    clientEph,
    clientNonce,
  })
  return {
    hello: pending.hello,
    deviceTrusted: pending.deviceTrusted,
    verificationCode: keys.verificationCode,
    sealer: new FrameSealer(keys.desktopToClient, 'desktopToClient'),
    opener: new FrameOpener(keys.clientToDesktop, 'clientToDesktop'),
  }
}
