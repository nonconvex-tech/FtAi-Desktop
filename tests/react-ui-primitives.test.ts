// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/react/ui/DropdownMenu'
import { ColResizeHandle } from '@/components/react/ui/ColResizeHandle'
import { PageHeading } from '@/components/react/ui/PageHeading'
import { WorkspaceBanner } from '@/components/react/ui/WorkspaceBanner'
import { Select } from '@/components/react/ui/Select'
import { ScrollArea } from '@/components/react/ui/ScrollArea'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/react/ui/Tooltip'
import { renderFixture } from './helpers/react-render'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { vi.useRealTimers(); for (const f of cleanup.splice(0)) await f(); vi.unstubAllGlobals(); document.body.replaceChildren() })
async function fixture() { const f = await renderFixture(); cleanup.push(f.dispose); return f }

it('单选项默认在左侧以圆点标记选中，右侧对勾变体只在选中项显示', async () => {
  const f = await fixture()
  await f.render(h(DropdownMenu, { defaultOpen: true }, h(DropdownMenuTrigger, null, 'open'), h(DropdownMenuContent, null,
    h(DropdownMenuRadioGroup, { value: 'a' },
      h(DropdownMenuRadioItem, { value: 'a' }, 'A'),
      h(DropdownMenuRadioItem, { value: 'b', indicator: 'check', indicatorPosition: 'right' }, 'B')))))
  const [a, b] = document.querySelectorAll<HTMLElement>('[role=menuitemradio]')
  expect(a.querySelector('svg')?.classList.contains('tabler-icon-circle-filled')).toBe(true)
  expect(b.querySelector('svg')).toBeNull()
  await f.render(h(DropdownMenu, { defaultOpen: true }, h(DropdownMenuTrigger, null, 'open'), h(DropdownMenuContent, null,
    h(DropdownMenuRadioGroup, { value: 'b' }, h(DropdownMenuRadioItem, { value: 'b', indicator: 'check', indicatorPosition: 'right' }, 'B')))))
  expect(document.querySelector('[role=menuitemradio] svg')?.classList.contains('tabler-icon-check')).toBe(true)
})

// Radix FocusScope 卸载后在下一个宏任务里交还焦点：act 提交更新后再等一轮计时器，才能断言焦点。
const tick = () => act(() => new Promise<void>(resolve => setTimeout(resolve, 0)))
const key = async (target: Element, value: string) => {
  await act(async () => { target.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true, cancelable: true })) })
  await tick()
}
const listbox = () => document.querySelector<HTMLElement>('[role=listbox]')
const focusedLabel = () => (document.activeElement as HTMLElement | null)?.getAttribute('role') === 'option' ? document.activeElement!.textContent : null

it('菜单用鼠标操作关闭时，焦点还给触发器但不显示焦点框；键盘操作照常', async () => {
  const f = await fixture()
  await f.render(h(DropdownMenu, null, h(DropdownMenuTrigger, null, 'open'), h(DropdownMenuContent, null, h(DropdownMenuItem, null, 'A'))))
  const trigger = document.querySelector<HTMLButtonElement>('button')!
  // jsdom 不按输入方式判定 :focus-visible；按刚在别处打过字时浏览器的结果，程序聚焦一律视为显示焦点框。
  const matches = trigger.matches.bind(trigger)
  trigger.matches = (selector: string) => selector === ':focus-visible' ? document.activeElement === trigger : matches(selector)
  const focus = vi.spyOn(HTMLElement.prototype, 'focus')
  const quiet = () => focus.mock.calls.filter(([options]) => (options as FocusOptions | undefined)?.focusVisible === false).length
  // 鼠标按下打开、点选项关闭
  await act(async () => { trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) })
  const item = () => document.querySelector<HTMLElement>('[role=menuitem]')!
  await act(async () => { item().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); item().click() })
  await tick()
  expect(document.activeElement).toBe(trigger)
  expect(quiet()).toBe(1)
  // 键盘打开、回车选中
  await key(trigger, 'Enter')
  await key(item(), 'Enter')
  expect(document.activeElement).toBe(trigger)
  expect(quiet()).toBe(1)
  focus.mockRestore()
})

it('关闭动画期间菜单项不再响应指针，菜单项动作交出去的焦点不会被拉回', async () => {
  const f = await fixture()
  // jsdom 不跑动画：让 Radix 的 Presence 读到关闭动画，菜单继续挂着，直到真实环境里动画结束才卸载。
  const computed = window.getComputedStyle.bind(window)
  const styles = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
    const style = computed(el, pseudo)
    return el.getAttribute('role') === 'menu' ? new Proxy(style, { get: (target, key) => key === 'animationName' ? el.getAttribute('data-state') : Reflect.get(target, key) }) : style
  })
  const input = document.body.appendChild(document.createElement('input'))
  await f.render(h(DropdownMenu, { defaultOpen: true }, h(DropdownMenuTrigger, null, 'open'), h(DropdownMenuContent, { onCloseAutoFocus: (event: Event) => event.preventDefault() }, h(DropdownMenuItem, null, 'A'))))
  const item = document.querySelector<HTMLElement>('[role=menuitem]')!
  const content = document.querySelector<HTMLElement>('[role=menu]')!
  const mouse = (type: string) => new PointerEvent(type, { bubbles: true, pointerType: 'mouse', relatedTarget: type === 'pointerout' ? document.body : null })
  // 打开时移动和离开照常移焦点，确认事件确实走到了 Radix。
  await act(async () => { item.dispatchEvent(mouse('pointermove')) })
  expect(document.activeElement).toBe(item)
  await act(async () => { item.dispatchEvent(mouse('pointerout')) })
  expect(document.activeElement).toBe(content)
  await act(async () => { item.click() })
  expect(content.isConnected).toBe(true)
  expect(content.getAttribute('data-state')).toBe('closed')
  input.focus()
  await act(async () => { item.dispatchEvent(mouse('pointermove')) })
  expect(document.activeElement).toBe(input)
  await act(async () => { item.dispatchEvent(mouse('pointerout')) })
  expect(document.activeElement).toBe(input)
  styles.mockRestore()
})

it('鼠标划过菜单项时照常高亮，提示等悬停延迟，不因随之而来的聚焦立刻弹出；键盘移到这一行时立刻显示', async () => {
  const f = await fixture()
  await f.render(h(DropdownMenu, { defaultOpen: true }, h(DropdownMenuTrigger, null, 'open'), h(DropdownMenuContent, null,
    h(Tooltip, { delayDuration: 10 }, h(TooltipTrigger, { asChild: true }, h(DropdownMenuItem, null, 'A')), h(TooltipContent, null, 'hint')))))
  const item = document.querySelector<HTMLElement>('[role=menuitem]')!
  // jsdom 不判定这两个伪类；由用例给出：行随鼠标移动被脚本聚焦时，:focus-visible 取决于之前有没有按过键。
  let hovered = true, focusVisible = true
  const matches = item.matches.bind(item)
  item.matches = (selector: string) => selector === ':focus-visible' ? focusVisible : selector === ':hover' ? hovered : matches(selector)
  const hint = () => document.querySelector('[role=tooltip]')
  const mouse = (type: string) => new PointerEvent(type, { bubbles: true, pointerType: 'mouse', relatedTarget: type === 'pointerout' ? document.body : null })
  // 悬停延迟由用例推进：真实计时时，机器一忙提示就抢在「还没弹出」的断言之前出现
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  for (focusVisible of [true, false]) {
    await act(async () => { item.dispatchEvent(mouse('pointermove')) })
    expect(document.activeElement).toBe(item)
    expect(item.hasAttribute('data-highlighted')).toBe(true)
    expect(hint()).toBeNull()
    await act(async () => { vi.advanceTimersByTime(10) })
    expect(hint()).not.toBeNull()
    await act(async () => { item.dispatchEvent(mouse('pointerout')) })
    expect(item.hasAttribute('data-highlighted')).toBe(false)
    expect(hint()).toBeNull()
  }
  hovered = false
  focusVisible = true
  await act(async () => { item.focus() })
  expect(item.hasAttribute('data-highlighted')).toBe(true)
  expect(hint()).not.toBeNull()
})

it('下拉选择在当前值不属于选项时显示占位文字，触发器是带展开状态的组合框', async () => {
  const f = await fixture()
  const options = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]
  await f.render(h(Select, { 'aria-label': 'choice', value: '', options }))
  const trigger = f.el.querySelector<HTMLButtonElement>('button[role=combobox]')!
  expect(trigger.textContent).toBe('请选择')
  expect(trigger.hasAttribute('data-placeholder')).toBe(true)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  await f.render(h(Select, { 'aria-label': 'choice', value: 'b', options, placeholder: '选择引擎' }))
  expect(trigger.textContent).toBe('B')
  expect(trigger.hasAttribute('data-placeholder')).toBe(false)
})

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

it('滚动区域画覆盖式滚动条：指针进入且溢出时出现，thumb 尺寸与位置随滚动换算', async () => {
  // jsdom 不做布局：把元素尺寸固定成「视口 100、内容 200」，模拟纵向溢出。
  const sizes = { offsetHeight: 100, clientHeight: 100, scrollHeight: 200, offsetWidth: 100, scrollWidth: 100, clientWidth: 100 }
  const saved = Object.keys(sizes).map(name => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const)
  for (const [name, value] of Object.entries(sizes)) Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get: () => value })
  try {
    const f = await fixture()
    const viewportRef = vi.fn(), scroll = vi.fn()
    await f.render(h(ScrollArea, { className: 'h-40', viewportRef, onScroll: scroll }, h('div', null, 'content')))
    const root = f.el.firstElementChild as HTMLElement
    const viewport = root.querySelector<HTMLElement>('[data-scroll-area-viewport]')!
    expect(viewportRef).toHaveBeenCalledWith(viewport)
    expect(viewport.tabIndex).toBe(0)
    expect(viewport.className).toContain('outline-none')
    expect(viewport.style.overflowY).toBe('scroll')
    expect(viewport.style.overflowX).toBe('hidden')
    expect(root.querySelector('[data-orientation]')).toBeNull()
    await act(async () => { root.dispatchEvent(new MouseEvent('pointerover', { bubbles: true })) })
    const bar = root.querySelector<HTMLElement>('[data-orientation=vertical]')!
    expect(bar.className).toContain('w-2.5')
    const thumb = bar.querySelector<HTMLElement>('.scroll-area-thumb')!
    expect(thumb.style.height).toBe('50px')
    await act(async () => { viewport.scrollTop = 50; viewport.dispatchEvent(new Event('scroll')) })
    expect(thumb.style.transform).toBe('translate3d(0, 25px, 0)')
    expect(scroll).toHaveBeenCalled()
  } finally {
    for (const [name, descriptor] of saved) if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor)
  }
})

it('列宽手柄禁用时保留提示触发器，切换禁用态不重建手柄节点', async () => {
  const f = await fixture()
  await f.render(h('div', { className: 'relative' }, h(ColResizeHandle, { tooltip: '调整宽度', disabled: true })))
  const handle = f.el.querySelector<HTMLElement>('[role=separator]')!
  expect(handle.dataset.state).toBe('closed')
  await f.render(h('div', { className: 'relative' }, h(ColResizeHandle, { tooltip: '调整宽度', disabled: false })))
  expect(f.el.querySelector('[role=separator]')).toBe(handle)
})

it('页面标题默认一级标题，传入返回回调时在左侧提供返回键', async () => {
  const f = await fixture()
  const back = vi.fn()
  await f.render(h(PageHeading, { title: '插件', onBack: back, leading: h('span', { 'data-leading': '' }), metadata: h('span', { 'data-meta': '' }) }))
  expect(f.el.querySelector('h1')?.textContent).toBe('插件')
  expect(f.el.querySelector('.page-heading-leading > [data-leading]')).not.toBeNull()
  expect(f.el.querySelector('.page-heading-metadata > [data-meta]')).not.toBeNull()
  await act(async () => f.el.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click())
  expect(back).toHaveBeenCalledOnce()
  await f.render(h(PageHeading, { title: '设置', level: 'h2' }))
  expect(f.el.querySelector('h2')?.textContent).toBe('设置')
  expect(f.el.querySelector('button')).toBeNull()
})

it('主内容区横幅自然换行展示完整正文，不使用单行截断或原生 title，并支持操作链接与关闭', async () => {
  const f = await fixture()
  const onAction = vi.fn(), onDismiss = vi.fn()
  const message = '推荐使用内置「数据」功能提供的 FTShare，已自动停用可能冲突的能力包「FTShare」和 Skill「ftshare-market-data」，如有需要请手动前往恢复。'
  await f.render(h(WorkspaceBanner, {
    label: '迁移提示',
    icon: h('svg', { 'data-icon': '' }),
    action: { label: '查看', onClick: onAction },
    dismiss: { label: '关闭提示', onClick: onDismiss },
  }, message))
  const banner = f.el.querySelector<HTMLElement>('[role=status]')!
  expect(banner.getAttribute('aria-label')).toBe('迁移提示')
  expect(banner.classList.contains('items-start')).toBe(true)
  expect(banner.querySelector('.truncate')).toBeNull()
  expect(banner.querySelector('[title]')).toBeNull()
  const copy = banner.querySelector<HTMLElement>('.text-selectable')!
  expect(copy.textContent).toBe(message)
  // 仅正文可选中，不包住按钮
  expect(copy.querySelector('button')).toBeNull()
  await act(async () => banner.querySelector<HTMLButtonElement>('button:not([aria-label])')!.click())
  expect(onAction).toHaveBeenCalledOnce()
  await act(async () => banner.querySelector<HTMLButtonElement>('button[aria-label="关闭提示"]')!.click())
  expect(onDismiss).toHaveBeenCalledOnce()

  await f.render(h(WorkspaceBanner, { label: '进行中', muted: true, icon: h('svg') }, '正在导入…'))
  const mutedBanner = f.el.querySelector<HTMLElement>('[role=status]')!
  expect(mutedBanner.querySelector('p')?.classList.contains('text-muted-foreground')).toBe(true)
  expect(mutedBanner.querySelector('button')).toBeNull()
})
