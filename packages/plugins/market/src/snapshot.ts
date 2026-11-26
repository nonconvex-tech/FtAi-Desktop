/**
 * 行情卡片快照的校验（翻译自旧版 app-server 的 `thread_stock_card_snapshot_put`）：快照会进会话日志，异常的输入在这里拒掉。
 * 正文的结构由界面校验与解析，这里只管大小与标识。
 * @module @ftai/plugin-market/snapshot
 */

import type { StockCardSnapshotInput } from './types.ts'

export const SNAPSHOT_SCHEMA_VERSION = 1
const SNAPSHOT_MAX_BYTES = 1024 * 1024
/** 界面单个 Markdown 区域最多渲染 8 张卡；留出余量，同时拒绝异常的大索引进入持久化历史。 */
const CARD_INDEX_MAX = 1024
const CARD_ID_MAX_LEN = 512

function isSafeId(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength && /^[A-Za-z0-9_:.-]+$/.test(value)
}

/**
 * @param input - 界面给的快照。
 * @param lastTurn - 会话目前的最后一轮；快照只能挂在已经开始的轮次上。
 * @returns 不合格的原因（英文，进错误信息），合格时为 undefined。
 */
export function snapshotProblem(input: StockCardSnapshotInput, lastTurn: number): string | undefined {
  if (input.schemaVersion !== SNAPSHOT_SCHEMA_VERSION) return `unsupported stock-card snapshot schema version: ${String(input.schemaVersion)}`
  if (!Number.isSafeInteger(input.turn) || input.turn < 1 || input.turn > lastTurn) return 'invalid stock-card snapshot turn'
  if (!isSafeId(input.cardId, CARD_ID_MAX_LEN)) return 'invalid stock-card snapshot cardId'
  if (!Number.isSafeInteger(input.cardIndex) || input.cardIndex < 0 || input.cardIndex > CARD_INDEX_MAX) {
    return `stock-card snapshot cardIndex exceeds ${String(CARD_INDEX_MAX)}`
  }
  if (!(input.capturedAtMillis > 0) || (input.quoteUpdatedAtMillis !== null && !(input.quoteUpdatedAtMillis > 0))) {
    return 'stock-card snapshot timestamps must be positive'
  }
  if (Buffer.byteLength(JSON.stringify(input.snapshot)) > SNAPSHOT_MAX_BYTES) return `stock-card snapshot exceeds ${String(SNAPSHOT_MAX_BYTES)} bytes`
  return undefined
}
