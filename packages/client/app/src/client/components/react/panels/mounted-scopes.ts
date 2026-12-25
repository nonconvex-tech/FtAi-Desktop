import type { PanelScopes, PanelScopeState } from '@/stores/react/panel-state'

/** 后台最多留几个可以重建的面板：切过几十个会话后，组件与 DOM 不能无限累积。 */
export const IDLE_SCOPES = 4

/**
 * 哪些作用域的标签内容留在页面里：正显示的（含正在收起的）和不能重建的都留，其余只留最近用过的几个。
 * `recent` 从新到旧；没用过的（如后台打开的）按打开先后补在后面，新的优先。
 */
export function mountedScopes(
  scopes: PanelScopes,
  { shown, recent, pinned }: {
    shown: readonly (string | null | undefined)[]
    recent: readonly string[]
    pinned(scope: PanelScopeState): boolean
  }
): ReadonlySet<string> {
  const mounted = new Set([...scopes].flatMap(([key, scope]) => (shown.includes(key) || pinned(scope) ? [key] : []))),
    idle = new Set([...recent, ...[...scopes.keys()].reverse()].filter((key) => scopes.has(key) && !mounted.has(key)))
  for (const key of [...idle].slice(0, IDLE_SCOPES)) mounted.add(key)
  return mounted
}
