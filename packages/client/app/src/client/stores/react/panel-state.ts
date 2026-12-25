import type { FeatureTab } from '@ftai/plugin-sdk/features'
import type { ReviewSelection } from '@/lib/change-scope'
import { changePanelWidth } from '@/lib/app-layout'
import type { FeatureRegistration } from './features'

export type PanelTab =
  | { id: string; kind: 'browser'; ownerId: string }
  | { id: string; kind: 'file'; ownerId: string; path: string; preview?: boolean; line?: number; revealSeq?: number }
  | { id: string; kind: 'review'; ownerId: string; path?: string; revealSeq?: number }
  | { id: string; kind: 'mcpApp'; key: string; ownerId: string }
  | { id: string; kind: 'sideChat'; sourceId: string }
  | {
      id: string
      kind: 'subAgent'
      sessionId: string
      parentId: string
      label: string
      cwd: string
    }
  | (FeatureTab & { registration: FeatureRegistration })
export interface PanelScopeState {
  side: readonly PanelTab[]
  sideActive: string | null
  open: boolean
  /** 窗口变窄时自动收起的，变宽后恢复；用户自己开合过就不算了。 */
  autoCollapsed: boolean
  /** 文件预览标签右侧的工作区目录树开关；对齐 Codex 默认收起，避免单文件预览被目录树挤占。 */
  treeOpen: boolean
  /** 审阅面板右侧的改动过滤树开关；与文件目录树独立，默认收起，与文件目录树一致。 */
  reviewTreeOpen: boolean
  /** 「更改」面板选的对比范围；没选过时为 null，用最近一次从菜单里选的。 */
  review: ReviewSelection | null
}
export type PanelScopes = ReadonlyMap<string, PanelScopeState>

export const emptyScope = (): PanelScopeState => ({
  side: [],
  sideActive: null,
  open: false,
  autoCollapsed: false,
  treeOpen: false,
  // 变更文件树默认收起释放 Diff 阅读宽度，顶栏 HoverCard 提供即时快跳。
  reviewTreeOpen: false,
  review: null
})

const NO_TABS: readonly PanelTab[] = []
/** 当前作用域的标签；没变时引用不变，可以直接订阅。 */
export const currentTabs = (state: { scopes: PanelScopes; scopeKey: string | null }) =>
  (state.scopeKey ? state.scopes.get(state.scopeKey)?.side : undefined) ?? NO_TABS

/** 右栏此刻怎么显示。界面、快捷键、画中画与 MCP 都从这里判断，不各自拼。 */
export interface PanelView {
  /** 右栏展开着。 */
  open: boolean
  /** 完整视图：主列与标签轮流占满工作区。 */
  full: boolean
  /** 主列看得见。 */
  main: boolean
  /** 当前标签看得见。 */
  tabs: boolean
  /** 当前标签，看不见时也给。 */
  active: string | null
}
/** 推导右栏显示与宽度要用的状态。 */
export interface PanelLayoutState {
  scopes: PanelScopes
  scopeKey: string | null
  available: boolean
  /** 完整视图里正在看标签还是主列；null 是两者并排。 */
  fullView: 'tabs' | 'main' | null
  /** 工作区宽度。 */
  width: number
  /** 右栏宽度的偏好，见 `changePanelWidth`。 */
  ratio: number
}
export function panelView(state: Omit<PanelLayoutState, 'width' | 'ratio'>): PanelView {
  const scope = state.scopeKey ? state.scopes.get(state.scopeKey) : undefined,
    open = state.available && !!scope?.open
  return {
    open,
    full: open && state.fullView !== null,
    main: !open || state.fullView !== 'tabs',
    tabs: open && state.fullView !== 'main',
    active: scope?.sideActive ?? null
  }
}

/** 右栏展开时的宽度，收着时也给。 */
export function panelWidth(state: PanelLayoutState) {
  const scope = state.scopeKey ? state.scopes.get(state.scopeKey) : undefined,
    tab = scope?.side.find((tab) => tab.id === scope.sideActive)
  return changePanelWidth(state.width, state.ratio, tab && 'registration' in tab ? tab.registration.feature.sidePanelTab?.minWidth : undefined)
}

/** SDK 只接收声明过的标签值，注册所有者与代际记录留在核心内部。 */
export function featureTabValue(tab: FeatureTab): FeatureTab {
  return { id: tab.id, kind: tab.kind, data: tab.data }
}
