/**
 * remote 边界上的类型（界面从 `@ftai/plugin-watchlist/types` 引用）。
 * @module @ftai/plugin-watchlist/types
 */

/** remote 的错误码与 `details`。 */
export interface WatchlistErrorDetails {
  /** 未登录，或服务端不认这个令牌（401）。 */
  'ftai-watchlist/signed-out': {}
  /** 标的代码或图形数据不合法，不发请求也不写入。 */
  'ftai-watchlist/invalid-argument': {}
  /** 接口不可达、超时、返回其他非 2xx 或不是 JSON，或发请求的账号服务不在；可以重试。 */
  'ftai-watchlist/unavailable': {}
}

declare module '@ftai/plugin-sdk/host' {
  interface RemoteErrorDetailsMap extends WatchlistErrorDetails {}
}

/** 任意 JSON 值：自选与资讯接口的原始响应。typert 要求递归类型定义在本插件的 types 子路径里。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }

export type { StockChartDrawing } from "@ftai/plugin-sdk/stock-chart";
