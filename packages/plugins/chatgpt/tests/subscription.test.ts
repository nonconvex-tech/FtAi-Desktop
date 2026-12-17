import { describe, expect, it } from 'vitest'
import type { Account, Status } from '../src/client/host-types.ts'
import { available, currentAccount, newlyAuthorized } from '../src/client/runtime.ts'
import { recovery } from '../src/client/recovery.ts'

const primary: Account = { id: 'one', label: 'A', email: 'alex@example.org', state: 'authorized' }
const other: Account = { ...primary, id: 'two', label: 'B', state: 'identityOnly' }
const status: Status = {
  revision: 1, currentId: 'one', accounts: [primary, other], signingIn: false, issue: null, loading: false,
  models: [{ id: 'test', name: 'Test', images: false, reasoningEfforts: [] }],
}

describe('本机订阅可用性', () => {
  it('相同邮箱不合并，只有当前注册的授权和模型同时可用才允许免登录', () => {
    expect(available(status)).toBe(true)
    expect(available(null)).toBe(false)
    expect(available({ ...status, currentId: null })).toBe(false)
    expect(available({ ...status, models: [] })).toBe(false)
    const selected = { ...status, currentId: other.id }
    expect(currentAccount(selected)?.label).toBe(other.label)
    expect(available(selected)).toBe(false)
    for (const state of ['signedOut', 'expired', 'limited', 'restricted'] as const) {
      expect(available({ ...status, accounts: [{ ...primary, state }] })).toBe(false)
    }
  })

  it('区分授权成功、启动恢复、身份授权、授权中间态、取消及切换已有账号', () => {
    const before = { ...status, currentId: other.id }
    const granted = { ...before, accounts: [primary, { ...other, state: 'authorized' as const }] }
    expect(newlyAuthorized(before, granted)?.id).toBe(other.id)
    expect(newlyAuthorized(null, granted)).toBeUndefined()
    expect(newlyAuthorized(before, before)).toBeUndefined()
    expect(newlyAuthorized(before, { ...granted, signingIn: true })).toBeUndefined()
    expect(newlyAuthorized(status, { ...granted, currentId: primary.id, loading: true })?.id).toBe(other.id)
    expect(newlyAuthorized({ ...before, signingIn: true }, before)).toBeUndefined()
    expect(newlyAuthorized(granted, status)).toBeUndefined()
  })
})

describe('订阅错误恢复', () => {
  it('普通限流不提示用量上限，服务商的明确分类优先于通用错误与状态码', () => {
    expect(recovery({ code: 'RATE_LIMIT', status: 429 })).toBeNull()
    expect(recovery({ code: 'SERVER', providerCode: 'subscription_sharing_usage_limit_exceeded' })).toBe('limited')
    expect(recovery({ code: 'SERVER', providerCode: 'subscription_sharing_usage_unavailable' })).toBe('unavailable')
    expect(recovery({ code: 'AUTH', status: 403, providerCode: 'subscription_sharing_route_not_supported' })).toBe('unsupported')
    expect(recovery({ code: 'AUTH', status: 403, providerCode: 'subscription_sharing_user_not_eligible' })).toBe('restricted')
  })

  it('只有明确失效才要求重登，不以 401、403 或历史会话当前账号推断', () => {
    expect(recovery({ code: 'AUTH', status: 401 })).toBe('access')
    expect(recovery({ code: 'AUTH', status: 403 })).toBe('restricted')
    expect(recovery({ code: 'AUTH', status: 403, providerCode: 'chatpass_v2_scope_not_authorized' })).toBe('access')
    expect(recovery({ code: 'AUTH', providerCode: 'refresh_token_invalidated' })).toBe('expired')
    expect(recovery({ code: 'TRANSPORT' })).toBeNull()
  })
})
