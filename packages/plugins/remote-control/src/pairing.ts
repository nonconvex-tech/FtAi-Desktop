/**
 * 设备配对：已配对设备的名单与等待本机确认的配对请求。
 *
 * 未配对的手机完成加密握手后不能收发任何业务消息，要等本机用户在确认框里核对 6 位验证码并允许；
 * 允许后记下它的长期公钥，之后免确认。仅凭账号登录态因此控制不了这台电脑。
 *
 * - 名单只有公钥、名字与时间，不是机密，存在插件存储里；桌面端自己的长期私钥在钥匙串（见 index.ts）。
 * - 名单按账号分开：配对是在某个账号登录时由本机用户允许的，换了账号的人不该继承前一位用户允许过的手机。
 * - 同时等待确认的请求最多 3 个、每个 120 秒过期：持有账号 token 的人反复发起握手也只能刷出有限的确认框。
 * - 请求只经界面的 `watch` 状态流给本机看，手机端的 JSON-RPC 拿不到也答不了。
 * - 信任与撤销都先等名单落盘，再更新内存、通知界面或断开旧流；写失败时不能制造只在本次进程里生效的假成功。
 * - 移除时手机不在线、收不到 deviceRevoked 的，留一条一次性的移除记录：它下次连上来先被告知「已移除」
 *   （手机据此隐藏这台电脑、不再自动连），而不是在本机再弹一次配对请求；记录随即删除，用户再扫码连接时照常配对。
 */
import { randomUUID } from 'node:crypto'
import type { RemotePairingRequest, RemoteTrustedDevice } from './types.ts'

/** 同时等待本机确认的配对请求上限。 */
export const MAX_PENDING_PAIRINGS = 3
/** 配对请求的有效期。 */
export const PAIRING_TTL_MS = 120_000

export type PairingOutcome = 'approved' | 'rejected' | 'expired' | 'busy' | 'cancelled'

/** 每个账号最多保留的移除记录，旧的先丢：丢了只是那台手机下次连上来时多弹一次配对请求。 */
export const MAX_REVOCATIONS_PER_USER = 20

/** 握手完成、等待确认的设备。 */
export interface PairingCandidate {
  deviceId: string
  deviceName: string
  /** 设备长期公钥（base64）。 */
  publicKey: string
  verificationCode: string
}

/** 存下来的已配对设备。 */
export interface StoredDevice {
  /** 允许它时桌面端登录的账号。 */
  userId: string
  deviceId: string
  deviceName: string
  publicKey: string
  pairedAt: number
  lastSeenAt: number
}

/** 移除时不在线的设备，等它下次连上来告诉它（见文件头）。 */
export interface StoredRevocation {
  userId: string
  publicKey: string
  revokedAt: number
}

export interface PairingDeps {
  /** 存储里的名单（插件启动时读出），含所有账号的。 */
  devices: StoredDevice[]
  /** 当前登录的账号；未登录为 null（此时谁都不受信任）。 */
  userId(): string | null
  /** 名单变了：写回存储；只有兑现后的名单才会成为当前内存状态。 */
  save(devices: StoredDevice[]): Promise<void>
  /** 存储里的移除记录。 */
  revocations?: StoredRevocation[]
  /** 移除记录变了：写回存储。只是提示用的记录，写失败不影响移除本身。 */
  saveRevocations?(revocations: StoredRevocation[]): Promise<void>
  /** 同设备换 key 成功落盘后，调用方断开不再受信任的旧 key。 */
  replaced?(publicKey: string): void
  /** 待确认请求或名单变了：推给界面。 */
  changed(): void
  now(): number
  ttlMs?: number
}

interface Pending {
  view: RemotePairingRequest
  settle(outcome: Exclude<PairingOutcome, 'approved'>): void
  approve(): Promise<boolean>
}

/** 最近连接时间只在相差一分钟以上时才写回，免得每次重连都写存储。 */
const LAST_SEEN_RESOLUTION_MS = 60_000

export class PairingRegistry {
  private devices: StoredDevice[]
  private revocations: StoredRevocation[]
  private readonly pending = new Map<string, Pending>()
  /** 串行化名单写入，后一次操作一定基于前一次的最终名单，慢写不会覆盖新结果。 */
  private mutation: Promise<void> = Promise.resolve()

  constructor(private readonly deps: PairingDeps) {
    this.devices = [...deps.devices]
    this.revocations = [...deps.revocations ?? []]
  }

  isTrusted(publicKey: string): boolean {
    return this.find(publicKey) !== undefined
  }

  /** 已配对设备连上来了：更新最近连接时间；这只是统计信息，调用方可以记录写失败后继续连接。 */
  seen(publicKey: string): Promise<void> {
    const userId = this.deps.userId()
    if (userId === null) return Promise.resolve()
    return this.enqueue(async () => {
      const device = this.findForUser(userId, publicKey)
      const now = this.deps.now()
      if (device === undefined || now - device.lastSeenAt < LAST_SEEN_RESOLUTION_MS) return
      const next = this.devices.map((item) => item === device ? { ...device, lastSeenAt: now } : item)
      await this.persist(next)
    })
  }

  /**
   * 请本机确认一台设备。请求在本机答复、过期、`signal` 中止（手机断开）或请求数已满时结束。
   * @returns 结论；`approved` 只在设备名单成功落盘后给出，写失败按取消握手处理并把异常交给答复方。
   */
  request(candidate: PairingCandidate, signal: AbortSignal): Promise<PairingOutcome> {
    if (signal.aborted) return Promise.resolve('cancelled')
    if (this.pending.size >= MAX_PENDING_PAIRINGS) return Promise.resolve('busy')
    // 批准归属发起请求时的账号，即使写入期间换了账号，也不能把设备记到新账号名下。
    const userId = this.deps.userId()
    if (userId === null) return Promise.resolve('cancelled')
    const requestId = randomUUID()
    const ttl = this.deps.ttlMs ?? PAIRING_TTL_MS
    return new Promise<PairingOutcome>((resolve) => {
      const timer = setTimeout(() => { settle('expired') }, ttl)
      const onAbort = (): void => { settle('cancelled') }
      const remove = (): boolean => {
        if (!this.pending.delete(requestId)) return false
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.deps.changed()
        return true
      }
      const settle = (outcome: Exclude<PairingOutcome, 'approved'>): void => {
        if (!remove()) return
        resolve(outcome)
      }
      const approve = async (): Promise<boolean> => {
        // 先从待确认里拿走，防止两个窗口重复批准；流仍等落盘结果，不会提前 ready。
        if (!remove()) return false
        try {
          await this.trust(candidate, userId)
          resolve('approved')
          return true
        } catch (error) {
          resolve('cancelled')
          throw error
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, {
        view: {
          requestId,
          deviceId: candidate.deviceId,
          deviceName: candidate.deviceName,
          verificationCode: candidate.verificationCode,
          expiresAt: this.deps.now() + ttl,
        },
        settle,
        approve,
      })
      this.deps.changed()
    })
  }

  /**
   * 本机用户的答复。
   * @returns 请求是否还在（已过期、已被另一窗口答复或手机已断开时为 false）；批准会等名单落盘。
   */
  async respond(requestId: string, approve: boolean): Promise<boolean> {
    const pending = this.pending.get(requestId)
    if (pending === undefined) return false
    if (!approve) {
      pending.settle('rejected')
      return true
    }
    return pending.approve()
  }

  /**
   * 移除一台已配对设备。
   * @param remember 名单落盘后按公钥问一次：要不要留移除记录（它此刻不在线、收不到 deviceRevoked 时）。
   * @returns 落盘成功后返回它的公钥（调用方据此断开当前连接）；不认识的设备为 undefined，写失败时抛错且保留名单。
   */
  revoke(deviceId: string, remember: (publicKey: string) => boolean = () => false): Promise<string | undefined> {
    const userId = this.deps.userId()
    return this.enqueue(async () => {
      const device = this.devices.find((item) => item.userId === userId && item.deviceId === deviceId)
      if (device === undefined) return undefined
      await this.persist(this.devices.filter((item) => item !== device))
      if (remember(device.publicKey)) {
        const others = this.revocations.filter((item) => item.userId !== device.userId)
        const own = [...this.revocations.filter((item) => item.userId === device.userId && item.publicKey !== device.publicKey),
          { userId: device.userId, publicKey: device.publicKey, revokedAt: this.deps.now() }]
        await this.persistRevocations([...others, ...own.slice(-MAX_REVOCATIONS_PER_USER)])
      }
      return device.publicKey
    })
  }

  /**
   * 这台设备在当前账号下有没有移除记录；有则删掉（一次性）并返回 true，调用方告诉它已被移除。
   * 内存里立即生效，落盘在后台排队。
   */
  takeRevocation(publicKey: string): boolean {
    const userId = this.deps.userId()
    if (userId === null) return false
    const next = this.revocations.filter((item) => item.userId !== userId || item.publicKey !== publicKey)
    if (next.length === this.revocations.length) return false
    this.revocations = next
    void this.enqueue(() => this.persistRevocations(this.revocations))
    return true
  }

  /** 撤销全部仍在等待答复的请求（插件撤销、换账号）；已开始落盘的批准仍只写回原账号。 */
  cancelAll(): void {
    for (const pending of [...this.pending.values()]) pending.settle('cancelled')
  }

  pendingRequests(): RemotePairingRequest[] {
    return [...this.pending.values()].map((pending) => pending.view)
  }

  /** 当前账号的已配对设备。 */
  trustedDevices(): RemoteTrustedDevice[] {
    const userId = this.deps.userId()
    return this.devices
      .filter((device) => device.userId === userId)
      .map(({ deviceId, deviceName, pairedAt, lastSeenAt }) => ({ deviceId, deviceName, pairedAt, lastSeenAt }))
  }

  private find(publicKey: string): StoredDevice | undefined {
    const userId = this.deps.userId()
    if (userId === null) return undefined
    return this.findForUser(userId, publicKey)
  }

  private findForUser(userId: string, publicKey: string): StoredDevice | undefined {
    return this.devices.find((device) => device.userId === userId && device.publicKey === publicKey)
  }

  /** 记到发起配对的账号名下；同一设备标识重新配对（手机清了存储、换了密钥）时替换旧记录。 */
  private trust(candidate: PairingCandidate, userId: string): Promise<void> {
    return this.enqueue(async () => {
      const now = this.deps.now()
      const replaced = this.devices.filter((device) => device.userId === userId
        && (device.deviceId === candidate.deviceId || device.publicKey === candidate.publicKey))
      const next = [
        ...this.devices.filter((device) => device.userId !== userId || (device.deviceId !== candidate.deviceId && device.publicKey !== candidate.publicKey)),
        { userId, deviceId: candidate.deviceId, deviceName: candidate.deviceName, publicKey: candidate.publicKey, pairedAt: now, lastSeenAt: now },
      ]
      await this.persist(next)
      // 只有新名单已经成为持久事实后才断旧 key；写失败时旧流与旧信任都保持原样。
      // 写入期间换了账号时，旧账号的流已由换账号流程关闭，不能误断新账号里相同公钥的流。
      if (this.deps.userId() === userId) {
        const replacedKeys = new Set(replaced.map((device) => device.publicKey).filter((publicKey) => publicKey !== candidate.publicKey))
        for (const publicKey of replacedKeys) this.deps.replaced?.(publicKey)
      }
    })
  }

  private async persist(next: StoredDevice[]): Promise<void> {
    await this.deps.save(next.map((device) => ({ ...device })))
    this.devices = next
    this.deps.changed()
  }

  private async persistRevocations(next: StoredRevocation[]): Promise<void> {
    this.revocations = next
    await this.deps.saveRevocations?.(next.map((item) => ({ ...item })))?.catch(() => {})
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutation.then(operation)
    // 失败交给本次调用方，但不能让后续撤销或配对永远卡在一次失败之后。
    this.mutation = result.then(() => undefined, () => undefined)
    return result
  }
}
