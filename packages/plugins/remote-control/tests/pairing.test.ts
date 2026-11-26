/**
 * 配对名单的持久化边界：批准必须能从重载后的名单恢复信任，账号之间互不继承；
 * 写失败不能留下内存里的假信任或假撤销，同设备换 key 也不能提前通知断流。
 */
import { describe, expect, it } from 'vitest'
import { PairingRegistry, type PairingCandidate, type StoredDevice } from '../src/pairing.ts'

const oldDevice: StoredDevice = {
  userId: 'u1',
  deviceId: 'phone-1',
  deviceName: 'Old Phone',
  publicKey: 'old-key',
  pairedAt: 1,
  lastSeenAt: 1,
}

function candidate(publicKey: string, deviceId = 'phone-1'): PairingCandidate {
  return { deviceId, deviceName: 'Test Phone', publicKey, verificationCode: '123456' }
}

describe('paired device persistence', () => {
  it('reloads approved trust and isolates the same device id by account', async () => {
    let userId = 'u1'
    let persisted: StoredDevice[] = []
    const replaced: string[] = []
    const save = async (devices: StoredDevice[]): Promise<void> => { persisted = devices }
    const registry = new PairingRegistry({ devices: [], userId: () => userId, save, changed: () => {}, now: () => 10 })

    const first = registry.request(candidate('u1-key'), new AbortController().signal)
    await registry.respond(registry.pendingRequests()[0]!.requestId, true)
    await expect(first).resolves.toBe('approved')
    expect(persisted).toHaveLength(1)

    // 模拟插件重启：只带落盘数据，不带上一个 registry 的内存。
    const reloaded = new PairingRegistry({ devices: persisted, userId: () => userId, save, replaced: (key) => { replaced.push(key) }, changed: () => {}, now: () => 20 })
    expect(reloaded.isTrusted('u1-key')).toBe(true)
    userId = 'u2'
    expect(reloaded.isTrusted('u1-key')).toBe(false)
    expect(reloaded.trustedDevices()).toEqual([])

    const second = reloaded.request(candidate('u2-key'), new AbortController().signal)
    await reloaded.respond(reloaded.pendingRequests()[0]!.requestId, true)
    await expect(second).resolves.toBe('approved')
    expect(persisted.map((device) => [device.userId, device.publicKey])).toEqual([['u1', 'u1-key'], ['u2', 'u2-key']])
    expect(replaced).toEqual([])
    expect(reloaded.isTrusted('u2-key')).toBe(true)
    expect(reloaded.isTrusted('u1-key')).toBe(false)
    userId = 'u1'
    expect(reloaded.isTrusted('u1-key')).toBe(true)
    expect(reloaded.isTrusted('u2-key')).toBe(false)
  })

  it('keeps the old persisted trust and does not disconnect it when replacing the key fails to save', async () => {
    let persisted = [{ ...oldDevice }]
    const replaced: string[] = []
    const registry = new PairingRegistry({
      devices: persisted,
      userId: () => 'u1',
      save: async () => { throw new Error('disk full') },
      replaced: (key) => { replaced.push(key) },
      changed: () => {},
      now: () => 20,
    })

    const outcome = registry.request(candidate('new-key'), new AbortController().signal)
    await expect(registry.respond(registry.pendingRequests()[0]!.requestId, true)).rejects.toThrow('disk full')
    await expect(outcome).resolves.toBe('cancelled')
    expect(registry.pendingRequests()).toEqual([])
    expect(registry.isTrusted('old-key')).toBe(true)
    expect(registry.isTrusted('new-key')).toBe(false)
    expect(replaced).toEqual([])

    // 盘上仍是旧名单，重启不能恢复出刚才看似批准的新 key。
    persisted = persisted.map((device) => ({ ...device }))
    const reloaded = new PairingRegistry({ devices: persisted, userId: () => 'u1', save: async () => {}, changed: () => {}, now: () => 30 })
    expect(reloaded.isTrusted('old-key')).toBe(true)
    expect(reloaded.isTrusted('new-key')).toBe(false)
  })

  it('keeps an in-flight approval on its original account without disconnecting the next account', async () => {
    let userId = 'u1'
    let persisted = [{ ...oldDevice }]
    let saveStarted!: () => void
    let finishSave!: () => void
    const started = new Promise<void>((resolve) => { saveStarted = resolve })
    const saving = new Promise<void>((resolve) => { finishSave = resolve })
    const replaced: string[] = []
    const registry = new PairingRegistry({
      devices: persisted,
      userId: () => userId,
      save: async (devices) => {
        saveStarted()
        await saving
        persisted = devices
      },
      replaced: (key) => { replaced.push(key) },
      changed: () => {},
      now: () => 20,
    })

    const outcome = registry.request(candidate('new-key'), new AbortController().signal)
    const approval = registry.respond(registry.pendingRequests()[0]!.requestId, true)
    await started
    userId = 'u2'
    finishSave()
    await approval
    await expect(outcome).resolves.toBe('approved')
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({ userId: 'u1', publicKey: 'new-key' })
    expect(replaced).toEqual([])
    expect(registry.isTrusted('new-key')).toBe(false)
    userId = 'u1'
    expect(registry.isTrusted('new-key')).toBe(true)
    expect(registry.isTrusted('old-key')).toBe(false)
  })

  it('does not report or reload a revoke that failed to save, and can retry afterwards', async () => {
    let persisted = [{ ...oldDevice }]
    let fail = true
    const registry = new PairingRegistry({
      devices: persisted,
      userId: () => 'u1',
      save: async (devices) => {
        if (fail) throw new Error('read-only storage')
        persisted = devices
      },
      changed: () => {},
      now: () => 20,
    })

    await expect(registry.revoke(oldDevice.deviceId)).rejects.toThrow('read-only storage')
    expect(registry.isTrusted(oldDevice.publicKey)).toBe(true)
    expect(registry.trustedDevices()).toHaveLength(1)
    expect(persisted).toEqual([oldDevice])
    const afterFailure = new PairingRegistry({ devices: persisted, userId: () => 'u1', save: async () => {}, changed: () => {}, now: () => 30 })
    expect(afterFailure.isTrusted(oldDevice.publicKey)).toBe(true)

    fail = false
    await expect(registry.revoke(oldDevice.deviceId)).resolves.toBe(oldDevice.publicKey)
    expect(registry.isTrusted(oldDevice.publicKey)).toBe(false)
    expect(persisted).toEqual([])
    const afterSuccess = new PairingRegistry({ devices: persisted, userId: () => 'u1', save: async () => {}, changed: () => {}, now: () => 40 })
    expect(afterSuccess.isTrusted(oldDevice.publicKey)).toBe(false)
  })
})
