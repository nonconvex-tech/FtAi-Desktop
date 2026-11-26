import { Context, type Service } from 'cordis'
import { describe, expect, it, vi } from 'vitest'
import { SandboxUnavailableError, type ShellExecutor, type ShellFrame, type ShellOutcome } from '@ftai/plugin-host-api'
import { approvalService, sandboxPolicyService, sandboxService, shellService } from '../src/permission-services.js'
import type { HostPort } from '../src/services.js'

/** 假的宿主：`execute` 的流由用例逐条放行；停下时流以 signal 的原因结束（同 streams.ts）。 */
function fakeHost() {
  const frames: ShellFrame[] = []
  let wake: (() => void) | undefined
  const push = (frame: ShellFrame) => { frames.push(frame); wake?.() }
  const call = vi.fn(async (_service: string, _method: string, _args: unknown[]): Promise<unknown> => null)
  const host: HostPort = {
    call,
    register: () => { throw new Error('not used') },
    stream: (_service, _method, _args, _plugin, signal) => ({
      async *[Symbol.asyncIterator]() {
        for (;;) {
          signal?.throwIfAborted()
          const frame = frames.shift()
          if (frame !== undefined) {
            yield frame
            if (frame.kind === 'finished') return
            continue
          }
          await new Promise<void>((resolve) => {
            wake = resolve
            signal?.addEventListener('abort', () => resolve(), { once: true })
          })
        }
      },
    }),
    pluginOf: () => 'caller',
  }
  return { host, push, call }
}

const outcome = (more: Partial<ShellOutcome> = {}): ShellOutcome => ({
  status: 'completed', exitCode: 0, signal: null, timedOut: false, timeoutMs: 1000,
  stdout: { text: 'out', truncated: false }, stderr: { text: '', truncated: false },
  rest: { delta: 'rest', lossy: false },
  ...more,
})

const spec = { command: 'x', workdir: '/w', timeoutMs: 1000, onExpiry: 'kill' as const }

/** 经一个声明了依赖的插件取服务：调用方的作用域是它。 */
async function using<T>(service: new (ctx: Context) => Service, name: string): Promise<{ value: T; fiber: { dispose(): Promise<void> } }> {
  const root = new Context()
  root.plugin(service)
  let value!: T
  const fiber = root.plugin({ inject: [name], apply: (ctx: Context) => { value = ctx.get(name) as T } })
  await fiber
  return { value, fiber: fiber as unknown as { dispose(): Promise<void> } }
}

async function shellOf(host: HostPort): Promise<{ shell: ShellExecutor; fiber: { dispose(): Promise<void> } }> {
  const { value, fiber } = await using<ShellExecutor>(shellService(host), 'shell')
  return { shell: value, fiber }
}

describe('ctx.shell 的句柄', () => {
  it('结束时带来的输出只交出一次，结束之后不再问宿主', async () => {
    const { host, push, call } = fakeHost()
    const { shell } = await shellOf(host)
    push({ kind: 'started', id: 'p1' })
    const execution = await shell.execute(spec)
    expect(execution.status).toBe('running')
    call.mockResolvedValueOnce({ delta: 'early', lossy: false })
    expect(await execution.readOutput()).toEqual({ delta: 'early', lossy: false })
    expect(call).toHaveBeenLastCalledWith('shell', 'readOutput', ['p1'], 'caller')
    push({ kind: 'finished', outcome: outcome() })
    await execution.done
    expect(execution.status).toBe('completed')
    expect(execution.exitCode).toBe(0)
    expect(await execution.readOutput()).toEqual({ delta: 'rest', lossy: false })
    expect((await execution.readOutput()).delta).toBe('')
    expect(await execution.kill()).toBe(false)
    expect(call).toHaveBeenCalledTimes(1)
    expect(await execution.result()).toMatchObject({ exitCode: 0, timedOut: false, aborted: false, stdout: { text: 'out' } })
  })

  it('读的时候命令刚好结束：等结束，交出剩下的', async () => {
    const { host, push, call } = fakeHost()
    const { shell } = await shellOf(host)
    push({ kind: 'started', id: 'p1' })
    const execution = await shell.execute(spec)
    call.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'shell/not-running' }))
    const read = execution.readOutput()
    push({ kind: 'finished', outcome: outcome() })
    expect((await read).delta).toBe('rest')
  })

  it('调用方的 signal 只停命令，输出照样带回来，算中止；超时优先', async () => {
    const { host, push, call } = fakeHost()
    const { shell } = await shellOf(host)
    const controller = new AbortController()
    push({ kind: 'started', id: 'p1' })
    const execution = await shell.execute({ ...spec, signal: controller.signal })
    call.mockResolvedValueOnce(true)
    controller.abort()
    expect(call).toHaveBeenLastCalledWith('shell', 'kill', ['p1'], 'caller')
    push({ kind: 'finished', outcome: outcome({ status: 'killed', exitCode: null, signal: 'SIGTERM' }) })
    expect(await execution.result()).toMatchObject({ aborted: true, timedOut: false, signal: 'SIGTERM', stdout: { text: 'out' } })
    expect(execution.status).toBe('killed')

    push({ kind: 'started', id: 'p2' })
    const second = new AbortController()
    const timed = await shell.execute({ ...spec, signal: second.signal })
    second.abort()
    push({ kind: 'finished', outcome: outcome({ status: 'killed', timedOut: true }) })
    expect(await timed.result()).toMatchObject({ aborted: false, timedOut: true })
  })

  it('插件撤销时流被丢掉：命令算中止，done 兑现，结果不拒绝', async () => {
    const { host, push } = fakeHost()
    const { shell, fiber } = await shellOf(host)
    push({ kind: 'started', id: 'p1' })
    const execution = await shell.execute(spec)
    await fiber.dispose()
    await execution.done
    expect(execution.status).toBe('killed')
    expect(await execution.result()).toMatchObject({ aborted: true, timedOut: false, exitCode: null, timeoutMs: 1000 })
  })

  it('命令没有跑成：result 拒绝，运行器不可用翻成 0.12 的错误类，done 照样兑现', async () => {
    const { host, push } = fakeHost()
    const { shell } = await shellOf(host)
    push({ kind: 'started', id: 'p1' })
    const failed = await shell.execute(spec)
    push({ kind: 'finished', outcome: outcome({ status: 'killed', exitCode: null, failure: { code: 'SANDBOX_UNAVAILABLE', message: 'no runner' } }) })
    await failed.done
    await expect(failed.result()).rejects.toBeInstanceOf(SandboxUnavailableError)

    push({ kind: 'started', id: 'p2' })
    const spawn = await shell.execute(spec)
    push({ kind: 'finished', outcome: outcome({ status: 'killed', exitCode: null, failure: { code: 'SPAWN_FAILED', message: 'spawn bash ENOENT' } }) })
    await expect(spawn.result()).rejects.toMatchObject({ code: 'SPAWN_FAILED', message: 'spawn bash ENOENT' })
  })

  it('resolve 不把 signal 发给宿主，结果带回来', async () => {
    const { host, call } = fakeHost()
    const { shell } = await shellOf(host)
    call.mockResolvedValueOnce(spec)
    const { signal } = new AbortController()
    const resolved = await shell.resolve({ command: 'x', signal })
    expect(call.mock.calls[0]![2]).toEqual([{ command: 'x' }])
    expect(resolved.signal).toBe(signal)
  })
})

describe('另包的两个读取', () => {
  it('没有记录时是 undefined，不是 null', async () => {
    const { host, call } = fakeHost()
    call.mockResolvedValue(null)
    const { value: approval } = await using<{ overrideOf(id: string): Promise<unknown>; request(execution: { token: string }): Promise<unknown> }>(approvalService(host), 'approval')
    const { value: policy } = await using<{ overrideOf(id: string): Promise<unknown> }>(sandboxPolicyService(host), 'sandboxPolicy')
    expect(await approval.overrideOf('s')).toBeUndefined()
    expect(await policy.overrideOf('s')).toBeUndefined()
    await approval.request({ token: 'token' })
    // 按位置传参，缺的补 null：宿主按元组解码
    expect(call).toHaveBeenLastCalledWith('approval', 'request', ['token', null, null], 'caller')
  })

  it('confine 不可用翻成 0.12 的错误类，别的错误原样抛', async () => {
    const { host, call } = fakeHost()
    const { value: sandbox } = await using<{ confine(argv: string[], policy: object): Promise<unknown> }>(sandboxService(host), 'sandbox')
    call.mockRejectedValueOnce(Object.assign(new Error('no runner'), { code: 'SANDBOX_UNAVAILABLE' }))
    await expect(sandbox.confine(['x'], {})).rejects.toBeInstanceOf(SandboxUnavailableError)
    const invalid = Object.assign(new Error('nope'), { code: 'invalid_params' })
    call.mockRejectedValueOnce(invalid)
    await expect(sandbox.confine(['x'], {})).rejects.toBe(invalid)
  })
})
