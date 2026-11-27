// @vitest-environment jsdom
// 右栏宽度照 Codex 右侧面板（Codex 26.1117 的 app-shell 宽度模块）：
// - 范围：最宽 max(320, 工作区 − 352)，即开着右栏时至少给对话留 352；最窄 min(320, 最宽)。
// - 比例的含义是「在最窄与最宽之间的位置」：0 是最窄、1 是最宽（不是占工作区的比例）。
// - 默认宽度：max(320, min(1.6 × 窗口内容高, 工作区 − 500), min(640, 工作区 − 352))；
//   没存过比例时，第一次量到工作区尺寸时按它算出比例，这次运行里固定下来，不写偏好（拖过才写）。
// - 旧版存的是「右栏占工作区的比例」：第一次量到工作区宽度时换成同样的像素宽度，再转成新含义的比例写进新键。
// 功能标签自己声明的最小宽度照旧只抬下限（我们的扩展，Codex 没有）。
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  changePanelRatioFromWidth,
  changePanelWidthFromRatio,
  changePanelWidthRange,
  defaultChangePanelWidth,
  resolveWorkspaceColumnLayout,
} from '@/lib/app-layout'
import { panelPreferencesService } from '@/services/panel-preferences.service'
import { panelsFixture } from './helpers/react-panels'

const cleanup: (() => void)[] = []
afterEach(() => { for (const close of cleanup.splice(0).reverse()) close(); vi.unstubAllGlobals(); localStorage.clear() })

describe('宽度规则（纯函数）', () => {
  it('范围：最宽给对话至少留 352，最窄 320', () => {
    expect(changePanelWidthRange(1000)).toEqual({ min: 320, max: 648 })
    expect(changePanelWidthRange(2000)).toEqual({ min: 320, max: 1648 })
  })
  it('工作区窄到 672 以下：最宽也只有 320，最窄跟着是 320', () => {
    expect(changePanelWidthRange(600)).toEqual({ min: 320, max: 320 })
    expect(changePanelWidthRange(0)).toEqual({ min: 320, max: 320 })
  })
  it('比例 0 是最窄、1 是最宽，中间按线性', () => {
    expect(changePanelWidthFromRatio(0, 1000)).toBe(320)
    expect(changePanelWidthFromRatio(1, 1000)).toBe(648)
    expect(changePanelWidthFromRatio(0.5, 1000)).toBe(484)
  })
  it('比例越界按 0～1 夹住', () => {
    expect(changePanelWidthFromRatio(-1, 1000)).toBe(320)
    expect(changePanelWidthFromRatio(3, 1000)).toBe(648)
  })
  it('宽度换比例：先夹进范围再换；范围只有一个值时比例是 0', () => {
    expect(changePanelRatioFromWidth(484, 1000)).toBe(0.5)
    expect(changePanelRatioFromWidth(100, 1000)).toBe(0)
    expect(changePanelRatioFromWidth(900, 1000)).toBe(1)
    expect(changePanelRatioFromWidth(400, 600)).toBe(0)
  })
  it.each([
    ['大窗口（Codex 实测窗口量级）', 1579, 970, 1079],
    ['中等窗口', 936, 800, 584],
    ['小窗口：至少 320', 600, 800, 320],
    ['超宽窗口：不超过高度的 1.6 倍', 3000, 900, 1440],
  ])('默认宽度：%s，工作区 %d、高 %d → %d', (_name, width, height, expected) => {
    expect(defaultChangePanelWidth(width, height)).toBe(expected)
  })
})

describe('工作区列宽', () => {
  it('按比例算右栏宽度，范围是新的最窄与最宽，剩下的给对话', () => {
    expect(resolveWorkspaceColumnLayout(1000, true, 0.5)).toEqual({
      workspaceWidth: 1000, chatWidth: 516, changePanelWidth: 484, changePanelMinWidth: 320, changePanelMaxWidth: 648,
    })
  })
  it('功能标签声明的最小宽度只抬下限', () => {
    const layout = resolveWorkspaceColumnLayout(1000, true, 0, false, 500)
    expect(layout.changePanelMinWidth).toBe(500)
    expect(layout.changePanelWidth).toBe(500)
  })
  it('完整视图照旧占满工作区', () => {
    expect(resolveWorkspaceColumnLayout(1000, true, 0.5, true).changePanelWidth).toBe(1000)
  })
})

describe('面板状态：比例的初值与迁移', () => {
  it('没存过：第一次量到工作区尺寸时按默认宽度定比例，不写偏好', async () => {
    vi.stubGlobal('innerHeight', 900)
    const f = await panelsFixture(cleanup, { ratio: Number.NaN, panelRatio: Number.NaN })
    f.panels.setSize(1000, 800)
    // 默认宽度 max(320, min(1440, 500), min(640, 648)) = 640 → 比例 (640 − 320) / (648 − 320)
    expect(f.panels.store.getState().ratio).toBeCloseTo(320 / 328, 6)
    expect(f.prefs.writeRatio).not.toHaveBeenCalled()
  })
  it('存过新含义的比例：直接用，不改写', async () => {
    const f = await panelsFixture(cleanup, { ratio: 0.35, panelRatio: 0.25 })
    f.panels.setSize(1000, 800)
    expect(f.panels.store.getState().ratio).toBe(0.25)
    expect(f.prefs.writeRatio).not.toHaveBeenCalled()
  })
  it('只存过旧比例（占工作区 35%）：换成同样的像素宽度，再转成新比例写进新键', async () => {
    const f = await panelsFixture(cleanup, { ratio: 0.35, panelRatio: Number.NaN })
    f.panels.setSize(1000, 800)
    const ratio = f.panels.store.getState().ratio
    expect(changePanelWidthFromRatio(ratio, 1000)).toBe(350)
    expect(f.prefs.writeRatio).toHaveBeenCalledWith(ratio)
  })
  it('旧比例超过旧版的上限（旧版给对话留 440）：按旧版实际画出来的宽度换', async () => {
    const f = await panelsFixture(cleanup, { ratio: 0.9, panelRatio: Number.NaN })
    f.panels.setSize(1000, 800)
    expect(changePanelWidthFromRatio(f.panels.store.getState().ratio, 1000)).toBe(560)
  })
  it('第一次量到之后窗口再变：比例不跟着重算', async () => {
    vi.stubGlobal('innerHeight', 900)
    const f = await panelsFixture(cleanup, { ratio: Number.NaN, panelRatio: Number.NaN })
    f.panels.setSize(1000, 800)
    const ratio = f.panels.store.getState().ratio
    f.panels.setSize(1400, 800)
    expect(f.panels.store.getState().ratio).toBe(ratio)
  })
})

describe('偏好存储', () => {
  it('新含义的比例写进新键，旧键不动', () => {
    localStorage.setItem('ftai.change-sidebar-width', '0.35')
    panelPreferencesService.writeRatio(0.4)
    expect(localStorage.getItem('ftai.change-sidebar-width')).toBe('0.35')
    expect(panelPreferencesService.read()).toMatchObject({ ratio: 0.35, panelRatio: 0.4 })
  })
  it('没有新键时 panelRatio 是 NaN', () => {
    localStorage.setItem('ftai.change-sidebar-width', '0.35')
    expect(panelPreferencesService.read().panelRatio).toBeNaN()
  })
})
