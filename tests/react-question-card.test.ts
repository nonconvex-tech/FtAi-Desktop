// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { QuestionCard } from '@/components/react/chat/QuestionCard'
import type { ChatQuestionRequest } from '@/services/chat.service'
import type { UserInputQuestion } from '@/types'
import { renderFixture, settleRender } from './helpers/react-render'

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0)) await dispose()
  document.body.replaceChildren()
})

const text = (element: Element | null | undefined) =>
  element?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

function question(id: string, header: string, labels: string[]): UserInputQuestion {
  return { id, header, question: `${header}?`, options: labels.map((label) => ({ label })) }
}

function request(questions: UserInputQuestion[]): ChatQuestionRequest & { type: 'question' } {
  // standalone 避免没有本地运行流时被路由层按空答关闭，这里只验证卡片本身。
  return { type: 'question', id: 'q', sessionId: 's1', standalone: true, questions }
}

async function fixture() {
  const f = await renderFixture()
  cleanup.push(f.dispose)
  return f
}

const primary = (root: ParentNode) =>
  root.querySelector<HTMLButtonElement>('.agent-interaction-primary-button')

async function choose(root: ParentNode, label: string) {
  const option = [...root.querySelectorAll<HTMLButtonElement>('.agent-interaction-option')]
    .find((item) => text(item).includes(label))
  expect(option).toBeDefined()
  await act(async () => option!.click())
}

it('多题答题阶段非末题显示下一题，末题与复核页显示确认答案，最终只提交一次', async () => {
  const f = await fixture()
  const target = request([
    question('one', '第一题', ['A', 'B']),
    question('two', '第二题', ['C', 'D']),
    question('three', '第三题', ['E', 'F']),
  ])
  await act(async () => f.events.interaction.emit(target))
  await f.render(h(QuestionCard, { request: target }))

  expect(text(primary(f.el))).toBe('下一题')
  expect(text(f.el.querySelector('.agent-interaction-progress'))).toBe('1/3')

  await act(async () => f.app.foundation.preferences.setLocale('en-US'))
  expect(text(primary(f.el))).toBe('Next question')
  expect(document.documentElement.lang).toBe('en-US')
  await act(async () => f.app.foundation.preferences.setLocale('zh-CN'))
  expect(text(primary(f.el))).toBe('下一题')

  await choose(f.el, 'A')
  await act(async () => primary(f.el)!.click())
  expect(text(f.el.querySelector('.agent-interaction-progress'))).toBe('2/3')
  expect(text(primary(f.el))).toBe('下一题')

  await choose(f.el, 'C')
  await act(async () => primary(f.el)!.click())
  expect(text(f.el.querySelector('.agent-interaction-progress'))).toBe('3/3')
  expect(text(primary(f.el))).toBe('确认答案')

  await choose(f.el, 'E')
  await act(async () => primary(f.el)!.click())
  expect(text(f.el.querySelector('.agent-interaction-page'))).toContain(
    f.app.foundation.messages.t('chat.questions.reviewDescription'),
  )
  expect(text(primary(f.el))).toBe('确认答案')

  await act(async () => primary(f.el)!.click())
  await settleRender()
  expect(f.services.chat.answerQuestion).toHaveBeenCalledExactlyOnceWith('q', {
    one: ['A'],
    two: ['C'],
    three: ['E'],
  })
})

it('单题仍显示确认答案，切换英文后即时更新且同步 document.lang', async () => {
  const f = await fixture()
  const target = request([question('only', '唯一题', ['A', 'B'])])
  await act(async () => f.events.interaction.emit(target))
  await f.render(h(QuestionCard, { request: target }))

  expect(text(primary(f.el))).toBe('确认答案')
  await act(async () => f.app.foundation.preferences.setLocale('en-US'))
  expect(text(primary(f.el))).toBe('Confirm answer')
  expect(document.documentElement.lang).toBe('en-US')
})
