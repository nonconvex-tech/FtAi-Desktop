/** 设备中心里一行的外框：整行可点时是按钮，否则是普通容器；两种都用同一套间距，按钮另有悬停底色与聚焦环。 */
export const ROW = 'flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left'
export const ROW_BUTTON = `${ROW} soft-ring hover:bg-accent focus-visible:soft-ring-active`
/** 行首图标的底座。 */
export const GLYPH = 'flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground'
/** 分区标题（「这台电脑」「我连接的设备」）。 */
export const SECTION_LABEL = 'px-2 pb-1 text-2xs text-muted-foreground'
