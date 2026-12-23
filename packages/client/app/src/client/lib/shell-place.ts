/**
 * 「当前在哪个页面」的唯一表示与判断，不依赖 React 与状态库。
 *
 * 设置不是另一个页面，它盖在主列的页面上：关掉设置就露出底下那一页，所以两者分开记。
 * 页面里面的位置（当前会话、能力中心的位置、选中的定时任务、功能页自己的标签）归各自的 store，不在这里重复存。
 */
export type Page = { kind: 'chat' } | { kind: 'automations' } | { kind: 'capabilities' } | { kind: 'feature'; id: string }

export interface SettingsPlace {
  /** 设置页 id：核心页用自己的 id，功能的设置页用 `feature:<功能 id>`。 */
  page: string
  /** 页内的子视图，null 是页面本身。 */
  detail: string | null
  /** 每次打开设置加一：重复打开同一页也从头开始画，不沿用上次填到一半的内容。 */
  revision: number
}

export interface Place {
  page: Page
  /** 盖在主列上的设置，null 是没开。 */
  settings: SettingsPlace | null
}

export const HOME: Page = { kind: 'chat' }

export function samePage(a: Page, b: Page): boolean {
  return a.kind === b.kind && (a.kind !== 'feature' || a.id === (b as typeof a).id)
}

/** 主列停在哪个功能的页面上，不管设置盖没盖住它；不是功能页时为 null。 */
export function featurePageOf({ page }: Place): string | null {
  return page.kind === 'feature' ? page.id : null
}

/** 正看着主列上的这一页：停在这里，而且没被设置盖住。 */
export function isShowing({ page, settings }: Place, target: Page): boolean {
  return !settings && samePage(page, target)
}

/** 正看着首页的对话。 */
export function isHomeShown(place: Place): boolean {
  return isShowing(place, HOME)
}

/** 设置打开着时的子视图；没开或在页面本身时为 null。 */
export function settingsDetailOf({ settings }: Place): string | null {
  return settings?.detail ?? null
}
