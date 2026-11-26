import type { ChatService } from '@/services/chat.service'
import type { loadStockQuote, loadStockSeries } from '@/services/stock-quote.service'
import type { Message } from '@/types'
import type { StockCardSnapshot } from '@/types/stock-quote'
import { applyTurnOutput } from '@/lib/turn-outputs'
import type { ReactWorkspace } from './workspace'

export interface StockCardServices {
  quote: typeof loadStockQuote
  series: typeof loadStockSeries
  chat: Pick<ChatService, 'saveStockCardSnapshot'>
}

/**
 * 聊天里行情卡片的数据入口：行情直接调 stock-quote.service，快照经聊天服务的 saveStockCardSnapshot 写入。
 * 行情加载原样转交服务，取消由调用方的 AbortSignal 负责；快照先写进宿主的会话，成功后才写回界面上的消息，
 * 同一张卡的并发写入共用一次。历史卡片只用消息里保存的快照，不经这里请求行情。
 */
export function createStockCards(workspace: ReactWorkspace, services: StockCardServices) {
  const writes = new Map<string, Promise<void>>()
  let disposed = false
  return {
    loadQuote: services.quote,
    loadSeries: services.series,
    saveSnapshot(sessionId: string, messageId: string, snapshot: StockCardSnapshot): Promise<void> {
      if (disposed) return Promise.reject(new Error('stock_cards_disposed'))
      const session = workspace.getSession(sessionId), message = workspace.messages.get(sessionId).find(candidate => candidate.id === messageId)
      // 只写回快照所属的那一轮：消息被替换或轮次对不上时拒绝，避免把快照挂到别的回答上。
      if (!session || !message || message.role !== 'assistant' || message.turnId !== snapshot.turnId) return Promise.reject(new Error('stock_card_snapshot_message_mismatch'))
      if (message.stockCardSnapshots?.some(entry => entry.cardId === snapshot.cardId)) return Promise.resolve()
      const key = JSON.stringify([sessionId, messageId, snapshot.cardId]), existing = writes.get(key)
      if (existing) return existing
      const write = services.chat.saveStockCardSnapshot(session, snapshot).then(() => {
        if (disposed) return
        // 宿主的轮次产出也会带回同一张快照，按 cardId 去重，先到的为准。
        workspace.updateMessages(sessionId, messages => {
          const index = messages.findIndex(candidate => candidate.id === messageId && candidate.turnId === snapshot.turnId)
          // 原数组原样交回表示没有变化，workspace 不会重发状态。
          if (index < 0 || messages[index]!.stockCardSnapshots?.some(entry => entry.cardId === snapshot.cardId)) return messages as Message[]
          const next = { ...messages[index]! }
          applyTurnOutput(next, { kind: 'stockCard', snapshot })
          return messages.map((candidate, position) => position === index ? next : candidate)
        })
      })
      writes.set(key, write)
      void write.finally(() => { if (writes.get(key) === write) writes.delete(key) }).catch(() => {})
      return write
    },
    dispose() { disposed = true; writes.clear() },
  }
}
export type ReactStockCards = ReturnType<typeof createStockCards>
