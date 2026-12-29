import { expect, it, vi } from 'vitest'
import { createRemoteDevices } from '@/stores/react/remote-devices'
import { createServerSetup } from '@/stores/react/server-setup'
import { RemoteJoinError, type RemoteDevice, type RemoteDeviceState, type RemoteJoinEvent } from '@/services/remote-devices.service'

/**
 * 「添加新的 Linux 服务器」的流程（stores/react/server-setup.ts）：命令里带着宿主给的添加码；服务器发起登录时在浏览器里
 * 打开确认页（只自动开一次）；上线后带着这次添加把它加进来，连上即完成，Key 的去向跟着记下。拒绝、过期、出错时停在
 * 「没成」，重新生成命令再来；关掉对话框（dispose）后不再跟。
 */
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

function fixture(options: { canShareKey?: boolean } = {}) {
  let publish: (devices: readonly RemoteDeviceState[]) => void = () => {}
  // 每一轮添加的事件流：用例往里推事件，或让它结束、失败
  const joins: Array<{ joinId: string; push(event: RemoteJoinEvent): void; fail(error: unknown): void; end(): void; signal: AbortSignal }> = []
  let started = 0
  const service = {
    supported: vi.fn(async () => true),
    available: vi.fn(async (): Promise<RemoteDevice[]> => []),
    deleteServer: vi.fn(async () => {}),
    onChanged: vi.fn((handler: (devices: readonly RemoteDeviceState[]) => void) => { publish = handler; handler([]); return () => {} }),
    add: vi.fn(async () => {}),
    startJoin: vi.fn(async () => { started += 1; return { joinId: `j${started}`, code: `CODE${started}`, expiresIn: 600 } }),
    onJoinEvent: vi.fn((joinId: string, handler: (event: RemoteJoinEvent) => void, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => { joins.push({ joinId, push: handler, fail: reject, end: resolve, signal }) })),
    remove: vi.fn(async () => {}),
    retry: vi.fn(),
    resume: vi.fn(),
    reload: vi.fn(),
    setAvailable: vi.fn(),
  }
  const remote = createRemoteDevices(service)
  const openExternal = vi.fn(async () => {})
  const setup = createServerSetup({ remote, openExternal, canShareKey: () => options.canShareKey ?? true })
  const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))
  return { service, remote, openExternal, setup, joins, settle, publish: (devices: readonly RemoteDeviceState[]) => publish(devices) }
}

const pending: RemoteJoinEvent = { type: 'pending', deviceName: 'build-01', ip: '198.51.100.9', verificationUri: 'https://account.example/verify/device?request=r1' }

it('the command carries the join code; the server is confirmed in the browser, then added with the join and connected', async () => {
  const f = fixture()
  expect(f.setup.store.getState().phase).toBe('starting')
  await f.settle()
  expect(f.setup.store.getState()).toMatchObject({ phase: 'command', command: 'curl -fsSL https://ftai.chat/desktop/install.sh | sh -s -- --join CODE1' })
  const join = f.joins[0]!
  expect(join.joinId).toBe('j1')

  join.push({ type: 'waiting' })
  expect(f.setup.store.getState().phase).toBe('command')
  join.push(pending)
  expect(f.setup.store.getState()).toMatchObject({ phase: 'verify', device: { name: 'build-01', ip: '198.51.100.9' } })
  expect(f.openExternal).toHaveBeenCalledExactlyOnceWith('https://account.example/verify/device?request=r1')
  f.setup.reopenVerification()
  expect(f.openExternal).toHaveBeenCalledTimes(2)

  join.push({ type: 'approved' })
  expect(f.setup.store.getState().phase).toBe('online')
  // 设备列表里有它时用登记的名字与系统
  f.service.available.mockResolvedValue([{ serverId: 'srv', name: 'build-01.lan', os: 'linux', online: true, current: false }])
  join.push({ type: 'online', serverId: 'srv' })
  await f.settle()
  expect(f.service.add).toHaveBeenCalledExactlyOnceWith({ serverId: 'srv', name: 'build-01.lan', os: 'linux' }, { joinId: 'j1', shareCredential: true })
  expect(f.setup.store.getState()).toMatchObject({ phase: 'connecting', serverId: 'srv' })

  f.publish([{ serverId: 'srv', name: 'build-01.lan', os: 'linux', status: { kind: 'ready', methods: [] } }])
  expect(f.setup.store.getState()).toMatchObject({ phase: 'done', sharedKey: null })
  // Key 的去向可能比就绪晚到
  f.publish([{ serverId: 'srv', name: 'build-01.lan', os: 'linux', status: { kind: 'ready', methods: [] }, joined: 'stored' }])
  expect(f.setup.store.getState()).toMatchObject({ phase: 'done', sharedKey: 'stored' })
})

it('a server that already has ftai gets the setup command with the same join code, and the choice survives a new round', async () => {
  const f = fixture()
  await f.settle()
  f.setup.setMode('installed')
  expect(f.setup.store.getState()).toMatchObject({ phase: 'command', mode: 'installed', command: 'ftai setup --join=CODE1' })
  // 换的只是命令的写法：不重新要添加码，这一轮照旧往下走
  expect(f.service.startJoin).toHaveBeenCalledTimes(1)
  f.setup.setMode('install')
  expect(f.setup.store.getState().command).toBe('curl -fsSL https://ftai.chat/desktop/install.sh | sh -s -- --join CODE1')

  f.setup.setMode('installed')
  f.joins[0]!.push({ type: 'expired' })
  f.setup.restart()
  await f.settle()
  expect(f.setup.store.getState()).toMatchObject({ phase: 'command', mode: 'installed', command: 'ftai setup --join=CODE2' })
  // 服务器已经运行了命令之后不再改写
  f.joins[1]!.push(pending)
  f.setup.setMode('install')
  expect(f.setup.store.getState()).toMatchObject({ phase: 'verify', mode: 'installed' })
})

it('the version listed for the server goes along when it is added', async () => {
  const f = fixture()
  await f.settle()
  f.joins[0]!.push(pending)
  f.service.available.mockResolvedValue([{ serverId: 'srv', name: 'build-01', os: 'linux', arch: 'x86_64', appVersion: '0.16.10', online: true, lastOnlineAt: null, current: false }])
  f.joins[0]!.push({ type: 'online', serverId: 'srv' })
  await f.settle()
  expect(f.service.add).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ serverId: 'srv', appVersion: '0.16.10' }), expect.anything())
})

it('the key is shared only when this computer has one and the user left sharing on', async () => {
  for (const [canShareKey, shareKey, expected] of [[true, false, false], [false, true, false], [true, true, true]] as const) {
    const f = fixture({ canShareKey })
    await f.settle()
    f.setup.setShareKey(shareKey)
    f.joins[0]!.push(pending)
    f.joins[0]!.push({ type: 'online', serverId: 'srv' })
    await f.settle()
    // 设备列表里一时没有它：用它自报的机器名，系统按 Linux
    expect(f.service.add).toHaveBeenCalledExactlyOnceWith({ serverId: 'srv', name: 'build-01', os: 'linux' }, { joinId: 'j1', shareCredential: expected })
  }
})

it('a denied, expired or failed round stops with its reason, and a new command starts a new round', async () => {
  const f = fixture()
  await f.settle()
  f.joins[0]!.push({ type: 'denied' })
  expect(f.setup.store.getState()).toMatchObject({ phase: 'failed', notice: 'denied' })
  f.setup.restart()
  await f.settle()
  expect(f.joins[0]!.signal.aborted).toBe(true)
  expect(f.setup.store.getState()).toMatchObject({ phase: 'command', notice: null, command: expect.stringContaining('--join CODE2') })
  // 旧一轮迟到的事件不再写进来
  f.joins[0]!.push(pending)
  expect(f.setup.store.getState().phase).toBe('command')

  f.joins[1]!.push({ type: 'expired' })
  expect(f.setup.store.getState()).toMatchObject({ phase: 'failed', notice: 'expired' })
  f.setup.restart()
  await f.settle()
  f.joins[2]!.fail(new RemoteJoinError('offline'))
  await f.settle()
  expect(f.setup.store.getState()).toMatchObject({ phase: 'failed', notice: 'offline' })

  f.service.startJoin.mockRejectedValueOnce(new RemoteJoinError('signedOut'))
  f.setup.restart()
  await f.settle()
  expect(f.setup.store.getState()).toMatchObject({ phase: 'failed', notice: 'signedOut' })
})

it('a failure keeps how far the round got, and removing the server while connecting ends the round', async () => {
  const f = fixture()
  await f.settle()
  f.joins[0]!.push(pending)
  f.joins[0]!.push({ type: 'approved' })
  f.joins[0]!.fail(new RemoteJoinError('offline'))
  await f.settle()
  // 失败时界面照旧画出已确认的步骤
  expect(f.setup.store.getState()).toMatchObject({ phase: 'failed', notice: 'offline', reached: 'online' })

  f.setup.restart()
  await f.settle()
  expect(f.setup.store.getState()).toMatchObject({ phase: 'command', reached: 'command' })
  f.joins[1]!.push(pending)
  f.joins[1]!.push({ type: 'online', serverId: 'srv' })
  await f.settle()
  f.publish([{ serverId: 'srv', name: 'build-01', os: 'linux', status: { kind: 'connecting' } }])
  expect(f.setup.store.getState().phase).toBe('connecting')
  // 用户在侧栏里移除了它：不再一直转圈
  f.publish([])
  expect(f.setup.store.getState()).toMatchObject({ phase: 'failed', notice: 'removed', reached: 'connecting' })
})

it('closing the dialog stops following the join', async () => {
  const f = fixture()
  await f.settle()
  f.setup.dispose()
  expect(f.joins[0]!.signal.aborted).toBe(true)
  f.joins[0]!.push(pending)
  f.joins[0]!.fail(new DOMException('aborted', 'AbortError'))
  await f.settle()
  expect(f.setup.store.getState().phase).toBe('command')
  expect(f.openExternal).not.toHaveBeenCalled()
})

it('the command shows when it expires and ends as expired on time; an unreachable account service is reported until the next step', async () => {
  vi.useFakeTimers({ now: 1_000_000 })
  try {
    const f = fixture()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.setup.store.getState().expiresAt).toBe(1_000_000 + 600_000)
    const join = f.joins[0]!
    join.push({ type: 'unreachable' })
    expect(f.setup.store.getState()).toMatchObject({ phase: 'command', stalled: true })
    join.push(pending)
    expect(f.setup.store.getState()).toMatchObject({ phase: 'verify', stalled: false })
    // 到点还没确认：不等宿主，直接按过期结束，这一轮的事件流随之停下
    await vi.advanceTimersByTimeAsync(600_000)
    expect(f.setup.store.getState()).toMatchObject({ phase: 'failed', notice: 'expired' })
    expect(join.signal.aborted).toBe(true)
  } finally {
    vi.useRealTimers()
  }
})

it('a join stream that ends without an outcome fails instead of waiting forever, but not while the server is being added', async () => {
  const f = fixture()
  await f.settle()
  f.joins[0]!.push(pending)
  f.joins[0]!.end()
  await f.settle()
  expect(f.setup.store.getState()).toMatchObject({ phase: 'failed', notice: 'failed' })

  f.setup.restart()
  await f.settle()
  const join = f.joins[1]!
  join.push({ type: 'online', serverId: 'srv' })
  join.end()
  await f.settle()
  expect(f.setup.store.getState()).toMatchObject({ phase: 'connecting', serverId: 'srv' })
})
