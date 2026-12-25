// @vitest-environment jsdom
// 窗口变窄变宽时左右栏的收放，以及拖动右栏手柄的吸附，照 Codex（26.1117 的 app-shell）：
// - 只在越过阈值的那一次测量时动作；不越线时，右栏不收起，宽度不够就压窄对话区。
// - 工作区宽度（窗口去掉页面留白，与左栏开合无关）越过 960：左栏开着时收起右栏；越过 720：不管左栏都收起右栏。
//   越回去时，工作区大于 720 且（左栏关着或大于 960）才恢复自动收起的右栏；用户手动开合过右栏就不再恢复。
// - 窗口宽度越过 720：用户这次运行里没手动开合过左栏时，≤ 720 收起左栏、> 720 展开左栏。
// - 展开左右栏都不撑宽窗口。
// - 拖动右栏手柄：不足 160 收起（拖回来重新展开）；有活动标签时拖过最宽、对话区剩不到 160 进完整视图。
// - 完整视图里承载对话的标签（侧聊）不随窗口收起（Codex 的 retainFullWidthOnWindowResize）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  navigationSidebarWidthLimitFor,
  resolveChangePanelDrag,
  resolveWindowResizeLayout,
  type WindowResizeInput,
  type WindowResizeMemory,
} from '@/lib/app-layout'
import { createShellLayout } from '@/stores/react/shell-layout'
import { panelsFixture } from './helpers/react-panels'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); vi.unstubAllGlobals() })

describe('拖动右栏手柄（纯函数，工作区 1000：范围 320～648）', () => {
  it('不足 160：收起，比例不动', () => {
    expect(resolveChangePanelDrag(159, 1000, true)).toEqual({ open: false, fullView: false, ratio: null })
  })
  it('正好 160：开着，比例按最窄算', () => {
    expect(resolveChangePanelDrag(160, 1000, true)).toEqual({ open: true, fullView: false, ratio: 0 })
  })
  it('范围内：按宽度换比例', () => {
    expect(resolveChangePanelDrag(484, 1000, true)).toEqual({ open: true, fullView: false, ratio: 0.5 })
  })
  it('有活动标签、拖过最宽、对话区剩不到 160：进完整视图，比例不动', () => {
    expect(resolveChangePanelDrag(841, 1000, true)).toEqual({ open: true, fullView: true, ratio: null })
  })
  it('拖过最宽但对话区还剩 160：不进完整视图，比例到 1', () => {
    expect(resolveChangePanelDrag(840, 1000, true)).toEqual({ open: true, fullView: false, ratio: 1 })
  })
  it('没有活动标签：拖得再宽也不进完整视图', () => {
    expect(resolveChangePanelDrag(990, 1000, false)).toEqual({ open: true, fullView: false, ratio: 1 })
  })
  it('工作区窄到最宽等于最窄：照样能拖成完整视图', () => {
    expect(resolveChangePanelDrag(500, 600, true)).toEqual({ open: true, fullView: true, ratio: null })
  })
})

describe('窗口越过阈值时的收放（纯函数）', () => {
  const base: WindowResizeInput = {
    shellWidth: 1200, workspaceWidth: 1200, leftAvailable: true, leftOpen: true, leftAuto: true, rightAvailable: true, rightRetained: false,
  }
  const at = (width: number, extra: Partial<WindowResizeInput> = {}): WindowResizeInput => ({ ...base, shellWidth: width, workspaceWidth: width, ...extra })
  const after = (widths: number[], extra: Partial<WindowResizeInput> = {}) => {
    let memory: WindowResizeMemory = { workspaceWidth: null, shellNarrow: false }
    let last = resolveWindowResizeLayout(memory, at(widths[0]!, extra))
    for (const width of widths.slice(1)) { memory = last.memory; last = resolveWindowResizeLayout(memory, at(width, extra)) }
    return last
  }

  it('宽窗口里来回变化、不越线：不动', () => {
    expect(after([1200])).toEqual({ memory: { workspaceWidth: 1200, shellNarrow: false } })
    const result = after([1200, 1100])
    expect(result.leftOpen).toBeUndefined()
    expect(result.rightPanel).toBeUndefined()
  })
  it('越过 960、左栏开着：收起右栏', () => {
    expect(after([1200, 900]).rightPanel).toBe('collapse')
  })
  it('越过 960、左栏关着：不收起（满足恢复条件，交给恢复）', () => {
    expect(after([1200, 900], { leftOpen: false }).rightPanel).toBe('restore')
  })
  it('越过 720：不管左栏都收起右栏', () => {
    expect(after([800, 700], { leftOpen: false, leftAuto: false }).rightPanel).toBe('collapse')
  })
  it('启动时窗口就窄（第一次测量算越线）：左栏开着、≤ 960 时收起右栏', () => {
    expect(after([900]).rightPanel).toBe('collapse')
  })
  it('拉宽越回 960、左栏开着：恢复右栏', () => {
    expect(after([1200, 900, 1000]).rightPanel).toBe('restore')
  })
  it('从 720 以下拉到 720～960、左栏开着：还不恢复', () => {
    expect(after([800, 700, 800]).rightPanel).toBeUndefined()
  })
  it('窗口越过 720、没手动开合过左栏：收起左栏；越回去展开左栏', () => {
    expect(after([800, 700]).leftOpen).toBe(false)
    expect(after([800, 700, 800]).leftOpen).toBe(true)
  })
  it('手动开合过左栏：窗口越过 720 不动左栏', () => {
    expect(after([800, 700], { leftAuto: false }).leftOpen).toBeUndefined()
  })
  it('这一页没有左栏：不动左栏，右栏按左栏关着算', () => {
    const result = after([1200, 900], { leftAvailable: false })
    expect(result.leftOpen).toBeUndefined()
    expect(result.rightPanel).toBe('restore')
  })
  it('完整视图里的侧聊：不收起', () => {
    expect(after([1200, 900], { rightRetained: true }).rightPanel).not.toBe('collapse')
    expect(after([800, 700], { rightRetained: true }).rightPanel).not.toBe('collapse')
  })
  it('这一页不显示右栏：不收起', () => {
    expect(after([1200, 900], { rightAvailable: false }).rightPanel).not.toBe('collapse')
  })
})

describe('左栏宽度上限（统一单栏：不超过 468，也不超过窗口宽度减 240）', () => {
  it.each([
    [1600, 468],
    [700, 460],
    [500, 260],
    [400, 220],
    [0, 468],
  ])('窗口 %d → 左栏最宽 %d', (width, expected) => {
    expect(navigationSidebarWidthLimitFor(width)).toBe(expected)
  })
})

describe('左栏布局状态', () => {
  const layoutFixture = (open = true) => {
    const preferences = { read: vi.fn(() => ({ width: '420', open })), writeWidth: vi.fn(), writeOpen: vi.fn() }
    return { preferences, layout: createShellLayout(preferences) }
  }
  it('窗口变窄本身不收起左栏，只收紧宽度上限', () => {
    const { layout } = layoutFixture()
    layout.measure(1600); layout.measure(600)
    expect(layout.store.getState().open).toBe(true)
    expect(layout.width()).toBe(360)
    layout.dispose()
  })
  it('窄窗口里显式展开左栏：直接展开，写开合偏好', () => {
    const { layout, preferences } = layoutFixture(false)
    layout.measure(700); layout.setOpen(true)
    expect(layout.store.getState().open).toBe(true)
    expect(preferences.writeOpen).toHaveBeenCalledWith(true)
    layout.dispose()
  })
  it('自动开合不写偏好；自动收起的可以贴边窥视', () => {
    const { layout, preferences } = layoutFixture()
    layout.measure(1200)
    layout.setAutoOpen(false)
    expect(layout.store.getState()).toMatchObject({ open: false, autoCollapsed: true })
    layout.peek(4)
    expect(layout.store.getState().peeking).toBe(true)
    layout.setAutoOpen(true)
    expect(layout.store.getState()).toMatchObject({ open: true, autoCollapsed: false, peeking: false })
    expect(preferences.writeOpen).not.toHaveBeenCalled()
    layout.dispose()
  })
  it('手动开合过之后不再自动管理；上次关着启动也算用户的选择', () => {
    const open = layoutFixture()
    expect(open.layout.autoManaged()).toBe(true)
    open.layout.toggle()
    expect(open.layout.autoManaged()).toBe(false)
    open.layout.dispose()
    const closed = layoutFixture(false)
    expect(closed.layout.autoManaged()).toBe(false)
    closed.layout.dispose()
  })
})

describe('应用外壳：窗口越线时收放左右栏', () => {
  it('窗口从 1200 缩到 900（左栏开着）：右栏自动收起；拉回 1200 恢复', async () => {
    const f = await panelsFixture(cleanup)
    f.panels.openBrowser()
    expect(f.panels.current().open).toBe(true)
    f.shell.layout.measure(1200); f.shell.layout.measure(900)
    expect(f.panels.current().open).toBe(false)
    f.shell.layout.measure(1200)
    expect(f.panels.current().open).toBe(true)
  })
  it('自动收起记在各自的会话上：中途换过会话，变宽后照样恢复，记住的开合也不变', async () => {
    const f = await panelsFixture(cleanup)
    f.panels.openBrowser()
    f.shell.layout.measure(1200); f.shell.layout.measure(900)
    f.app.workspace.selectSession('b')
    f.panels.persist()
    expect(f.prefs.writeOpenScopes.mock.lastCall![0]).toEqual(['chat:a'])
    f.app.workspace.selectSession('a')
    expect(f.panels.current().open).toBe(false)
    f.shell.layout.measure(1200)
    expect(f.panels.current().open).toBe(true)
  })
  it('自动收起后用户手动打开右栏：在窄窗口里保持打开，不越线不再收', async () => {
    const f = await panelsFixture(cleanup)
    f.panels.openBrowser()
    f.shell.layout.measure(1200); f.shell.layout.measure(900)
    f.panels.toggleSide()
    expect(f.panels.current().open).toBe(true)
    f.shell.layout.measure(880)
    expect(f.panels.current().open).toBe(true)
  })
  it('用户手动关掉的右栏：拉宽不弹回来', async () => {
    const f = await panelsFixture(cleanup)
    f.panels.openBrowser()
    f.shell.layout.measure(1200)
    f.panels.toggleSide()
    f.shell.layout.measure(900); f.shell.layout.measure(1200)
    expect(f.panels.current().open).toBe(false)
  })
  it('窗口缩到 720 以下：左栏自动收起；拉回自动展开', async () => {
    const f = await panelsFixture(cleanup)
    f.shell.layout.measure(1200); f.shell.layout.measure(700)
    expect(f.shell.layout.store.getState()).toMatchObject({ open: false, autoCollapsed: true })
    f.shell.layout.measure(1200)
    expect(f.shell.layout.store.getState().open).toBe(true)
  })
  it('手动开合过左栏：窗口越过 720 不再自动开合', async () => {
    const f = await panelsFixture(cleanup)
    f.shell.layout.measure(1200)
    f.shell.layout.toggle(); f.shell.layout.toggle()
    f.shell.layout.measure(700)
    expect(f.shell.layout.store.getState().open).toBe(true)
  })
  it('上次关着左栏启动：拉宽不自动展开', async () => {
    const f = await panelsFixture(cleanup, {}, { width: null, open: false })
    f.shell.layout.measure(700); f.shell.layout.measure(1200)
    expect(f.shell.layout.store.getState().open).toBe(false)
  })
})
