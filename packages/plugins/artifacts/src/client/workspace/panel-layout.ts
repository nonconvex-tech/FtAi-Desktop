/**
 * 产物面板的两翼（左侧目录/缩略图栏、右侧批注抽屉）随面板宽度开合的规则，两种产物共用。
 * 纯函数，便于按状态边界测试；React 侧的测量与状态见 `use-panel-layout.ts`。
 */

/** 低于该宽度时左侧栏不停靠：自动收起，手动打开改为浮层覆盖，正文不被挤压。 */
export const SIDEBAR_DOCK_MIN_WIDTH = 680
/** 低于该宽度时两翼互斥：打开一翼时收起另一翼。 */
export const DUAL_WING_MIN_WIDTH = 860
/** 低于该宽度时顶栏的文字按钮只留图标、隐藏元信息。 */
export const COMPACT_TOOLBAR_MAX_WIDTH = 640

export interface WingState {
  readonly sidebarOpen: boolean
  readonly commentsOpen: boolean
  /** 用户在停靠宽度下主动收起过左侧栏：之后跨回停靠宽度时不再自动展开。 */
  readonly sidebarUserClosed: boolean
}

export const INITIAL_WINGS: WingState = { sidebarOpen: false, commentsOpen: false, sidebarUserClosed: false }

export interface LayoutFlags {
  readonly compact: boolean
  readonly sidebarOverlay: boolean
}

export function layoutFlags(width: number): LayoutFlags {
  return {
    compact: width > 0 && width < COMPACT_TOOLBAR_MAX_WIDTH,
    sidebarOverlay: width > 0 && width < SIDEBAR_DOCK_MIN_WIDTH,
  }
}

export function sameLayoutFlags(a: LayoutFlags, b: LayoutFlags): boolean {
  return a.compact === b.compact && a.sidebarOverlay === b.sidebarOverlay
}

/**
 * 面板宽度变化后的两翼：首次测量（prevWidth 为 0）时宽屏展开左侧栏；跌破停靠宽度时收起，
 * 跨回停靠宽度且用户没主动收起过、批注抽屉也没开时重新展开；双翼放不下时左侧栏让位给批注抽屉。
 */
export function wingsOnResize(state: WingState, prevWidth: number, width: number): WingState {
  let sidebarOpen = state.sidebarOpen
  if (prevWidth === 0) {
    sidebarOpen = width >= SIDEBAR_DOCK_MIN_WIDTH && !state.commentsOpen
  } else if (prevWidth >= SIDEBAR_DOCK_MIN_WIDTH && width < SIDEBAR_DOCK_MIN_WIDTH) {
    sidebarOpen = false
  } else if (
    prevWidth < SIDEBAR_DOCK_MIN_WIDTH
    && width >= SIDEBAR_DOCK_MIN_WIDTH
    && !state.sidebarUserClosed
    && !state.commentsOpen
  ) {
    sidebarOpen = true
  }
  if (width < DUAL_WING_MIN_WIDTH && state.commentsOpen) sidebarOpen = false
  return sidebarOpen === state.sidebarOpen ? state : { ...state, sidebarOpen }
}

export function wingsToggleSidebar(state: WingState, width: number): WingState {
  const next = !state.sidebarOpen
  return {
    sidebarOpen: next,
    // 只记停靠宽度下的主动开合：窄屏浮层的开关不影响回到宽屏后是否自动展开
    sidebarUserClosed: width >= SIDEBAR_DOCK_MIN_WIDTH ? !next : state.sidebarUserClosed,
    commentsOpen: next && width > 0 && width < DUAL_WING_MIN_WIDTH ? false : state.commentsOpen,
  }
}

export function wingsOpenComments(state: WingState, width: number): WingState {
  return {
    ...state,
    commentsOpen: true,
    sidebarOpen: width > 0 && width < DUAL_WING_MIN_WIDTH ? false : state.sidebarOpen,
  }
}

export function wingsToggleComments(state: WingState, width: number): WingState {
  return state.commentsOpen ? { ...state, commentsOpen: false } : wingsOpenComments(state, width)
}
