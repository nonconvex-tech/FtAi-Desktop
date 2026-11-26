// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { useComposerSuggestions } from '@/composables/react/useComposerSuggestions'
import type { ComposerEditor } from '@/lib/composer-editor'
import { hostCommandAllowed, hostCommandName } from '@/lib/slash-command'
import { skillScopeKey } from '@/lib/skill-presentation'
import { composerSkill } from '@/services/rust/composer-skills'
import type { CommandService } from '@/services/command.service'
import { createHostCommands } from '@/stores/react/host-commands'
import { createInteractions } from '@/stores/react/interactions'
import type { CommandDescriptor, CommandExecution } from '@/types/host/commands'
import { applicationFixture, deferred, hostSession, question } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// ---- 提问 ----

function interactionsWithNoRun() {
  const f = applicationFixture()
  const interactions = createInteractions(f.services.chat, {
    routingReady: () => true,
    permissionMode: () => undefined,
    attachQuestion: () => false,
    awaitsRun: () => false,
    resolveQuestion: vi.fn(),
    notifyApproval: () => Promise.resolve(),
  })
  interactions.connect()
  return { f, interactions }
}

it('插件发起的提问没有流式消息可挂时留在浮层，等用户回答', async () => {
  const { f, interactions } = interactionsWithNoRun()
  f.events.interaction.emit({ ...question('asked', 's1'), standalone: true })
  await settleRender()
  expect(f.services.chat.answerQuestion).not.toHaveBeenCalled()
  expect(interactions.store.getState().requests.map(item => item.id)).toEqual(['asked'])
  await interactions.answer('asked', { q: ['A'] })
  expect(f.services.chat.answerQuestion).toHaveBeenCalledWith('asked', { q: ['A'] })
  interactions.dispose()
})

it('模型的提问挂不上时照旧按未答关闭', async () => {
  const { f, interactions } = interactionsWithNoRun()
  f.events.interaction.emit(question('asked', 's1'))
  await settleRender()
  expect(f.services.chat.answerQuestion).toHaveBeenCalledWith('asked', null)
  interactions.dispose()
})

it('插件的提问四分钟没人答时按关掉', async () => {
  vi.useFakeTimers()
  const { f, interactions } = interactionsWithNoRun()
  f.events.interaction.emit({ ...question('asked', 's1'), standalone: true })
  await vi.advanceTimersByTimeAsync(240_000)
  expect(f.services.chat.answerQuestion).toHaveBeenCalledWith('asked', null)
  interactions.dispose()
})

// ---- 命令名 ----

it('宿主命令让位给核心命令与界面插件的命令', () => {
  expect(hostCommandAllowed('echo', [])).toBe(true)
  for (const name of ['goal', 'compact', 'mcp', 'init']) expect(hostCommandAllowed(name, [])).toBe(false)
  expect(hostCommandAllowed('recap', ['/Recap'])).toBe(false)
  expect(hostCommandName('/echo')).toBe('echo')
  expect(hostCommandName('/echo  a b')).toBe('echo')
  for (const line of ['echo', '/Echo', '/1a', '/echo/x', ' /echo']) expect(hostCommandName(line)).toBeNull()
})

// ---- 命令表的投影 ----

const command = (name: string, more: Partial<CommandDescriptor> = {}): CommandDescriptor => ({ name, description: `${name} description`, ...more })
const success = (text?: string): CommandExecution => ({ commandId: 'cmd-1', result: { kind: 'success', ...text === undefined ? {} : { text } } })

function commandService(commands: readonly CommandDescriptor[]) {
  let changed: (() => void) | undefined
  const service = {
    list: vi.fn<CommandService['list']>(async () => commands),
    execute: vi.fn<CommandService['execute']>(async () => success()),
    onChanged: vi.fn<CommandService['onChanged']>((handler) => { changed = handler; return () => { changed = undefined } }),
  }
  return { service, emitChanged: () => changed?.() }
}

it('每个会话读一份，命令表变了重读，读失败时留着上一份，晚到的旧结果不盖新的', async () => {
  const { service, emitChanged } = commandService([command('echo')])
  const commands = createHostCommands(service)
  commands.connect()
  await commands.load('a')
  expect(commands.store.getState().sessions.get('a')?.map(item => item.name)).toEqual(['echo'])

  service.list.mockResolvedValueOnce([command('echo'), command('later')])
  emitChanged()
  await settleRender()
  expect(commands.store.getState().sessions.get('a')?.map(item => item.name)).toEqual(['echo', 'later'])

  service.list.mockRejectedValueOnce(new Error('gone'))
  await commands.load('a')
  expect(commands.store.getState().sessions.get('a')?.map(item => item.name)).toEqual(['echo', 'later'])

  const slow = deferred<readonly CommandDescriptor[]>()
  service.list.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([command('new')])
  const first = commands.load('a')
  await commands.load('a')
  slow.resolve([command('old')])
  await first
  expect(commands.store.getState().sessions.get('a')?.map(item => item.name)).toEqual(['new'])

  commands.releaseSession('a')
  expect(commands.store.getState().sessions.has('a')).toBe(false)
  commands.dispose()
  emitChanged()
  expect(service.onChanged).toHaveBeenCalledTimes(1)
})

it('没有接服务时是空的（宿主不提供命令表的组合）', async () => {
  const commands = createHostCommands()
  commands.connect()
  await commands.load('a')
  expect(commands.store.getState().sessions.size).toBe(0)
  await expect(commands.execute('a', '/echo')).resolves.toBeNull()
})

// ---- 输入框 ----

async function composer(commands: readonly CommandDescriptor[]) {
  const f0 = applicationFixture(), { service } = commandService(commands)
  Object.assign(f0.services, { hostCommands: service })
  const f = await renderFixture(f0)
  cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  f.app.workspace.selectSession('a')
  await f.app.composer.ensureConnected()
  await f.app.chat.ensureHistory('a')
  // 发送门禁要等浏览器执行器就绪
  await act(async () => f.app.browserRuntime.setLayer(document.createElement('div')))
  await vi.waitFor(() => expect(f.app.browserTools.store.getState().executorReady).toBe(true))
  let state!: ReturnType<typeof useComposerSuggestions>
  let cursor = 0
  const editor = { editorSelection: () => ({ start: cursor, end: cursor }), focusTextareaAt: vi.fn() } as unknown as ComposerEditor
  function Probe() {
    state = useComposerSuggestions(f.app.workspace.getSession('a')!, '/repo', editor, false, () => {}, f.features)
    return null
  }
  await f.render(h(Probe))
  await settleRender()
  return {
    ...f,
    service,
    get state() { return state },
    async type(text: string, at = text.length) {
      await act(async () => { f.app.composer.setText('a', text); cursor = at })
      await act(async () => state.sync())
    },
    hosted: () => state.items.filter(item => item.id.startsWith('host:')),
    draft: () => f.app.workspace.drafts.get('a').draft,
    notice: () => f.app.foundation.notices.store.getState().notice,
  }
}

it('宿主命令并进斜杠建议：按输入过滤，核心与界面插件同名的不列', async () => {
  const f = await composer([command('echo'), command('deploy', { description: 'Ship it' }), command('compact'), command('recap')])
  const slash = { id: 'recap', name: '/recap' as const, title: () => 'Recap', description: () => 'From the plugin', available: () => true, run: async () => true }
  await act(async () => { f.registry.register({ id: 'team', name: () => 'Team', description: () => '', slashCommands: [slash] } as never, 'team') })
  await f.type('/')
  expect(f.hosted().map(item => item.label)).toEqual(['/echo', '/deploy'])
  expect(f.hosted()[1]!.description).toBe('Ship it')
  expect(f.hosted()[0]!.kind).toBe('command')
  await f.type('/ship')
  expect(f.hosted().map(item => item.label)).toEqual(['/deploy'])
  await f.type('/nothing')
  expect(f.hosted()).toEqual([])
})

it('宿主命令只在草稿开头列出：整行才是一条命令', async () => {
  const f = await composer([command('echo')])
  await f.type('hello /e')
  expect(f.state.open).toBe(true)
  expect(f.hosted()).toEqual([])
})

it('选中没有输入提示的命令就执行，成功后清掉草稿并显示结果', async () => {
  const f = await composer([command('echo')])
  f.service.execute.mockResolvedValueOnce(success('done it'))
  await f.type('/ec')
  await act(async () => { f.hosted()[0]!.apply() })
  await settleRender()
  expect(f.service.execute).toHaveBeenCalledWith('a', '/echo')
  expect(f.draft()).toBe('')
  expect(f.notice()).toMatchObject({ type: 'success', message: 'done it' })
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
})

it('有输入提示的命令先把命令名填进输入框，提交时带上用户写的原文', async () => {
  const f = await composer([command('echo', { input: { hint: 'what to echo' } })])
  await f.type('/ec')
  expect(f.hosted()[0]!.description).toBe('echo description · what to echo')
  await act(async () => { f.hosted()[0]!.apply() })
  expect(f.draft()).toBe('/echo ')
  expect(f.service.execute).not.toHaveBeenCalled()

  await act(async () => { f.app.composer.setText('a', '/echo  hello there') })
  await act(async () => { expect(await f.app.sending.submit('a')).toBe(true) })
  expect(f.service.execute).toHaveBeenCalledWith('a', '/echo  hello there')
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.draft()).toBe('')
})

it('命令给出错误或失败时留着草稿并提示；不是表里的命令交回发送层', async () => {
  const f = await composer([command('echo')])
  f.service.execute.mockResolvedValueOnce({ commandId: 'c', result: { kind: 'error', text: 'no way' } })
  await act(async () => { f.app.composer.setText('a', '/echo x') })
  await act(async () => { expect(await f.app.sending.submit('a')).toBe(false) })
  expect(f.notice()).toMatchObject({ type: 'error', message: 'no way' })
  expect(f.draft()).toBe('/echo x')

  f.service.execute.mockRejectedValueOnce(new Error('COMMAND_FAILED'))
  await act(async () => { expect(await f.app.sending.submit('a')).toBe(false) })
  expect(f.notice()).toMatchObject({ type: 'error', message: '命令 /echo 执行失败' })
  expect(f.draft()).toBe('/echo x')
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()

  f.service.execute.mockClear()
  await act(async () => { f.app.composer.setText('a', '/not-a-command x') })
  // null 交回发送层当普通消息：表里没有的、核心命令的名字都不进宿主
  await act(async () => {
    expect(await f.app.sending.executeHostCommand('a', '/not-a-command x')).toBeNull()
    expect(await f.app.sending.executeHostCommand('a', '/compact')).toBeNull()
    expect(await f.app.sending.executeHostCommand('a', 'plain text')).toBeNull()
  })
  expect(f.service.execute).not.toHaveBeenCalled()
  // 宿主那边刚撤销：同样交回
  f.service.execute.mockResolvedValueOnce(null)
  await act(async () => { expect(await f.app.sending.executeHostCommand('a', '/echo')).toBeNull() })
})

// ---- 插件注册的 Skill ----

it('插件注册的 Skill 在斜杠菜单里能落成 chip，标记为插件', () => {
  const skill = composerSkill('/repo', { name: 'plug', description: 'd', path: 'plugin:probe/plug', source: 'plugin' })
  expect(skill?.scope).toBe('plugin')
  expect(skill?.path).toBe('plugin:probe/plug')
  expect(skillScopeKey('plugin')).toBe('chat.composer.pluginSkill')
})
