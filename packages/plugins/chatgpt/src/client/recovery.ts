import type { SubscriptionErrorRecoveryProps } from '@ftai/plugin-sdk-internal/app'
import type { Issue } from './host-types.ts'

export type Problem = Issue | 'access' | 'model' | 'operation' | 'connection'

/** 只读失败当时的结构化信息。回放历史时当前账号可能不同，不能据它改写错误或触发登录。 */
export function recovery({ code, providerCode, status }: Pick<SubscriptionErrorRecoveryProps, 'code' | 'providerCode' | 'status'>): Problem | null {
  switch (providerCode) {
    case 'subscription_sharing_usage_limit_exceeded': return 'limited'
    case 'subscription_sharing_user_not_eligible': return 'restricted'
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable': return 'unavailable'
    case 'subscription_sharing_unsupported_capability':
    case 'subscription_sharing_route_not_supported': return 'unsupported'
    case 'subscription_sharing_invalid_user':
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context': return 'access'
    case 'invalid_client': return 'client'
    case 'invalid_refresh_token':
    case 'refresh_token_expired':
    case 'refresh_token_invalidated':
    case 'refresh_token_reused': return 'expired'
  }
  // 普通限流不等于额度用尽；仅凭 401 / 403 也不能断定凭据已失效。
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA') return 'limited'
  if (status === 403) return 'restricted'
  if (status === 401 || code === 'AUTH' || code === 'INVALID_CREDENTIAL' || code === 'MISSING_CREDENTIAL') return 'access'
  if (status === 503) return 'unavailable'
  if (code === 'UNSUPPORTED') return 'unsupported'
  if (code === 'MODEL_UNAVAILABLE' || code === 'NO_ADAPTER' || code === 'UNKNOWN_MODEL') return 'model'
  return null
}
