/**
 * agent 光标的样式常量，内置浏览器（渲染进程 stores/react/browser.ts 画的叠层与画中画卡片 AgentView.tsx）与 Chrome 扩展（apps/browser-extension/src/overlay.ts）共用一份。
 *
 * 两边用同一种圆点、同样的节奏；数值只在这里改，主进程按下前的停顿也引用这里的 travelMs。位移 240ms 无依据，其余数值也只是经验值。
 * 这里只放纯数据：扩展的注入函数必须自包含，常量要作为参数传进页面，不能在注入函数里引用这个模块。
 */
export const AGENT_CURSOR_STYLE = {
  /** 实心圆点直径。 */
  dotSizePx: 12,
  /** 圆点外的白描边，保证在深色页面上仍有边界。 */
  dotBorderPx: 2,
  /** 外圈光晕直径。 */
  haloSizePx: 30,
  /** 外圈光晕的主色不透明度。 */
  haloOpacity: 0.16,
  /** 点击时外圈向外扩散一次的时长。 */
  clickBurstMs: 480,
  /** 点击扩散结束时外圈放大到的倍数。 */
  clickBurstScale: 2.1,
  /** 最后一次动作之后多久降为半透明。 */
  idleAfterMs: 2000,
  /** 空闲时的不透明度。 */
  idleOpacity: 0.4,
  /** 光标出现、隐去与降为半透明时不透明度的过渡时长。 */
  fadeMs: 360,
  /** 光标位移动画时长；主进程按下前的停顿与它同长。 */
  travelMs: 240,
} as const;

export type AgentCursorStyle = { readonly [K in keyof typeof AGENT_CURSOR_STYLE]: number };

/**
 * agent 光晕：页面四周一圈主色内描边加柔光，缓慢呼吸。两边共用；
 * 颜色内置跟随主题主色，Chrome 用浅色主题主色。
 */
export const AGENT_GLOW_STYLE = {
  /** 内描边宽度与主色占比（%）。 */
  ringPx: 2,
  ringPercent: 85,
  /** 内侧柔光的模糊半径、扩展半径与主色占比（%）。 */
  blurPx: 28,
  spreadPx: 6,
  blurPercent: 45,
  /** 呼吸一个来回的时长与最暗时的不透明度；「减少动态效果」下不呼吸。 */
  breatheMs: 1600,
  minOpacity: 0.55,
} as const;

/**
 * 浅色主题主色，等于 packages/client/app/src/client/styles/index.css 里 `:root` 的 `--primary`。
 *
 * Chrome 的光标与光晕注入别人的网页，拿不到 FtAi 的主题变量，所以固定用浅色主题的值；
 * oklch 需要 Chrome 111 起支持。内置浏览器画在 FtAi 自己的叠层上，直接用 `var(--primary)` 跟随主题。
 */
export const AGENT_OVERLAY_LIGHT_PRIMARY = "oklch(0.585 0.2 257)";
