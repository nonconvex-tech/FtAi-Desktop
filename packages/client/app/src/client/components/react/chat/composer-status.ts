/**
 * 输入框上方状态卡里各行共用的几何与字号（子 Agent、待办、Goal、排队消息）。状态卡是输入框的附注，不和输入框抢视线：
 * 每行 28px、12px 字，标题次级色，说明再淡一档；行首图标 14px。改这里同步 UI-STYLE-GUIDE「输入框上方……状态栏」。
 */
export const STATUS_ROW = 'flex h-7 shrink-0 items-center gap-2 px-3'
/** 整行可点时（展开、打开会话）叠在 STATUS_ROW 上的部分。 */
export const STATUS_ROW_BUTTON = 'soft-ring w-full rounded-md text-left focus-visible:soft-ring-active'
export const STATUS_ICON = 'size-3.5 shrink-0 text-muted-foreground'
export const STATUS_TITLE = 'shrink-0 text-xs font-medium text-muted-foreground'
export const STATUS_DETAIL = 'min-w-0 truncate text-xs text-muted-foreground/70'
export const STATUS_META = 'shrink-0 text-xs tabular-nums text-muted-foreground/70'
export const STATUS_CHEVRON = 'size-3.5 shrink-0 text-muted-foreground/70'
