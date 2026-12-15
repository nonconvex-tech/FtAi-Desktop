import type { Message } from '@/types'

/** 会话阅读位置记忆超时：离开超过 10 分钟后切回自动归底看最新消息。 */
export const SESSION_SCROLL_MEMORY_TTL_MS = 10 * 60 * 1000

/** 距底部小于该像素阈值时视作贴底跟随态。 */
export const CONVERSATION_BOTTOM_THRESHOLD_PX = 60

/** 视口顶部的消息锚点：用稳定消息 id 与消息内偏移定位，避开 `content-visibility: auto` 重挂估算高度造成的像素漂移。 */
export interface ScrollAnchor {
  readonly messageId: string
  /** 视口上缘相对该消息上缘的向下偏移量（像素）。 */
  readonly offset: number
}

/**
 * 内存里的会话临时阅读位置：只在用户主动上滚离开底部时记录，贴底态不保存（`undefined` 即贴底）。
 * 切回时若已过期或会话产生了新内容，则自动失效并归底。
 */
export interface SavedScrollPosition {
  readonly top: number
  /** 优先按消息锚点还原；找不到对应消息节点时再退回 `top`。 */
  readonly anchor?: ScrollAnchor
  /** 离开时的会话内容指纹；切回时发生变化说明期间产生了新消息或新回复进展。 */
  readonly contentKey: string
  /** 离开该会话（或最后记录位置）时的时间戳（毫秒）。 */
  readonly savedAt: number
}

export type RestoreTarget =
  | { readonly mode: 'bottom'; readonly invalidate: boolean }
  | { readonly mode: 'position'; readonly top: number; readonly saved: SavedScrollPosition }

/**
 * 计算会话内容指纹：覆盖消息数、尾消息正文/思考/工具/块/状态/错误与本轮产物变化，
 * 但刻意不包含底部留白（`bottomInset`）等纯布局字段，避免输入框高度微调误判为「有新回复」。
 */
export function conversationContentKey(messages: readonly Message[]): string {
  const tail = messages[messages.length - 1]
  const step = tail?.steps?.[tail.steps.length - 1]
  const block = tail?.blocks?.[tail.blocks.length - 1]
  const blockDetail = !block
    ? ''
    : block.type === 'text' || block.type === 'reasoning'
      ? `${block.type}:${block.text.length}`
      : block.type === 'tool'
        ? `${block.type}:${block.item.id}:${'status' in block.item ? block.item.status : ''}:${block.endedAt ?? ''}`
        : block.type
  return [
    messages.length,
    tail?.id,
    tail?.status,
    tail?.content.length,
    tail?.reasoning?.length,
    tail?.steps?.length,
    tail?.items?.length,
    tail?.blocks?.length,
    blockDetail,
    tail?.endedAt,
    tail?.error ? (tail.error.type === 'known' ? `${tail.error.type}:${tail.error.key}` : tail.error.type) : '',
    tail?.interruption ? `${tail.interruption.source}:${tail.interruption.occurredAt}` : '',
    tail?.retryState?.status,
    tail?.retryState?.attempt,
    tail?.retryState?.updatedAt,
    tail?.report ? `${tail.report.title.length}:${tail.report.markdown.length}` : '',
    tail?.presentedFiles?.length,
    tail?.turnChanges?.files.length,
    step?.status,
  ].join(':')
}

/** 判断滚动容器当前是否处于底部容差范围内。 */
export function isAtConversationBottom(top: number, scrollHeight: number, clientHeight: number): boolean {
  return Math.max(0, scrollHeight - clientHeight) - top < CONVERSATION_BOTTOM_THRESHOLD_PX
}

/**
 * 切回会话时决定恢复目标：
 * - 无记录 → 直接贴底；
 * - 离开超过 {@link SESSION_SCROLL_MEMORY_TTL_MS} → 失效并贴底；
 * - 历史已就绪且内容指纹与离开时不同（期间有新消息/新回复）→ 失效并贴底；
 * - 其余情况保留原阅读位置（若历史尚未就绪，待就绪后再补校验内容指纹）。
 */
export function resolveRestoreTarget(
  saved: SavedScrollPosition | undefined,
  context: {
    readonly historyLoaded: boolean
    readonly contentKey: string
    readonly now: number
  },
): RestoreTarget {
  if (!saved || !Number.isFinite(saved.top) || saved.top < 0) {
    return { mode: 'bottom', invalidate: saved !== undefined }
  }
  if (context.now - saved.savedAt >= SESSION_SCROLL_MEMORY_TTL_MS) {
    return { mode: 'bottom', invalidate: true }
  }
  if (context.historyLoaded && saved.contentKey !== context.contentKey) {
    return { mode: 'bottom', invalidate: true }
  }
  return { mode: 'position', top: saved.top, saved }
}

/**
 * 根据一次 `scroll` 事件重算贴底跟随态（`stick`）：
 * - 跳转动画途中保持原状态，等 `scrollend` 落稳再判；
 * - 与程序刚写入的 `written` 误差在 1px 内（兼容高分屏亚像素取整）视作自身写入引起的延迟事件，不因期间底部留白增大误判离底；
 * - 只有最大可滚距离 `maxScroll = scrollHeight - clientHeight` 未缩减而 `scrollTop` 主动减小时，才判定用户主动上滚解除贴底
 *   （避免拉高窗口导致浏览器夹紧 `scrollTop` 时误解除贴底）。
 */
export function nextStickAfterScroll(input: {
  readonly stick: boolean
  readonly top: number
  readonly scrollHeight: number
  readonly clientHeight: number
  readonly written: number
  readonly jumping: boolean
  readonly lastScrollTop: number
  readonly lastMaxScroll: number
}): boolean {
  if (input.jumping) return input.stick
  if (input.written >= 0 && Math.abs(input.top - input.written) < 1) return input.stick
  const maxScroll = Math.max(0, input.scrollHeight - input.clientHeight)
  if (input.top < input.lastScrollTop - 0.5 && maxScroll >= input.lastMaxScroll - 0.5) {
    return false
  }
  return isAtConversationBottom(input.top, input.scrollHeight, input.clientHeight)
}
