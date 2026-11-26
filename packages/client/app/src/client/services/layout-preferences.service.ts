import { NAVIGATION_WIDTH_KEY, SIDEBAR_COOKIE_NAME, SIDEBAR_COOKIE_MAX_AGE } from '@/lib/app-layout'

/** 窗口上下文侧栏的本机偏好；宽度仍为含轨道的总宽度，开合仍是原七天 cookie。 */
export interface LayoutPreferencesService {
  read(): { width: string | null; open: boolean }
  writeWidth(totalWidth: number): void
  writeOpen(open: boolean): void
  readCollapsed?(): string[]
  writeCollapsed?(keys: readonly string[]): void
  /** 固定在图标栏上的功能 id，按固定先后排列；只记本机。 */
  readPinnedRail?(): string[]
  writePinnedRail?(ids: readonly string[]): void
  /** 摘要卡片是否开着；没存过时为 null。 */
  readChatSummaryOpen?(): boolean | null
  writeChatSummaryOpen?(open: boolean): void
  /** 侧栏的组织方式（docs/features/sidebar-session-list.md）；没存过或认不出时为 null，由侧栏取默认的按项目。只记本机，不跟账号走。 */
  readSidebarOrganization?(): string | null
  writeSidebarOrganization?(organization: string): void
}

/** 仅封装原界面本机存储，不经带命名空间的 persistence 另建一份，也不改宿主/IPC。 */
export const layoutPreferencesService: LayoutPreferencesService = {
  readCollapsed() {
    try { const value: unknown = JSON.parse(localStorage.getItem('ftai.sidebar-collapsed-sections') ?? '[]'); return Array.isArray(value) ? value.filter((key): key is string => typeof key === 'string') : [] }
    catch { return [] }
  },
  writeCollapsed(keys) { if (typeof localStorage !== 'undefined') localStorage.setItem('ftai.sidebar-collapsed-sections', JSON.stringify(keys)) },
  readPinnedRail() {
    try { const value: unknown = JSON.parse(localStorage.getItem('ftai.rail-pinned-features') ?? '[]'); return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [] }
    catch { return [] }
  },
  writePinnedRail(ids) { if (typeof localStorage !== 'undefined') localStorage.setItem('ftai.rail-pinned-features', JSON.stringify(ids)) },
  readChatSummaryOpen() {
    const value = typeof localStorage === 'undefined' ? null : localStorage.getItem('ftai.chat-summary-open')
    return value === null ? null : value === 'true'
  },
  writeChatSummaryOpen(open) { if (typeof localStorage !== 'undefined') localStorage.setItem('ftai.chat-summary-open', String(open)) },
  readSidebarOrganization() { return typeof localStorage === 'undefined' ? null : localStorage.getItem('ftai.sidebar-organization') },
  writeSidebarOrganization(organization) { if (typeof localStorage !== 'undefined') localStorage.setItem('ftai.sidebar-organization', organization) },
  read() {
    return {
      width: typeof localStorage === 'undefined' ? null : localStorage.getItem(NAVIGATION_WIDTH_KEY),
      open: typeof document === 'undefined' || !document.cookie.split(';').some(item => item.trim() === `${SIDEBAR_COOKIE_NAME}=false`),
    }
  },
  writeWidth(totalWidth) { if (typeof localStorage !== 'undefined') localStorage.setItem(NAVIGATION_WIDTH_KEY, String(totalWidth)) },
  writeOpen(open) { if (typeof document !== 'undefined') document.cookie = `${SIDEBAR_COOKIE_NAME}=${open}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}` },
}
