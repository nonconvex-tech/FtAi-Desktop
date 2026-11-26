import { Context } from 'cordis'
import {
  GoalError, ManualCompactionError, ScheduleInputError, WorkspaceActiveSessionError, WorkspaceArchivedSessionPinError, WorkspaceOrderInvalidError,
  WorkspaceUnknownSessionError, type CompactionService, type GoalService, type ScheduleService, type WorkspaceRegistry,
} from '@ftai/plugin-host-api'
import { describe, expect, it } from 'vitest'
import { ProtocolError } from '../src/connection.ts'
import { compactionService, goalsService, scheduleService, workspaceRegistryService } from '../src/platform-services.ts'
import type { HostPort } from '../src/services.ts'

interface Services {
  workspaceRegistry: WorkspaceRegistry
  goals: GoalService
  schedule: ScheduleService
  compaction: CompactionService
}

/** 假宿主：按「服务.方法」给答复（函数则按参数算出，抛错即宿主答复错误），记下调用。 */
function fakeHost(replies: Record<string, unknown>) {
  const calls: { method: string; args: unknown[]; plugin: string | undefined; signal: AbortSignal | undefined }[] = []
  const host: HostPort = {
    async call(service, method, args, plugin, signal) {
      calls.push({ method: `${service}.${method}`, args, plugin, signal })
      const reply = replies[`${service}.${method}`]
      return typeof reply === 'function' ? await (reply as (...args: unknown[]) => unknown)(...args) : reply
    },
    register: () => () => {},
    stream: () => (async function* () {})(),
    pluginOf: (ctx: Context) => ctx.fiber.name,
  }
  return { host, calls }
}

/** 在真的 cordis 上下文里提供四个服务，交给名为 consumer 的插件用。 */
async function consume(host: HostPort, use: (services: Services) => Promise<void>): Promise<void> {
  const root = new Context()
  await Promise.all([workspaceRegistryService, goalsService, scheduleService, compactionService].map((service) => root.plugin(service(host))))
  let failure: unknown
  await root.plugin({
    name: 'consumer',
    inject: ['workspaceRegistry', 'goals', 'schedule', 'compaction'],
    async apply(ctx: Context) {
      await use(ctx as unknown as Services).catch((error: unknown) => { failure = error })
    },
  })
  if (failure !== undefined) throw failure
}

const refuse = (code: string, message = 'refused') => () => { throw new ProtocolError(code, message) }

describe('ctx.workspaceRegistry', () => {
  it('pads optional arguments and turns null into undefined', async () => {
    const { host, calls } = fakeHost({
      'workspaceRegistry.create': { id: 'w1' },
      'workspaceRegistry.get': null,
      'workspaceRegistry.resolveByPath': null,
      'workspaceRegistry.insertBefore': ['w1'],
    })
    await consume(host, async ({ workspaceRegistry }) => {
      await workspaceRegistry.create('/p')
      expect(await workspaceRegistry.get('w1')).toBeUndefined()
      expect(await workspaceRegistry.resolveByPath('/p')).toBeUndefined()
      await workspaceRegistry.insertBefore('w1')
    })
    expect(calls.map((call) => [call.method, call.args])).toEqual([
      ['workspaceRegistry.create', ['/p', null]],
      ['workspaceRegistry.get', ['w1']],
      ['workspaceRegistry.resolveByPath', ['/p']],
      ['workspaceRegistry.insertBefore', ['w1', null]],
    ])
    expect(calls[0]!.plugin).toBe('consumer')
  })

  it('throws the error classes of 0.12', async () => {
    const activity = [{ kind: 'turn' }]
    const { host, calls } = fakeHost({
      'workspaceRegistry.archiveSession': (id: string) => {
        if (id === 'nobody') refuse('session/not-found')()
        return id === 'busy' ? activity : []
      },
      'workspaceRegistry.pinSession': (id: string) => refuse(id === 'nobody' ? 'session/not-found' : 'workspace/session-archived')(),
      'workspaceRegistry.insertBefore': refuse('workspace/order-invalid', 'w9'),
    })
    await consume(host, async ({ workspaceRegistry }) => {
      await expect(workspaceRegistry.archiveSession('busy')).rejects.toSatisfy((error) => error instanceof WorkspaceActiveSessionError && error.activity === activity)
      await workspaceRegistry.archiveSession('free', { stopActivity: true })
      await expect(workspaceRegistry.archiveSession('nobody')).rejects.toBeInstanceOf(WorkspaceUnknownSessionError)
      await expect(workspaceRegistry.pinSession('nobody')).rejects.toBeInstanceOf(WorkspaceUnknownSessionError)
      await expect(workspaceRegistry.pinSession('archived')).rejects.toBeInstanceOf(WorkspaceArchivedSessionPinError)
      await expect(workspaceRegistry.insertBefore('w1', 'w9')).rejects.toSatisfy((error) => error instanceof WorkspaceOrderInvalidError && error.workspaceId === 'w9')
    })
    expect(calls.find((call) => call.args[0] === 'free')?.args).toEqual(['free', true])
  })

  it('leaves other host failures as they are', async () => {
    const failure = new ProtocolError('disconnected', 'plugin process exited')
    const { host } = fakeHost({ 'workspaceRegistry.archiveSession': () => { throw failure } })
    await consume(host, async ({ workspaceRegistry }) => {
      await expect(workspaceRegistry.archiveSession('s')).rejects.toBe(failure)
    })
  })
})

describe('ctx.goals', () => {
  it('translates the error codes of 0.12 and null into undefined', async () => {
    const { host } = fakeHost({
      'goals.get': null,
      'goals.disarm': null,
      'goals.pause': refuse('GOAL_STALE_REVISION', 'stale'),
      'goals.create': refuse('failed', 'goal replay failed'),
    })
    await consume(host, async ({ goals }) => {
      expect(await goals.get('s')).toBeUndefined()
      expect(await goals.disarm('s')).toBeUndefined()
      await expect(goals.pause('s', { id: 'g', revision: 1 })).rejects.toSatisfy((error) => error instanceof GoalError && error.code === 'GOAL_STALE_REVISION' && error.message === 'stale')
      // 没有错误码的（日志里的记录不合规则）是普通的错误
      await expect(goals.create('s', { objective: 'x' })).rejects.not.toBeInstanceOf(GoalError)
    })
  })
})

describe('ctx.schedule', () => {
  it('passes the requests through and translates input errors', async () => {
    const { host, calls } = fakeHost({
      'schedule.list': [],
      'schedule.create': refuse('invalid_selector', 'Exactly one reminder selector is required.'),
    })
    await consume(host, async ({ schedule }) => {
      expect(await schedule.list({ sessionId: 's' })).toEqual([])
      await expect(schedule.create('s', { prompt: 'p', title: 't' })).rejects.toSatisfy((error) => error instanceof ScheduleInputError && error.code === 'invalid_selector')
    })
    expect(calls.map((call) => [call.method, call.args])).toEqual([
      ['schedule.list', ['s']],
      ['schedule.create', ['s', { prompt: 'p', title: 't' }]],
    ])
  })

  it('throws the reason of a signal the host gave up on, and keeps a write that already happened', async () => {
    const abort = new AbortController()
    const reason = new Error('stop')
    const { host } = fakeHost({
      'schedule.delete': () => {
        abort.abort(reason)
        throw new ProtocolError('cancelled', 'the plugin cancelled the call')
      },
      'schedule.update': () => {
        late.abort(reason)
        return { id: 't', updated: true }
      },
    })
    const late = new AbortController()
    await consume(host, async ({ schedule }) => {
      await expect(schedule.delete({ sessionId: 's', id: 't' }, abort.signal)).rejects.toBe(reason)
      await expect(schedule.delete({ sessionId: 's', id: 't' }, abort.signal)).rejects.toBe(reason)
      expect(await schedule.update({ sessionId: 's', id: 't', expected: {} as never }, late.signal)).toEqual({ id: 't', updated: true })
    })
  })
})

describe('ctx.compaction', () => {
  it('sends the signal with the call, not as an argument', async () => {
    const signal = new AbortController().signal
    const { host, calls } = fakeHost({ 'compaction.compactNow': null, 'compaction.compactIfNeeded': null })
    await consume(host, async ({ compaction }) => {
      expect(await compaction.compactNow('s', signal, 'cmd-1')).toBeNull()
      expect(await compaction.compactNow('s')).toBeNull()
      expect(await compaction.compactIfNeeded('s', 'context-overflow', signal)).toBeNull()
    })
    expect(calls.map((call) => [call.args, call.signal])).toEqual([
      [['s', 'cmd-1'], signal],
      [['s', null], undefined],
      [['s', 'context-overflow'], signal],
    ])
  })

  it('translates compaction failures into ManualCompactionError', async () => {
    const { host } = fakeHost({ 'compaction.compactNow': refuse('compaction/busy', 'busy'), 'compaction.compactIfNeeded': refuse('failed', 'gone') })
    await consume(host, async ({ compaction }) => {
      await expect(compaction.compactNow('s')).rejects.toSatisfy((error) => error instanceof ManualCompactionError && error.code === 'busy')
      await expect(compaction.compactIfNeeded('s', 'pressure')).rejects.not.toBeInstanceOf(ManualCompactionError)
    })
  })

  it('throws the reason when aborted', async () => {
    const abort = new AbortController()
    const reason = new Error('stop')
    const { host } = fakeHost({
      'compaction.compactNow': () => {
        abort.abort(reason)
        throw new ProtocolError('cancelled', 'the plugin cancelled the call')
      },
    })
    await consume(host, async ({ compaction }) => {
      await expect(compaction.compactNow('s', abort.signal)).rejects.toBe(reason)
    })
  })
})
