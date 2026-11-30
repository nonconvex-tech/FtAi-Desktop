// @vitest-environment jsdom
import { act, createElement, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApplication } from '@/stores/react/application'
import { createFeatureRegistry } from '@/stores/react/features'
import { createFeatureHost } from '@/stores/react/feature-host'
import { ApplicationProvider } from '@/composables/react/useApplication'
import { CoreMessagesProvider } from '@/composables/react/useCoreMessages'
import { ChatFeatures } from '@/components/react/chat/context'
import { MessageList } from '@/components/react/chat/MessageList'
import { TooltipProvider } from '@/components/react/ui/Tooltip'
import { serializeSkillEditorToken } from '@/lib/markdown-links'
import {
  ensureInlineSkillGestures,
  findSkillGestures,
  inlineSkillGestures,
  resolveMessageSkills,
  skillGesturesToEditorTokens,
} from '@/lib/skill-gestures'
import { chatTurnId } from '@/services/chat.service'
import { applicationFixture, hostSession } from './helpers/react-application'
import type { ChatSkill, Message, Skill } from '@/types'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const disposers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  vi.unstubAllGlobals()
})

const VIDEO_PATH = '/Users/demo/.ftai/skills/finance-motion-video/SKILL.md'
const CREATOR_PATH = '/app/skills/.system/skill-creator/SKILL.md'

const VIDEO_SKILL: Skill = {
  id: VIDEO_PATH,
  name: 'finance-motion-video',
  configName: 'finance-motion-video',
  path: VIDEO_PATH,
  enabled: true,
  description: '生成 A 股板块分时资金曲线视频',
  scope: 'user',
}

const CREATOR_SKILL: Skill = {
  id: CREATOR_PATH,
  name: 'skill-creator',
  configName: 'skill-creator',
  path: CREATOR_PATH,
  enabled: true,
  description: 'Create or update skills',
  scope: 'system',
}

describe('lib/skill-gestures', () => {
  it('findSkillGestures 与 Rust 宿主边界规则一致，排除路径、分数与不完整前缀', () => {
    const sample = '/finance-motion-video 请看 /usr/bin 与 5/8 以及 /reviewer 和 /review'
    const matches = findSkillGestures(sample)
    expect(matches.map((item) => [item.name, sample.slice(item.start, item.end)])).toEqual([
      ['finance-motion-video', '/finance-motion-video'],
      ['reviewer', '/reviewer'],
      ['review', '/review'],
    ])
    expect(findSkillGestures('/UpperCase /bad_name /trailing- /-leading')).toEqual([])
  })

  it('inlineSkillGestures 按原位替换为带空白边界的 /<name>，清理孤立 token 且保留换行', () => {
    const token = serializeSkillEditorToken('finance-motion-video', VIDEO_PATH)
    const orphan = serializeSkillEditorToken('gone', '/skills/gone/SKILL.md')
    const skills: ChatSkill[] = [{ id: VIDEO_PATH, name: 'finance-motion-video', displayName: 'finance-motion-video', path: VIDEO_PATH }]
    expect(inlineSkillGestures(`帮我用${token}生成视频`, skills)).toBe('帮我用 /finance-motion-video 生成视频')
    expect(inlineSkillGestures(`${token} 生成视频`, skills)).toBe('/finance-motion-video 生成视频')
    expect(inlineSkillGestures(`${token}\n第一行`, skills)).toBe('/finance-motion-video\n第一行')
    expect(inlineSkillGestures(`查一下 ${orphan} 行情`, skills)).toBe('查一下 行情')
  })

  it('ensureInlineSkillGestures 仅在正文缺失已触发 Skill 时补到开头，兼容块级 Markdown', () => {
    const skills = [{ name: 'finance-motion-video' }]
    expect(ensureInlineSkillGestures('帮我用 /finance-motion-video 生成视频', skills)).toBe('帮我用 /finance-motion-video 生成视频')
    expect(ensureInlineSkillGestures('生成上个交易日视频', skills)).toBe('/finance-motion-video 生成上个交易日视频')
    expect(ensureInlineSkillGestures('', skills)).toBe('/finance-motion-video')
    expect(ensureInlineSkillGestures('- 第一条\n- 第二条', skills)).toBe('/finance-motion-video\n- 第一条\n- 第二条')
  })

  it('resolveMessageSkills 从实时目录补齐重载后缺失的路径、来源与本地化标题', () => {
    const t = (key: string) => (key === 'builtInSkills.skillCreator.title' ? '技能创建器' : key)
    const reloaded: ChatSkill[] = [
      { id: 'finance-motion-video', name: 'finance-motion-video', displayName: 'finance-motion-video', path: '' },
      { id: 'skill-creator', name: 'skill-creator', displayName: 'skill-creator', path: '' },
      { id: 'uninstalled', name: 'uninstalled', displayName: 'uninstalled', path: '' },
    ]
    const resolved = resolveMessageSkills(reloaded, [VIDEO_SKILL, CREATOR_SKILL], t)
    expect(resolved).toEqual([
      {
        name: 'finance-motion-video',
        displayName: 'finance-motion-video',
        path: VIDEO_PATH,
        scope: 'user',
        pluginId: undefined,
        description: '生成 A 股板块分时资金曲线视频',
      },
      {
        name: 'skill-creator',
        displayName: '技能创建器',
        path: CREATOR_PATH,
        scope: 'system',
        pluginId: undefined,
        description: 'builtInSkills.skillCreator.description',
      },
      {
        name: 'uninstalled',
        displayName: 'uninstalled',
        path: '',
        scope: undefined,
        pluginId: undefined,
        description: '',
      },
    ])
  })

  it('skillGesturesToEditorTokens 跳过代码块与行内代码，并保留已卸载 Skill 原文', () => {
    const resolved = [
      { name: 'finance-motion-video', displayName: 'finance-motion-video', path: VIDEO_PATH },
      { name: 'removed-skill', displayName: 'removed-skill', path: '' },
    ]
    const input = '用 /finance-motion-video 和 `/finance-motion-video` 再看 /removed-skill\n```\n/finance-motion-video\n```'
    const token = serializeSkillEditorToken('finance-motion-video', VIDEO_PATH)
    expect(skillGesturesToEditorTokens(input, resolved)).toBe(
      `用 ${token} 和 \`/finance-motion-video\` 再看 /removed-skill\n\`\`\`\n/finance-motion-video\n\`\`\``,
    )
  })
})

async function renderMessages(messages: Message[], catalog: Skill[] = [VIDEO_SKILL, CREATOR_SKILL]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('CSS', {})
  const f = applicationFixture()
  f.services.composer.chat.listSkills.mockResolvedValue(catalog)
  const app = createApplication(f.services)
  await app.ready
  await app.foundation.preferences.setLocale('zh-CN')
  app.browserRuntime.setLayer(document.createElement('div'))
  f.events.models.emit({
    providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }],
    defaultSelection: { providerName: 'p', model: 'm' },
  })
  f.events.sessions.emit({
    ready: true,
    sessions: [hostSession('a', { model: { providerName: 'p', model: 'm' } })],
    sideChats: [],
  })
  app.workspace.selectSession('a')
  await app.chat.ensureHistory('a')
  await app.composer.loadSkills('a', '/repo')
  app.workspace.updateMessages('a', () => messages)
  const registry = createFeatureRegistry()
  const features = createFeatureHost(registry, app)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  await act(async () =>
    root.render(
      createElement(
        StrictMode,
        null,
        createElement(
          ApplicationProvider,
          { application: app },
          createElement(
            CoreMessagesProvider,
            { messages: app.foundation.messages },
            createElement(TooltipProvider, null, createElement(ChatFeatures, { host: features }, createElement(MessageList))),
          ),
        ),
      ),
    ),
  )
  disposers.push(async () => {
    await act(async () => root.unmount())
    features.dispose()
    registry.dispose()
    app.dispose()
    element.remove()
  })
  return { ...f, app, element }
}

describe('用户消息气泡内联 Skill 渲染与交互', () => {
  it('Skill 在气泡内按原位渲染，不再浮在气泡顶部；支持纯 Skill、历史兜底、不误伤普通斜杠与助手正文', async () => {
    const messages: Message[] = [
      {
        id: 'u-inline',
        sessionId: 'a',
        role: 'user',
        content: '帮我用 /finance-motion-video 生成上个交易日视频，不要动 `/finance-motion-video` 和 /not-invoked',
        skills: [{ id: 'finance-motion-video', name: 'finance-motion-video', displayName: 'finance-motion-video', path: '' }],
        createdAt: 1,
        status: 'done',
        turnId: chatTurnId('a', 1),
      },
      {
        id: 'a-1',
        sessionId: 'a',
        role: 'assistant',
        content: '助手提到 /finance-motion-video 时只显示纯文本',
        createdAt: 2,
        status: 'done',
        turnId: chatTurnId('a', 1),
      },
      {
        id: 'u-only',
        sessionId: 'a',
        role: 'user',
        content: '/skill-creator',
        skills: [{ id: 'skill-creator', name: 'skill-creator', displayName: 'skill-creator', path: '' }],
        createdAt: 3,
        status: 'done',
        turnId: chatTurnId('a', 2),
      },
      {
        id: 'u-legacy',
        sessionId: 'a',
        role: 'user',
        content: '历史导入的纯正文',
        skills: [{ id: 'uninstalled-skill', name: 'uninstalled-skill', displayName: 'uninstalled-skill', path: '' }],
        createdAt: 4,
        status: 'done',
        turnId: chatTurnId('a', 3),
      },
    ]

    const f = await renderMessages(messages)
    const openFile = vi.fn(() => true)
    f.app.content.attachWorkspace({ file: openFile, review: () => false, browser: () => false })

    // 1. 句中行内 Skill 渲染在 .user-message-bubble 内部，气泡外没有任何 Skill chip。
    const inlineArticle = f.element.querySelector('[data-message-id="u-inline"]')!
    const inlineBubble = inlineArticle.querySelector('.user-message-bubble')!
    expect(inlineArticle.querySelectorAll('[data-skill-mention]')).toHaveLength(1)
    const chip = inlineBubble.querySelector<HTMLElement>('a.markdown-skill-mention[data-skill-mention="true"]')!
    expect(chip).not.toBeNull()
    expect(chip.textContent).toBe('finance-motion-video')
    expect(chip.dataset.skillPath).toBe(VIDEO_PATH)
    expect(chip.dataset.serialized).toBe(serializeSkillEditorToken('finance-motion-video', VIDEO_PATH))
    expect(chip.dataset.markdownTooltipDesc).toBe('生成 A 股板块分时资金曲线视频')
    expect(inlineBubble.querySelector('code')?.textContent).toBe('/finance-motion-video')
    expect(inlineBubble.textContent).toContain('/not-invoked')

    // 点击已解析出本地路径的行内 Skill，在侧边栏文件预览中打开 SKILL.md。
    await act(async () => {
      chip.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
    })
    expect(openFile).toHaveBeenCalledWith(VIDEO_PATH, 'a')

    // 2. 助手消息绝不渲染 Skill chip。
    const assistantArticle = f.element.querySelector('[data-message-id="a-1"]')!
    expect(assistantArticle.querySelectorAll('[data-skill-mention]')).toHaveLength(0)

    // 3. 纯 Skill 消息包裹在正常气泡里，并按目录补齐内置 Skill 本地化名称。
    const onlyBubble = f.element.querySelector('[data-message-id="u-only"] .user-message-bubble')!
    const creatorChip = onlyBubble.querySelector<HTMLElement>('a.markdown-skill-mention')!
    expect(creatorChip.textContent).toBe('技能创建器')
    expect(creatorChip.dataset.skillPath).toBe(CREATOR_PATH)

    // 4. 早期导入会话（正文无手势、且 Skill 已卸载）：仍在气泡内兜底显示为不可点击 span，tooltip 不出残缺路径。
    const legacyBubble = f.element.querySelector('[data-message-id="u-legacy"] .user-message-bubble')!
    const legacyChip = legacyBubble.querySelector<HTMLElement>('span.markdown-skill-mention')!
    expect(legacyChip).not.toBeNull()
    expect(legacyChip.textContent).toBe('uninstalled-skill')
    expect(legacyChip.dataset.skillPath).toBeUndefined()
    expect(legacyChip.dataset.serialized).toBe('/uninstalled-skill')
    expect(legacyChip.dataset.markdownTooltip).toBe('/uninstalled-skill')
  })

  it('编辑已发送用户消息时，行内 Skill 还原为可编辑 chip 并支持修改后原位提交', async () => {
    const messages: Message[] = [
      {
        id: 'u-edit',
        sessionId: 'a',
        role: 'user',
        content: '帮我用 /finance-motion-video 生成视频',
        skills: [{ id: 'finance-motion-video', name: 'finance-motion-video', displayName: 'finance-motion-video', path: '' }],
        createdAt: 1,
        status: 'done',
        turnId: chatTurnId('a', 1),
      },
      {
        id: 'a-edit',
        sessionId: 'a',
        role: 'assistant',
        content: '好的',
        createdAt: 2,
        status: 'done',
        turnId: chatTurnId('a', 1),
      },
    ]

    const f = await renderMessages(messages)
    const editBtn = [...f.element.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.getAttribute('aria-label') === '编辑消息',
    )!
    await act(async () => editBtn.click())

    const card = f.element.querySelector('[data-message-edit="u-edit"]')!
    const textbox = card.querySelector<HTMLElement>('[role="textbox"]')!
    // 编辑卡内不再单独堆只读 SkillPill，Skill 以行内 chip 出现在输入区正文原位。
    const editorChip = textbox.querySelector<HTMLElement>('.skill-composer-chip')!
    expect(editorChip).not.toBeNull()
    expect(editorChip.textContent).toBe('finance-motion-video')
    expect(editorChip.dataset.skillPath).toBe(VIDEO_PATH)
    expect(card.querySelectorAll('.skill-composer-chip')).toHaveLength(1)

    // 删掉行内 Skill chip 后，编辑草稿里的 skills 同步清空。
    await act(async () => {
      f.app.threads.update('a', { content: '只保留纯文本' })
    })
    expect(f.app.threads.editFor('a')?.draft.skills).toEqual([])
    expect(textbox.querySelectorAll('.skill-composer-chip')).toHaveLength(0)
  })
})
