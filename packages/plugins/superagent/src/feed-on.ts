/**
 * 来源开关的默认由宿主计算，界面通过 FeedView.enabled 获取。
 */
import type { Settings } from './types.ts'

/** 睡眠后补跑、回看最多往回读多久（产品约束）。 */
export const CATCH_UP_MS = 24 * 3600_000

/** 收件箱子来源的 id 前缀；界面一半的 `sourceLabel` 也按它认，改时一起改。 */
export const INBOX_PREFIX = 'inbox-'

/**
 * 来源在设置里开着。没设过的一律关着（Git、插件注册的来源与收件箱都是）：用户亲手打开了才读，提供来源的插件开着也不会自动读。
 */
export const isFeedOn = (settings: Pick<Settings, 'feeds'>, id: string) => settings.feeds[id] ?? false

/**
 * 主动助理在不在干活：开着至少一个用户在来源列表里看得到、关得掉的来源——Git、收件箱子来源与插件注册过的来源（`knownFeeds`，
 * 提供它的插件此刻关着也算，只是读不到东西）。取代原来的总开关：一个都没开时不读、不评估、不调模型、不派发排队的事，
 * 关掉最后一个等于原来关总开关。设置里残留的旧 id（如早先的 `gitlab`）与设置页不列的收件箱根目录 `inbox` 不算，
 * 否则用户在界面上全关了它还在跑。
 */
export const isRunning = ({ settings, knownFeeds }: { settings: Pick<Settings, 'feeds'>; knownFeeds: Record<string, unknown> }) =>
  Object.entries(settings.feeds).some(([id, on]) => on && (id === 'git' || id.startsWith(INBOX_PREFIX) || Object.hasOwn(knownFeeds, id)))

/** 换设置时各来源打开的时间：刚打开的记 `now`，一直开着的照旧（没记过的不补），关掉的去掉。 */
export const feedTimes = (before: { settings: Pick<Settings, 'feeds'>; feedsOnAt: Record<string, number> }, after: Pick<Settings, 'feeds'>, now: number): Record<string, number> =>
  Object.fromEntries(Object.keys(after.feeds).filter(id => isFeedOn(after, id)).flatMap(id => {
    const at = isFeedOn(before.settings, id) ? before.feedsOnAt[id] : now
    return at === undefined ? [] : [[id, at]]
  }))
