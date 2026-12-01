import { describe, expect, it, vi } from 'vitest'
import type { ArtifactCommentThread } from '../src/types.ts'
import { createCommentActions, type CommentActionDeps } from '../src/client/workspace/comment-actions.ts'
import {
  INITIAL_WINGS,
  layoutFlags,
  wingsOnResize,
  wingsOpenComments,
  wingsToggleSidebar,
} from '../src/client/workspace/panel-layout.ts'
import { revealScrollTop } from '../src/client/workspace/reveal.ts'
import { panelKey, zoomAction } from '../src/client/workspace/shortcuts.ts'
import { clampZoom, wheelZoom } from '../src/client/workspace/zoom.ts'

function thread(id: string, status: ArtifactCommentThread['status']): ArtifactCommentThread {
  return { id, status, anchor: { kind: 'slide', slideId: 's1' } } as unknown as ArtifactCommentThread
}

function setup(overrides: Partial<CommentActionDeps> = {}) {
  const notices: Array<[string, string]> = []
  const sent: string[] = []
  const bridge = {
    createComment: vi.fn(async (_id: string, input: { status: string }) => thread('c-new', input.status as 'open')),
    submitComments: vi.fn(async (_id: string, ids?: string[]) => (ids ?? []).map((id) => thread(id, 'open'))),
    updateCommentDraft: vi.fn(async () => thread('c1', 'draft')),
    replyComment: vi.fn(async () => thread('c1', 'open')),
    setCommentStatus: vi.fn(async () => thread('c1', 'resolved')),
    deleteComment: vi.fn(async () => undefined),
  }
  let dispatching = false
  const deps: CommentActionDeps = {
    bridge: bridge as unknown as CommentActionDeps['bridge'],
    artifactId: 'a1',
    targetSessionId: () => 'session-1',
    sendMessage: async (_sessionId, text) => {
      sent.push(text)
      return true
    },
    format: (threads) => threads.map((item) => item.id).join(','),
    notify: (type, key) => notices.push([type, key]),
    warn: () => {},
    reload: async () => {},
    setDispatching: (value) => {
      dispatching = value
    },
    isDispatching: () => dispatching,
    drafts: () => [thread('d1', 'draft'), thread('d2', 'draft')],
    onCreated: () => {},
    onDeleted: () => {},
    ...overrides,
  }
  return { actions: createCommentActions(deps), bridge, notices, sent }
}

describe('产物面板两翼', () => {
  it('首次测量时宽面板展开左侧栏，窄面板收起', () => {
    expect(wingsOnResize(INITIAL_WINGS, 0, 900).sidebarOpen).toBe(true)
    expect(wingsOnResize(INITIAL_WINGS, 0, 600).sidebarOpen).toBe(false)
  })

  it('跨回停靠宽度时，用户主动收起过的左侧栏不再自动展开', () => {
    const closedByUser = wingsToggleSidebar({ ...INITIAL_WINGS, sidebarOpen: true }, 900)
    const narrowed = wingsOnResize(closedByUser, 900, 600)
    expect(wingsOnResize(narrowed, 600, 900).sidebarOpen).toBe(false)
    const untouched = wingsOnResize({ ...INITIAL_WINGS, sidebarOpen: true }, 900, 600)
    expect(wingsOnResize(untouched, 600, 900).sidebarOpen).toBe(true)
  })

  it('双翼放不下时打开批注抽屉会收起左侧栏，反之亦然', () => {
    const both = { ...INITIAL_WINGS, sidebarOpen: true }
    expect(wingsOpenComments(both, 800)).toMatchObject({ commentsOpen: true, sidebarOpen: false })
    expect(wingsOpenComments(both, 1000)).toMatchObject({ commentsOpen: true, sidebarOpen: true })
    expect(wingsToggleSidebar({ ...INITIAL_WINGS, commentsOpen: true }, 800)).toMatchObject({
      sidebarOpen: true,
      commentsOpen: false,
    })
  })

  it('窄面板时顶栏收为图标、左侧栏改为浮层', () => {
    expect(layoutFlags(560)).toEqual({ compact: true, sidebarOverlay: true })
    expect(layoutFlags(660)).toEqual({ compact: false, sidebarOverlay: true })
    expect(layoutFlags(900)).toEqual({ compact: false, sidebarOverlay: false })
  })

  it('缩放限制在共用范围内', () => {
    expect(clampZoom(0.1)).toBe(0.5)
    expect(clampZoom(3)).toBe(2)
    expect(clampZoom(1.25)).toBe(1.25)
  })

  it('捏合与滚轮按 10% 小步缩放，连续累积不留浮点尾数、不越界', () => {
    let zoom = 1
    for (let i = 0; i < 3; i += 1) zoom = wheelZoom(zoom, -4)
    expect(zoom).toBe(1.3)
    expect(wheelZoom(zoom, 4)).toBe(1.2)
    expect(wheelZoom(2, -4)).toBe(2)
    expect(wheelZoom(0.5, 4)).toBe(0.5)
  })
})

describe('产物面板快捷键', () => {
  it('只认不带 ⌘/Ctrl/Alt 的单键，组合键留给应用与系统', () => {
    expect(panelKey({ key: 'c' })).toBe('c')
    expect(panelKey({ key: 'c', metaKey: true })).toBeNull()
    expect(panelKey({ key: '=', ctrlKey: true })).toBeNull()
    expect(panelKey({ key: 'ArrowRight', altKey: true })).toBeNull()
  })

  it('两种产物共用同一组缩放键', () => {
    expect(['+', '=', '-', '0', 'x'].map(zoomAction)).toEqual(['in', 'in', 'out', 'reset', null])
  })
})

describe('列表跟随当前项', () => {
  const view = { scrollTop: 100, height: 200 }

  it('当前项已完整可见时不滚动', () => {
    expect(revealScrollTop(view, { top: 150, height: 40 })).toBeNull()
  })

  it('在上方时滚到它的顶边，在下方时滚到刚好露出底边', () => {
    expect(revealScrollTop(view, { top: 60, height: 40 })).toBe(52)
    expect(revealScrollTop(view, { top: 300, height: 40 })).toBe(148)
    expect(revealScrollTop({ scrollTop: 0, height: 200 }, { top: 4, height: 20 })).toBeNull()
  })

  it('比视口还高的项对齐顶边', () => {
    expect(revealScrollTop(view, { top: 400, height: 500 })).toBe(392)
  })
})

describe('产物批注操作', () => {
  it('没有可发的对话时，要发给 AI 的操作提示且不落盘', async () => {
    const { actions, bridge, notices } = setup({ targetSessionId: () => null })
    expect(await actions.create({ kind: 'slide', slideId: 's1' }, '改一下', true)).toBe(false)
    expect(await actions.reply('c1', '补充', true)).toBe(false)
    expect(await actions.sendAllDrafts()).toBe(false)
    expect(bridge.createComment).not.toHaveBeenCalled()
    expect(bridge.replyComment).not.toHaveBeenCalled()
    expect(bridge.submitComments).not.toHaveBeenCalled()
    expect(notices).toEqual([
      ['error', 'comments.noSession'],
      ['error', 'comments.noSession'],
      ['error', 'comments.noSession'],
    ])
  })

  it('没有对话时仍可存为待发与仅记录追问', async () => {
    const { actions, bridge } = setup({ targetSessionId: () => null })
    expect(await actions.create({ kind: 'slide', slideId: 's1' }, '改一下', false)).toBe(true)
    expect(bridge.createComment).toHaveBeenCalledWith('a1', expect.objectContaining({ status: 'draft' }))
    expect(await actions.reply('c1', '记一笔', false)).toBe(true)
  })

  it('仅记录的追问不重开批注，发给 AI 的追问重开并发出', async () => {
    const { actions, bridge, sent } = setup()
    await actions.reply('c1', '记一笔', false)
    expect(bridge.replyComment).toHaveBeenLastCalledWith('a1', 'c1', '记一笔', undefined)
    expect(sent).toEqual([])
    await actions.reply('c1', '请改', true)
    expect(bridge.replyComment).toHaveBeenLastCalledWith('a1', 'c1', '请改', true)
    expect(sent).toEqual(['c1'])
  })

  it('批量发送只提交界面上看到的待发批注', async () => {
    const { actions, bridge, sent } = setup()
    expect(await actions.sendAllDrafts()).toBe(true)
    expect(bridge.submitComments).toHaveBeenCalledWith('a1', ['d1', 'd2'])
    expect(sent).toEqual(['d1,d2'])
  })

  it('发送中再次点击不重复提交', async () => {
    const { actions, bridge } = setup({ isDispatching: () => true })
    expect(await actions.sendAllDrafts()).toBe(false)
    expect(await actions.sendDraft('d1')).toBe(false)
    expect(bridge.submitComments).not.toHaveBeenCalled()
  })

  it('落盘失败时返回 false 并提示，调用方据此保留输入', async () => {
    const { actions, notices } = setup({
      bridge: {
        createComment: async () => {
          throw new Error('boom')
        },
      } as unknown as CommentActionDeps['bridge'],
    })
    expect(await actions.create({ kind: 'slide', slideId: 's1' }, '改一下', false)).toBe(false)
    expect(notices).toEqual([['error', 'comments.actionFailed']])
  })
})
