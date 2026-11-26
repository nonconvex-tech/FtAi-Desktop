// @vitest-environment jsdom
import { act, createElement as h, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { IconApps, IconGitCompare, IconX } from '@tabler/icons-react'
import { ChatSummaryRow } from '@/components/react/chat/ChatSummaryParts'
import { TooltipProvider } from '@/components/react/ui/Tooltip'

/**
 * 摘要卡片的行尾操作（SDK `ChatSummaryRowProps.action`，docs/specs/ui/chat.md「对话摘要卡片」）：用应用真实的
 * `ChatSummaryRow` 与 Tooltip 渲染。按钮「悬停或键盘聚焦时出现」的视觉效果 jsdom 判断不了（可能是样式隐藏），交给实机；
 * 这里核对的是：悬停与键盘聚焦这一行之后按钮在、能用 Tab 到达、读屏名与 tooltip 是 `label`、点它只调自己的 `onClick`、
 * `busy` 时转圈。回车走原生按钮的激活（jsdom 不模拟），所以要求它是不嵌在整行按钮里的原生 `<button>`。
 */

const LABEL = '撤销本对话授权'
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.replaceChildren()
})

type RowProps = ComponentProps<typeof ChatSummaryRow>

async function mount(props: RowProps) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const element = document.createElement('div')
  document.body.append(element)
  const root = createRoot(element)
  const render = (next: RowProps) => act(async () => root.render(h(TooltipProvider, null, h(ChatSummaryRow, next))))
  await render(props)
  cleanups.push(async () => { await act(async () => root.unmount()); element.remove() })
  return { element, render }
}

/** 行尾操作的按钮：按读屏名找。 */
const actionButton = (element: HTMLElement) => element.querySelector<HTMLButtonElement>(`button[aria-label="${LABEL}"]`)

/** 行里能用 Tab 到达的元素，按文档顺序。 */
const focusables = (element: HTMLElement) =>
  [...element.querySelectorAll<HTMLElement>('button, [tabindex]')].filter(node => node.tabIndex >= 0 && !(node as HTMLButtonElement).disabled)

/** 指针移进这一行：从行的文字上发 over 事件（React 的 onMouseEnter / onPointerEnter 由它们推出），再在行上发 enter。 */
async function hover(element: HTMLElement, label: string) {
  const text = [...element.querySelectorAll<HTMLElement>('*')].find(node => node.childElementCount === 0 && node.textContent === label)
  const row = element.firstElementChild as HTMLElement
  await act(async () => {
    for (const target of [text ?? row]) {
      target.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }))
      target.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    }
    row.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'mouse' }))
    row.dispatchEvent(new MouseEvent('mouseenter'))
  })
}

/** 键盘聚焦：jsdom 不判定 :focus-visible，由这里给出。 */
async function keyboardFocus(target: HTMLElement) {
  const matches = Element.prototype.matches
  vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selector: string) {
    return selector === ':focus-visible' ? this === document.activeElement : matches.call(this, selector)
  })
  await act(async () => { target.focus() })
  // Tooltip 的内容挂在 Portal 里，等它渲染出来。
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

describe('摘要卡片行的行尾操作', () => {
  it('悬停这一行之后出现行尾按钮，读屏名是 label', async () => {
    const onClick = vi.fn()
    const { element } = await mount({ icon: IconApps, label: '计算器', title: 'com.apple.calculator', action: { icon: IconX, label: LABEL, onClick } })
    await hover(element, '计算器')
    const button = actionButton(element)
    expect(button, '悬停之后要有读屏名为 label 的按钮').not.toBeNull()
    expect(button).toBeInstanceOf(HTMLButtonElement)
    // 行本身的悬停全文不变
    expect(element.querySelector('[title="com.apple.calculator"]')).not.toBeNull()
  })

  it('键盘聚焦这一行之后按钮出现、能用 Tab 到达，聚焦按钮时 tooltip 是 label', async () => {
    const { element } = await mount({ icon: IconApps, label: '计算器', action: { icon: IconX, label: LABEL, onClick: vi.fn() } })
    const first = focusables(element)[0]
    expect(first, '这一行要能用键盘聚焦').toBeDefined()
    await keyboardFocus(first!)
    const button = actionButton(element)
    expect(button, '键盘聚焦这一行之后要有行尾按钮').not.toBeNull()
    expect(focusables(element), '行尾按钮要在 Tab 顺序里').toContain(button)
    await keyboardFocus(button!)
    expect(document.activeElement).toBe(button)
    const tooltip = document.querySelector('[role="tooltip"]')?.textContent
    // tooltip 用应用的 Tooltip（规范里的写法）；用原生 title 也算，只要文字就是 label。
    expect(tooltip === LABEL || button!.title === LABEL, `tooltip 应是「${LABEL}」，得到 ${String(tooltip)}`).toBe(true)
  })

  it('点行尾按钮只调它自己的 onClick，不触发整行的 onClick；按钮不嵌在整行的按钮里', async () => {
    const row = vi.fn(), action = vi.fn()
    const { element } = await mount({ icon: IconGitCompare, label: '变更', onClick: row, action: { icon: IconX, label: LABEL, onClick: action } })
    await hover(element, '变更')
    const button = actionButton(element)
    expect(button).not.toBeNull()
    // 回车由原生 <button> 激活成一次点击：它不能嵌在整行的按钮里，否则回车与点击会落到整行。
    expect(button!.parentElement?.closest('button') ?? null).toBeNull()
    await act(async () => { button!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(action).toHaveBeenCalledTimes(1)
    expect(row).not.toHaveBeenCalled()
    // 整行照旧可以点
    const whole = focusables(element).find(node => node !== button)
    expect(whole, '整行仍是可点的').toBeDefined()
    await act(async () => { whole!.click() })
    expect(row).toHaveBeenCalledTimes(1)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it('busy 时行尾按钮转圈并禁用，再点不调 onClick；不忙时不转圈、可以点', async () => {
    const onClick = vi.fn()
    const props = (busy: boolean): RowProps => ({ icon: IconApps, label: '计算器', action: { icon: IconX, label: LABEL, onClick, busy } })
    const { element, render } = await mount(props(true))
    await hover(element, '计算器')
    expect(actionButton(element), 'busy 时按钮仍在').not.toBeNull()
    expect(actionButton(element)!.querySelector('.animate-spin'), 'busy 时要转圈').not.toBeNull()
    // 进行中禁用，防止重复点。
    expect(actionButton(element)!.disabled, 'busy 时按钮禁用').toBe(true)
    await act(async () => { actionButton(element)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })) })
    expect(onClick).not.toHaveBeenCalled()

    await render(props(false))
    await hover(element, '计算器')
    expect(actionButton(element)).not.toBeNull()
    expect(actionButton(element)!.querySelector('.animate-spin')).toBeNull()
    expect(actionButton(element)!.disabled).toBe(false)
    await act(async () => { actionButton(element)!.click() })
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('不带 action 时与现在一致：可点的行是一个带全文的按钮，不可点的行没有按钮', async () => {
    const clickable = await mount({ icon: IconGitCompare, label: '变更', title: '/repo', onClick: vi.fn() })
    await hover(clickable.element, '变更')
    const buttons = clickable.element.querySelectorAll('button')
    expect(buttons).toHaveLength(1)
    expect(buttons[0]!.title).toBe('/repo')
    expect(buttons[0]!.textContent).toBe('变更')

    const plain = await mount({ icon: IconApps, label: '计算器', title: 'com.apple.calculator' })
    await hover(plain.element, '计算器')
    expect(plain.element.querySelectorAll('button')).toHaveLength(0)
    expect(plain.element.querySelector('[title="com.apple.calculator"]')?.textContent).toBe('计算器')
  })
})
