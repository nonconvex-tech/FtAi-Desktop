// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Select } from '../packages/design-system/src/index.ts'
import { renderFixture } from './helpers/react-render'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const f of cleanup.splice(0)) await f(); vi.unstubAllGlobals(); document.body.replaceChildren() })
async function fixture() { const f = await renderFixture(); cleanup.push(f.dispose); return f }

// Radix FocusScope 卸载后在下一个宏任务里交还焦点：act 提交更新后再等一轮计时器，才能断言焦点。
const tick = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 0)))
const key = async (target: Element, value: string) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })) })
  await tick()
}
const listbox = () => document.querySelector<HTMLElement>('[role=listbox]')
const focusedLabel = () => (document.activeElement as HTMLElement | null)?.getAttribute('role') === 'option' ? document.activeElement!.textContent : null

it('下拉选择的键盘交互：打开聚焦选中项、上下移动不循环、回车选中并把焦点还给触发器、Esc 关闭', async () => {
  const f = await fixture()
  const change = vi.fn()
  await f.render(h(Select, { 'aria-label': 'choice', defaultValue: 'b', onValueChange: change, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }] }))
  const trigger = f.el.querySelector<HTMLButtonElement>('button[role=combobox]')!
  await key(trigger, 'Enter')
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(trigger.getAttribute('aria-controls')).toBe(listbox()?.id)
  expect(focusedLabel()).toBe('B')
  expect(document.activeElement?.getAttribute('aria-selected')).toBe('true')
  await key(document.activeElement!, 'ArrowDown')
  expect(focusedLabel()).toBe('C')
  await key(document.activeElement!, 'ArrowDown')
  expect(focusedLabel()).toBe('C')
  await key(document.activeElement!, 'Home')
  await key(document.activeElement!, 'ArrowUp')
  expect(focusedLabel()).toBe('A')
  await key(document.activeElement!, 'Enter')
  expect(change).toHaveBeenCalledWith('a')
  expect(listbox()).toBeNull()
  expect(trigger.textContent).toBe('A')
  expect(document.activeElement).toBe(trigger)
  await key(trigger, 'ArrowDown')
  expect(focusedLabel()).toBe('A')
  await key(document.activeElement!, 'Escape')
  expect(listbox()).toBeNull()
  expect(document.activeElement).toBe(trigger)
  expect(change).toHaveBeenCalledOnce()
})

it('下拉选择按首字母跳转，重复同一字母在同首字母的选项间轮转', async () => {
  const f = await fixture()
  await f.render(h(Select, { 'aria-label': 'fruit', defaultValue: 'apple', options: ['Apple', 'Banana', 'Blueberry', 'Cherry'].map(label => ({ value: label.toLowerCase(), label })) }))
  const trigger = f.el.querySelector<HTMLButtonElement>('button[role=combobox]')!
  await key(trigger, ' ')
  await key(document.activeElement!, 'b')
  expect(focusedLabel()).toBe('Banana')
  await key(document.activeElement!, 'b')
  expect(focusedLabel()).toBe('Blueberry')
  await key(document.activeElement!, 'b')
  expect(focusedLabel()).toBe('Banana')
})

it('下拉选择用鼠标按下打开、点选项选中，指针关闭后不把焦点还给触发器', async () => {
  const f = await fixture()
  const change = vi.fn()
  await f.render(h(Select, { 'aria-label': 'choice', value: 'a', onValueChange: change, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }))
  const trigger = f.el.querySelector<HTMLButtonElement>('button[role=combobox]')!
  await act(async () => { trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) })
  const option = [...document.querySelectorAll<HTMLElement>('[role=option]')].find(item => item.textContent === 'B')!
  await act(async () => option.click())
  await tick()
  expect(change).toHaveBeenCalledWith('b')
  expect(listbox()).toBeNull()
  expect(document.activeElement).not.toBe(trigger)
  // 选中当前值不回调，与原生 select 的 change 一致。
  await act(async () => { trigger.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) })
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role=option]')].find(item => item.textContent === 'A')!.click())
  expect(change).toHaveBeenCalledOnce()
})
