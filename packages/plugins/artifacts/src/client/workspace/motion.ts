/**
 * 产物面板的入场动效（tw-animate-css）。规则：
 * - 只动 transform 与 opacity，不动宽高：侧栏、抽屉的占位一次到位，内容区与其中的 iframe 只重排一次，
 *   不在动画的每一帧里改 iframe 尺寸（逐帧改尺寸正是之前拖动面板卡顿的来源）。
 * - 只做入场，收起时直接消失，同应用的提示气泡。
 * - 系统开了「减少动态效果」时不播放。
 * 两翼沿用应用侧栏收放的时长与曲线，画布上的小浮层用提示气泡的 150ms。
 */
const PANEL = 'animate-in fade-in-0 duration-[var(--sidebar-layout-motion-duration)] ease-[var(--sidebar-layout-motion-ease)] motion-reduce:animate-none'
const FLOAT = 'animate-in fade-in-0 duration-150 ease-out motion-reduce:animate-none'

export const MOTION = {
  /** 停靠的左侧栏。 */
  sidebar: `${PANEL} slide-in-from-left-2`,
  /** 窄面板时浮层左侧栏：整幅从左侧滑入。 */
  sidebarOverlay: `${PANEL} slide-in-from-left`,
  /** 右侧批注抽屉。 */
  drawer: `${PANEL} slide-in-from-right-2`,
  /** 底部栏（演讲者备注）。 */
  footer: `${PANEL} slide-in-from-bottom-2`,
  /** 浮层遮罩、加载完成的面板与画布上的胶囊浮层。 */
  fade: FLOAT,
} as const

/** 运行时判断是否减少动态效果，给 `scrollTo` 这类 CSS 管不到的动画用。 */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true
}
