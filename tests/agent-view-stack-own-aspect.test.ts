// 画中画叠放时每张卡片保持自己的宽高比（照 Codex 26.1117 实测）：
// - 各张的长边统一（横版宽是长边、竖版高是长边），另一边按自己的宽高比；不跟最前那张走，也不被裁成最前那张的形状。
// - 贴着停靠的角错开：停右上角时，第 n 张的右上角比最前那张往左 28n、往下 22n；其余三个角同理往对话区里面。
// - 放不放得下、避开谁按整叠所有卡片的外框算：后面是竖卡片时整叠更高，放不下就按比例一起缩小。
import { describe, expect, it } from 'vitest'
import {
  agentViewFits,
  agentViewRect,
  agentViewStackRects,
  type AgentViewRect,
} from '@/lib/agent-view/agent-view-geometry'

describe('叠放里每张卡片的落点', () => {
  const front: AgentViewRect = { left: 516, top: 8, width: 272, height: 170 }
  it('停右上角：后面的卡片按自己的比例定大小，右上角往左 28n、往下 22n', () => {
    expect(agentViewStackRects(front, 'top-right', [1.6, 0.5, 1.2])).toEqual([
      front,
      { left: 788 - 28 - 136, top: 8 + 22, width: 136, height: 272 },
      { left: 788 - 56 - 272, top: 8 + 44, width: 272, height: 227 },
    ])
  })
  it('停左下角：左下角往右 28n、往上 22n', () => {
    const bottomLeft: AgentViewRect = { left: 12, top: 400, width: 272, height: 170 }
    expect(agentViewStackRects(bottomLeft, 'bottom-left', [1.6, 0.5])).toEqual([
      bottomLeft,
      { left: 12 + 28, top: 570 - 22 - 272, width: 136, height: 272 },
    ])
  })
  it('最前那张是竖的：长边是它的高，后面的横卡片宽取这个长边', () => {
    const portrait: AgentViewRect = { left: 652, top: 8, width: 136, height: 272 }
    expect(agentViewStackRects(portrait, 'top-right', [0.5, 1.6])[1]).toEqual({ left: 788 - 28 - 272, top: 30, width: 272, height: 170 })
  })
  it('后面的卡片和最前那张同比例：与原来一样同样大小', () => {
    const rects = agentViewStackRects(front, 'top-right', [1.6, 1.6, 1.6])
    expect(rects.map(rect => [rect.width, rect.height])).toEqual([[272, 170], [272, 170], [272, 170]])
  })
})

describe('整叠放不放得下按所有卡片的外框算', () => {
  it('后面是竖卡片、整叠更高：放不下就一起缩小（只看最前那张时放得下）', () => {
    const short: AgentViewRect = { left: 0, top: 0, width: 1000, height: 300 }
    // 可停的高 300 − 16 = 284；竖卡片高 = 长边，再往下错开 22，所以长边最多 262。
    expect(agentViewRect({ area: short, corner: 'top-right', width: 272, aspect: 1.6, behind: [0.5] })).toMatchObject({ width: 262, height: 164 })
    // 后面同样是横的：272×170 + 22 放得下，不缩。
    expect(agentViewRect({ area: short, corner: 'top-right', width: 272, aspect: 1.6, behind: [1.6] })).toMatchObject({ width: 272, height: 170 })
  })
  it('最前是竖的、后面是横的、整叠更宽：按宽一起缩小', () => {
    const narrow: AgentViewRect = { left: 0, top: 0, width: 314, height: 600 }
    // 可停的宽 314 − 24 = 290；横卡片宽 = 长边，再往左错开 28，所以长边最多 262，最前那张宽 131。
    expect(agentViewRect({ area: narrow, corner: 'top-right', width: 272, aspect: 0.5, behind: [1.6] })).toMatchObject({ width: 131, height: 262 })
  })
  it('后面的竖卡片让整叠缩到长边不足 160：这个角放不下', () => {
    const tiny: AgentViewRect = { left: 0, top: 0, width: 1000, height: 16 + 22 + 159 }
    expect(agentViewFits({ area: tiny, corner: 'top-right', width: 272, aspect: 1.6, behind: [0.5] })).toBe(false)
    expect(agentViewFits({ area: tiny, corner: 'top-right', width: 272, aspect: 1.6, behind: [1.6] })).toBe(true)
  })
  it('停右上角时整叠贴右边：最前那张的右沿贴着对话区右边距', () => {
    const area: AgentViewRect = { left: 0, top: 0, width: 1000, height: 800 }
    const rect = agentViewRect({ area, corner: 'top-right', width: 272, aspect: 1.6, behind: [0.5, 1.2] })
    expect(rect.left + rect.width).toBe(1000 - 12)
    expect(rect.top).toBe(8)
  })
})
