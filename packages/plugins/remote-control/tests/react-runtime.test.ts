import { afterEach, expect, it, vi } from 'vitest'
import { createRemoteControl, type ControlPort } from '../src/client/react/runtime.ts'
import type { RemoteControlState } from '../src/client/host-types.ts'
afterEach(() => vi.useRealTimers())
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((a, b) => {
    resolve = a
    reject = b
  })
  return { promise, resolve, reject }
}
const tick = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}
const host = (changes: Partial<RemoteControlState> = {}): RemoteControlState => ({
  enabled: true,
  pairing: 'required',
  pairingRequests: [],
  trustedDevices: [],
  activeConnections: [],
  connection: 'connected',
  connectedAt: 1_700_000_000_000,
  localDevice: {
    name: 'Test MacBook.local',
    os: 'macos',
    arch: 'aarch64',
    appVersion: '0.15.0',
    localIp: '192.168.1.20',
    unattended: false,
  },
  serverId: 'desktop',
  permissionMode: 'autoReview',
  drivenSessionIds: [],
  join: null,
  ...changes,
})
function setup() {
  let emit!: (state: RemoteControlState) => void, fail!: (error: unknown) => void
  const off = vi.fn(),
    remember = vi.fn(async () => {}),
    invalidate = vi.fn(),
    warn = vi.fn()
  const port: ControlPort = {
    watch: vi.fn((handler, failed) => {
      emit = handler
      fail = failed
      return off
    }),
    turnOn: vi.fn(async () => {}),
    turnOff: vi.fn(async () => {}),
    setPairing: vi.fn(async () => {}),
    respondPairing: vi.fn(async () => 'approved' as const),
    revokeDevice: vi.fn(async () => {}),
    disconnectConnection: vi.fn(async () => true),
    setPermissionMode: vi.fn(async () => {}),
    entryCode: vi.fn(async () => 'data:image/png;base64,proof'),
  }
  const track = vi.fn()
  const runtime = createRemoteControl(invalidate, warn, track)
  runtime.bind(port)
  runtime.setIdentity('a:company')
  runtime.setPreference('autoReview', true, remember)
  return {
    runtime,
    port,
    off,
    remember,
    invalidate,
    warn,
    track,
    emit: (state = host()) => emit(state),
    fail: () => fail(new Error('stream')),
  }
}
it('StrictMode 重复就绪不重复创建状态流；换账号撤销旧监听及驱动权', async () => {
  const p = setup()
  await tick()
  p.runtime.setIdentity('a:company')
  p.runtime.setPreference('autoReview', true, p.remember)
  await tick()
  expect(p.port.watch).toHaveBeenCalledTimes(1)
  p.emit(host({ drivenSessionIds: ['session'] }))
  expect(p.runtime.drives('session')).toBe(true)
  expect(p.invalidate).toHaveBeenCalledTimes(1)
  const previous = vi.mocked(p.port.watch).mock.calls[0]![0]
  p.runtime.setIdentity('b')
  expect(p.off).toHaveBeenCalledOnce()
  expect(p.runtime.drives('session')).toBe(false)
  // 新账号立即重新订阅；旧状态流迟到的帧不再生效
  expect(p.port.watch).toHaveBeenCalledTimes(2)
  previous(host({ drivenSessionIds: ['stale'] }))
  expect(p.runtime.drives('stale')).toBe(false)
})
it('连接变化立即失去驱动权，正常增删驱动 id 显式通知核心', async () => {
  const p = setup()
  await tick()
  p.emit(host({ drivenSessionIds: ['s'] }))
  p.emit(host({ drivenSessionIds: ['s'], connection: 'errored' }))
  expect(p.runtime.drives('s')).toBe(false)
  p.emit(host({ drivenSessionIds: ['s'] }))
  expect(p.runtime.drives('s')).toBe(true)
  expect(p.invalidate).toHaveBeenCalledTimes(3)
})
it('二维码每次打开重取，关闭后旧 entryCode 和二维码均不得复活', async () => {
  const p = setup()
  await tick()
  p.emit()
  const link = deferred<string>()
  vi.mocked(p.port.entryCode).mockReturnValueOnce(link.promise)
  p.runtime.setOpen(true)
  expect(p.runtime.getSnapshot().pairing).toBe('loading')
  p.runtime.setOpen(false)
  link.resolve('old')
  await tick()
  expect(p.runtime.getSnapshot().qr).toBeNull()
  p.runtime.setOpen(true)
  await tick()
  expect(p.runtime.getSnapshot().qr).toBe('data:image/png;base64,proof')
  expect(p.port.entryCode).toHaveBeenCalledTimes(2)
})
it('获取小程序码期间切服务器、账号或撤销，迟到图片不写回', async () => {
  const p = setup(),
    image = deferred<string>()
  await tick()
  p.emit()
  vi.mocked(p.port.entryCode).mockReturnValueOnce(image.promise)
  p.runtime.setOpen(true)
  await tick()
  p.emit(host({ serverId: 'new-desktop' }))
  await tick()
  image.resolve('old-image')
  await tick()
  expect(p.runtime.getSnapshot().qr).toBe('data:image/png;base64,proof')
  p.runtime.setIdentity('new-user')
  expect(p.runtime.getSnapshot().qr).toBeNull()
  expect(p.runtime.getSnapshot().open).toBe(false)
})
it('二维码错误可直接重试', async () => {
  const p = setup()
  await tick()
  p.emit()
  vi.mocked(p.port.entryCode).mockRejectedValueOnce(new Error('link'))
  p.runtime.setOpen(true)
  await tick()
  expect(p.runtime.getSnapshot().pairing).toBe('failed')
  p.runtime.retryQr()
  await tick()
  expect(p.runtime.getSnapshot().qr).not.toBeNull()
  expect(p.port.entryCode).toHaveBeenCalledTimes(2)
})
it('默认权限就绪后才推送；手机修改只记本机偏好，不回发相同值', async () => {
  const p = setup()
  await tick()
  p.emit(host({ permissionMode: null }))
  await tick()
  expect(p.port.setPermissionMode).toHaveBeenCalledWith('autoReview')
  p.emit(host({ permissionMode: 'full' }))
  await tick()
  expect(p.remember).toHaveBeenCalledExactlyOnceWith('full')
  p.runtime.setPreference('full', true, p.remember)
  await tick()
  expect(p.port.setPermissionMode).toHaveBeenCalledTimes(1)
})
it('待发送权限更换时仅发最新值，已断开的命名空间不再收到调用', async () => {
  const p = setup()
  await tick()
  p.emit()
  p.runtime.setPreference('request', true, p.remember)
  p.runtime.setPreference('full', true, p.remember)
  await tick()
  expect(p.port.setPermissionMode).toHaveBeenCalledExactlyOnceWith('full')
  p.runtime.setPreference('request', true, p.remember)
  p.runtime.dispose()
  await tick()
  expect(p.port.setPermissionMode).toHaveBeenCalledTimes(1)
})
it('操作忙时重复点击不重发，迟到失败不污染新身份', async () => {
  const p = setup(),
    op = deferred<void>()
  await tick()
  p.emit(host({ trustedDevices: [{ deviceId: 'd', deviceName: 'device', pairedAt: 1, lastSeenAt: 1 }] }))
  vi.mocked(p.port.revokeDevice).mockReturnValueOnce(op.promise)
  const pending = p.runtime.revokeDevice('d')
  await p.runtime.revokeDevice('d')
  expect(p.port.revokeDevice).toHaveBeenCalledTimes(1)
  p.runtime.setIdentity('b')
  op.reject(new Error('old'))
  await pending
  expect(p.runtime.getSnapshot()).toMatchObject({ busy: false, error: null })
  expect(p.track).not.toHaveBeenCalled()
})
it('开启、配对方式与移除设备在宿主确认后报埋点，失败不报', async () => {
  const p = setup()
  await tick()
  p.emit(host({ trustedDevices: [{ deviceId: 'd', deviceName: 'device', pairedAt: 1, lastSeenAt: 1 }] }))
  await p.runtime.turnOn('required')
  await p.runtime.setPairing('none')
  vi.mocked(p.port.setPairing).mockRejectedValueOnce(new Error('offline'))
  await p.runtime.setPairing('required')
  await p.runtime.revokeDevice('d')
  expect(p.track.mock.calls).toEqual([
    ['enable.toggle', { enabled: true, pairing: 'required' }],
    ['pairing.change', { pairing: 'none' }],
    ['device.revoke'],
  ])
})
it('更换命名空间时撤掉旧端口的状态流，撤销后不留状态', async () => {
  const p = setup()
  await tick()
  const off = vi.fn(),
    next: ControlPort = { ...p.port, watch: vi.fn(() => off) }
  const unbind = p.runtime.bind(next)
  expect(p.off).toHaveBeenCalledOnce()
  expect(next.watch).toHaveBeenCalledOnce()
  unbind()
  expect(off).toHaveBeenCalledOnce()
  expect(p.runtime.getSnapshot().host).toBeNull()
})
it('状态流异常与插件撤销后不再持有驱动权、接收事件或 QR 结果', async () => {
  const p = setup()
  await tick()
  p.emit(host({ drivenSessionIds: ['s'] }))
  p.fail()
  expect(p.runtime.drives('s')).toBe(false)
  expect(p.runtime.getSnapshot().error).toEqual({ kind: 'connection' })
  p.runtime.dispose()
  const listener = vi.fn()
  p.runtime.subscribe(listener)
  p.emit(host({ drivenSessionIds: ['s'] }))
  expect(listener).not.toHaveBeenCalled()
  expect(p.runtime.drives('s')).toBe(false)
  expect(p.off).toHaveBeenCalledOnce()
})
it('桌面连续选择权限时，先前推送的回声不会误判为手机修改', async () => {
  const p = setup(),
    wait = deferred<void>()
  await tick()
  p.emit()
  vi.mocked(p.port.setPermissionMode).mockReturnValueOnce(wait.promise)
  p.runtime.setPreference('request', true, p.remember)
  await tick()
  p.runtime.setPreference('full', true, p.remember)
  p.emit(host({ permissionMode: 'request' }))
  expect(p.remember).not.toHaveBeenCalled()
  wait.resolve()
  await tick()
  expect(p.port.setPermissionMode).toHaveBeenLastCalledWith('full')
  p.emit(host({ permissionMode: 'full' }))
  expect(p.remember).not.toHaveBeenCalled()
})
it('旧权限回声晚于下一次写入发出时，也不能覆盖最新的桌面默认值', async () => {
  const p = setup()
  await tick()
  p.emit()
  p.runtime.setPreference('request', true, p.remember)
  await tick()
  p.runtime.setPreference('full', true, p.remember)
  await tick()
  p.emit(host({ permissionMode: 'request' }))
  expect(p.remember).not.toHaveBeenCalled()
  p.emit(host({ permissionMode: 'full' }))
  expect(p.remember).not.toHaveBeenCalled()
  p.emit(host({ permissionMode: 'request' }))
  expect(p.remember).toHaveBeenCalledExactlyOnceWith('request')
})

const request = (id: string, expiresAt = Date.now() + 120000) => ({ requestId: id, deviceId: 'device-'+id, deviceName: id, expiresAt })
it('确认只答当前请求一次，验证期间不切换设备，失效结果关闭后才轮到下一项', async () => {
  const p = setup(); await tick()
  p.emit(host({ pairingRequests: [request('a'), request('b')] }))
  const a = p.runtime.getSnapshot().currentPairing!, gate = deferred<'approved'>()
  vi.mocked(p.port.respondPairing).mockReturnValueOnce(gate.promise)
  const pending = p.runtime.respondPairing(a, '123456')
  expect(await p.runtime.respondPairing(a, null)).toBe('gone')
  expect(p.runtime.getSnapshot().currentPairing?.requestId).toBe('a')
  p.emit(host({ pairingRequests: [request('a'), request('b')] }))
  expect(p.runtime.getSnapshot().currentPairing?.requestId).toBe('a')
  gate.reject(new Error('gone')); await pending
  expect(p.port.respondPairing).toHaveBeenCalledExactlyOnceWith('a', '123456')
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: null, pairingResult: { kind: 'gone' } })
  p.runtime.dismissPairingResult()
  expect(p.runtime.getSnapshot().currentPairing?.requestId).toBe('b')
  await p.runtime.respondPairing(p.runtime.getSnapshot().currentPairing!, null)
  expect(p.port.respondPairing).toHaveBeenLastCalledWith('b', null)
  // 失败与被挡下的答复不报，宿主答复了的按宿主的结果报
  expect(p.track.mock.calls).toEqual([['pairing.answer', { result: 'approved' }]])
  p.runtime.dispose()
})
it('到期留下明确结果，关闭后才展示下一项；时间已过的批准不能发给宿主', async () => {
  vi.useFakeTimers(); const p = setup(); await tick()
  p.emit(host({ pairingRequests: [request('a', Date.now()+100), request('b', Date.now()+200)] }))
  const stale = p.runtime.getSnapshot().currentPairing!
  vi.advanceTimersByTime(100)
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: null, pairingResult: { kind: 'expired' } })
  expect(await p.runtime.respondPairing(stale, '123456')).toBe('gone')
  expect(p.port.respondPairing).not.toHaveBeenCalled()
  p.runtime.dismissPairingResult()
  expect(p.runtime.getSnapshot().currentPairing?.requestId).toBe('b')
  vi.advanceTimersByTime(100)
  expect(p.runtime.getSnapshot().pairingResult).toMatchObject({ kind: 'expired' })
  p.runtime.dismissPairingResult()
  expect(p.runtime.getSnapshot().currentPairing).toBeNull()
  p.runtime.dispose(); expect(vi.getTimerCount()).toBe(0)
})
it('验证等待期间仍按当前请求到期，迟到结果不得复活它', async () => {
  vi.useFakeTimers(); const p = setup(); await tick()
  p.emit(host({ pairingRequests: [request('a', Date.now()+100)] }))
  const gate = deferred<'approved'>()
  vi.mocked(p.port.respondPairing).mockReturnValueOnce(gate.promise)
  const pending = p.runtime.respondPairing(p.runtime.getSnapshot().currentPairing!, '123456')
  vi.advanceTimersByTime(100)
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: null, pairingResult: { kind: 'expired' } })
  gate.resolve('approved'); expect(await pending).toBe('gone')
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: null, pairingResult: { kind: 'expired' } })
  p.runtime.dispose(); expect(vi.getTimerCount()).toBe(0)
})
it.each(['identity', 'unbind', 'disconnect', 'dispose'] as const)('%s 后旧弹窗、状态帧和答复均无权操作', async action => {
  const p = setup(); await tick()
  p.emit(host({ pairingRequests: [request('a')] }))
  const old = p.runtime.getSnapshot().currentPairing!
  if (action === 'identity') p.runtime.setIdentity('new')
  if (action === 'unbind') p.runtime.bind(p.port)()
  if (action === 'disconnect') p.emit(host({ connection: 'errored', pairingRequests: [request('a')] }))
  if (action === 'dispose') p.runtime.dispose()
  await p.runtime.respondPairing(old, '123456')
  expect(p.port.respondPairing).not.toHaveBeenCalled()
  expect(p.runtime.getSnapshot().currentPairing).toBeNull()
  p.runtime.dispose()
})
it('十代撤销释放定时器、订阅与驱动权，旧答复完成不污染新代', async () => {
  vi.useFakeTimers()
  for (let i = 0; i < 10; i++) {
    const p = setup(); await tick()
    p.emit(host({ pairingRequests: [request('a')], drivenSessionIds: ['s'] }))
    const gate = deferred<'approved'>(); vi.mocked(p.port.respondPairing).mockReturnValueOnce(gate.promise)
    const pending = p.runtime.respondPairing(p.runtime.getSnapshot().currentPairing!, '123456')
    p.runtime.dispose(); gate.reject(new Error('late')); await pending
    expect(p.off).toHaveBeenCalledOnce(); expect(p.runtime.drives('s')).toBe(false)
    expect(p.warn).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0)
  }
})
// 验证码由宿主比对，结果原样交给弹窗。
it('宿主对验证码的比对结果原样交回', async () => {
  const p = setup(); await tick()
  p.emit(host({ pairingRequests: [request('a')] }))
  vi.mocked(p.port.respondPairing).mockResolvedValueOnce('mismatch')
  expect(await p.runtime.respondPairing(p.runtime.getSnapshot().currentPairing!, '654321')).toBe('mismatch')
  expect(p.port.respondPairing).toHaveBeenCalledExactlyOnceWith('a', '654321')
  expect(p.runtime.getSnapshot().currentPairing).toBeNull()
  expect(p.runtime.getSnapshot().pairingResult).toMatchObject({ kind: 'mismatch' })
  p.runtime.dispose()
})
it('验证期间宿主先撤下旧请求，批准完成后仍正常进入下一项', async () => {
  const p = setup(); await tick()
  p.emit(host({ pairingRequests: [request('a'), request('b')] }))
  const gate = deferred<'approved'>()
  vi.mocked(p.port.respondPairing).mockReturnValueOnce(gate.promise)
  const pending = p.runtime.respondPairing(p.runtime.getSnapshot().currentPairing!, '123456')
  p.emit(host({ pairingRequests: [request('b')] }))
  expect(p.runtime.getSnapshot().currentPairing?.requestId).toBe('a')
  gate.resolve('approved'); expect(await pending).toBe('approved')
  expect(p.runtime.getSnapshot().pairingResult).toBeNull()
  expect(p.runtime.getSnapshot().currentPairing?.requestId).toBe('b')
  p.runtime.dispose()
})
it('请求被其他流程处理时保留失效结果，账号切换则清除旧结果', async () => {
  const p = setup(); await tick()
  p.emit(host({ pairingRequests: [request('a'), request('b')] }))
  p.emit(host({ pairingRequests: [request('b')] }))
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: null, pairingResult: { kind: 'gone' } })
  p.runtime.setIdentity('new')
  expect(p.runtime.getSnapshot().pairingResult).toBeNull()
  p.runtime.dispose()
})
it('移除失败保留设备上下文并可重试，权限的同步与保存失败各有错误', async () => {
  const p = setup(); await tick()
  p.emit(host({ trustedDevices: [{ deviceId: 'd', deviceName: 'Phone', pairedAt: 1, lastSeenAt: 1 }] }))
  vi.mocked(p.port.revokeDevice).mockRejectedValueOnce(new Error('disk'))
  await p.runtime.revokeDevice('d')
  expect(p.runtime.getSnapshot().error).toEqual({ kind: 'revoke', deviceId: 'd', deviceName: 'Phone' })
  p.runtime.retry(); await tick()
  expect(p.port.revokeDevice).toHaveBeenCalledTimes(2)
  expect(p.runtime.getSnapshot().error).toBeNull()
  p.runtime.setPreference('request', true, p.remember)
  vi.mocked(p.port.setPermissionMode).mockRejectedValueOnce(new Error('network'))
  p.runtime.setPreference('full', true, p.remember); await tick()
  expect(p.runtime.getSnapshot().error).toEqual({ kind: 'permissionSync' })
  p.runtime.retry(); await tick()
  expect(p.runtime.getSnapshot().error).toBeNull()
  p.remember.mockRejectedValueOnce(new Error('disk'))
  p.emit(host({ permissionMode: 'request' })); await tick()
  expect(p.runtime.getSnapshot().error).toEqual({ kind: 'permissionSave' })
  p.runtime.retry(); await tick()
  expect(p.remember).toHaveBeenCalledTimes(2)
  expect(p.runtime.getSnapshot().error).toBeNull()
  p.runtime.dispose()
})
it('关掉确认框是稍后处理：不答复宿主，下一项接着弹；放下的从设备中心找回，过期了悄悄消失', async () => {
  vi.useFakeTimers(); const p = setup(); await tick()
  const now = Date.now(), requests = () => [request('a', now + 1000), request('b', now + 2000)]
  p.emit(host({ pairingRequests: requests() }))
  p.runtime.deferPairing(p.runtime.getSnapshot().currentPairing!)
  expect(p.port.respondPairing).not.toHaveBeenCalled()
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: { requestId: 'b' }, deferredPairings: 1, pairingResult: null })
  p.runtime.deferPairing(p.runtime.getSnapshot().currentPairing!)
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: null, deferredPairings: 2, pairingResult: null })
  // 宿主再推同样的请求，放下的不会自己弹回来
  p.emit(host({ pairingRequests: requests() }))
  expect(p.runtime.getSnapshot().currentPairing).toBeNull()
  p.runtime.resumePairing()
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: { requestId: 'a' }, deferredPairings: 0 })
  p.runtime.deferPairing(p.runtime.getSnapshot().currentPairing!)
  vi.advanceTimersByTime(1000)
  expect(p.runtime.getSnapshot()).toMatchObject({ currentPairing: { requestId: 'b' }, deferredPairings: 0, pairingResult: null })
  expect(p.port.respondPairing).not.toHaveBeenCalled()
  p.runtime.dispose(); expect(vi.getTimerCount()).toBe(0)
})

it('断开活跃连接走当前端口，失败可重试或收起；切换页内子视图通知历史刷新', async () => {
  const p = setup(); await tick()
  p.emit(host({
    activeConnections: [{
      connectionId: 7,
      deviceId: 'phone-1',
      deviceName: 'iPhone 16',
      clientName: 'WeChat Mini',
      clientVersion: '1.0.0',
      trusted: true,
      connectedAt: 1000,
      lastActiveAt: 2000,
      activeSessionCount: 1,
    }],
  }))
  vi.mocked(p.port.disconnectConnection).mockRejectedValueOnce(new Error('network'))
  await p.runtime.disconnectConnection(7)
  expect(p.runtime.getSnapshot().error).toEqual({ kind: 'disconnect', connectionId: 7, deviceName: 'iPhone 16' })
  p.runtime.retry(); await tick()
  expect(p.port.disconnectConnection).toHaveBeenCalledTimes(2)
  expect(p.port.disconnectConnection).toHaveBeenLastCalledWith(7)
  expect(p.runtime.getSnapshot().error).toBeNull()
  expect(p.track).toHaveBeenCalledWith('connection.disconnect', undefined)

  const before = p.invalidate.mock.calls.length
  p.runtime.setPageView('addServer')
  expect(p.runtime.getSnapshot().pageView).toBe('addServer')
  expect(p.invalidate).toHaveBeenCalledTimes(before + 1)
  p.runtime.setPageView('main', { notify: false })
  expect(p.runtime.getSnapshot().pageView).toBe('main')
  expect(p.invalidate).toHaveBeenCalledTimes(before + 1)
  p.runtime.dispose()
})
