/** 面板偏好的本机适配；只封装旧版写下的已有键，不改变宿主或 IPC。 */
export interface PanelPreferencesSnapshot {
  scopes: Record<string, unknown>
  openScopes: string[]
  ratio: number
  contentSide: 'left' | 'right'
  skipSideChatConfirmation: boolean
}
export interface PanelPreferencesService {
  read(): PanelPreferencesSnapshot
  writeScopes(scopes: Record<string, unknown>): void
  writeOpenScopes(scopes: readonly string[]): void
  writeRatio(ratio: number): void
  writeContentSide(side: 'left' | 'right'): void
  writeSkipSideChatConfirmation(skip: boolean): void
}
const TABS = 'ftai.side-panel-by-session'
const OPEN = 'ftai.change-sidebar-open-sessions'
const RATIO = 'ftai.change-sidebar-width'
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
    localStorage.setItem(RATIO, String(ratio))
  },
  writeContentSide(side) {
    localStorage.setItem(SIDE, side)
  },
  writeSkipSideChatConfirmation(skip) {
    localStorage.setItem(SKIP, String(skip))
  }
}
