// @vitest-environment jsdom
import { act, createElement as h, Profiler } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createChat } from '@/stores/react/chat'
import { createWorkspace } from '@/stores/react/workspace'
import { createApplication } from '@/stores/react/application'
import { draftHasPayload, draftHasTextContent } from '@/stores/react/composer'
import { SendControls, SendStatus } from '@/components/react/chat/SendControls'
import { ContextProgress } from '@/components/react/chat/ContextProgress'
import { estimateChatMessagesTokens, estimateTextTokens } from '@/lib/chat-token-estimate'
import { serializeSkillEditorToken } from '@/lib/markdown-links'
import { chatTurnId, type ChatStreamEvent, type SessionQueue } from '@/services/chat.service'
import type { ChatTodo, Message, TurnOutput } from '@/types'
import { applicationFixture, channel, deferred, hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

describe('打字热路径与 Token 估算缓存', () => {
  it('SendControls 连续打字（已非空→追加字符）不重复渲染且零次调用 composer.capture()', async () => {
    const f = await renderFixture()
    try {
      f.events.models.emit({
        providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }],
        defaultSelection: { providerName: 'p', model: 'm' },
      })
      f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
      f.app.workspace.selectSession('a')
      await act(async () => f.app.browserRuntime.setLayer(document.createElement('div')))
      await vi.waitFor(() => expect(f.app.browserTools.store.getState().executorReady).toBe(true))
      await f.app.chat.ensureHistory('a')
      await settleRender()

      const captureSpy = vi.spyOn(f.app.composer, 'capture')
      let commits = 0
      await f.render(
        h(Profiler, { id: 'send-controls', onRender: () => { commits += 1 } }, h(SendControls, { sessionId: 'a' })),
      )
      await settleRender()

      expect(captureSpy).not.toHaveBeenCalled()
      const button = () => f.el.querySelector<HTMLButtonElement>('button')!
      expect(button().disabled).toBe(true)

      // 空 -> 非空：触发一次重渲染，按钮启用，依然不调用 capture()
      commits = 0
      await act(async () => {
        f.app.composer.setText('a', 'h')
      })
      expect(commits).toBe(1)
      expect(button().disabled).toBe(false)
      expect(captureSpy).not.toHaveBeenCalled()

      // 连续追加字符（非空 -> 非空）：SendControls 零重渲染、零 capture()
      commits = 0
      await act(async () => {
        for (const text of ['he', 'hel', 'hell', 'hello', 'hello world!']) {
          f.app.composer.setText('a', text)
        }
      })
      expect(commits).toBe(0)
      expect(captureSpy).not.toHaveBeenCalled()

      // 非空 -> 空：触发一次重渲染，按钮恢复禁用
      await act(async () => {
        f.app.composer.setText('a', '   ')
      })
      expect(commits).toBe(1)
      expect(button().disabled).toBe(true)
      expect(captureSpy).not.toHaveBeenCalled()

      // Goal 模式：只有 skill chip 时无正文不可提交，追加正文后变为可提交
      const skillToken = serializeSkillEditorToken('Review', '/skills/review')
      expect(draftHasPayload({ draft: skillToken, draftSkills: [{ id: '/skills/review', name: 'review', displayName: 'Review', path: '/skills/review', scope: 'repo' }] })).toBe(true)
      expect(draftHasTextContent({ draft: skillToken })).toBe(false)
      expect(draftHasTextContent({ draft: `${skillToken} hi` })).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('SendStatus 仅订阅 MCP 告警字段，无关 composer.store 变更不触发重渲染', async () => {
    const f = await renderFixture()
    try {
      f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
      f.app.workspace.selectSession('a')
      await settleRender()

      let commits = 0
      await f.render(
        h(Profiler, { id: 'send-status', onRender: () => { commits += 1 } }, h(SendStatus, { sessionId: 'a' })),
      )
      await settleRender()
      commits = 0

      // 修改 composer.store 的无关字段（showContextUsage / packs / loading）与 sideChats.store 不唤醒 SendStatus
      await act(async () => {
        f.app.composer.store.setState({ showContextUsage: true, loading: true })
        f.app.sideChats.store.setState(state => ({ ...state, closePrompt: 'x' }))
      })
      expect(commits).toBe(0)
    } finally {
      await f.dispose()
    }
  })

  it('estimateTextTokens 快速空白计数与原正则逻辑在 ASCII/CJK/Unicode 空白与代理对上完全等价', () => {
    function referenceEstimateTextTokens(value: string): number {
      const text = value.trim()
      if (!text) return 0
      let cjk = 0
      let other = 0
      let whitespace = 0
      for (const char of text) {
        const codePoint = char.codePointAt(0) ?? 0
        if (/\s/.test(char)) whitespace += 1
        else if (
          (codePoint >= 0x3400 && codePoint <= 0x9fff) ||
          (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
          (codePoint >= 0x20000 && codePoint <= 0x2ebef)
        )
          cjk += 1
        else other += 1
      }
      return Math.max(1, Math.ceil(cjk * 1.1 + other / 4 + whitespace / 8))
    }

    const samples = [
      '',
      '   \t\n\r\u00a0\u3000\ufeff  ',
      'hello world',
      '你好 ab',
      '混合\u3000全角空格\u00a0不换行空格\u2028行分隔\t制表符\n换行',
      'Emoji 🚀🔥 and CJK Ext-B 𠀀𠀁𪛖 text',
      'const fn = (a: number) => a + 1;\n'.repeat(200),
    ]
    for (const sample of samples) {
      expect(estimateTextTokens(sample)).toBe(referenceEstimateTextTokens(sample))
    }
  })

  it('estimateChatMessagesTokens 命中 WeakMap 缓存，重复调用不重新序列化历史消息对象', () => {
    const stringifySpy = vi.spyOn(JSON, 'stringify')
    const history: Message[] = Array.from({ length: 10 }, (_, index) => ({
      id: `m-${index}`,
      sessionId: 's1',
      role: 'assistant',
      content: '',
      createdAt: index + 1,
      status: 'done',
      blocks: [
        {
          type: 'tool',
          item: {
            id: `tool-${index}`,
            type: 'commandExecution',
            command: 'ls',
            arguments: { dir: `/repo/${index}`, depth: 2 },
            output: `output-${index}`,
            status: 'completed',
          },
        },
      ],
    }) as unknown as Message)

    const first = estimateChatMessagesTokens(history)
    expect(first).toBeGreaterThan(0)
    expect(stringifySpy).toHaveBeenCalledTimes(10)

    stringifySpy.mockClear()
    // 同一批不可变历史消息再次估算：全部命中 WeakMap，零次 JSON.stringify
    const second = estimateChatMessagesTokens(history)
    expect(second).toBe(first)
    expect(stringifySpy).not.toHaveBeenCalled()

    // 追加 1 条新消息：仅新消息序列化 1 次，前 10 条历史消息全命中缓存
    const appended: Message[] = [
      ...history,
      {
        id: 'm-10',
        sessionId: 's1',
        role: 'assistant',
        content: '',
        createdAt: 11,
        status: 'done',
        blocks: [
          {
            type: 'tool',
            item: {
              id: 'tool-10',
              type: 'commandExecution',
              arguments: { added: true },
              output: 'ok',
              status: 'completed',
            },
          },
        ],
      } as unknown as Message,
    ]
    const third = estimateChatMessagesTokens(appended)
    expect(third).toBeGreaterThan(first)
    expect(stringifySpy).toHaveBeenCalledTimes(1)
  })

  it('ContextProgress 在后端已上报 activeContextTokens 时跳过消息订阅重绘与估算', async () => {
    const f = await renderFixture()
    try {
      f.events.sessions.emit({
        ready: true,
        sessions: [hostSession('a', { contextUsage: { activeContextTokens: 4200, modelContextWindow: 200_000 } })],
        sideChats: [],
      })
      f.app.workspace.selectSession('a')
      await settleRender()

      let commits = 0
      await f.render(
        h(Profiler, { id: 'ctx-progress', onRender: () => { commits += 1 } }, h(ContextProgress, { sessionId: 'a', hasModel: true })),
      )
      await settleRender()
      commits = 0

      // 流式更新 messages：因为已有 activeContextTokens，ContextProgress 不应被消息更新唤醒
      await act(async () => {
        f.app.workspace.updateMessages('a', () => [
          { id: 'u1', sessionId: 'a', role: 'user', content: 'x'.repeat(5000), createdAt: 1, status: 'done' },
        ])
      })
      expect(commits).toBe(0)
    } finally {
      await f.dispose()
    }
  })
})

describe('chat.ts watch LRU 退订与 workspace/application 零无效克隆', () => {
  it('chat.ts 切换多个空闲会话受 LRU 上限约束，保护运行中会话，归档立即退订，切回后可透明重连', async () => {
    const app = applicationFixture(), trace: string[] = []
    const workspace = createWorkspace(app.services.foundation.persistence, app.services.session, key => key)
    await workspace.hydrate()
    const ids = ['s1', 's2', 's3', 's4', 's5', 's6']
    workspace.applyCatalog({ ready: true, sessions: ids.map(id => hostSession(id)), sideChats: [] })

    const activeQueues = new Set<string>()
    const activeTodos = new Set<string>()
    const activeOutputs = new Set<string>()
    const queues = new Map<string, ReturnType<typeof channel<[SessionQueue]>>>()
    const todos = new Map<string, ReturnType<typeof channel<[ChatTodo[]]>>>()
    const outputs = new Map<string, ReturnType<typeof channel<[string, TurnOutput]>>>()
    const service = app.services.chat

    service.watchQueue.mockImplementation((id, handler) => {
      const event = channel<[SessionQueue]>('queue-' + id, trace, [{ running: false, items: [] }])
      queues.set(id, event)
      activeQueues.add(id)
      const off = event.subscribe(handler)
      return () => { activeQueues.delete(id); off() }
    })
    service.watchTodos.mockImplementation((id, handler) => {
      const event = channel<[ChatTodo[]]>('todos-' + id, trace)
      todos.set(id, event)
      activeTodos.add(id)
      const off = event.subscribe(handler)
      return () => { activeTodos.delete(id); off() }
    })
    service.watchTurnOutputs.mockImplementation((id, handler) => {
      const event = channel<[string, TurnOutput]>('outputs-' + id, trace)
      outputs.set(id, event)
      activeOutputs.add(id)
      const off = event.subscribe(handler)
      return () => { activeOutputs.delete(id); off() }
    })
    service.loadHistory.mockImplementation(async session => [
      { id: `h-${session.id}`, sessionId: session.id, role: 'assistant', content: `from-${session.id}`, createdAt: 1, status: 'done', turnId: chatTurnId(session.id, 1) },
    ])

    const chat = createChat(workspace, service)
    chat.connect()
    try {
      // 依次切入 s1..s5：当前 s5 + 最近 3 个冷会话（s2, s3, s4）共 4 个；最早的 s1 已被退订
      for (const id of ['s1', 's2', 's3', 's4', 's5']) {
        workspace.selectSession(id)
        await chat.ensureHistory(id)
      }
      expect(activeQueues.size).toBe(4)
      expect(activeTodos.size).toBe(4)
      expect(activeOutputs.size).toBe(4)
      expect(activeQueues.has('s1')).toBe(false)
      expect([...activeQueues].sort()).toEqual(['s2', 's3', 's4', 's5'])

      // 让 s2 进入运行态，再依次切换到 s6 和重新切回 s1：运行中的 s2 绝不被提前退订
      const holdRun = deferred<void>()
      const running = chat.consume('s2', async function* () {
        yield { type: 'turn-started', turnId: chatTurnId('s2', 2), operation: 'turn' } as ChatStreamEvent
        yield { type: 'text-delta', itemId: 't', delta: 'working' } as ChatStreamEvent
        await holdRun.promise
        yield { type: 'done', messageId: 'done' } as ChatStreamEvent
      })
      await vi.waitFor(() => expect(chat.store.getState().sessions.get('s2')?.running).toBe(true))

      workspace.selectSession('s6')
      await chat.ensureHistory('s6')
      // 切回此前已退订的 s1：透明重连 watch 并恢复历史
      service.loadHistory.mockImplementationOnce(async session => [
        { id: `h-${session.id}-fresh`, sessionId: session.id, role: 'assistant', content: 'reloaded-s1', createdAt: 2, status: 'done', turnId: chatTurnId(session.id, 2) },
      ])
      workspace.selectSession('s1')
      await chat.ensureHistory('s1')

      expect(activeQueues.has('s2')).toBe(true) // 运行中会话被保护
      expect(activeQueues.has('s1')).toBe(true) // 切回后已重新建立 watch
      expect(activeTodos.has('s1')).toBe(true)
      expect(activeOutputs.has('s1')).toBe(true)
      expect(workspace.messages.get('s1').some(m => m.content === 'reloaded-s1')).toBe(true)
      // 非运行冷会话上限仍为 3（当前 s1 + 运行中 s2 + 冷会话 s4, s5, s6；s3 被淘汰）
      expect(activeQueues.has('s3')).toBe(false)
      expect(activeQueues.size).toBe(5)

      // 归档非当前、非运行中的冷会话 s6：立即退订
      workspace.applyMetadata('s6', { archived: true })
      expect(activeQueues.has('s6')).toBe(false)
      expect(activeTodos.has('s6')).toBe(false)
      expect(activeOutputs.has('s6')).toBe(false)

      holdRun.resolve()
      await running
    } finally {
      chat.dispose()
      workspace.dispose()
    }
  })

  it('workspace.applyCatalog() 目录未变化时跳过 structuredClone 且保持原 Session 引用与 store 快照', async () => {
    const app = applicationFixture()
    const workspace = createWorkspace(app.services.foundation.persistence, app.services.session, key => key)
    await workspace.hydrate()
    try {
      const hosts = Array.from({ length: 120 }, (_, index) =>
        hostSession(`s-${index}`, {
          title: `Session ${index}`,
          updatedAt: 1000 + index,
          pinned: index % 10 === 0,
          contextUsage: { activeContextTokens: index * 100, modelContextWindow: 200_000 },
          readState: { lastTurnEnd: { at: 1000 + index, reason: 'done' }, readAt: 1000 + index, markedUnread: false },
          dataSourceSelections: index % 5 === 0 ? [{ sourceId: 'ds-1', categoryIds: ['cat-a'] }] : [],
        }),
      )
      workspace.applyCatalog({ ready: true, sessions: hosts, sideChats: [] })
      const beforeState = workspace.store.getState()
      const beforeSessions = new Map(beforeState.sessions)

      const cloneSpy = vi.spyOn(globalThis, 'structuredClone')
      const subscriber = vi.fn()
      const unsub = workspace.store.subscribe(subscriber)
      try {
        // 推送内容完全等价的新 HostSession 对象数组
        const sameCatalog = hosts.map(host => ({
          ...host,
          contextUsage: host.contextUsage ? { ...host.contextUsage } : null,
          readState: host.readState
            ? { ...host.readState, lastTurnEnd: host.readState.lastTurnEnd ? { ...host.readState.lastTurnEnd } : null }
            : undefined,
          dataSourceSelections: host.dataSourceSelections.map(sel => ({ ...sel, categoryIds: sel.categoryIds ? [...sel.categoryIds] : undefined })),
        }))
        workspace.applyCatalog({ ready: true, sessions: sameCatalog, sideChats: [] })

        expect(cloneSpy).not.toHaveBeenCalled()
        expect(subscriber).not.toHaveBeenCalled()
        expect(workspace.store.getState()).toBe(beforeState)
        for (const [id, session] of beforeSessions) {
          expect(workspace.store.getState().sessions.get(id)).toBe(session)
        }

        // 只改其中 1 个会话的 title：仅对这 1 个会话执行 structuredClone，其余 119 个保持原引用
        const oneChanged = sameCatalog.map((host, index) => (index === 42 ? { ...host, title: 'Renamed 42' } : host))
        workspace.applyCatalog({ ready: true, sessions: oneChanged, sideChats: [] })

        expect(cloneSpy).toHaveBeenCalledTimes(1)
        expect(workspace.store.getState().sessions.get('s-42')?.title).toBe('Renamed 42')
        for (const [id, session] of beforeSessions) {
          if (id === 's-42') expect(workspace.store.getState().sessions.get(id)).not.toBe(session)
          else expect(workspace.store.getState().sessions.get(id)).toBe(session)
        }
      } finally {
        unsub()
      }
    } finally {
      workspace.dispose()
    }
  })

  it('application.ts 对无关 chat/workspace 变更不触发全目录 JSON.stringify 扫描', async () => {
    const f = applicationFixture()
    const enforce = vi.fn(async () => {})
    f.services.worktreeSettings = {
      get: vi.fn(async () => ({ autoCleanupEnabled: true, maxCount: 20, maxAgeDays: 7 })),
      set: vi.fn(async () => {}),
      enforce,
      list: vi.fn(async () => []),
      cleanup: vi.fn(async () => ({ removed: [], failed: [] })),
      inspect: vi.fn(async () => ({ available: false })),
      restore: vi.fn(async () => ({ ok: false })),
    } as never
    const app = createApplication(f.services)
    try {
      f.events.sessions.emit({ ready: true, sessions: [hostSession('a'), hostSession('b')], sideChats: [] })
      await app.ready
      const setRunningSpy = vi.spyOn(app.agentView, 'setRunningSessions')
      const stringifySpy = vi.spyOn(JSON, 'stringify')
      enforce.mockClear()

      // 无关字段变更（todos / non-worktree title 更新）：既不触碰 agentView.setRunningSessions，也不触发 worktreeSettings JSON.stringify
      app.chat.store.setState(state => ({
        ...state,
        sessions: new Map(state.sessions).set('a', {
          ...(state.sessions.get('a') ?? { history: 'loaded', todos: [], historyError: null, running: false, stopping: false, runError: null, queue: { running: false, items: [] } }),
          todos: [{ id: '1', content: 'todo', status: 'in_progress' } as ChatTodo],
        }),
      }))
      app.workspace.applyMetadata('b', { title: 'Updated B' })

      expect(setRunningSpy).not.toHaveBeenCalled()
      expect(stringifySpy).not.toHaveBeenCalled()
      expect(enforce).not.toHaveBeenCalled()
    } finally {
      app.dispose()
    }
  })
})
