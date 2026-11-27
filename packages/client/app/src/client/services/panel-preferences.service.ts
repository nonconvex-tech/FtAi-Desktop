/** 面板偏好的本机适配；只封装旧版写下的已有键，不改变宿主或 IPC。 */
export interface PanelPreferencesSnapshot {
  scopes: Record<string, unknown>
  openScopes: string[]
  /** 旧版存的右栏宽度：占工作区的比例。只在没有 `panelRatio` 时读来换算，不再写。 */
  ratio: number
  /** 右栏宽度在最窄与最宽之间的位置（照 Codex：0 = 最窄、1 = 最宽）；没存过时为 NaN 或不给。 */
  panelRatio?: number
  contentSide: 'left' | 'right'
  skipSideChatConfirmation: boolean
}
export interface PanelPreferencesService {
  read(): PanelPreferencesSnapshot
  writeScopes(scopes: Record<string, unknown>): void
  writeOpenScopes(scopes: readonly string[]): void
  /** 写的是 `panelRatio`（新键）；旧键留着不动，装回旧版时还认得。 */
  writeRatio(ratio: number): void
  writeContentSide(side: 'left' | 'right'): void
  writeSkipSideChatConfirmation(skip: boolean): void
}
const TABS = 'ftai.side-panel-by-session'
const OPEN = 'ftai.change-sidebar-open-sessions'
const RATIO = 'ftai.change-sidebar-width'
const PANEL_RATIO = 'ftai.change-sidebar-width-position'
const SIDE = 'ftai.workspace-content-side'
const SKIP = 'ftai.side-chat.skip-close-confirmation'
function readJson(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null')
  } catch {
    return null
  }
}
export const panelPreferencesService: PanelPreferencesService = {
  read() {
    const scopes = readJson(TABS),
      open = readJson(OPEN)
    return {
      scopes:
        scopes && typeof scopes === 'object' && !Array.isArray(scopes)
          ? (scopes as Record<string, unknown>)
          : {},
      openScopes: Array.isArray(open)
        ? open.filter((key): key is string => typeof key === 'string')
        : [],
      ratio: Number.parseFloat(localStorage.getItem(RATIO) ?? ''),
      panelRatio: Number.parseFloat(localStorage.getItem(PANEL_RATIO) ?? ''),
      contentSide: localStorage.getItem(SIDE) === 'left' ? 'left' : 'right',
      skipSideChatConfirmation: localStorage.getItem(SKIP) === 'true'
    }
  },
  writeScopes(scopes) {
    localStorage.setItem(TABS, JSON.stringify(scopes))
  },
  writeOpenScopes(scopes) {
    localStorage.setItem(OPEN, JSON.stringify(scopes))
  },
  writeRatio(ratio) {
    localStorage.setItem(PANEL_RATIO, String(ratio))
  },
  writeContentSide(side) {
    localStorage.setItem(SIDE, side)
  },
  writeSkipSideChatConfirmation(skip) {
    localStorage.setItem(SKIP, String(skip))
  }
}
