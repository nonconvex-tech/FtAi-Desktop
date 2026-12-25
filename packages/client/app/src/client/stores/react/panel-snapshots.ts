import type { PanelPreferencesService, PanelPreferencesSnapshot } from '@/services/panel-preferences.service'
import { normalizeReviewSelection } from '@/lib/change-scope'
import { isFeatureKey } from '@/lib/feature-ids'
import { logger } from '@/lib/logger'
import { normalizePanelSnapshot } from '@/lib/panel-tabs'
import { normalizeScopeKey } from '../side-panel-scope'
import { isRecord, type PanelKinds } from './panel-kinds'
import type { PanelScopes, PanelScopeState, PanelTab } from './panel-state'

interface SavedScope {
  tabs?: unknown
  activeIndex?: unknown
  [key: string]: unknown
}
const tabsOf = (scope: SavedScope | undefined): unknown[] => (Array.isArray(scope?.tabs) ? scope.tabs : [])

/**
 * 各作用域标签的本机快照：上次留下的原文、哪些已经恢复成标签、哪些还恢复不了。
 * 插件可以晚于会话注册，所以恢复不了的原样留在原位置，写回时不能丢；等插件来了再补到相邻的标签旁边。
 */
export function createPanelSnapshots(
  kinds: PanelKinds,
  saved: PanelPreferencesSnapshot | undefined,
  preferences: PanelPreferencesService | undefined,
  panels: {
    scopes(): PanelScopes
    add(key: string, tab: PanelTab): void
    patch(key: string, patch: Partial<PanelScopeState>): void
  }
) {
  const raw = new Map<string, SavedScope>()
  for (const [key, value] of Object.entries(saved?.scopes ?? {})) {
    const normalized = normalizeScopeKey(key)
    if (normalized && isRecord(value)) raw.set(normalized, normalizePanelSnapshot(value))
  }
  const savedOpen = new Set((saved?.openScopes ?? []).flatMap((key) => normalizeScopeKey(key) ?? [])),
    restored = new Set<string>(),
    /** 快照项恢复成了哪个标签：用来找回相邻位置，也保证一项只恢复一次。 */
    tabIds = new WeakMap<object, string>(),
    /** 上次选中的是还恢复不了的插件标签。 */
    pendingActive = new Map<string, object>()

  /** 从快照中的下一个仍在场的标签定位插入点，不依赖已被过滤或关闭的标签数量。 */
  function slot(source: unknown[], index: number, side: readonly PanelTab[]) {
    for (const item of source.slice(index + 1)) {
      const id = isRecord(item) && tabIds.get(item),
        next = id ? side.findIndex((tab) => tab.id === id) : -1
      if (next >= 0) return next
    }
    return side.length
  }
  function serializeScope(key: string, scope: PanelScopeState) {
    const original = raw.get(key),
      live = new Set(scope.side.map((tab) => tab.id)),
      // 恢复不了的以仍在场的右邻居作锚点，留在它前面；后面没有邻居的放到最后
      before = new Map<string, unknown[]>()
    let waiting: unknown[] = []
    for (const item of tabsOf(original)) {
      if (!isRecord(item)) continue
      const id = tabIds.get(item)
      if (!kinds.restorable(item.kind)) waiting.push(item)
      else if (waiting.length && id && live.has(id)) {
        before.set(id, waiting)
        waiting = []
      }
    }
    const tabs: unknown[] = []
    let active: unknown = pendingActive.get(key)
    for (const tab of scope.side) {
      tabs.push(...(before.get(tab.id) ?? []))
      const value = kinds.of(tab.kind)?.save?.(tab)
      if (value === undefined) continue
      if (tab.id === scope.sideActive) active ??= value
      tabs.push(value)
    }
    tabs.push(...waiting)
    return {
      ...original,
      tabs,
      activeIndex: Math.max(0, tabs.indexOf(active)),
      fileTreeOpen: scope.treeOpen,
      reviewTreeOpen: scope.reviewTreeOpen,
      // 从对话里打开的那一轮只在这次运行里有效
      review: scope.review ? { ...scope.review, turnId: undefined } : undefined
    }
  }

  return {
    /** 上次运行留下过这个作用域的标签。 */
    has: (key: string) => raw.has(key),
    /** 上次运行里展开着；作用域用起来之后以它自己的状态为准。 */
    wasOpen: (key: string) => savedOpen.has(key),
    /** 用户选了别的标签：晚到的插件只补回位置，不抢选中态。 */
    keepSelection: (key: string) => void pendingActive.delete(key),
    /** 作用域第一次用到时恢复它的标签，之后再叫不做事。 */
    restore(key: string) {
      if (restored.has(key)) return
      restored.add(key)
      const original = raw.get(key)
      if (!original) {
        panels.patch(key, {})
        return
      }
      // 文件目录树与变更文件树默认均收起，仅显式记录为 true 时恢复展开。
      panels.patch(key, {
        treeOpen: original.fileTreeOpen === true,
        reviewTreeOpen: original.reviewTreeOpen === true,
        review: normalizeReviewSelection(original.review)
      })
      const source = tabsOf(original),
        active = source[typeof original.activeIndex === 'number' ? original.activeIndex : 0]
      for (const item of source) {
        if (!isRecord(item)) continue
        const tab = kinds.of(item.kind)?.restore?.(item, key, panels.scopes().get(key)?.side ?? [], true)
        if (tab) {
          tabIds.set(item, tab.id)
          panels.add(key, tab)
          if (item === active) panels.patch(key, { sideActive: tab.id })
        } else if (item === active && isFeatureKey(String(item.kind)) && !kinds.restorable(item.kind))
          pendingActive.set(key, item)
      }
    },
    /** 插件注册后，把已经恢复过的作用域里它的标签补回原位。 */
    restoreFeatures(added: ReadonlySet<unknown>) {
      for (const [key, original] of raw) {
        if (!restored.has(key)) continue
        const source = tabsOf(original)
        for (const [index, item] of source.entries()) {
          if (!isRecord(item) || !added.has(item.kind) || tabIds.has(item)) continue
          const active = pendingActive.get(key) === item
          if (active) pendingActive.delete(key)
          const tab = kinds.of(item.kind)?.restore?.(item, key, panels.scopes().get(key)?.side ?? [], true),
            scope = panels.scopes().get(key)
          if (!tab || !scope) continue
          tabIds.set(item, tab.id)
          const side = [...scope.side]
          side.splice(slot(source, index, side), 0, tab)
          panels.patch(key, { side, sideActive: active ? tab.id : scope.sideActive ?? tab.id })
        }
      }
    },
    /** 插件撤销：各处快照里它的标签作废。 */
    forgetTabs(kind: string) {
      for (const scope of raw.values())
        if (Array.isArray(scope.tabs)) scope.tabs = scope.tabs.filter((tab) => !isRecord(tab) || tab.kind !== kind)
    },
    forgetScope(key: string) {
      raw.delete(key)
      savedOpen.delete(key)
      restored.delete(key)
      pendingActive.delete(key)
    },
    /** 会话接替：还没恢复的标签随主会话走，不能留在即将归档的旧作用域。 */
    transfer(from: string, to: string) {
      const original = raw.get(from),
        active = pendingActive.get(from)
      if (original) {
        raw.set(to, original)
        raw.delete(from)
        if (active) pendingActive.set(to, active)
        pendingActive.delete(from)
      }
      savedOpen.delete(from)
      // 接替提交与当前会话定位之间可能还有同步通知；旧作用域保持已消费，避免重建空快照。
      restored.add(from).add(to)
    },
    write() {
      if (!preferences) return
      const scopes: Record<string, unknown> = Object.fromEntries(raw),
        open = [...savedOpen].filter((key) => !panels.scopes().has(key))
      for (const [key, scope] of panels.scopes()) {
        // 自动收起的按展开着记：下次启动窗口够宽时照常展开
        if (scope.open || scope.autoCollapsed) open.push(key)
        // 后台资源可能早于会话就绪，不能用未恢复的空工作区覆盖已保存的标签。
        if (restored.has(key) || !raw.has(key)) scopes[key] = serializeScope(key, scope)
      }
      try {
        preferences.writeScopes(scopes)
        preferences.writeOpenScopes(open)
      } catch (error) {
        logger.warn('[react:panels] preferences failed', error)
      }
    }
  }
}
