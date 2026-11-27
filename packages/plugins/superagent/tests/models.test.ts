import type { Context } from 'cordis'
import { describe, expect, it, vi } from 'vitest'
import { modelOf } from '../src/models.ts'

const home = (configured: Record<string, { provider: string; model: string }>) =>
  ({ ftaiConfiguredModels: { get: vi.fn(async (key: string) => configured[key] ?? null) } }) as unknown as Context

describe('评估与执行的模型', () => {
  it('用户选了用选的；没选时用配置中心给主动助理的默认，没有这一项时用新对话的出厂默认，都没有时为 null', async () => {
    const mine = { provider: 'ftai', model: 'strong' }
    const both = home({ 'desktop:superagent:execute-model': { provider: 'ftai', model: 'pro' }, 'desktop:agent:default-model': { provider: 'ftai', model: 'flash' } })
    expect(await modelOf(both, mine, 'execute')).toEqual(mine)
    expect(await modelOf(both, null, 'execute')).toEqual({ provider: 'ftai', model: 'pro' })
    expect(await modelOf(both, null, 'assess')).toEqual({ provider: 'ftai', model: 'flash' })
    expect(await modelOf(home({}), null, 'assess')).toBeNull()
  })
})
