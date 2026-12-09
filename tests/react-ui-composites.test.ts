// @vitest-environment jsdom
import { act, createElement as h, createRef, type ReactElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SegmentedControl } from '@/components/react/ui/SegmentedControl'
import { SearchInput } from '@/components/react/ui/SearchInput'
import { SplitButton } from '@/components/react/ui/SplitButton'
import { SurfaceCard } from '@/components/react/ui/SurfaceCard'
import { Button } from '@/components/react/ui/Button'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const roots: Array<{ root: Root; host: HTMLDivElement }> = []

afterEach(() => {
  while (roots.length > 0) {
    const item = roots.pop()!
    act(() => {
      item.root.unmount()
    })
    item.host.remove()
  }
})

function mount(node: ReactElement) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(node)
  })
  roots.push({ root, host })
  return host
}

describe('公共高频 UI 组合原语', () => {
  it('SegmentedControl 在 group 语义下只对非当前且未禁用项触发切换，在 tablist 语义下支持方向键循环切段', () => {
    const onGroupChange = vi.fn()
    const groupHost = mount(
      h(SegmentedControl, {
        size: 'xs',
        label: '筛选',
        value: 'open',
        onValueChange: onGroupChange,
        options: [
          { value: 'open', label: '待处理', controls: 'panel-open' },
          { value: 'done', label: '已解决', controls: 'panel-done' },
          { value: 'locked', label: '锁定', disabled: true },
        ],
      }),
    )
    const buttons = [...groupHost.querySelectorAll('button')]
    expect(buttons[0]?.getAttribute('aria-pressed')).toBe('true')
    expect(buttons[0]?.getAttribute('aria-controls')).toBe('panel-open')
    expect(buttons[2]?.disabled).toBe(true)

    act(() => {
      buttons[0]?.click()
      buttons[2]?.click()
      buttons[1]?.click()
    })
    expect(onGroupChange).toHaveBeenCalledTimes(1)
    expect(onGroupChange).toHaveBeenCalledWith('done')

    const onTabChange = vi.fn()
    const tabHost = mount(
      h(SegmentedControl, {
        role: 'tablist',
        size: 'md',
        label: '模式',
        value: 'form',
        onValueChange: onTabChange,
        options: [
          { value: 'form', label: '表单', id: 'tab-form', controls: 'panel-form' },
          { value: 'disabled', label: '禁用', disabled: true },
          { value: 'json', label: 'JSON', id: 'tab-json', controls: 'panel-json' },
        ],
      }),
    )
    const tablist = tabHost.querySelector('[role="tablist"]')!
    const tabs = [...tabHost.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    expect(tabs[0]?.getAttribute('aria-selected')).toBe('true')
    expect(tabs[0]?.tabIndex).toBe(0)
    expect(tabs[2]?.tabIndex).toBe(-1)

    act(() => {
      tablist.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    // 跳过禁用项直接切到 JSON 并聚焦该 tab。
    expect(onTabChange).toHaveBeenCalledWith('json')
    expect(document.activeElement).toBe(tabs[2])
  })

  it('SearchInput 转发 ref，有值且声明 clearLabel 时渲染清空按钮并在点击时清空', () => {
    const ref = createRef<HTMLInputElement>()
    const onValueChange = vi.fn()
    const host = mount(
      h(SearchInput, {
        ref,
        variant: 'surface',
        size: 'md',
        value: '茅台',
        clearLabel: '清空搜索',
        onValueChange,
        placeholder: '搜索',
      }),
    )
    expect(ref.current).toBeInstanceOf(HTMLInputElement)
    const clearButton = host.querySelector<HTMLButtonElement>('button[aria-label="清空搜索"]')
    expect(clearButton).not.toBeNull()

    act(() => {
      clearButton?.click()
    })
    expect(onValueChange).toHaveBeenCalledWith('')

    const emptyHost = mount(
      h(SearchInput, { variant: 'pill', size: 'sm', value: '', clearLabel: '清空', onValueChange: vi.fn() }),
    )
    expect(emptyHost.querySelector('button[aria-label="清空"]')).toBeNull()
  })

  it('SplitButton 与 SurfaceCard 输出预期语义角色与视觉域类名', () => {
    const host = mount(
      h(
        'div',
        null,
        h(
          SplitButton,
          { label: '打开方式' },
          h(Button, { variant: 'outline', size: 'xs' }, '打开'),
          h(Button, { variant: 'outline', size: 'icon-xs', 'aria-label': '更多' }, '▾'),
        ),
        h(SurfaceCard, { 'data-testid': 'section-card' } as Record<string, unknown>, '分组内容'),
        h(SurfaceCard, { variant: 'output', as: 'div', 'data-testid': 'output-card' } as Record<string, unknown>, '产出内容'),
      ),
    )
    const group = host.querySelector('[role="group"][aria-label="打开方式"]')
    expect(group?.classList.contains('ui-split-button')).toBe(true)
    const sectionCard = host.querySelector('[data-testid="section-card"]')
    expect(sectionCard?.tagName).toBe('SECTION')
    expect(sectionCard?.classList.contains('settings-card')).toBe(true)
    const outputCard = host.querySelector('[data-testid="output-card"]')
    expect(outputCard?.tagName).toBe('DIV')
    expect(outputCard?.classList.contains('chat-output-card')).toBe(true)
  })
})
