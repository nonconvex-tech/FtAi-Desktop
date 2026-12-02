// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { hostCommandAllowed, hostCommandName } from '@/lib/slash-command'
import { skillScopeKey } from '@/lib/skill-presentation'
import { composerSkill } from '@/services/rust/composer-skills'
import { createHostCommands } from '@/stores/react/host-commands'
import { createInteractions } from '@/stores/react/interactions'
import { applicationFixture, question } from './helpers/react-application'
import { settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

afterEach(() => {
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

it('没有接服务时是空的（宿主不提供命令表的组合）', async () => {
  const commands = createHostCommands()
  commands.connect()
  await commands.load('a')
  expect(commands.store.getState().sessions.size).toBe(0)
  await expect(commands.execute('a', '/echo')).resolves.toBeNull()
})

// ---- 插件注册的 Skill ----

it('插件注册的 Skill 在斜杠菜单里能落成 chip，标记为插件', () => {
  const skill = composerSkill('/repo', { name: 'plug', description: 'd', path: 'plugin:probe/plug', source: 'plugin' })
  expect(skill?.scope).toBe('plugin')
  expect(skill?.path).toBe('plugin:probe/plug')
  expect(skillScopeKey('plugin')).toBe('chat.composer.pluginSkill')
})
