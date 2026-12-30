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
  /** 侧栏的组织方式；没存过或认不出时为 null，由侧栏取默认的按项目。只记本机，不跟账号走。 */
  readSidebarOrganization?(): string | null
  writeSidebarOrganization?(organization: string): void
  /** 上次所在的顶层模式；没存过时为 null。只记本机。 */
  readMode?(): string | null
  writeMode?(mode: string): void
}

const COLLAPSED_KEY = 'ftai.sidebar-collapsed-sections'
const PINNED_RAIL_KEY = 'ftai.rail-pinned-features'
const CHAT_SUMMARY_OPEN_KEY = 'ftai.chat-summary-open'
const SIDEBAR_ORGANIZATION_KEY = 'ftai.sidebar-organization'
const MODE_KEY = 'ftai.workspace-mode'

/** 没有本机存储（非浏览器环境）时读不到、写不进，调用方按「没存过」处理。 */
function readItem(key: string): string | null {
  return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
}

function writeItem(key: string, value: string): void {
  if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
}

/** 读「字符串数组」；存的内容损坏或形状不对都当作没存过。 */
function readStrings(key: string): string[] {
  try {
    const value: unknown = JSON.parse(readItem(key) ?? '[]')
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** 仅封装原界面本机存储，不经带命名空间的 persistence 另建一份，也不改宿主/IPC。 */
export const layoutPreferencesService: LayoutPreferencesService = {
  readCollapsed: () => readStrings(COLLAPSED_KEY),
  writeCollapsed: keys => writeItem(COLLAPSED_KEY, JSON.stringify(keys)),
  readPinnedRail: () => readStrings(PINNED_RAIL_KEY),
  writePinnedRail: ids => writeItem(PINNED_RAIL_KEY, JSON.stringify(ids)),
  readChatSummaryOpen() {
    const value = readItem(CHAT_SUMMARY_OPEN_KEY)
    return value === null ? null : value === 'true'
  },
  writeChatSummaryOpen: open => writeItem(CHAT_SUMMARY_OPEN_KEY, String(open)),
  readSidebarOrganization: () => readItem(SIDEBAR_ORGANIZATION_KEY),
  writeSidebarOrganization: organization => writeItem(SIDEBAR_ORGANIZATION_KEY, organization),
  readMode: () => readItem(MODE_KEY),
  writeMode: mode => writeItem(MODE_KEY, mode),
  read() {
    return {
      width: readItem(NAVIGATION_WIDTH_KEY),
      open: typeof document === 'undefined' || !document.cookie.split(';').some(item => item.trim() === `${SIDEBAR_COOKIE_NAME}=false`),
    }
  },
  writeWidth: totalWidth => writeItem(NAVIGATION_WIDTH_KEY, String(totalWidth)),
  writeOpen(open) { if (typeof document !== 'undefined') document.cookie = `${SIDEBAR_COOKIE_NAME}=${open}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}` },
}
