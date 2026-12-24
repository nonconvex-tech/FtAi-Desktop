// @vitest-environment jsdom
import { act, createElement as h, Profiler, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { createShell } from '@/stores/react/shell'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { AppShell } from '@/components/react/AppShell'
import type { AutomationServices } from '@/stores/react/automations'
import { hostSession } from './helpers/react-application'
import { scheduledTask } from './helpers/react-automations'
import { workbenchFixture } from './helpers/react-workbench'
import './helpers/no-layout'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/platform-info', () => ({ isMac: true, isWindows: false }))

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const fn of cleanups.splice(0)) await fn()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

async function shellFixture() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {}
  }))
  const observers = new Set<object>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {
        observers.add(this)
      }
      unobserve() {}
      disconnect() {
        observers.delete(this)
      }
    }
  )
  vi.stubGlobal('CSS', { escape: (value: string) => value })

  const rect = (x: number, y: number, width: number, height: number) => ({
    x,
    y,
    left: x,
    top: y,
    width,
    height,
    right: x + width,
    bottom: y + height,
    toJSON() {}
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
    this: HTMLElement
  ) {
    if (this.closest('[hidden]')) return rect(0, 0, 0, 0)
    return this.classList.contains('react-panel-workspace')
      ? rect(300, 44, 1140, 856)
      : rect(0, 0, 520, 600)
  })

  const f = workbenchFixture()
  const task = scheduledTask('task-1', { sessionId: 'scheduled', title: 'Daily check', prompt: 'check repo' })
  const automations: AutomationServices = {
    schedules: {
      catalog: vi.fn(async () => [task]),
      onChanged: vi.fn(() => () => {}),
      create: vi.fn(async () => task),
      update: vi.fn(async () => task),
      pause: vi.fn(async () => {}),
      resume: vi.fn(async () => {}),
      trigger: vi.fn(async () => {}),
      remove: vi.fn(async () => {}),
      transfer: vi.fn(async () => {}),
      history: vi.fn(async () => ({ records: [] })),
      deliveryOutcome: vi.fn(async () => 'completed' as const)
    },
    session: f.services.session,
    tracking: {
      trackScheduleCreate: vi.fn(),
      trackScheduleUpdate: vi.fn(),
      trackScheduleToggle: vi.fn(),
      trackScheduleRunNow: vi.fn(),
      trackScheduleDelete: vi.fn()
    }
  }
  f.services.automations = automations
  f.services.sessionOperations.schedules = automations.schedules
  const listDir = vi.fn(async (_root: string, dir: string) => {
    if (dir === '/repo') {
      return [
        { name: 'src', path: '/repo/src', isDirectory: true },
        { name: 'README.md', path: '/repo/README.md', isDirectory: false }
      ]
    }
    if (dir === '/repo/src') {
      return [{ name: 'index.ts', path: '/repo/src/index.ts', isDirectory: false }]
    }
    return []
  })
  f.workbench.tree.listDir = listDir
  f.services.workbench = f.workbench
  f.services.content.files.read.mockResolvedValue({
    exists: true,
    isFile: true,
    isDirectory: false,
    tooLarge: false,
    sizeBytes: 120,
    text: Array.from({ length: 120 }, (_, i) => `export const line${i + 1} = ${i + 1}`).join('\n'),
    mimeType: 'text/typescript',
    base64: null
  })

  const app = createApplication(f.services)
  await app.ready
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('a', { title: 'Perf chat', cwd: '/repo' }), hostSession('scheduled')],
    sideChats: []
  })
  app.workspace.selectSession('a')
  app.workspace.updateMessages('a', () => [
    {
      id: 'm1',
      sessionId: 'a',
      role: 'assistant',
      content: 'Initial response with `code`',
      createdAt: 1,
      status: 'done'
    }
  ])

  const registry = createFeatureRegistry()
  const features = createFeatureHost(registry, app)
  const shell = createShell(app, features)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  let commits = 0
  const onRender = () => {
    commits += 1
  }

  await act(async () => {
    root.render(
      h(
        StrictMode,
        null,
        h(
          ApplicationProvider,
          { application: app },
          h(
            CoreMessagesProvider,
            { messages: app.foundation.messages },
            h(
              TooltipProvider,
              null,
              h(
                Profiler,
                { id: 'shell', onRender },
                h(AppShell, { application: app, features, shell })
              )
            )
          )
        )
      )
    )
  })
  await act(async () => {
    shell.panels.setSize(1140, 856, 300, 44)
  })

  cleanups.push(async () => {
    await act(async () => root.unmount())
    shell.dispose()
    features.dispose()
    registry.dispose()
    app.dispose()
    element.remove()
    expect(observers.size).toBe(0)
  })

  return {
    ...f,
    app,
    features,
    registry,
    shell,
    element,
    listDir,
    resetCommits: () => {
      commits = 0
    },
    getCommits: () => commits
  }
}

it('文件树 reveal 对已加载目录保持幂等，不重复请求 listDir', async () => {
  const f = await shellFixture()
  const tree = f.app.workbench.tree('/repo')
  tree.setVisible(true)

  await tree.reveal('/repo/src/index.ts')
  const callsAfterFirst = f.listDir.mock.calls.length
  expect(callsAfterFirst).toBeGreaterThanOrEqual(2)

  // 再次 reveal 同一路径（例如切视图返回或重复点开文件）：已缓存目录不重复发 IPC
  await tree.reveal('/repo/src/index.ts')
  expect(f.listDir.mock.calls.length).toBe(callsAfterFirst)
})
