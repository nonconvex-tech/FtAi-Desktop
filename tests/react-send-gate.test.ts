import { expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { createSendGate } from '@/stores/react/send-gate'
import { createFeatureRegistry } from '@/stores/react/features'
import type { ReactWorkspace } from '@/stores/react/workspace'
import { deferred } from './helpers/react-application'
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
function fixture() {
  const store = createStore(() => ({
    sessions: new Map([
      ['a', { id: 'a', pending: true }],
      ['b', { id: 'b' }],
    ]),
  }))
  const workspace = {
    store,
    getSession: (id: string) => store.getState().sessions.get(id),
  } as unknown as ReactWorkspace
  const registry = createFeatureRegistry(),
    gate = createSendGate(workspace),
    detach = gate.attach(registry)
  return {
    store,
    workspace,
    registry,
    gate,
    close() {
      detach()
      gate.dispose()
      registry.dispose()
    },
  }
}
it('发送钩子按注册顺序执行，收到显式会话与发送种类，拒绝同会话并发', async () => {
  const f = fixture(),
    first = deferred<'proceed'>(),
    order: unknown[] = []
  f.registry.register({
    id: 'first',
    name: () => '',
    description: () => '',
    composer: {
      async beforeSend(request) {
        order.push(request)
        return first.promise
      },
    },
  })
  f.registry.register({
    id: 'second',
    name: () => '',
    description: () => '',
    composer: {
      async beforeSend(request) {
        order.push(request.kind)
        return 'proceed'
      },
    },
  })
  const a = f.gate.pass('a', 'goal')
  await Promise.resolve()
  expect(f.gate.store.getState().sessions.has('a')).toBe(true)
  expect(await f.gate.pass('a', 'send')).toBe('cancel')
  expect(order).toEqual([
    {
      session: { sessionId: 'a', isNew: true, isSideChat: false },
      kind: 'goal',
    },
  ])
  first.resolve('proceed')
  expect(await a).toBe('proceed')
  expect(order.at(-1)).toBe('goal')
  expect(f.gate.store.getState().sessions.size).toBe(0)
  f.close()
})
it.each(['stop', 'withdraw', 'archive', 'detach'] as const)(
  '%s 立即取消等待，晚到放行不执行下一钩子，B 会话不受影响',
  async (reason) => {
    const f = fixture(),
      pending = deferred<'proceed'>(),
      second = vi.fn(async () => 'proceed' as const),
      signals: AbortSignal[] = []
    const remove = f.registry.register({
      id: 'first',
      name: () => '',
      description: () => '',
      composer: {
        async beforeSend(request, signal) {
          signals.push(signal)
          return request.session.sessionId === 'a' ? pending.promise : 'proceed'
        },
      },
    })
    f.registry.register({
      id: 'second',
      name: () => '',
      description: () => '',
      composer: { beforeSend: second },
    })
    const a = f.gate.pass('a', 'send')
    await Promise.resolve()
    expect(await f.gate.pass('b', 'followUp')).toBe('proceed')
    second.mockClear()
    if (reason === 'stop') f.gate.cancel('a')
    else if (reason === 'withdraw') remove()
    else if (reason === 'archive')
      f.store.setState({
        sessions: new Map([
          ['a', { id: 'a', pending: true, archived: true }],
          ['b', { id: 'b' }],
        ]),
      } as never)
    else f.gate.dispose()
    expect(await a).toBe('cancel')
    expect(signals[0]?.aborted).toBe(true)
    pending.resolve('proceed')
    await Promise.resolve()
    expect(second).not.toHaveBeenCalled()
    f.close()
  },
)
it('插件命令与核心命令重名不分大小写，只拒绝冲突项；隐藏导航视图仍可注册', () => {
  const f = fixture(),
    command = (id: string, name: `/${string}`) => ({
      id,
      name,
      title: () => '',
      description: () => '',
      available: () => true,
      run: async () => true,
    })
  f.registry.register({
    id: 'one',
    name: () => '',
    description: () => '',
    view: { component: () => null, toolbar: { title: () => '' } },
    slashCommands: [command('core', '/GOAL'), command('recap', '/recap')],
  })
  f.registry.register({
    id: 'two',
    name: () => '',
    description: () => '',
    slashCommands: [command('duplicate', '/RECAP'), command('inbox', '/inbox')],
  })
  expect(
    f.registry.store
      .getState()
      .registrations.map(({ feature }) =>
        feature.slashCommands?.map((command) => command.name),
      ),
  ).toEqual([['/recap'], ['/inbox']])
  f.close()
})
