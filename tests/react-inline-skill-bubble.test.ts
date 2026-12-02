// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { serializeSkillEditorToken } from '@/lib/markdown-links'
import {
  ensureInlineSkillGestures,
  findSkillGestures,
  inlineSkillGestures,
  resolveMessageSkills,
  skillGesturesToEditorTokens,
} from '@/lib/skill-gestures'
import type { ChatSkill, Skill } from '@/types'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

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
