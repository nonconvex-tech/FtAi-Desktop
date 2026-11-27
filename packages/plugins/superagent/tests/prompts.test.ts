import { describe, expect, it } from 'vitest'
import { assessorPrompt } from '../src/prompts.ts'

describe('assessorPrompt', () => {
  it('names the app language for the title and reason, falling back to the events’ language', () => {
    expect(assessorPrompt([], 'zh-CN')).toContain('write both in Simplified Chinese')
    expect(assessorPrompt([], 'en-US')).toContain('write both in English')
    expect(assessorPrompt([], null)).toContain('write both in the language the events are written in')
    expect(assessorPrompt([{ id: 'git', hint: 'Use superagent_git_read.' }], 'zh-CN')).toContain('- git events: Use superagent_git_read.')
  })
})
