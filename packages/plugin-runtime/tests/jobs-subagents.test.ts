import { Context } from 'cordis'
import { SubagentDepthError, SubagentError, type JobRegistry, type JobSpec, type SubagentRuntime } from '@ftai/plugin-host-api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProtocolError } from '../src/connection.ts'
import { jobsService } from '../src/jobs.ts'
import { subagentsService } from '../src/subagents.ts'
import type { HostPort } from '../src/services.ts'

/** 一条可以从外面喂的流（宿主逐条给）：`end` 结束它，取消时记下。 */
function controlledStream() {
  const queue: unknown[] = []
  let wake: (() => void) | undefined
  let ended: { error?: unknown } | undefined
  const state = { cancelled: false }
  return {
    state,
    push(item: unknown) { queue.push(item); wake?.() },
    end(error?: unknown) { ended = { error }; wake?.() },
    iterable: (signal: AbortSignal | undefined): AsyncIterable<unknown> => ({
      async *[Symbol.asyncIterator]() {
        const aborted = (): void => { wake?.() }
        signal?.addEventListener('abort', aborted)
        try {
          for (;;) {
            signal?.throwIfAborted()
            if (queue.length > 0) { yield queue.shift(); continue }
            if (ended !== undefined) {
              if (ended.error !== undefined) throw ended.error
              return
            }
            await new Promise<void>((resolve) => { wake = resolve })
          }
        } finally {
          state.cancelled = ended === undefined
        }
      },
    }),
  }
}

type Stream = ReturnType<typeof controlledStream>

/** 假宿主：记下调用，按「服务.方法」给答复；流由测试喂。 */
function fakeHost(stream: Stream, replies: Record<string, unknown> = {}) {
  const calls: [string, unknown[]][] = []
  const host: HostPort = {
    async call(service, method, args) {
      calls.push([`${service}.${method}`, args])
      const reply = replies[`${service}.${method}`]
      return typeof reply === 'function' ? await (reply as (...args: unknown[]) => unknown)(...args) : reply
    },
    register: () => () => {},
    stream: (_service, _method, _args, _plugin, signal) => stream.iterable(signal),
    pluginOf: () => 'plugin',
  }
  return { host, calls, called: (name: string) => calls.filter(([call]) => call === name).map(([, args]) => args) }
}

/** 在一个可撤销的插件作用域里拿到服务。 */
async function pluginOf<T>(service: new (ctx: Context) => unknown, name: string): Promise<{ api: T; dispose(): Promise<unknown> }> {
  const root = new Context()
  root.plugin(service as never)
  let api!: T
  const fiber = root.plugin({ inject: [name], apply(ctx: Context) { api = (ctx as unknown as Record<string, T>)[name]! } } as never)
  await fiber
  return { api, dispose: async () => await (fiber as unknown as { dispose(): unknown }).dispose() }
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ctx.jobs', () => {
  function spec(hooks: JobSpec['run']): JobSpec {
    return { kind: 'work' as never, label: 'label', run: hooks }
  }

  it('run 抛错时丢掉流，不 commit，错误交回调用方', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api } = await pluginOf<JobRegistry>(jobsService(fake.host, () => undefined), 'jobs')
    stream.push({ kind: 'started', id: 'work-1' })
    await expect(api.start(spec(() => { throw new Error('boom') }))).rejects.toThrow('boom')
    expect(stream.state.cancelled).toBe(true)
    expect(fake.called('jobs.commit')).toEqual([])
  })

  it('run 写成 async 拿不到钩子：丢掉流，不 commit，错误交回调用方', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api } = await pluginOf<JobRegistry>(jobsService(fake.host, () => undefined), 'jobs')
    stream.push({ kind: 'started', id: 'work-1' })
    await expect(api.start(spec((async () => ({ cancel() {}, done: Promise.resolve({ status: 'completed' }) })) as never))).rejects.toThrow(/synchronously/)
    expect(stream.state.cancelled).toBe(true)
    expect(fake.called('jobs.commit')).toEqual([])
  })

  it('结局不合法时宿主拒绝：按失败结束，任务不会一直占着名额', async () => {
    const stream = controlledStream()
    let finishes = 0
    const fake = fakeHost(stream, { 'jobs.finish': () => { if (finishes++ === 0) throw new Error('invalid_params') } })
    const { api } = await pluginOf<JobRegistry>(jobsService(fake.host, () => undefined), 'jobs')
    stream.push({ kind: 'started', id: 'work-1' })
    await api.start(spec(() => ({ cancel() {}, done: Promise.resolve(undefined as never) })))
    await settle()
    await settle()
    expect(fake.called('jobs.finish')).toEqual([['work-1', null], ['work-1', { status: 'failed', detail: 'the job finished with an invalid outcome' }]])
  })

  it('写入按调用的顺序发出，commit 在 run 里的写入之后，结局在它们之后', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api } = await pluginOf<JobRegistry>(jobsService(fake.host, () => undefined), 'jobs')
    stream.push({ kind: 'started', id: 'work-1' })
    let finish!: (outcome: { status: 'completed' }) => void
    const id = await api.start(spec((job) => {
      job.append('staged')
      job.updateProgress('1/2')
      return { cancel() {}, done: new Promise((resolve) => { finish = resolve }) }
    }))
    expect(id).toBe('work-1')
    finish({ status: 'completed' })
    await settle()
    expect(fake.calls.map(([call]) => call)).toEqual(['jobs.append', 'jobs.updateProgress', 'jobs.commit', 'jobs.finish'])
    expect(fake.called('jobs.finish')).toEqual([['work-1', { status: 'completed' }]])
  })

  it('done 拒绝算作失败；取消的流帧调用 cancel，抛错不打断', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api } = await pluginOf<JobRegistry>(jobsService(fake.host, () => undefined), 'jobs')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    stream.push({ kind: 'started', id: 'work-1' })
    const reasons: (string | undefined)[] = []
    let fail!: (reason: Error) => void
    await api.start(spec(() => ({
      cancel(reason) { reasons.push(reason); throw new Error('cancel broke') },
      done: new Promise((_resolve, reject) => { fail = reject }),
    })))
    stream.push({ kind: 'cancel', reason: 'enough' })
    await settle()
    expect(reasons).toEqual(['enough'])
    fail(new Error('producer broke'))
    await settle()
    expect(fake.called('jobs.finish')).toEqual([['work-1', { status: 'failed', detail: 'Error: producer broke' }]])
    error.mockRestore()
  })

  it('插件撤销：经宿主的 kill 请生产方停下，等到结局；等不到时按失败结束', async () => {
    const polite = controlledStream()
    const politeHost = fakeHost(polite, {
      // 宿主把 kill 变成流上的一条 cancel
      'jobs.kill': () => { polite.push({ kind: 'cancel', reason: 'plugin disposed' }); return 'requested' },
    })
    const first = await pluginOf<JobRegistry>(jobsService(politeHost.host, () => undefined), 'jobs')
    polite.push({ kind: 'started', id: 'work-1' })
    let release!: (outcome: { status: 'killed' }) => void
    await first.api.start(spec(() => ({ cancel() { release({ status: 'killed' }) }, done: new Promise((resolve) => { release = resolve }) })))
    await first.dispose()
    expect(politeHost.called('jobs.kill')).toEqual([['work-1', null, 'plugin disposed']])
    expect(politeHost.called('jobs.finish')).toEqual([['work-1', { status: 'killed' }]])

    const stuck = controlledStream()
    const stuckHost = fakeHost(stuck, { 'jobs.kill': 'requested' })
    const second = await pluginOf<JobRegistry>(jobsService(stuckHost.host, () => undefined), 'jobs')
    stuck.push({ kind: 'started', id: 'work-2' })
    await second.api.start(spec(() => ({ cancel() {}, done: new Promise(() => {}) })))
    vi.useFakeTimers()
    const disposing = second.dispose()
    await vi.advanceTimersByTimeAsync(5000)
    await disposing
    const [[, outcome]] = stuckHost.called('jobs.finish') as [[string, { status: string; detail: string }]]
    expect(outcome.status).toBe('failed')
    expect(outcome.detail).toContain('plugin disposed before the job stopped')
  })

  it('任务结束后撤销插件不再 kill', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api, dispose } = await pluginOf<JobRegistry>(jobsService(fake.host, () => undefined), 'jobs')
    stream.push({ kind: 'started', id: 'work-1' })
    await api.start(spec(() => ({ cancel() {}, done: Promise.resolve({ status: 'completed' as const }) })))
    await settle()
    stream.end()
    await settle()
    await dispose()
    expect(fake.called('jobs.kill')).toEqual([])
  })

  it('参数校验同 0.12；中止只取消等待，已结束时给终态', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream, {
      'jobs.get': { id: 'work-1', status: 'completed' },
      'jobs.wait': () => { throw new ProtocolError('cancelled', 'the plugin cancelled the call') },
    })
    const { api } = await pluginOf<JobRegistry>(jobsService(fake.host, () => undefined), 'jobs')
    await expect(api.readAt('work-1', -1)).rejects.toThrow(/non-negative/)
    await expect(api.wait('work-1', Number.POSITIVE_INFINITY)).rejects.toThrow(/invalid wait timeout/)
    expect((await api.wait('work-1', 10, undefined, AbortSignal.abort())).status).toBe('completed')
    await expect(api.wait('work-1', 10)).rejects.toThrow('wait aborted')
  })

  it("`{ owners: 'scope' }` 在 agent.ctx 上只订这个 agent 的；监听者抛错不打断，撤销时退订", async () => {
    const stream = controlledStream()
    const args: unknown[][] = []
    const fake = fakeHost(stream)
    const streamed = fake.host.stream
    fake.host.stream = (service, method, wire, plugin, signal) => {
      args.push(wire)
      return streamed(service, method, wire, plugin, signal)
    }
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { api, dispose } = await pluginOf<JobRegistry>(jobsService(fake.host, () => 'agent-1'), 'jobs')
    const seen: unknown[] = []
    api.events.subscribe({ owners: 'scope' }, (event) => {
      seen.push(event)
      throw new Error('listener broke')
    })
    expect(args).toEqual([['agent-1']])
    stream.push({ type: 'output', id: 'work-1', total: 1 })
    stream.push({ type: 'output', id: 'work-1', total: 2 })
    await settle()
    expect(seen).toHaveLength(2)
    await dispose()
    await settle()
    expect(stream.state.cancelled).toBe(true)
    error.mockRestore()
  })
})

describe('ctx.subagents', () => {
  const request = { provider: 'spawn', label: 'task', delivery: 'caller', signal: new AbortController().signal, request: { parent: 's1', prompt: [{ type: 'text', text: 'go' }] } } as const

  it('result 接在流上，dispose 按这一段的标识；signal 不接到流上', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api } = await pluginOf<SubagentRuntime>(subagentsService(fake.host), 'subagents')
    stream.push({ kind: 'started', childId: 'c1', messageId: 'm1', runId: 'r1' })
    const controller = new AbortController()
    const activation = await api.startActivation({ ...request, signal: controller.signal })
    expect(activation.childId).toBe('c1')
    expect(activation.messageId).toBe('m1')
    // 建立之后中止不断 result
    controller.abort()
    await activation.dispose()
    expect(fake.called('subagents.disposeActivation')).toEqual([['c1', 'r1']])
    stream.push({ kind: 'settled', result: { output: [], stopReason: 'aborted' } })
    await expect(activation.result).resolves.toEqual({ output: [], stopReason: 'aborted' })
  })

  it('调用方撤销时放开还没结算的一段；结算之后不再放开', async () => {
    const live = controlledStream()
    const liveHost = fakeHost(live)
    const first = await pluginOf<SubagentRuntime>(subagentsService(liveHost.host), 'subagents')
    live.push({ kind: 'started', childId: 'c1', messageId: 'm1', runId: 'r1' })
    await first.api.startActivation(request)
    await first.dispose()
    expect(liveHost.called('subagents.disposeActivation')).toEqual([['c1', 'r1']])

    const done = controlledStream()
    const doneHost = fakeHost(done)
    const second = await pluginOf<SubagentRuntime>(subagentsService(doneHost.host), 'subagents')
    done.push({ kind: 'started', childId: 'c2', messageId: 'm2', runId: 'r2' })
    const activation = await second.api.startActivation(request)
    done.push({ kind: 'settled', result: { output: [], stopReason: 'completed' } })
    await activation.result
    await settle()
    await second.dispose()
    expect(doneHost.called('subagents.disposeActivation')).toEqual([])
  })

  it('等 started 期间调用方撤销：放开它，调用方拿到错误，不留没主的子 agent', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api, dispose } = await pluginOf<SubagentRuntime>(subagentsService(fake.host), 'subagents')
    const starting = api.startActivation({ provider: 'spawn', label: 'task', delivery: 'caller', signal: new AbortController().signal, request: { parent: 's1', prompt: [] } })
    await dispose()
    stream.push({ kind: 'started', childId: 'c1', runId: 'r1' })
    await expect(starting).rejects.toBeDefined()
    expect(fake.called('subagents.disposeActivation')).toEqual([['c1', 'r1']])
  })

  it('建立期间中止：放开它，调用方拿到的是中止', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api } = await pluginOf<SubagentRuntime>(subagentsService(fake.host), 'subagents')
    const controller = new AbortController()
    const starting = api.startActivation({ ...request, signal: controller.signal })
    controller.abort(new Error('caller gave up'))
    stream.push({ kind: 'started', childId: 'c1', messageId: 'm1', runId: 'r1' })
    await expect(starting).rejects.toThrow('caller gave up')
    expect(fake.called('subagents.disposeActivation')).toEqual([['c1', 'r1']])
  })

  it('显式 dispose 之后调用方撤销，不再放开第二次', async () => {
    const stream = controlledStream()
    const fake = fakeHost(stream)
    const { api, dispose } = await pluginOf<SubagentRuntime>(subagentsService(fake.host), 'subagents')
    stream.push({ kind: 'started', childId: 'c1', messageId: 'm1', runId: 'r1' })
    const activation = await api.startActivation(request)
    await activation.dispose()
    await dispose()
    expect(fake.called('subagents.disposeActivation')).toEqual([['c1', 'r1']])
  })

  it('sendMessage 在宿主调用中途中止：抛 signal.reason，不是宿主的 cancelled', async () => {
    const reason = new Error('caller gave up')
    const controller = new AbortController()
    const fake = fakeHost(controlledStream(), {
      'subagents.sendMessage': () => {
        controller.abort(reason)
        throw new ProtocolError('cancelled', 'cancelled')
      },
    })
    const { api } = await pluginOf<SubagentRuntime>(subagentsService(fake.host), 'subagents')
    await expect(api.sendMessage('a', 'b', [], { signal: controller.signal } as never)).rejects.toBe(reason)
  })

  it('错误换成 0.12 的错误类，宿主协议与会话的错误码原样抛出', async () => {
    const failing = (code: string) => (): never => { throw new ProtocolError(code, code) }
    const stream = controlledStream()
    const fake = fakeHost(stream, {
      'subagents.interrupt': failing('UNAUTHORIZED'),
      'subagents.listChildren': failing('agent/session-not-found'),
      'subagents.sendMessage': failing('SUBAGENT_DEPTH'),
    })
    const { api } = await pluginOf<SubagentRuntime>(subagentsService(fake.host), 'subagents')
    const unauthorized = await api.interrupt('c1', { kind: 'ancestor', agent: 's1' }).catch((error: unknown) => error)
    expect(unauthorized).toBeInstanceOf(SubagentError)
    expect((unauthorized as SubagentError).code).toBe('UNAUTHORIZED')
    await expect(api.listChildren('missing')).rejects.toBeInstanceOf(ProtocolError)
    await expect(api.sendMessage('s1', 'c1', [], { signal: request.signal })).rejects.toBeInstanceOf(SubagentDepthError)
    await expect(api.startActivation({ ...request, request: { ...request.request, outputSchema: {} as never } })).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' })
    expect(fake.called('subagents.startActivation')).toEqual([])
  })
})
