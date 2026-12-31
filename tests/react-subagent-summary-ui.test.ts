// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { createStore } from 'zustand/vanilla'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ShellProvider } from '@/composables/react/useShell'
import { ChatFeatures } from '@/components/react/chat/context'
import { ChatSummaryCard } from '@/components/react/chat/ChatSummary'
import { SendControls } from '@/components/react/chat/SendControls'
import { ActiveSubAgents } from '@/components/react/chat/SubAgent'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { createSubAgents } from '@/stores/react/sub-agents'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { FeatureHost } from '@/stores/react/feature-host'
import type { MessageScope } from '@/i18n/react'
import type { BackgroundState, SubAgentService, SubAgentStatus } from '@/services/sub-agent.service'
import type { Message, Session } from '@/types'
import { NO_DRAFT } from '@/stores/react/workspace'

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

const MESSAGES: Record<string, string> = {
  'chat.summary.label': '对话摘要',
  'chat.summary.subAgents': '子 Agent',
  'chat.summary.backgroundCommands': '后台命令',
  'chat.summary.stopAllCommands': '停止全部命令',
  'chat.summary.stopCommand': '停止命令',
  'chat.summary.commandRunning': '运行中',
  'chat.summary.outputs': '产出',
  'chat.summary.showAll': '查看全部',
  'chat.summary.showLess': '收起',
  'chat.subAgent.openSession': '查看子 Agent',
  'chat.subAgent.status.running': '运行中',
  'chat.subAgent.status.completed': '已完成',
  'chat.subAgent.status.failed': '失败',
  'chat.subAgent.status.stopped': '已停止',
  'chat.subAgent.batch.title': '子 Agent',
  'chat.subAgent.batch.progress': '{done}/{total}',
  'chat.subAgent.batch.continues': '完成后自动继续',
  'chat.subAgent.batch.pausedByUser': '主会话已停止，结果将保留',
  'chat.subAgent.batch.pausedByQuota': '额度不足，已暂停继续',
  'chat.subAgent.actions.more': '更多操作',
  'chat.subAgent.actions.stop': '停止',
  'chat.subAgent.actions.stopAll': '停止所有子 Agent',
  'chat.subAgent.actions.resume': '继续',
  'chat.subAgent.actions.resumeFailed': '恢复全部失败的子 Agent',
  'chat.subAgent.actions.open': '查看对话',
  'chat.composer.stop': '停止',
  'chat.composer.send': '发送',
  'sidePanel.tabs.subAgent': '子 Agent',
}

function makeMessagesScope(): MessageScope {
  return {
    subscribe: () => () => {},
    getSnapshot: () => 0,
    locale: () => 'zh-CN',
    t: (key: string, params?: Record<string, unknown>) => {
      let text = MESSAGES[key] ?? key
      if (params) {
        for (const [k, v] of Object.entries(params)) text = text.replace(`{${k}}`, String(v))
      }
      return text
    },
    n: (value: number) => String(value),
  } as unknown as MessageScope
}

function makeHarness(options: {
  session: Session
  running?: boolean
  messages?: Message[]
  statuses?: Record<string, SubAgentStatus>
  background?: BackgroundState
}) {
  const session = options.session
  const messagesMap = new Map<string, Message[]>([[session.id, options.messages ?? []]])
  const sessionsMap = new Map<string, Session>([[session.id, session]])
  const workspaceStore = createStore(() => ({
    currentSessionId: session.id,
    sessions: sessionsMap,
    projects: [],
    ready: true,
    models: { providers: [{ name: 'ftai', models: [{ id: 'm1' }] }] },
    selection: null,
    deviceModels: new Map(),
    scheduledSessionIds: new Set<string>(),
    queueModeEnabled: false,
    blockedProjects: new Set<string>(),
    operatingSessionIds: new Set<string>(),
    settingUpWorktreeIds: new Set<string>(),
  }))
  const messagesStore = createStore(() => ({ messages: messagesMap }))
  const draftsStore = createStore(() => ({ drafts: new Map([[session.id, NO_DRAFT]]) }))
  const workspace = {
    store: workspaceStore,
    messages: { store: messagesStore, get: (id: string) => messagesMap.get(id) ?? [] },
    drafts: { store: draftsStore },
    commitModel: async () => true,
  }

  let pushBg: ((next: BackgroundState) => void) | undefined
  const stopSpy = vi.fn(async () => true)
  const stopAllSpy = vi.fn(async () => ['c-run'])
  const resumeSpy = vi.fn(async () => [{ sessionId: 'c-fail', status: 'resumed' as const }])
  const killJobSpy = vi.fn(async () => {})
  const killAllJobsSpy = vi.fn(async () => 2)
  const watchBackgroundSpy = vi.fn((_id: string, handler: (state: BackgroundState) => void) => {
    pushBg = handler
    handler(options.background ?? { autoWakePaused: null, runningJobs: [] })
    return () => {}
  })

  const service: SubAgentService = {
    watchStatus: (id, handler) => {
      handler(options.statuses?.[id] ?? 'running')
      return () => {}
    },
    watchSession: () => () => {},
    watchBackground: watchBackgroundSpy,
    stop: stopSpy,
    stopAll: stopAllSpy,
    resume: resumeSpy,
    killJob: killJobSpy,
    killAllJobs: killAllJobsSpy,
  }
  const subAgents = createSubAgents(workspace as never, service, () => session.id)
  const stopSessionSpy = vi.fn()

  const chatStore = createStore(() => ({
    followingEnabled: true,
    sessions: new Map([[session.id, { running: !!options.running, stopping: false, queue: { running: false, items: [] }, todos: [] }]]),
  }))

  const application = {
    store: createStore(() => ({ phase: 'ready' })),
    identity: createStore(() => ({ models: { providers: [{ name: 'ftai', models: [{ id: 'm1' }] }] } })),
    remoteDevices: { store: createStore(() => ({ devices: new Map() })) },
    browserTools: { store: createStore(() => ({ executorReady: true })) },
    workspace,
    chat: { store: chatStore },
    sending: {
      store: createStore(() => ({ sessions: new Map() })),
      status: () => options.running ? 'running' : 'empty',
      noModels: () => false,
      onStatusChange: () => () => {},
      onAvailabilityChange: () => () => {},
      stop: stopSessionSpy,
    },
    composer: { hasPayload: () => false, requestSubmit: vi.fn() },
    subAgents,
    content: { artifacts: vi.fn(async () => []), previewFile: vi.fn() },
    foundation: { notices: { showNotice: vi.fn() } },
    relatedSessionIds: (id: string) => [id],
    browserRuntime: { showPanel: vi.fn() },
    sideChats: { hide: vi.fn() },
  } as unknown as ReactApplication

  const shell = {
    chatSummary: {
      store: createStore(() => ({ open: true, peek: false, wide: true })),
      changedFiles: vi.fn(async () => null),
      closePeek: vi.fn(),
    },
    windowChrome: { store: createStore(() => ({ focused: true })) },
    panels: { activate: vi.fn(), openFile: vi.fn(), openReview: vi.fn() },
  } as unknown as ReactShell

  const host = {
    registry: { store: createStore(() => ({ registrations: [] })) },
  } as unknown as FeatureHost

  return {
    application,
    shell,
    host,
    spies: { stopSpy, stopAllSpy, resumeSpy, killJobSpy, killAllJobsSpy, watchBackgroundSpy, stopSessionSpy },
    pushBackground(next: BackgroundState) {
      pushBg?.(next)
    },
  }
}

async function mount(node: ReturnType<typeof h>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  await act(async () => { root.render(node) })
  cleanups.push(async () => { await act(async () => root.unmount()); element.remove() })
  return element
}

describe('Subagent 与后台命令现代 UI 隔离与交互', () => {
  it('普通无子 Agent 运行态对话：主停止按钮保持原样单按钮、不建后台流订阅、摘要卡零占位', async () => {
    const session = { id: 'plain-1', title: '普通对话', archived: false } as Session
    const harness = makeHarness({ session, running: true })
    const messages = makeMessagesScope()

    const sendEl = await mount(
      h(CoreMessagesProvider, { messages },
        h(ApplicationProvider, { application: harness.application },
          h(TooltipProvider, null, h(SendControls, { sessionId: session.id }))))
    )
    // SendControls 只渲染唯一主停止按钮，无分体下拉，且完全不订阅 watchBackground
    const buttons = sendEl.querySelectorAll('button')
    expect(buttons.length).toBe(1)
    expect(buttons[0]!.getAttribute('aria-label')).toBe('停止')
    expect(harness.spies.watchBackgroundSpy).not.toHaveBeenCalled()
    await act(async () => { buttons[0]!.click() })
    expect(harness.spies.stopSessionSpy).toHaveBeenCalledWith('plain-1')

    const summaryEl = await mount(
      h(CoreMessagesProvider, { messages },
        h(ApplicationProvider, { application: harness.application },
          h(ShellProvider, { shell: harness.shell },
            h(ChatFeatures, { host: harness.host },
              h(TooltipProvider, null, h(ChatSummaryCard, { session }))))))
    )
    expect(summaryEl.querySelector('[data-subagent-summary-row]')).toBeNull()
    expect(summaryEl.querySelector('[data-background-job-row]')).toBeNull()
    expect(summaryEl.textContent).not.toContain('子 Agent')
    expect(summaryEl.textContent).not.toContain('后台命令')
  })

  it('摘要栏子 Agent 区块：4 态清晰、头部批量停与恢复失败可用、单行菜单仅出现在可操作行且不嵌套', async () => {
    const session = { id: 'chat-agents', title: '多 Agent 对话', archived: false } as Session
    const msg = {
      id: 'm1',
      role: 'assistant',
      blocks: [
        { type: 'subagent', sessionId: 'c-run', label: '代码审计' },
        { type: 'subagent', sessionId: 'c-fail', label: '额度失败任务' },
        { type: 'subagent', sessionId: 'c-done', label: '已完成任务' },
      ],
    } as unknown as Message
    const harness = makeHarness({
      session,
      messages: [msg],
      statuses: { 'c-run': 'running', 'c-fail': 'failed', 'c-done': 'completed' },
    })
    const messages = makeMessagesScope()

    const el = await mount(
      h(CoreMessagesProvider, { messages },
        h(ApplicationProvider, { application: harness.application },
          h(ShellProvider, { shell: harness.shell },
            h(ChatFeatures, { host: harness.host },
              h(TooltipProvider, null, h(ChatSummaryCard, { session }))))))
    )

    // 头部批量「停止所有子 Agent」与「恢复全部失败」按钮
    const stopAllBtn = el.querySelector<HTMLButtonElement>('[data-summary-stop-all-subagents]')
    const resumeFailedBtn = el.querySelector<HTMLButtonElement>('[data-summary-resume-failed-subagents]')
    expect(stopAllBtn).not.toBeNull()
    expect(resumeFailedBtn).not.toBeNull()

    await act(async () => { stopAllBtn!.click() })
    expect(harness.spies.stopAllSpy).toHaveBeenCalledWith('chat-agents')

    await act(async () => { resumeFailedBtn!.click() })
    expect(harness.spies.resumeSpy).toHaveBeenCalledWith('chat-agents', ['c-fail'], undefined)

    // 运行中与失败行带独立非嵌套的 `…` 菜单按钮；已完成行不带空 `…` 按钮
    const runMenuBtn = el.querySelector<HTMLButtonElement>('[data-subagent-row-menu="c-run"]')
    const failMenuBtn = el.querySelector<HTMLButtonElement>('[data-subagent-row-menu="c-fail"]')
    const doneMenuBtn = el.querySelector<HTMLButtonElement>('[data-subagent-row-menu="c-done"]')
    expect(runMenuBtn).not.toBeNull()
    expect(failMenuBtn).not.toBeNull()
    expect(doneMenuBtn).toBeNull()
    expect(runMenuBtn!.parentElement?.closest('button') ?? null).toBeNull()
  })

  it('摘要栏后台命令区块：只展示运行中命令、单行停止只停该条、结束后区块立即消失', async () => {
    const session = { id: 'chat-jobs', title: '带命令对话', archived: false } as Session
    const harness = makeHarness({
      session,
      background: {
        autoWakePaused: null,
        runningJobs: [
          { id: 'bash-1', kind: 'bash', label: 'zsh -lc "pnpm dev"', startedAt: 10 },
          { id: 'bash-2', kind: 'bash', label: 'cargo test', startedAt: 20 },
        ],
      },
    })
    const messages = makeMessagesScope()

    const el = await mount(
      h(CoreMessagesProvider, { messages },
        h(ApplicationProvider, { application: harness.application },
          h(ShellProvider, { shell: harness.shell },
            h(ChatFeatures, { host: harness.host },
              h(TooltipProvider, null, h(ChatSummaryCard, { session }))))))
    )

    expect(el.textContent).toContain('后台命令')
    expect(el.textContent).toContain('pnpm dev')
    expect(el.querySelectorAll('[data-background-job-row]').length).toBe(2)

    // 点第一条的停止按钮只停 bash-1
    const stopOne = el.querySelector<HTMLButtonElement>('[data-background-job-stop="bash-1"]')
    expect(stopOne).not.toBeNull()
    await act(async () => { stopOne!.click() })
    expect(harness.spies.killJobSpy).toHaveBeenCalledWith('chat-jobs', 'bash-1')

    // 点头部停止全部命令
    const stopAll = el.querySelector<HTMLButtonElement>('[data-summary-stop-all-jobs]')
    expect(stopAll).not.toBeNull()
    await act(async () => { stopAll!.click() })
    expect(harness.spies.killAllJobsSpy).toHaveBeenCalledWith('chat-jobs')

    // 所有后台命令结束后区块立即消失，不永久占位
    await act(async () => {
      harness.pushBackground({ autoWakePaused: null, runningJobs: [] })
    })
    expect(el.querySelector('[data-background-job-row]')).toBeNull()
    expect(el.textContent).not.toContain('后台命令')
  })

  it('子 Agent 状态行：主会话停止后如实显示状态文案，且右侧提供一键停止所有子 Agent 图标按钮', async () => {
    const session = { id: 'chat-bar', title: '测试', cwd: '/repo', archived: false } as Session
    const harness = makeHarness({
      session,
      messages: [{ id: 'm', sessionId: 'chat-bar', role: 'assistant', status: 'done', createdAt: 1, content: '', blocks: [{ type: 'subagent', sessionId: 'c1', label: '子任务 1' }] } as Message],
      background: { autoWakePaused: 'user', runningJobs: [] },
    })

    const el = await mount(
      h(CoreMessagesProvider, { messages: makeMessagesScope() },
        h(ApplicationProvider, { application: harness.application },
          h(ShellProvider, { shell: harness.shell },
            h(TooltipProvider, null, h(ActiveSubAgents, { sessionId: 'chat-bar' })))))
    )

    expect(el.textContent).toContain('主会话已停止，结果将保留')
    const stopAllBar = el.querySelector<HTMLButtonElement>('[data-subagent-stop-all-bar]')
    expect(stopAllBar).not.toBeNull()
    expect(stopAllBar!.parentElement?.closest('button') ?? null).toBeNull()
    await act(async () => { stopAllBar!.click() })
    expect(harness.spies.stopAllSpy).toHaveBeenCalledWith('chat-bar')
  })
})
