/**
 * 插件前端可以使用的设计 token：应用在 `:root` 上定义的 CSS 变量，颜色在深色主题下另有取值。插件的 scoped 样式
 * 用它们取颜色与圆角，主题切换随之生效。清单是承诺（`tests/plugin-design-tokens.test.ts` 解析应用的样式表核对）；
 * 应用的其他 CSS 变量与 Tailwind 的主题变量（如 `--radius-md`，只在应用自己用到时才输出）随时可能改名或消失，插件不要依赖。
 *
 * 改动即改插件契约：同步更新 `docs/plugins/ui.md` 中的设计 token 说明。
 * @module @ftai/plugin-sdk/tokens
 */

/** 清单里的一项。 */
export interface DesignToken {
  /** CSS 变量名，含 `--`。 */
  name: `--${string}`
  /** 一句话用途，写进契约文档。 */
  purpose: string
}

/** 插件可以使用的设计 token，按用途分组排列；契约文档里的表保持这个顺序。 */
export const DESIGN_TOKENS: readonly DesignToken[] = [
  { name: '--background', purpose: '页面背景' },
  { name: '--foreground', purpose: '正文' },
  { name: '--card', purpose: '卡片背景' },
  { name: '--card-foreground', purpose: '卡片上的文字' },
  { name: '--popover', purpose: '弹出层背景' },
  { name: '--popover-foreground', purpose: '弹出层上的文字' },
  { name: '--muted', purpose: '次要底色' },
  { name: '--muted-foreground', purpose: '次要文字与说明' },
  { name: '--primary', purpose: '主色：主操作的底色' },
  { name: '--primary-foreground', purpose: '主色上的文字' },
  { name: '--link', purpose: '链接、内联操作与强调文字（不要拿 --primary 当文字色）' },
  { name: '--secondary', purpose: '次级按钮背景' },
  { name: '--secondary-foreground', purpose: '次级按钮上的文字' },
  { name: '--accent', purpose: '悬停与选中的底色' },
  { name: '--accent-foreground', purpose: '悬停与选中时的文字' },
  { name: '--destructive', purpose: '错误与危险操作的文字、图标' },
  { name: '--destructive-solid', purpose: '实心危险按钮的底色，上面压白字' },
  { name: '--border', purpose: '边框' },
  { name: '--input', purpose: '输入框边框' },
  { name: '--ring', purpose: '聚焦环' },
  { name: '--success', purpose: '成功状态' },
  { name: '--warning', purpose: '警告状态' },
  { name: '--info', purpose: '提示状态' },
  { name: '--market-up', purpose: '行情上涨' },
  { name: '--market-down', purpose: '行情下跌' },
  { name: '--radius', purpose: '控件圆角' },
  { name: '--surface-radius', purpose: '卡片圆角' },
  { name: '--surface-inner-radius', purpose: '卡片里的块的圆角' },
]
