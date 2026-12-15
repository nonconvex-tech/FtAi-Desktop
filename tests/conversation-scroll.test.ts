import { describe, expect, it } from 'vitest'
import type { Message } from '@/types'
import {
  CONVERSATION_BOTTOM_THRESHOLD_PX,
  SESSION_SCROLL_MEMORY_TTL_MS,
  conversationContentKey,
  isAtConversationBottom,
  nextStickAfterScroll,
  resolveRestoreTarget,
} from '@/lib/conversation-scroll'

function msg(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    sessionId: 's1',
    role: 'assistant',
    content: '',
    status: 'done',
    createdAt: 1,
    ...overrides,
  }
}

describe('conversationContentKey', () => {
  it('消息新增、正文/思考/工具进展与结束产物变化都会改变内容指纹', () => {
    const base = [msg('u1', { role: 'user', content: 'hi' }), msg('a1', { content: 'hello', status: 'streaming' })]
    const k0 = conversationContentKey(base)

    expect(conversationContentKey([...base, msg('a2', { content: 'next' })])).not.toBe(k0)
    expect(conversationContentKey([base[0]!, msg('a1', { content: 'hello world', status: 'streaming' })])).not.toBe(k0)
    expect(conversationContentKey([base[0]!, msg('a1', { content: 'hello', reasoning: 'think', status: 'streaming' })])).not.toBe(k0)
    expect(conversationContentKey([base[0]!, msg('a1', { content: 'hello', status: 'done', endedAt: 2 })])).not.toBe(k0)
    expect(conversationContentKey([base[0]!, msg('a1', {
      content: 'hello',
      status: 'streaming',
      blocks: [{
        type: 'tool',
        item: { id: 't1', type: 'toolCall', tool: 'bash', arguments: {}, status: 'inProgress', output: null, error: null, durationMs: null },
      }],
    })])).not.toBe(k0)
    expect(conversationContentKey([base[0]!, msg('a1', {
      content: 'hello',
      status: 'done',
      presentedFiles: [{ seq: 1, path: '/tmp/a.md' }],
    })])).not.toBe(k0)
  })
})

describe('resolveRestoreTarget', () => {
  const saved = { top: 480, contentKey: '2:a1:done', savedAt: 10_000 }

  it('无记录或非法记录时直接贴底', () => {
    expect(resolveRestoreTarget(undefined, { historyLoaded: true, contentKey: '2:a1:done', now: 11_000 }))
      .toEqual({ mode: 'bottom', invalidate: false })
    expect(resolveRestoreTarget({ ...saved, top: -10 }, { historyLoaded: true, contentKey: saved.contentKey, now: 11_000 }))
      .toEqual({ mode: 'bottom', invalidate: true })
    expect(resolveRestoreTarget({ ...saved, top: Number.NaN }, { historyLoaded: true, contentKey: saved.contentKey, now: 11_000 }))
      .toEqual({ mode: 'bottom', invalidate: true })
  })

  it('10 分钟内切回且无新内容时恢复原阅读位置（包含 top=0）', () => {
    expect(resolveRestoreTarget(saved, {
      historyLoaded: true,
      contentKey: saved.contentKey,
      now: saved.savedAt + SESSION_SCROLL_MEMORY_TTL_MS - 1,
    })).toEqual({ mode: 'position', top: 480, saved })

    const atTop = { ...saved, top: 0 }
    expect(resolveRestoreTarget(atTop, {
      historyLoaded: true,
      contentKey: saved.contentKey,
      now: saved.savedAt + 1_000,
    })).toEqual({ mode: 'position', top: 0, saved: atTop })
  })

  it('离开达到或超过 10 分钟后失效并归底', () => {
    expect(resolveRestoreTarget(saved, {
      historyLoaded: true,
      contentKey: saved.contentKey,
      now: saved.savedAt + SESSION_SCROLL_MEMORY_TTL_MS,
    })).toEqual({ mode: 'bottom', invalidate: true })
  })

  it('离开期间有新消息或新回复进展时失效并归底', () => {
    expect(resolveRestoreTarget(saved, {
      historyLoaded: true,
      contentKey: '3:a2:done',
      now: saved.savedAt + 5_000,
    })).toEqual({ mode: 'bottom', invalidate: true })
  })

  it('历史尚未就绪时先保留有效记录，待历史加载完成后再比对内容指纹', () => {
    expect(resolveRestoreTarget(saved, {
      historyLoaded: false,
      contentKey: '0:',
      now: saved.savedAt + 5_000,
    })).toEqual({ mode: 'position', top: 480, saved })
  })
})

describe('nextStickAfterScroll', () => {
  it('贴底判定遵守底部容差', () => {
    expect(isAtConversationBottom(1200, 2000, 800)).toBe(true)
    expect(isAtConversationBottom(1200 - (CONVERSATION_BOTTOM_THRESHOLD_PX - 1), 2000, 800)).toBe(true)
    expect(isAtConversationBottom(1200 - CONVERSATION_BOTTOM_THRESHOLD_PX, 2000, 800)).toBe(false)
  })

  it('跳转中或自身写入引起的延迟事件（含亚像素误差）保持原贴底态', () => {
    expect(nextStickAfterScroll({
      stick: false,
      top: 1200,
      scrollHeight: 2000,
      clientHeight: 800,
      written: -1,
      jumping: true,
      lastScrollTop: 200,
      lastMaxScroll: 1200,
    })).toBe(false)

    // 程序写完后底部留白刚撑高 200px，延迟一帧的 scroll 位置仍是 written（带 0.5px 取整误差），不能误判离底。
    expect(nextStickAfterScroll({
      stick: true,
      top: 1200.5,
      scrollHeight: 2200,
      clientHeight: 800,
      written: 1200,
      jumping: false,
      lastScrollTop: 1200,
      lastMaxScroll: 1200,
    })).toBe(true)
  })

  it('最大可滚距离未缩减而 scrollTop 主动减小时立即解除贴底（含跨源 iframe 上滚）', () => {
    expect(nextStickAfterScroll({
      stick: true,
      top: 1180,
      scrollHeight: 2000,
      clientHeight: 800,
      written: 1200,
      jumping: false,
      lastScrollTop: 1200,
      lastMaxScroll: 1200,
    })).toBe(false)
  })

  it('窗口拉高导致 clientHeight 增大并夹紧 scrollTop 时不误解除贴底', () => {
    // scrollHeight 保持 2000 不变，窗口高度从 800 增至 1000，浏览器把 scrollTop 从 1200 夹紧到 1000。
    expect(nextStickAfterScroll({
      stick: true,
      top: 1000,
      scrollHeight: 2000,
      clientHeight: 1000,
      written: 1200,
      jumping: false,
      lastScrollTop: 1200,
      lastMaxScroll: 1200,
    })).toBe(true)
  })

  it('用户重新滚回底部容差内时恢复贴底，停在历史区时保持非贴底', () => {
    expect(nextStickAfterScroll({
      stick: false,
      top: 1170,
      scrollHeight: 2000,
      clientHeight: 800,
      written: 400,
      jumping: false,
      lastScrollTop: 400,
      lastMaxScroll: 1200,
    })).toBe(true)

    expect(nextStickAfterScroll({
      stick: false,
      top: 800,
      scrollHeight: 2000,
      clientHeight: 800,
      written: 400,
      jumping: false,
      lastScrollTop: 400,
      lastMaxScroll: 1200,
    })).toBe(false)
  })
})
