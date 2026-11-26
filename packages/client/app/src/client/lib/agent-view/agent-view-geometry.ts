/**
 * 画中画（agentView）的纯几何计算：停靠的角、尺寸夹取、按宽高比算尺寸、避开输入框。
 * 不持有任何状态，组件量出对话区与输入框的几何后交给这里算落点。
 *
 * 卡片大小按「长边」限制（参考 Codex 共用小窗的做法）：横版画面时长边是宽，竖版时是高。
 * 偏好 `agentView.width`、`agentViewRect` 的 `width`、`AGENT_VIEW_*_WIDTH` 与 `clampAgentViewWidth` 沿用原来的名字，
 * 免得变成接口与偏好键的变更，但它们现在说的都是长边。
 */

/** 画中画停靠的角，全局一份，记在偏好 `agentView.corner`。 */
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
/** 拖动可调的长边下限。 */
export const AGENT_VIEW_MIN_WIDTH = 240
/** 拖动可调的长边上限（照 Codex 实测：浏览器与电脑操控的卡片长边最大都是 400）。 */
export const AGENT_VIEW_MAX_WIDTH = 400
/** 默认停在右上角。 */
export const AGENT_VIEW_DEFAULT_CORNER: AgentViewCorner = 'top-right'
/**
 * 画面宽高比未知（或不是有限正数）时的兜底：4:3。
 * 当初取自内置浏览器 webview 从没展示过时 parked 落点的兜底尺寸 800×600；那个兜底已随「不在侧栏显示时按 1280×720 排版」删掉，
 * 这里的 4:3 照旧保留，没有更硬的依据。
 */
export const AGENT_VIEW_FALLBACK_ASPECT = 4 / 3

export const AGENT_VIEW_CORNERS: readonly AgentViewCorner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

/** 把长边夹进 240～400；不是有限数时回到默认长边。 */
export function clampAgentViewWidth(width: number): number {
  // 偏好或拖动给的可能是坏数据：NaN/Infinity 不能参与夹取（Infinity 会被夹成上限，看起来像用户调过），直接回默认。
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

/** 拖动松手时，按画中画中心落在对话区的哪个象限决定吸附到哪个角。 */
export function nearestAgentViewCorner(rect: AgentViewRect, area: AgentViewRect): AgentViewCorner {
  // 看中心落在哪个象限：拖出对话区外时中心也在某一侧，照样吸回那一侧的角。正好压在分界线上时归右、归下（无依据）。
  const left = rect.left + rect.width / 2 < area.left + area.width / 2
  const top = rect.top + rect.height / 2 < area.top + area.height / 2
  return top ? (left ? 'top-left' : 'top-right') : (left ? 'bottom-left' : 'bottom-right')
}

export interface AgentViewRectInput {
  /** 对话区的几何，画中画只能停在它里面。 */
  area: AgentViewRect
  corner: AgentViewCorner
  /** 偏好里的长边（横版是宽、竖版是高），这里会再夹一次。 */
  width: number
  /** 画面宽高比（宽/高），未知时为 null。 */
  aspect: number | null
  /** 不能压住的区域（输入框等）。 */
  avoid?: readonly AgentViewRect[]
}

/**
 * 停在某个角时的落点：距对话区左右边 12、上下边 8，避开 `avoid`（输入框、「来源」摘要卡），整张卡片留在对话区里。
 *
 * 先按长边定出卡片的宽高，再看两样放不放得下，放不下就按宽高比缩小：
 * 1. 宽：不超过对话区宽度扣掉左右各 12；
 * 2. 高：不超过这一列竖直方向能停的范围——对话区上下各留 8，再看与卡片横向重叠的障碍，
 *    在对话区上半部的（摘要卡）把上沿压到它下方，在下半部的（输入框）把下沿抬到它上方，中间都隔 12。
 * 先按宽缩、再按高缩，结果就是两者里更小的那个：缩窄后卡片横向覆盖的范围只会变小，能停的范围不会变矮，所以各算一遍就够。
 * 缩小只是这次显示放不下，调用方传进来的长边（偏好）不变。停在上方的角贴上沿，停在下方的角贴下沿。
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
 * 放不下时（例如「来源」摘要卡被内容撑满了右侧整列）不显示画中画：缩成 1 像素没有意义，硬放就会盖住摘要卡或跑出对话区。
 * 只要还有空间就照常按比例缩小，不另设下限。
 */
export function agentViewFits(input: AgentViewRectInput): boolean {
  return placeAgentView(input) !== null
}

/** 落点计算本体；横向或竖向没有可停的空间时返回 null。 */
function placeAgentView(input: AgentViewRectInput): AgentViewRect | null {
  const { area, corner } = input
  const atLeft = corner === 'top-left' || corner === 'bottom-left', atTop = corner === 'top-left' || corner === 'top-right'
  const avoid = input.avoid ?? [], middle = area.top + area.height / 2, ratio = resolveAgentViewAspect(input.aspect)
  /**
   * 放不下时把宽度缩到 limit（向下取整，保证不超出；没有空间时至少留 1 像素，免得出现负数），高度跟着宽高比走。
   * 不设别的下限：放得下优先，可以小于 240。
   */
  const shrinkTo = (limit: number) => {
    const width = Math.floor(Math.max(limit, 1))
    return { width, height: agentViewHeight(width, ratio) }
  }
  /** 这个宽度的卡片在这个角时，竖直方向能停的上下沿。 */
  const column = (width: number) => {
    const left = atLeft ? area.left + AGENT_VIEW_INSET_X : area.left + area.width - AGENT_VIEW_INSET_X - width
    let top = area.top + AGENT_VIEW_INSET_Y, bottom = area.top + area.height - AGENT_VIEW_INSET_Y
    for (const other of avoid) {
      if (!(left < other.left + other.width && other.left < left + width)) continue
      if (other.top + other.height / 2 < middle) top = Math.max(top, other.top + other.height + AGENT_VIEW_GAP)
      else bottom = Math.min(bottom, other.top - AGENT_VIEW_GAP)
    }
    return { left, top, bottom }
  }
  let size = agentViewSize(clampAgentViewWidth(input.width), ratio)
  const roomWidth = area.width - 2 * AGENT_VIEW_INSET_X
  if (roomWidth <= 0) return null
  if (size.width > roomWidth) size = shrinkTo(roomWidth)
  let place = column(size.width)
  const roomHeight = place.bottom - place.top
  if (roomHeight <= 0) return null
  if (size.height > roomHeight) {
    size = shrinkTo(roomHeight * ratio)
    place = column(size.width)
  }
  return { left: place.left, top: atTop ? place.top : place.bottom - size.height, width: size.width, height: size.height }
}
