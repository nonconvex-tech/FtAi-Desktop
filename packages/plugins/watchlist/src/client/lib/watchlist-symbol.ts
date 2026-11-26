/** 兼容 code.exchange 与 exchange.code，只在展示层去掉市场后缀；请求和状态仍使用完整 symbol。 */
export function formatWatchlistSymbol(symbol: string): string {
  return symbol.match(/(?:^|\.)(\d+)(?:\.|$)/)?.[1] ?? symbol
}

/** 服务端无法识别标的时 name 为 null，展示层用占位符表示名称缺失。 */
export function formatWatchlistName(name: string | null, symbol: string): string {
  return name ?? '-'
}
