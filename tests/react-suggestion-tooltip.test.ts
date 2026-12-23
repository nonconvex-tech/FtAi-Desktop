// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { SuggestionTooltip, isSuggestionTruncated } from '@/components/react/chat/SuggestionTooltip'
import { renderFixture } from './helpers/react-render'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const f of cleanup.splice(0)) await f()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})
async function fixture() {
  const f = await renderFixture()
  cleanup.push(f.dispose)
  return f
}

/** 为 jsdom 节点模拟横向宽度，测试截断判定与悬浮触发条件。 */
function setTextWidths(node: HTMLElement, clientWidth: number, scrollWidth: number) {
  Object.defineProperty(node, 'clientWidth', { configurable: true, value: clientWidth })
  Object.defineProperty(node, 'scrollWidth', { configurable: true, value: scrollWidth })
}

function renderRow(props: {
  label: string
  description?: string
  badge?: string
  active?: boolean
}) {
  return h(
    SuggestionTooltip,
    props,
    h(
      'button',
      { type: 'button', role: 'option', className: 'react-composer-suggestion' },
      h('span', { 'data-suggestion-truncate': '', 'data-part': 'label' }, props.label),
      props.description
        ? h('span', { 'data-suggestion-truncate': '', 'data-part': 'desc' }, props.description)
        : null,
    ),
  )
}

it('isSuggestionTruncated 仅在标记节点实际溢出超过 1px 时返回 true', () => {
  const row = document.createElement('button')
  const label = document.createElement('span')
  label.setAttribute('data-suggestion-truncate', '')
  const desc = document.createElement('span')
  desc.setAttribute('data-suggestion-truncate', '')
  row.append(label, desc)

  setTextWidths(label, 120, 120)
  setTextWidths(desc, 200, 201)
  expect(isSuggestionTruncated(row)).toBe(false)

  setTextWidths(desc, 200, 202)
  expect(isSuggestionTruncated(row)).toBe(true)

  setTextWidths(desc, 200, 180)
  setTextWidths(label, 100, 140)
  expect(isSuggestionTruncated(row)).toBe(true)
})

it('仅对实际截断的候选行在悬停后弹出完整说明，不截断时不弹', async () => {
  const f = await fixture()
  vi.useFakeTimers()

  await f.render(renderRow({
    label: 'code-review',
    description: 'Multi-pass code review. Review changes locally, then summarize findings.',
    active: true,
  }))
  const button = f.el.querySelector<HTMLButtonElement>('button[role=option]')!
  const label = button.querySelector<HTMLElement>('[data-part=label]')!
  const desc = button.querySelector<HTMLElement>('[data-part=desc]')!

  // 未截断时，悬停超过延迟也不应弹出提示
  setTextWidths(label, 120, 120)
  setTextWidths(desc, 300, 260)
  await act(async () => {
    button.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
    vi.advanceTimersByTime(500)
  })
  expect(document.querySelector('[role=tooltip]')).toBeNull()

  // 移出后将说明设为截断，再次悬停应弹出完整标题与说明
  await act(async () => {
    button.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }))
  })
  setTextWidths(desc, 160, 420)
  await act(async () => {
    button.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
    vi.advanceTimersByTime(500)
  })
  const tooltip = document.querySelector<HTMLElement>('[role=tooltip]')
  expect(tooltip).not.toBeNull()
  expect(tooltip?.textContent).toContain('code-review')
  expect(tooltip?.textContent).toContain('Multi-pass code review. Review changes locally, then summarize findings.')

  // 移出按钮后提示关闭
  await act(async () => {
    button.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }))
  })
  expect(document.querySelector('[role=tooltip]')).toBeNull()
})

it('提示展开时按 Esc 同步关闭且不吞掉按键，高亮切走时主动收起', async () => {
  const f = await fixture()
  vi.useFakeTimers()

  const props = {
    label: 'finance-pack',
    description: 'A very long description that overflows the suggestion row and needs hover preview.',
    badge: '@finance',
    active: true,
  }
  await f.render(renderRow(props))
  const button = f.el.querySelector<HTMLButtonElement>('button[role=option]')!
  setTextWidths(button.querySelector<HTMLElement>('[data-part=label]')!, 100, 100)
  setTextWidths(button.querySelector<HTMLElement>('[data-part=desc]')!, 140, 380)

  await act(async () => {
    button.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
    vi.advanceTimersByTime(500)
  })
  expect(document.querySelector('[role=tooltip]')?.textContent).toContain('@finance')

  // Esc 关闭提示，但不应阻止事件继续关闭外层联想浮层
  const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  await act(async () => {
    window.dispatchEvent(esc)
  })
  expect(esc.defaultPrevented).toBe(false)
  expect(document.querySelector('[role=tooltip]')).toBeNull()

  // 重新悬停打开后，键盘把高亮切离当前行（active -> false），提示应立即收起
  await act(async () => {
    button.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse', relatedTarget: document.body }))
    button.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }))
    vi.advanceTimersByTime(500)
  })
  expect(document.querySelector('[role=tooltip]')).not.toBeNull()

  await f.render(renderRow({ ...props, active: false }))
  expect(document.querySelector('[role=tooltip]')).toBeNull()
})
