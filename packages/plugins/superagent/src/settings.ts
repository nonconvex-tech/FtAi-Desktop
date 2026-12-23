/** 设置的默认值与校验。 */
import { RemoteError } from '@ftai/plugin-sdk/host'
import type { ModelChoice, RepoChoice, Settings } from './types.ts'

export const DEFAULT_SETTINGS: Settings = {
  mode: 'observe',
  repos: [],
  feeds: {},
  feedOptions: {},
  evalModel: null,
  execModel: null,
}

const invalid = (field: string): never => {
  throw new RemoteError('superagent/invalid-settings', `invalid ${field}`, { field })
}
const text = (value: unknown, field: string, max: number): string =>
  typeof value === 'string' && value.length <= max ? value : invalid(field)
/** 来源开关最多记多少个：注册的来源撤销后开关留着，防止无限增长。 */
const MAX_FEEDS = 64
/** 一个来源最多几个选项、一个选项最多勾几项。 */
export const MAX_FEED_OPTIONS = 8
export const MAX_OPTION_VALUES = 200
const ID = /^[a-z0-9][a-z0-9_-]{0,63}$/
const object = (value: unknown, field: string): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : invalid(field)
const feeds = (value: unknown): Record<string, boolean> => {
  const entries = Object.entries(object(value, 'feeds'))
  if (entries.length > MAX_FEEDS || entries.some(([id, on]) => !ID.test(id) || typeof on !== 'boolean')) return invalid('feeds')
  return Object.fromEntries(entries) as Record<string, boolean>
}
/** 选项的值只校验形状：选的 id 由来源的候选给，这里不知道哪些有效，来源读到不认识的自己跳过。 */
const feedOptions = (value: unknown): Record<string, Record<string, string[]>> => {
  const entries = Object.entries(object(value ?? {}, 'feedOptions'))
  if (entries.length > MAX_FEEDS || entries.some(([id]) => !ID.test(id))) return invalid('feedOptions')
  return Object.fromEntries(entries.map(([id, options]) => {
    const keys = Object.entries(object(options, `feedOptions.${id}`))
    if (keys.length > MAX_FEED_OPTIONS) return invalid(`feedOptions.${id}`)
    return [id, Object.fromEntries(keys.map(([key, values]) => {
      const field = `feedOptions.${id}.${key}`
      if (!ID.test(key) || !Array.isArray(values) || values.length > MAX_OPTION_VALUES
        || values.some(item => typeof item !== 'string' || !item || item.length > 200)) return invalid(field)
      return [key, [...new Set(values as string[])]]
    }))]
  }))
}
const model = (value: unknown, field: string): ModelChoice | null => {
  if (value === null) return null
  const choice = value as ModelChoice
  return typeof choice?.provider === 'string' && typeof choice.model === 'string' && choice.model ? { provider: choice.provider, model: choice.model } : invalid(field)
}

/** 校验界面交来的整份设置：形状不对时报 `superagent/invalid-settings`，带出错的字段。 */
export function validateSettings(input: unknown): Settings {
  const value = (input ?? {}) as Record<string, unknown>
  const mode = value.mode === 'observe' || value.mode === 'auto' ? value.mode : invalid('mode')
  if (!Array.isArray(value.repos)) invalid('repos')
  const repos = (value.repos as unknown[]).map((item, index): RepoChoice => {
    const repo = (item ?? {}) as Record<string, unknown>
    // 旧版本存过的 prepare 字段直接丢掉
    return { path: text(repo.path, `repos.${index}.path`, 4096) }
  })
  // 只取认得的字段：旧版本存过的 rules、concurrency、gitlabPollMinutes（已不给用户改）与总开关 active 随这一次保存丢掉
  return {
    mode,
    repos: repos.filter((repo, index) => repos.findIndex(other => other.path === repo.path) === index),
    feeds: feeds(value.feeds),
    feedOptions: feedOptions(value.feedOptions),
    evalModel: model(value.evalModel ?? null, 'evalModel'),
    execModel: model(value.execModel ?? null, 'execModel'),
  }
}

/** 把还没有开关项的来源按给的顺序接在后面，关着；到 {@link MAX_FEEDS} 为止，已有的不动。 */
export const withAdded = (switches: Record<string, boolean>, ids: string[]): Record<string, boolean> => {
  const fresh = ids.filter(id => !Object.hasOwn(switches, id)).slice(0, Math.max(0, MAX_FEEDS - Object.keys(switches).length))
  return { ...switches, ...Object.fromEntries(fresh.map(id => [id, false])) }
}

export { isFeedOn, isRunning } from './feed-on.ts'
