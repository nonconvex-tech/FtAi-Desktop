/**
 * 画中画（agentView）的纯几何计算：停靠的角、尺寸夹取、按宽高比算尺寸、避开输入框、叠放错开。
 * 不持有任何状态，组件量出对话区与输入框的几何后交给这里算落点。
 *
 * 卡片大小按「长边」限制（参考 Codex 共用小窗的做法）：横版画面时长边是宽，竖版时是高。
 * `agentViewRect` 的 `width`、`AGENT_VIEW_*_WIDTH` 与 `clampAgentViewWidth` 沿用原来的名字，但说的都是长边。
 *
 * 默认停在右上角；拖动松手吸附到最近的角。四个角是同一套规则。
 */

/** 画中画停靠的角：默认右上角（`AGENT_VIEW_DEFAULT_CORNER`），拖动松手吸附到最近的角。 */
export type AgentViewCorner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'

/** 落点，单位是 CSS 像素，与 getBoundingClientRect 同一坐标系。 */
export interface AgentViewRect {
  left: number
  top: number
  width: number
  height: number
}

/*
 * 停靠的位置对齐「来源」卡片：来源卡片在 `styles/react-chat.css` 的 `.chat-summary-card` 里
 * 距右 0.75rem（12）、距顶 0.5rem（8）、宽 `--chat-summary-width`（17rem，272）。画中画默认停在它正下方、右边与它对齐，
 * 没有来源卡片时就占它本来的位置。这几个数与那里的样式对应，改一处要同步另一处。
 */
/** 距对话区左右边的距离，同来源卡片的 `right: 0.75rem`。 */
export const AGENT_VIEW_INSET_X = 12
/** 距对话区上下边的距离，同来源卡片的 `top: 0.5rem`。 */
export const AGENT_VIEW_INSET_Y = 8
/** 与要避开的元素（来源卡片、输入框）之间的间隔。 */
export const AGENT_VIEW_GAP = 12
/** 第一次出现时的长边：等于来源卡片的宽度 `--chat-summary-width`（17rem），默认停在它正下方时左右都对齐。 */
export const AGENT_VIEW_DEFAULT_WIDTH = 272
/** 调大小可调的长边下限。 */
export const AGENT_VIEW_MIN_WIDTH = 240
/** 调大小可调的长边上限（照 Codex 实测：浏览器与电脑操控的卡片长边最大都是 400）。 */
export const AGENT_VIEW_MAX_WIDTH = 400
/**
 * 放不下而缩小时，长边低于这个值就算这个角放不下：原来不设下限，实测会缩到 13×12、
 * 10×6 这种看不清的点，「四个角都放不下」的兜底也永远触发不了。160 约为可调下限 240 的三分之二，**无依据**，实机再调。
 */
export const AGENT_VIEW_FIT_MIN_LONG_EDGE = 160
/** 默认停在右上角：每一轮弹出、重启应用都从这里打开。 */
export const AGENT_VIEW_DEFAULT_CORNER: AgentViewCorner = 'top-right'
/**
 * 叠放时后面每一张往对话区里面错开的距离（停右上角就往左、往下）：第 n 张贴着停靠的角，比最前那张错开 n 步，露出左边与下边一块。
 * 照 Codex 实测：它的画中画窗口每多一张卡片宽 28、高 22。这对数是从窗口尺寸推的，无依据，手动验收时调。
 * 每张卡片按自己的宽高比定大小、长边统一，不跟最前那张变形（照 Codex 26.1117 实测），见 `agentViewStackRects`。
 */
export const AGENT_VIEW_STACK_STEP_X = 28
export const AGENT_VIEW_STACK_STEP_Y = 22
/**
 * 画面宽高比未知（或不是有限正数）时的兜底：4:3。
 * 当初取自内置浏览器 webview 从没展示过时 parked 落点的兜底尺寸 800×600；那个兜底现在是 1280×720（见 `hiddenEntrySize`），
 * 这里的 4:3 照旧保留，没有更硬的依据。
 */
export const AGENT_VIEW_FALLBACK_ASPECT = 4 / 3

export const AGENT_VIEW_CORNERS: readonly AgentViewCorner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

/** 把长边夹进 240～400；不是有限数时回到默认长边。 */
export function clampAgentViewWidth(width: number): number {
  // 偏好或调大小给的可能是坏数据：NaN/Infinity 不能参与夹取（Infinity 会被夹成上限，看起来像用户调过），直接回默认。
  if (!Number.isFinite(width)) return AGENT_VIEW_DEFAULT_WIDTH
  return Math.round(Math.min(AGENT_VIEW_MAX_WIDTH, Math.max(AGENT_VIEW_MIN_WIDTH, width)))
}

/** 按画面宽高比（宽/高）由宽度算高度，取整到像素；宽高比未知或无效时用兜底宽高比。 */
export function agentViewHeight(width: number, aspect: number | null): number {
  return Math.round(width / resolveAgentViewAspect(aspect))
}

/** 能用的宽高比：未知或不是有限正数时按兜底 4:3 横版。 */
export function resolveAgentViewAspect(aspect: number | null): number {
  return aspect !== null && Number.isFinite(aspect) && aspect > 0 ? aspect : AGENT_VIEW_FALLBACK_ASPECT
}

/** 长边换算成卡片的宽高：横版（含正方形）长边是宽，竖版长边是高，另一边按宽高比取整。 */
export function agentViewSize(long: number, aspect: number | null): { width: number; height: number } {
  const ratio = resolveAgentViewAspect(aspect)
  return ratio >= 1 ? { width: long, height: Math.round(long / ratio) } : { width: Math.round(long * ratio), height: long }
}

/**
 * 换到另一边的判定线：中心离开原来那一边、越过对话区这个方向上的这个比例处，就吸到另一边。
 * 按中线（1/2）分时要拖过半个对话区才换得过去，判定区太小，改成 1/3：另一边的判定区占 2/3。**无依据**，手动看。
 */
export const AGENT_VIEW_SNAP_SWITCH = 1 / 3

/**
 * 拖动松手时决定吸附到哪个角：水平、竖直各自判断。原来停在右边的，中心越过离右边 1/3 处就吸到左边；原来在左边的同理，
 * 上下也一样。拖出对话区外时中心也在某一侧，照样吸回那一侧。正好压在判定线上时算换过去（无依据）。
 */
export function nearestAgentViewCorner(rect: AgentViewRect, area: AgentViewRect, from: AgentViewCorner = AGENT_VIEW_DEFAULT_CORNER): AgentViewCorner {
  const x = rect.left + rect.width / 2 - area.left, y = rect.top + rect.height / 2 - area.top
  const fromLeft = from.endsWith('left'), fromTop = from.startsWith('top')
  const left = fromLeft ? x < area.width * AGENT_VIEW_SNAP_SWITCH : x <= area.width * (1 - AGENT_VIEW_SNAP_SWITCH)
  const top = fromTop ? y < area.height * AGENT_VIEW_SNAP_SWITCH : y <= area.height * (1 - AGENT_VIEW_SNAP_SWITCH)
  return top ? (left ? 'top-left' : 'top-right') : (left ? 'bottom-left' : 'bottom-right')
}

/**
 * 叠放时第 `depth` 张（最前那张是 0）相对最前那张的位移：往对话区里面，停右上角时往左、往下，停左下角时往右、往上。
 */
export function agentViewStackShift(corner: AgentViewCorner, depth: number): { x: number; y: number } {
  const atLeft = corner === 'top-left' || corner === 'bottom-left', atTop = corner === 'top-left' || corner === 'top-right'
  return { x: (atLeft ? 1 : -1) * depth * AGENT_VIEW_STACK_STEP_X, y: (atTop ? 1 : -1) * depth * AGENT_VIEW_STACK_STEP_Y }
}

/**
 * 叠放里每张卡片的落点（照 Codex 26.1117 实测）：长边都取最前那张的长边，另一边按各自的宽高比；
 * 第 n 张贴着停靠的角对齐（停在右边的角时右沿对齐、停在下边的角时下沿对齐），再往对话区里面错开 n 步。
 * `aspects` 第一项是最前那张，它的落点原样交回。
 * 放置时按它算整叠的外框（见 `agentViewRect`）；组件按同一规则用样式摆卡片（`data-corner` 贴角，错开交给 transform，换序的「飞」只动 transform）。
 */
export function agentViewStackRects(front: AgentViewRect, corner: AgentViewCorner, aspects: readonly (number | null)[]): AgentViewRect[] {
  const atLeft = corner === 'top-left' || corner === 'bottom-left', atTop = corner === 'top-left' || corner === 'top-right'
  const long = Math.max(front.width, front.height)
  const anchorX = atLeft ? front.left : front.left + front.width, anchorY = atTop ? front.top : front.top + front.height
  return aspects.map((aspect, depth) => {
    if (depth === 0) return front
    const size = agentViewSize(long, aspect), shift = agentViewStackShift(corner, depth)
    return {
      left: (atLeft ? anchorX : anchorX - size.width) + shift.x,
      top: (atTop ? anchorY : anchorY - size.height) + shift.y,
      width: size.width,
      height: size.height,
    }
  })
}

export interface AgentViewRectInput {
  /** 对话区的几何，画中画只能停在它里面。 */
  area: AgentViewRect
  corner: AgentViewCorner
  /** 调过的长边（横版是宽、竖版是高），这里会再夹一次。 */
  width: number
  /** 画面宽高比（宽/高），未知时为 null。 */
  aspect: number | null
  /** 不能压住的区域（输入框等）。 */
  avoid?: readonly AgentViewRect[]
  /**
   * 叠在最前那张后面的各张卡片的宽高比（按叠放顺序，不给为没有）：它们按自己的比例、往里错开，
   * 整叠所有卡片的外框一起要放得下、一起避开输入框与摘要卡。
   */
  behind?: readonly (number | null)[]
}

/**
 * 停在某个角时的落点：距对话区左右边 12、上下边 8，避开 `avoid`（输入框、「来源」摘要卡），整张卡片留在对话区里。
 *
 * 先按长边定出卡片的宽高，再看两样放不放得下，放不下就按宽高比缩小：
 * 1. 宽：不超过对话区宽度扣掉左右各 12；
 * 2. 高：不超过这一列竖直方向能停的范围——对话区上下各留 8，再看与卡片横向重叠的障碍，
 *    在对话区上半部的（摘要卡）把上沿压到它下方，在下半部的（输入框）把下沿抬到它上方，中间都隔 12。
 * 先按宽缩、再按高缩，结果就是两者里更小的那个：缩窄后卡片横向覆盖的范围只会变小，能停的范围不会变矮，所以各算一遍就够。
 * 缩小只是这次显示放不下，调用方传进来的长边不变。停在上方的角贴上沿，停在下方的角贴下沿。
 *
 * 叠着几张时（`behind` 不空），整叠是一个盒子：最前那张贴角，后面的按自己的比例、往里错开（见 `agentViewStackRects`），
 * 盒子是所有卡片的外框。放不放得下、避开谁都按整个盒子算，放不下时整叠按比例一起缩小，交回的是最前那张的落点。
 */
export function agentViewRect(input: AgentViewRectInput): AgentViewRect {
  const placed = placeAgentView(input)
  if (placed) return placed
  // 没有可停的空间（调用方本该先用 agentViewFits 判断、这时不显示）：也不给出越出对话区的落点，
  // 贴着这个角夹回对话区里，宽高至少 1 像素。
  const { area, corner } = input
  const atLeft = corner === 'top-left' || corner === 'bottom-left', atTop = corner === 'top-left' || corner === 'top-right'
  const width = 1, height = 1
  return {
    left: atLeft ? area.left + AGENT_VIEW_INSET_X : area.left + area.width - AGENT_VIEW_INSET_X - width,
    top: atTop ? area.top + AGENT_VIEW_INSET_Y : area.top + area.height - AGENT_VIEW_INSET_Y - height,
    width,
    height,
  }
}

/**
 * 这个角上放不放得下画中画：横向扣掉左右边距后还有宽度，竖向扣掉边距与障碍（摘要卡、输入框）后还有高度。
 * 放不下时（例如「来源」摘要卡被内容撑满了右侧整列）不往这个角放：缩成 1 像素没有意义，硬放就会盖住摘要卡或跑出对话区
 * （MR !73 评审）；换到哪个角见 `fittingAgentViewCorner`，四个角都放不下才不显示。
 * 有空间就照常按比例缩小（可以小于 240），但缩到长边低于 `AGENT_VIEW_FIT_MIN_LONG_EDGE` 也算放不下
 * 。
 */
export function agentViewFits(input: AgentViewRectInput): boolean {
  return placeAgentView(input) !== null
}

/**
 * 停的角放不下时换到哪个角：停的角放不下就换到另一侧同一行的角，两侧都放不下时为 null。
 * 落点按一侧的整列算，同一侧上下两个角放不放得下总是一样，所以只用试这两个。停的角（`input.corner`）不变：空间回来时又落回它。
 */
export function fittingAgentViewCorner(input: AgentViewRectInput): AgentViewCorner | null {
  const [vertical, horizontal] = input.corner.split('-') as ['top' | 'bottom', 'left' | 'right']
  const other: AgentViewCorner = `${vertical}-${horizontal === 'left' ? 'right' : 'left'}`
  return [input.corner, other].find(corner => agentViewFits({ ...input, corner })) ?? null
}

/** 落点计算本体；横向或竖向没有可停的空间时返回 null。 */
function placeAgentView(input: AgentViewRectInput): AgentViewRect | null {
  const { area, corner } = input
  const atLeft = corner === 'top-left' || corner === 'bottom-left', atTop = corner === 'top-left' || corner === 'top-right'
  const avoid = input.avoid ?? [], middle = area.top + area.height / 2, ratio = resolveAgentViewAspect(input.aspect)
  /**
   * 放不下时把宽度缩到 limit（向下取整，保证不超出；没有空间时至少留 1 像素，免得出现负数），高度跟着宽高比走。
   * 可以小于 240；缩得太小算放不下，在最后统一判。
   */
  const shrinkTo = (limit: number) => {
    const width = Math.floor(Math.max(limit, 1))
    return { width, height: agentViewHeight(width, ratio) }
  }
  // 每张卡片的宽、高各占长边的比例：横版宽是长边（1）、高按比例；竖版反过来。第一项是最前那张。
  const factors = [ratio, ...(input.behind ?? []).map(resolveAgentViewAspect)].map(r => ({ w: Math.min(r, 1), h: Math.min(1 / r, 1) }))
  const front = factors[0]!
  const aspects = [input.aspect, ...(input.behind ?? [])]
  /** 最前那张是这个大小时整叠的外框：按 `agentViewStackRects` 从原点摆好每张，取外框（大小与停哪个角无关）。 */
  const box = (size: { width: number; height: number }) => {
    const rects = agentViewStackRects({ left: 0, top: 0, ...size }, 'top-left', aspects)
    return {
      width: Math.max(...rects.map(rect => rect.left + rect.width)),
      height: Math.max(...rects.map(rect => rect.top + rect.height)),
    }
  }
  /** 外框是这个宽度的一叠停在这个角时，外框的左沿与竖直方向能停的上下沿。 */
  const column = (boxWidth: number) => {
    const left = atLeft ? area.left + AGENT_VIEW_INSET_X : area.left + area.width - AGENT_VIEW_INSET_X - boxWidth
    let top = area.top + AGENT_VIEW_INSET_Y, bottom = area.top + area.height - AGENT_VIEW_INSET_Y
    for (const other of avoid) {
      if (!(left < other.left + other.width && other.left < left + boxWidth)) continue
      if (other.top + other.height / 2 < middle) top = Math.max(top, other.top + other.height + AGENT_VIEW_GAP)
      else bottom = Math.min(bottom, other.top - AGENT_VIEW_GAP)
    }
    return { left, top, bottom }
  }
  /**
   * 整叠放进 room 时最前那张的边最多多长：第 n 张这条边 = 最前那张这条边 × 它的占比 ÷ 最前那张的占比，加上 n 步错开，
   * 每张都不超过 room。哪张先顶到就按哪张算；同比例时就是最后一张，与原来按张数算一样。没有空间时为 null。
   */
  const limitOf = (room: number, step: number, part: (factor: { w: number; h: number }) => number) => {
    let limit = Infinity
    for (const [depth, factor] of factors.entries()) {
      const left = room - depth * step
      if (left <= 0) return null
      limit = Math.min(limit, left * part(front) / part(factor))
    }
    return limit
  }
  let size = agentViewSize(clampAgentViewWidth(input.width), ratio)
  const widthLimit = limitOf(area.width - 2 * AGENT_VIEW_INSET_X, AGENT_VIEW_STACK_STEP_X, factor => factor.w)
  if (widthLimit === null) return null
  if (size.width > widthLimit) size = shrinkTo(widthLimit)
  let place = column(box(size).width)
  const heightLimit = limitOf(place.bottom - place.top, AGENT_VIEW_STACK_STEP_Y, factor => factor.h)
  if (heightLimit === null) return null
  if (size.height > heightLimit) {
    size = shrinkTo(heightLimit * ratio)
    place = column(box(size).width)
  }
  // 缩到长边（横版是宽、竖版是高）低于下限就是看不清了，按放不下处理，交给换角与「操控中」兜底。
  if (Math.max(size.width, size.height) < AGENT_VIEW_FIT_MIN_LONG_EDGE) return null
  // 最前那张贴角：停在右边的角时它在整叠的右端（后面的往左错开），停在下边的角时它在整叠的下端。
  return {
    left: atLeft ? place.left : place.left + box(size).width - size.width,
    top: atTop ? place.top : place.bottom - size.height,
    width: size.width,
    height: size.height,
  }
}
