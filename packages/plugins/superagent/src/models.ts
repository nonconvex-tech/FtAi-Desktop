/**
 * 评估与执行用哪个模型。用户在设置里选了就用选的；没选时用开发者在服务端配置中心给主动助理配的默认（按账号所用的模型路由
 * 各配一个模型 id），配置里没有这一项时用新对话的出厂默认（同一配置中心的 `desktop:agent:default-model`）。
 * 不跟用户在普通对话里换的模型。都取不到（没登录、离线、配的模型不在清单里）时为 null，由宿主用它的默认。
 */
import type { Context } from 'cordis'
import type {} from '@ftai/plugin-sdk-internal/host'
import type { ModelChoice } from './types.ts'

export const MODEL_KEYS = { assess: 'desktop:superagent:assess-model', execute: 'desktop:superagent:execute-model' } as const
const FACTORY_DEFAULT_KEY = 'desktop:agent:default-model'

export type ModelRole = keyof typeof MODEL_KEYS

/** 开发者给的默认。每次现取配置（评估每批一次、执行每个工单一次），不缓存：改了配置下一批就生效。 */
export async function defaultModel(home: Context, role: ModelRole): Promise<ModelChoice | null> {
  const get = (key: string) => home.ftaiConfiguredModels.get(key).catch(() => null)
  return await get(MODEL_KEYS[role]) ?? await get(FACTORY_DEFAULT_KEY)
}

export async function modelOf(home: Context, choice: ModelChoice | null, role: ModelRole): Promise<ModelChoice | null> {
  return choice ?? await defaultModel(home, role)
}

export const agentOptions = (choice: ModelChoice | null) => choice ? { provider: choice.provider, model: choice.model } : undefined
