// 画中画的纯几何：默认落点、长边夹取、按宽高比算高、拖动松手吸附到角、避开输入框、放不下时按比例缩小。
// 偏好里记的、agentViewRect 收到的 width 是卡片的「长边」：横版时是宽，竖版时是高；调大小的范围 240～400。
// 拖动：每一轮从右上角打开，松手吸附到角（水平、竖直各自判断，越过离原来那一边 1/3 处就换边），角不记偏好。
// 对齐「来源」卡片：默认长边 272；四个角距对话区左右 12、上下 8；与「来源」卡片（及输入框）之间隔 12。
import { describe, expect, it } from 'vitest'
import {
  AGENT_VIEW_DEFAULT_CORNER, AGENT_VIEW_DEFAULT_WIDTH, AGENT_VIEW_FALLBACK_ASPECT, AGENT_VIEW_MAX_WIDTH, AGENT_VIEW_MIN_WIDTH,
  agentViewFits, agentViewHeight, agentViewRect, clampAgentViewWidth, fittingAgentViewCorner, nearestAgentViewCorner, type AgentViewCorner, type AgentViewRect,
} from '@/lib/agent-view/agent-view-geometry'

// 对话区：左 100、上 50、宽 1000、高 800，即右边 1100、下边 850。
const area: AgentViewRect = { left: 100, top: 50, width: 1000, height: 800 }
const right = (rect: AgentViewRect) => rect.left + rect.width
const bottom = (rect: AgentViewRect) => rect.top + rect.height
const intersects = (a: AgentViewRect, b: AgentViewRect) => a.left < right(b) && b.left < right(a) && a.top < bottom(b) && b.top < bottom(a)
const AGENT_VIEW_CORNERS_LIST: readonly AgentViewCorner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

describe('场景：调大小，长边只能在 240～400 之间', () => {
  it.each([[239, 240], [240, 240], [400, 400], [401, 400], [640, 400], [0, 240], [-50, 240], [10_000, 400]])('长边 %d 夹成 %d', (input, expected) => {
    expect(clampAgentViewWidth(input)).toBe(expected)
  })
  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('坏数据 %d 回到默认长边 272', input => {
    expect(clampAgentViewWidth(input)).toBe(272)
  })
})

describe('场景：高度按画面宽高比跟着变', () => {
  it.each([[320, 2, 160], [320, 16 / 9, 180], [640, 16 / 10, 400], [240, 1, 240], [300, 0.75, 400]])('宽 %d、宽高比 %d → 高 %d', (width, aspect, height) => {
    expect(agentViewHeight(width, aspect)).toBe(height)
  })
  it('宽高比未知时用兜底宽高比', () => {
    expect(agentViewHeight(320, null)).toBe(Math.round(320 / AGENT_VIEW_FALLBACK_ASPECT))
  })
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('宽高比是坏数据 %d 时也用兜底', aspect => {
    expect(agentViewHeight(320, aspect)).toBe(agentViewHeight(320, null))
  })
})

describe('落点：停在某个角，距对话区左右边 12、上下边 8', () => {
  // 对齐「来源」卡片后边距拆成左右 12、上下 8，不再是一个 AGENT_VIEW_MARGIN 能表示的数，常量表里不再查它，位置一律按字面量断言。
  it('默认（右上角、距右 12、距顶 8、长边 272、宽高比未知按 4:3 → 272×204）', () => {
    expect([AGENT_VIEW_DEFAULT_CORNER, AGENT_VIEW_DEFAULT_WIDTH, AGENT_VIEW_MIN_WIDTH, AGENT_VIEW_MAX_WIDTH]).toEqual(['top-right', 272, 240, 400])
    expect(agentViewRect({ area, corner: 'top-right', width: 272, aspect: null }))
      .toEqual({ left: 1100 - 12 - 272, top: 50 + 8, width: 272, height: 204 })
  })
  it.each<[AgentViewCorner, number, number]>([
    ['top-left', 112, 58],
    ['top-right', 1100 - 12 - 320, 58],
    ['bottom-left', 112, 850 - 8 - 160],
    ['bottom-right', 1100 - 12 - 320, 850 - 8 - 160],
  ])('%s', (corner, left, top) => {
    expect(agentViewRect({ area, corner, width: 320, aspect: 2 })).toEqual({ left, top, width: 320, height: 160 })
  })
  it('长边在落点里再夹一次', () => {
    expect(agentViewRect({ area, corner: 'top-left', width: 900, aspect: 2 })).toMatchObject({ width: 400, height: 200 })
    expect(agentViewRect({ area, corner: 'top-left', width: 100, aspect: 2 })).toMatchObject({ width: 240, height: 120 })
  })
})

describe('场景：把画中画拖到左下角附近松手，吸附到左下角，不压住输入框', () => {
  // 从默认的右上角拖过来（水平、竖直各自判断，中心越过离原来那一边 1/3 处就换边）：拖到左下角附近，两边都换。
  it('松手时按中心的位置吸附：水平越过离右边 1/3、竖直越过离上边 1/3，吸到左下角', () => {
    expect(nearestAgentViewCorner({ left: 130, top: 600, width: 320, height: 200 }, area)).toBe('bottom-left')
  })
  it.each<[AgentViewRect, AgentViewCorner]>([
    [{ left: 110, top: 60, width: 320, height: 200 }, 'top-left'],
    [{ left: 760, top: 60, width: 320, height: 200 }, 'top-right'],
    [{ left: 110, top: 640, width: 320, height: 200 }, 'bottom-left'],
    [{ left: 760, top: 640, width: 320, height: 200 }, 'bottom-right'],
    // 拖出对话区外也吸附回中心所在的那一侧。
    [{ left: -500, top: 2000, width: 320, height: 200 }, 'bottom-left'],
    [{ left: 3000, top: -400, width: 320, height: 200 }, 'top-right'],
  ])('%o → %s', (rect, corner) => {
    expect(nearestAgentViewCorner(rect, area)).toBe(corner)
  })

  // 输入框贴在对话区底部：左 300～900、上 700～820，左下角的默认落点（112～432、602～842）会压住它。
  const composer: AgentViewRect = { left: 300, top: 700, width: 600, height: 120 }
  it('吸附到左下角时压住输入框就竖直让开：仍贴左边 12 像素，不与输入框相交，不出对话区', () => {
    const rect = agentViewRect({ area, corner: 'bottom-left', width: 320, aspect: null, avoid: [composer] })
    expect(intersects(rect, composer)).toBe(false)
    expect(rect.left).toBe(112)
    expect(rect.width).toBe(320)
    expect(rect.height).toBe(agentViewHeight(320, null))
    expect(bottom(rect)).toBeLessThanOrEqual(composer.top)
    expect(rect.top).toBeGreaterThanOrEqual(area.top)
  })
  it('右下角同样避开输入框', () => {
    const rect = agentViewRect({ area, corner: 'bottom-right', width: 320, aspect: 2, avoid: [composer] })
    expect(intersects(rect, composer)).toBe(false)
    expect(right(rect)).toBe(1100 - 12)
    expect(bottom(rect)).toBeLessThanOrEqual(composer.top)
  })
  it('不相交时不挪：输入框只占右半边时左下角照常贴边', () => {
    const narrow: AgentViewRect = { left: 700, top: 700, width: 380, height: 120 }
    expect(agentViewRect({ area, corner: 'bottom-left', width: 320, aspect: 2, avoid: [narrow] })).toEqual({ left: 112, top: 850 - 8 - 160, width: 320, height: 160 })
  })
  it('上方的角不受底部输入框影响', () => {
    expect(agentViewRect({ area, corner: 'top-left', width: 320, aspect: 2, avoid: [composer] })).toEqual({ left: 112, top: 58, width: 320, height: 160 })
  })
})

describe('第 7 条：画中画卡片的高度不超过对话区可用的高度（扣掉边距与输入框），超出时按比例缩小', () => {
  // 对话区 1000×600；输入框贴底占满整宽（上 400、高 200）。上边距 8，与输入框之间隔 12：
  // 可用高度 = 400 − 8 − 12 = 380，左右贴边 12，上方的角距顶 8，底下的角与输入框正好隔 12。
  const wide: AgentViewRect = { left: 0, top: 0, width: 1000, height: 600 }
  const bar: AgentViewRect = { left: 0, top: 400, width: 1000, height: 200 }
  it.each<AgentViewCorner>(['top-left', 'top-right', 'bottom-left', 'bottom-right'])('%s：16:9 长边 400 放得下不缩；0.8（竖长）长边 400 缩到高度放得下，仍不压输入框，左右贴边 12', corner => {
    // 16:9：长边 400 → 400×225，放得下，不缩。
    expect(agentViewRect({ area: wide, corner, width: 400, aspect: 16 / 9, avoid: [bar] })).toMatchObject({ width: 400, height: 225 })
    // 0.8：长边 400 → 320×400，放不下；按比例缩小，直到高度放得下。
    const rect = agentViewRect({ area: wide, corner, width: 400, aspect: 0.8, avoid: [bar] })
    expect(rect.height).toBeLessThanOrEqual(380)
    expect(rect.width).toBeLessThan(320)
    expect(Math.abs(rect.width - rect.height * 0.8)).toBeLessThanOrEqual(1)
    expect(intersects(rect, bar)).toBe(false)
    if (corner.endsWith('left')) expect(rect.left).toBe(12); else expect(right(rect)).toBe(1000 - 12)
    if (corner.startsWith('top')) expect(rect.top).toBe(8); else expect(bar.top - bottom(rect)).toBe(12)
    // 缩到正好放下可用高度 380。
    near(rect.height, 380)
  })
  it('没有输入框时可用高度是对话区高度扣掉上下边距：400 − 8 − 8 = 384，缩到正好放下', () => {
    const rect = agentViewRect({ area: { left: 0, top: 0, width: 1000, height: 400 }, corner: 'top-right', width: 400, aspect: 0.8 })
    near(rect.height, 384)
    expect(Math.abs(rect.width - rect.height * 0.8)).toBeLessThanOrEqual(1)
    expect(rect.top).toBe(8)
    expect(bottom(rect)).toBeLessThanOrEqual(400 - 8)
  })
})

// ── 卡片按长边限制，窄对话区不越界 ────────────────────

/** 两个数相差不超过 1 像素（取整规则交给实现）。 */
const near = (actual: number, expected: number) => expect(Math.abs(actual - expected), `${actual} 应约等于 ${expected}`).toBeLessThanOrEqual(1)
/** 卡片完整留在对话区里：左右各留 12、上下各留 8（对齐「来源」卡片后的边距）。 */
function inside(rect: AgentViewRect, box: AgentViewRect) {
  expect(rect.left).toBeGreaterThanOrEqual(box.left + 12)
  expect(rect.top).toBeGreaterThanOrEqual(box.top + 8)
  expect(right(rect)).toBeLessThanOrEqual(right(box) - 12)
  expect(bottom(rect)).toBeLessThanOrEqual(bottom(box) - 8)
}

describe('场景：用户把卡片往大拖——16:9 卡片最大 400×225，再拖不再变大', () => {
  it('长边 400 → 400×225；拖到 401、500、640 仍是 400×225', () => {
    for (const long of [400, 401, 500, 640]) expect(agentViewRect({ area, corner: 'top-right', width: long, aspect: 16 / 9 })).toMatchObject({ width: 400, height: 225 })
  })
})

describe('场景：用户把卡片往小拖——16:9 最小 240×135；竖版 3:4 最小时高度 240', () => {
  it('16:9：长边 240 → 240×135，拖到 200、0 仍是 240×135；3:4：长边 240 → 180×240', () => {
    for (const long of [240, 200, 0]) expect(agentViewRect({ area, corner: 'top-left', width: long, aspect: 16 / 9 })).toMatchObject({ width: 240, height: 135 })
    expect(agentViewRect({ area, corner: 'top-left', width: 240, aspect: 3 / 4 })).toMatchObject({ width: 180, height: 240 })
    expect(agentViewRect({ area, corner: 'top-left', width: 100, aspect: 3 / 4 })).toMatchObject({ width: 180, height: 240 })
  })
})

describe('场景：竖版画面（宽高比小于 1）——高度不超过 400，宽度按比例', () => {
  it('3:4：长边 400 → 300×400，拖到 500 仍是 300×400；长边 320 → 240×320', () => {
    for (const long of [400, 500]) expect(agentViewRect({ area, corner: 'top-right', width: long, aspect: 3 / 4 })).toMatchObject({ width: 300, height: 400 })
    expect(agentViewRect({ area, corner: 'top-right', width: 320, aspect: 3 / 4 })).toMatchObject({ width: 240, height: 320 })
  })
  it('正方形（宽高比 1）：长边就是宽和高', () => {
    expect(agentViewRect({ area, corner: 'top-right', width: 400, aspect: 1 })).toMatchObject({ width: 400, height: 400 })
    expect(agentViewRect({ area, corner: 'top-right', width: 640, aspect: 1 })).toMatchObject({ width: 400, height: 400 })
  })
})

describe('场景：第一次出现、偏好里没有记过大小——长边 272（等于「来源」卡片宽，16:9 时 272×153）', () => {
  it('默认长边是 272；16:9 时 272×153，3:4 时 204×272', () => {
    expect(AGENT_VIEW_DEFAULT_WIDTH).toBe(272)
    expect(agentViewRect({ area, corner: 'top-right', width: 272, aspect: 16 / 9 })).toMatchObject({ width: 272, height: 153 })
    expect(agentViewRect({ area, corner: 'top-right', width: 272, aspect: 3 / 4 })).toMatchObject({ width: 204, height: 272 })
  })
})

describe('场景：窗口变窄，对话区可用宽度不够时卡片按比例缩小，不越出对话区', () => {
  it('对话区约 655 宽、长边 400：照常 400 宽、距右 12 距顶 8；对话区宽 300（可用 300 − 24 = 276）：缩到 276 宽、保持比例；对话区变宽后恢复 400', () => {
    const normal: AgentViewRect = { left: 0, top: 0, width: 655, height: 600 }
    const card = agentViewRect({ area: normal, corner: 'top-right', width: 400, aspect: 16 / 9 })
    expect(card).toEqual({ left: 655 - 12 - 400, top: 8, width: 400, height: 225 })
    inside(card, normal)
    for (const corner of AGENT_VIEW_CORNERS_LIST) {
      const narrow: AgentViewRect = { left: 50, top: 20, width: 300, height: 600 }
      const rect = agentViewRect({ area: narrow, corner, width: 400, aspect: 16 / 9 })
      expect(rect.width, corner).toBe(276)
      near(rect.height, 276 / (16 / 9))
      expect(rect.left, corner).toBe(62)
      inside(rect, narrow)
    }
    // 对话区重新变宽：同样的长边 400 恢复成 400×225（几何不记状态，偏好里记的值不变）。
    expect(agentViewRect({ area: { left: 0, top: 0, width: 1000, height: 600 }, corner: 'top-right', width: 400, aspect: 16 / 9 })).toMatchObject({ width: 400, height: 225 })
  })
  it('竖版 3:4 在窄对话区：宽度放不下时同样按比例缩小（对话区宽 280、可用 256 → 256×341）', () => {
    const narrow: AgentViewRect = { left: 0, top: 0, width: 280, height: 800 }
    const rect = agentViewRect({ area: narrow, corner: 'top-left', width: 400, aspect: 3 / 4 })
    expect(rect.width).toBe(256)
    near(rect.height, 256 / 0.75)
    inside(rect, narrow)
  })
  it('缩小时可以小于 240：对话区宽 200（可用 176）→ 176 宽', () => {
    const tiny: AgentViewRect = { left: 0, top: 0, width: 200, height: 600 }
    const rect = agentViewRect({ area: tiny, corner: 'bottom-right', width: 272, aspect: 16 / 9 })
    expect(rect.width).toBe(176)
    inside(rect, tiny)
  })
})

describe('场景：宽、高都放不下——取两者里更小的那个缩放结果，卡片完整留在对话区里（左右留 12、上下留 8）', () => {
  it('16:9 宽更紧 → 276×155；16:9 高更紧 → 238×134；3:4 高更紧 → 213×284；四个角都留在对话区里', () => {
    const cases: [AgentViewRect, number, number, number][] = [
      // 可用 276×184：按宽缩 → 276×155（高放得下）；按高缩 → 327×184（宽放不下）。取更小的：276×155。
      [{ left: 0, top: 0, width: 300, height: 200 }, 16 / 9, 276, 155],
      // 可用 276×134：按宽缩 → 276×155（高放不下）；按高缩 → 238×134。取更小的：238×134。
      [{ left: 0, top: 0, width: 300, height: 150 }, 16 / 9, 238, 134],
      // 可用 256×284：按宽缩 → 256×341（高放不下）；按高缩 → 213×284。取更小的：213×284。
      [{ left: 0, top: 0, width: 280, height: 300 }, 3 / 4, 213, 284],
    ]
    for (const [box, aspect, width, height] of cases) for (const corner of AGENT_VIEW_CORNERS_LIST) {
      const rect = agentViewRect({ area: box, corner, width: 400, aspect })
      near(rect.width, width)
      near(rect.height, height)
      expect(Math.abs(rect.width - rect.height * aspect)).toBeLessThanOrEqual(1)
      inside(rect, box)
    }
  })
})

// ── 对齐「来源」卡片 ─────────────────────────────────────
// 「来源」卡片固定宽 272、距右 12、距顶 8。在对话区 { left 100, top 50, 1000×800 } 里就是 { left 816, top 58, 272×200 }。

const summary: AgentViewRect = { left: 1100 - 12 - 272, top: 50 + 8, width: 272, height: 200 }

describe('场景：有来源卡片，画中画停在右上角，没调过大小', () => {
  it('长边 272（16:9 时 272×153）；右边距对话区右边 12、与来源卡片右边对齐；顶边在来源卡片底下 12', () => {
    const rect = agentViewRect({ area, corner: 'top-right', width: 272, aspect: 16 / 9, avoid: [summary] })
    expect(rect).toEqual({ left: 816, top: 58 + 200 + 12, width: 272, height: 153 })
    expect(right(rect)).toBe(right(summary))
    expect(rect.top - bottom(summary)).toBe(12)
  })
})

describe('场景：没有来源卡片', () => {
  it('右上角距右 12、距顶 8：正好是来源卡片本来的位置', () => {
    const rect = agentViewRect({ area, corner: 'top-right', width: 272, aspect: 16 / 9 })
    expect(rect).toEqual({ left: 1100 - 12 - 272, top: 50 + 8, width: 272, height: 153 })
    expect({ left: rect.left, top: rect.top }).toEqual({ left: summary.left, top: summary.top })
  })
})

describe('场景：停在左上、左下、右下', () => {
  it.each<[AgentViewCorner, number, number]>([
    ['top-left', 100 + 12, 50 + 8],
    ['bottom-left', 100 + 12, 850 - 8 - 153],
    ['bottom-right', 1100 - 12 - 272, 850 - 8 - 153],
  ])('%s：距左右边 12、距上下边 8（右上角的来源卡片不影响这几个角）', (corner, left, top) => {
    expect(agentViewRect({ area, corner, width: 272, aspect: 16 / 9, avoid: [summary] })).toEqual({ left, top, width: 272, height: 153 })
  })
  // 底下的角与输入框之间也隔 12（原来 24），与来源卡片的间隔一样。
  it.each<AgentViewCorner>(['bottom-left', 'bottom-right'])('%s：压到输入框时与输入框隔 12', corner => {
    const composer: AgentViewRect = { left: 100, top: 700, width: 1000, height: 120 }
    const rect = agentViewRect({ area, corner, width: 272, aspect: 16 / 9, avoid: [composer] })
    expect(composer.top - bottom(rect)).toBe(12)
    if (corner === 'bottom-left') expect(rect.left).toBe(112); else expect(right(rect)).toBe(1100 - 12)
  })
})

describe('场景：用户调过大小（例如 400）', () => {
  it('用调过的长边；有来源卡片时右边仍与它对齐、在它底下 12；没有来源卡片时距右 12、距顶 8', () => {
    expect(agentViewRect({ area, corner: 'top-right', width: 400, aspect: 16 / 9, avoid: [summary] }))
      .toEqual({ left: 1100 - 12 - 400, top: 58 + 200 + 12, width: 400, height: 225 })
    expect(agentViewRect({ area, corner: 'top-right', width: 400, aspect: 16 / 9 }))
      .toEqual({ left: 1100 - 12 - 400, top: 58, width: 400, height: 225 })
    expect(agentViewRect({ area, corner: 'top-left', width: 400, aspect: 16 / 9 }))
      .toEqual({ left: 112, top: 58, width: 400, height: 225 })
  })
})

describe('场景：「来源」摘要卡被内容撑满右侧整列——右侧两个角判为放不下，不压成 1 像素、不跑出对话区（换到左侧，见下面「停的角放不下」那组）', () => {
  // 真实样式（.chat-summary-card）：距右 12、距顶 8、宽 272，max-height: calc(100% - 16px)。对话区 800×600 时最高 584。
  const small: AgentViewRect = { left: 0, top: 0, width: 800, height: 600 }
  const fullSummary: AgentViewRect = { left: 800 - 12 - 272, top: 8, width: 272, height: 584 }
  const inside = (rect: AgentViewRect) =>
    rect.left >= small.left && rect.top >= small.top && right(rect) <= right(small) && bottom(rect) <= bottom(small)

  it.each<AgentViewCorner>(['top-right', 'bottom-right'])('%s：这一列没有可停的空间，判为放不下', corner => {
    expect(agentViewFits({ area: small, corner, width: 272, aspect: 16 / 9, avoid: [fullSummary] })).toBe(false)
  })

  it.each<AgentViewCorner>(['top-left', 'bottom-left'])('%s：左侧不受影响，照常放得下', corner => {
    expect(agentViewFits({ area: small, corner, width: 272, aspect: 16 / 9, avoid: [fullSummary] })).toBe(true)
  })

  it.each<AgentViewCorner>(['top-right', 'bottom-right'])('%s：即使被调用，落点也留在对话区里', corner => {
    const rect = agentViewRect({ area: small, corner, width: 272, aspect: 16 / 9, avoid: [fullSummary] })
    expect(inside(rect), JSON.stringify(rect)).toBe(true)
  })

  it('平常（摘要卡高 200）右上角照常放得下', () => {
    const summary200: AgentViewRect = { ...fullSummary, height: 200 }
    expect(agentViewFits({ area: small, corner: 'top-right', width: 272, aspect: 16 / 9, avoid: [summary200] })).toBe(true)
  })
})

describe('停的角放不下时换到放得下的角——先同一侧的另一个角，再另一侧', () => {
  const small: AgentViewRect = { left: 0, top: 0, width: 800, height: 600 }
  /** 「来源」摘要卡占满右侧整列（同上一组）。 */
  const fullRight: AgentViewRect = { left: 800 - 12 - 272, top: 8, width: 272, height: 584 }
  const place = (corner: AgentViewCorner, avoid: AgentViewRect[]) => fittingAgentViewCorner({ area: small, corner, width: 272, aspect: 16 / 9, avoid })

  it.each<AgentViewCorner>(AGENT_VIEW_CORNERS_LIST)('停的角 %s 放得下：就停在它上面', corner => {
    expect(place(corner, [])).toBe(corner)
  })
  it.each<[AgentViewCorner, AgentViewCorner]>([['top-right', 'top-left'], ['bottom-right', 'bottom-left']])('右侧整列被占满、停 %s：同一侧的另一个角也放不下，换到另一侧的 %s', (corner, expected) => {
    expect(place(corner, [fullRight])).toBe(expected)
  })
  it('同一侧上下两个角放不放得下只看这一侧（落点按这一侧的整列算）：右上角放不下时右下角同样放不下，所以落到另一侧同一行的角', () => {
    expect(agentViewFits({ area: small, corner: 'bottom-right', width: 272, aspect: 16 / 9, avoid: [fullRight] })).toBe(false)
    expect(place('top-right', [fullRight]), '不是左下角').toBe('top-left')
  })
  it('四个角都放不下：没有可停的角（null）', () => {
    const everywhere: AgentViewRect = { left: 0, top: 0, width: 800, height: 600 }
    expect(place('top-right', [everywhere])).toBeNull()
  })
})

describe('缩小后长边低于 160 就算放不下——换角，四个角都不行就不显示', () => {
  it('横版：可用宽 160 → 缩到 160×90，放得下；可用宽 159 → 长边 159，放不下', () => {
    const exact: AgentViewRect = { left: 0, top: 0, width: 160 + 24, height: 600 }
    expect(agentViewFits({ area: exact, corner: 'top-right', width: 272, aspect: 16 / 9 })).toBe(true)
    expect(agentViewRect({ area: exact, corner: 'top-right', width: 272, aspect: 16 / 9 })).toMatchObject({ width: 160, height: 90 })
    const short: AgentViewRect = { left: 0, top: 0, width: 159 + 24, height: 600 }
    expect(agentViewFits({ area: short, corner: 'top-right', width: 272, aspect: 16 / 9 })).toBe(false)
  })
  it('竖版 3:4 的长边是高：可用高 160 → 120×160，放得下；可用高 159 → 高 159，放不下', () => {
    const exact: AgentViewRect = { left: 0, top: 0, width: 800, height: 160 + 16 }
    expect(agentViewRect({ area: exact, corner: 'top-left', width: 400, aspect: 3 / 4 })).toMatchObject({ width: 120, height: 160 })
    expect(agentViewFits({ area: exact, corner: 'top-left', width: 400, aspect: 3 / 4 })).toBe(true)
    const short: AgentViewRect = { left: 0, top: 0, width: 800, height: 159 + 16 }
    expect(agentViewFits({ area: short, corner: 'top-left', width: 400, aspect: 3 / 4 })).toBe(false)
  })
  it('「来源」卡片把右侧压得只剩约 60 高（实测叠放缩到 13×12 那种）：右侧判为放不下，换到左侧照常大小', () => {
    const small: AgentViewRect = { left: 0, top: 0, width: 800, height: 600 }
    // 右侧摘要卡从顶边 8 到 520：下面只剩 600 − 8 − 520 − 12 − 8 = 52 高可停。
    const tallSummary: AgentViewRect = { left: 800 - 12 - 272, top: 8, width: 272, height: 520 }
    const input = { area: small, corner: 'top-right' as AgentViewCorner, width: 272, aspect: 16 / 9, avoid: [tallSummary], behind: [16 / 9, 16 / 9] }
    expect(agentViewFits(input)).toBe(false)
    expect(fittingAgentViewCorner(input)).toBe('top-left')
    expect(agentViewRect({ ...input, corner: 'top-left' })).toMatchObject({ width: 272, height: 153 })
  })
  it('四个角都缩到低于 160（对话区宽 180，可用 156）：没有可停的角', () => {
    const narrow: AgentViewRect = { left: 0, top: 0, width: 180, height: 600 }
    for (const corner of AGENT_VIEW_CORNERS_LIST) {
      expect(agentViewFits({ area: narrow, corner, width: 272, aspect: 16 / 9 }), corner).toBe(false)
    }
    expect(fittingAgentViewCorner({ area: narrow, corner: 'top-right', width: 272, aspect: 16 / 9 })).toBeNull()
  })
})
