// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Composer } from '@/components/react/chat/Composer'
import { SendControls, SendStatus, WorktreeRestoreCard } from '@/components/react/chat/SendControls'
import { DraftChips } from '@/components/react/chat/DraftChips'
import { chatTurnId, type SessionQueue } from '@/services/chat.service'
import type { ChatReference } from '@/lib/chat-reference'
import type { ReviewComment } from '@/lib/review-comment'
import { renderFixture, settleRender } from './helpers/react-render'
import { applicationFixture, channel, deferred, hostSession } from './helpers/react-application'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
async function fixture() {
  const base = applicationFixture()
  let queue: ReturnType<typeof channel<[SessionQueue]>> | undefined
  base.services.chat.watchQueue.mockImplementation((id, handler) => {
    queue = channel<[SessionQueue]>(id, [], [{ running: false, items: [] }]); return queue.subscribe(handler)
  })
  const f = await renderFixture(base); cleanup.push(f.dispose)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a', { permissionMode: 'request' })], sideChats: [] })
  f.app.workspace.selectSession('a')
  await f.app.chat.ensureHistory('a')
  // 发送门禁要等浏览器执行器就绪。
  await act(async () => f.app.browserRuntime.setLayer(document.createElement('div')))
  await vi.waitFor(() => expect(f.app.browserTools.store.getState().executorReady).toBe(true))
  return { ...f, queue: (value: SessionQueue) => act(async () => queue!.emit(value)) }
}
const input = (content: string, references: ChatReference[] = []) => ({ content, attachments: [], references, reviewComments: [], skills: [] })
const reference = (id: string, origin: ChatReference['origin'], content?: string): ChatReference => ({ id, kind: content === undefined ? 'pointer' : 'snapshot', origin, content, createdAt: 1 })
const buttons = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('button')]

it('主按钮同一时刻只有一个：运行中输入框为空是实心停止，有内容是发送', async () => {
  const f = await fixture()
  await f.render(h(SendControls, { sessionId: 'a' }))
  expect(buttons(f.el).map(button => button.getAttribute('aria-label'))).toEqual(['发送'])
  await f.queue({ running: true, items: [] })
  expect(buttons(f.el).map(button => button.getAttribute('aria-label'))).toEqual(['停止'])
  expect(f.el.querySelector('svg')?.classList.contains('tabler-icon-player-stop-filled')).toBe(true)
  await act(async () => { f.app.composer.applyContent('a', '继续', []) })
  expect(buttons(f.el).map(button => button.getAttribute('aria-label'))).toEqual(['发送'])
  expect(f.el.querySelector('button')?.className).toContain('shadow-none')
})

it('会话操作结束后发送按钮随即可用；工作树设置中发送按钮提示等待', async () => {
  const f = await fixture()
  await act(async () => {
    f.app.workspace.applyModels({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
    await f.app.workspace.selectModel('a', { providerName: 'p', model: 'm' })
    f.app.composer.applyContent('a', '继续', [])
  })
  await f.render(h(SendControls, { sessionId: 'a' }))
  const send = () => f.el.querySelector<HTMLButtonElement>('button')!
  expect(send().disabled).toBe(false)
  let release: (() => void) | null = null
  await act(async () => { release = f.app.workspace.acquireOperation('a') })
  expect(send().disabled).toBe(true)
  // 只释放操作锁、不改其他状态时也要重渲染，不能停在禁用。
  await act(async () => release!())
  expect(send().disabled).toBe(false)
  let done = () => {}
  await act(async () => { done = f.app.workspace.beginWorktreeSetup('a') })
  expect(send().getAttribute('aria-label')).toBe('正在设置工作树')
  await act(async () => done())
  expect(send().getAttribute('aria-label')).toBe('发送')
})

it('排队卡片单行：前导图标、载荷数量胶囊与首行预览；更多菜单的编辑把整份载荷覆盖回草稿', async () => {
  const f = await fixture()
  await act(async () => { f.app.composer.applyContent('a', '旧草稿', []) })
  const quote = reference('r', { type: 'message', messageId: 'm', role: 'assistant' }, '片段')
  await f.queue({ running: true, items: [{ id: 'q', steering: false, input: input('第一行\n第二行', [quote]) }] })
  await f.render(h(SendStatus, { sessionId: 'a' }))
  const card = f.el.querySelector<HTMLElement>('[data-queued-id="q"]')!
  expect(card.querySelector('svg')?.classList.contains('tabler-icon-stack-push')).toBe(true)
  expect(card.textContent).toContain('1 个引用'); expect(card.textContent).toContain('第一行…'); expect(card.textContent).not.toContain('第二行')
  expect(buttons(card).find(button => button.textContent === '插入对话')).toBeDefined()
  // 独立的排队开关只在更多菜单里。
  expect(buttons(f.el).some(button => button.textContent === '关闭排队' || button.textContent === '启用排队')).toBe(false)
  const more = card.querySelector<HTMLButtonElement>('[aria-label="更多排队消息操作"]')!
  await act(async () => more.dispatchEvent(new MouseEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })))
  await settleRender()
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  expect(items.map(item => item.textContent)).toEqual(['编辑消息', '在侧边对话中打开', expect.stringMatching(/排队$/)])
  await act(async () => items[0]!.click()); await settleRender()
  expect(f.services.chat.updateQueuedPrompt).toHaveBeenCalledWith('a', 'q', 'remove')
  const draft = f.app.workspace.drafts.get('a')
  expect(draft.draft).toBe('第一行\n第二行'); expect(draft.draftReferences?.map(item => item.id)).toEqual(['r'])
})

it('草稿芯片评论在前、引用在后，pointer 引用显示文件名，批注芯片悬停删除全部', async () => {
  const f = await fixture()
  const comment = { id: 'c', path: '/repo/src/a.ts', side: 'right', startLine: 3, endLine: 5, comment: '改这里', snapshot: 'x' } as ReviewComment
  const annotations = [reference('m1', { type: 'message', messageId: 'm', role: 'assistant' }, '甲'), reference('m2', { type: 'message', messageId: 'm', role: 'user' }, '乙')]
  const pointer = reference('p', { type: 'filePointer', path: '/Users/demo/project/src/foo.ts' })
  await act(async () => { f.app.workspace.updateLocal('a', { draftReferences: [...annotations, pointer], draftReviewComments: [comment] }) })
  await f.render(h(DraftChips, { session: f.app.workspace.getSession('a')! }))
  expect(buttons(f.el).filter(button => !button.getAttribute('aria-label')?.startsWith('删除') && !button.getAttribute('aria-label')?.startsWith('移除')).map(button => button.textContent))
    .toEqual(['1 个评论', '2 个引用'])
  const pill = [...f.el.querySelectorAll<HTMLElement>('[tabindex="0"]')].find(node => node.textContent === 'foo.ts')
  expect(pill?.className).toContain('max-w-[18rem]')
  const removeAll = f.el.querySelector<HTMLButtonElement>('[aria-label="删除全部引用"]')!
  expect(removeAll.className).toContain('group-hover/chip:opacity-100')
  await act(async () => removeAll.click())
  expect(f.app.workspace.drafts.get('a').draftReferences?.map(item => item.id)).toEqual(['p'])
})

it('工作树还原卡：检查中是转圈的禁用按钮，可还原给深色还原按钮，无法检查换 destructive 卡与「重试」', async () => {
  const f = await fixture(), worktree = f.services.sending.worktree
  await act(async () => f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } }))
  f.app.workspace.bindWorktree('a', { id: 'tree', path: '/repo/tree', branch: 'task', baseBranch: 'main', projectPath: '/repo', createdAt: 1,
    cleanupSnapshot: { headCommit: 'head', snapshotCommit: 'snap', createdAt: 1, reason: 'quota' } })
  await act(async () => { f.app.composer.applyContent('a', 'keep', []) })
  const check = deferred<{ status: 'missing'; issue: null }>()
  worktree.conversationCwdState.mockResolvedValueOnce({ status: 'missing', issue: null }).mockReturnValueOnce(check.promise)
  await f.render(h(WorktreeRestoreCard, { sessionId: 'a' }))
  expect(f.el.textContent).toBe('')
  await act(async () => { await f.app.composer.requestSubmit('a') })
  const card = () => f.el.querySelector<HTMLElement>('[role="status"]')!, button = () => card().querySelector('button')!
  expect(button().disabled).toBe(true); expect(button().textContent).toBe('正在检查快照状态…')
  expect(card().textContent).toContain('工作树已清理'); expect(card().className).toContain('bg-card')
  worktree.snapshotState.mockResolvedValueOnce({ status: 'restorable', snapshotRef: 'ref', snapshotCommit: 'snap', issue: null })
  await act(async () => check.resolve({ status: 'missing', issue: null }))
  await vi.waitFor(() => expect(button().textContent).toBe('还原工作树'))
  expect(button().disabled).toBe(false); expect(button().className).toContain('bg-foreground')
  worktree.conversationCwdState.mockResolvedValueOnce({ status: 'unavailable', issue: null })
  await act(async () => { await f.app.sending.inspectRestore('a') })
  expect(card().className).toContain('bg-destructive/8'); expect(card().textContent).toContain('无法检查工作树状态')
  expect(button().textContent).toBe('重试')
  worktree.conversationCwdState.mockResolvedValueOnce({ status: 'missing', issue: null })
  worktree.snapshotState.mockResolvedValueOnce({ status: 'available', snapshotRef: null, snapshotCommit: null, issue: null })
  await act(async () => button().click())
  await vi.waitFor(() => expect(button().textContent).toBe('还原工作树'))
})

it('发送前异步准备期间主按钮显示取消发送而非置灰发送箭头；onAccepted 释放后按钮立即恢复可点击', async () => {
  const f = await fixture()
  await act(async () => {
    f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
    f.app.composer.applyContent('a', '统一改成2026年', [])
  })
  await f.render(h(SendControls, { sessionId: 'a' }))
  const primary = () => f.el.querySelector<HTMLButtonElement>('button')!
  expect(primary().getAttribute('aria-label')).toBe('发送')
  expect(primary().disabled).toBe(false)

  // 发送前的异步落盘准备：主按钮切换为可点击的「取消发送」，不会停在置灰的发送箭头上。
  const write = deferred<void>()
  f.services.session.setWebSearchEnabled.mockReturnValueOnce(write.promise)
  let writing!: Promise<boolean>
  let pendingSend!: Promise<boolean>
  await act(async () => {
    writing = f.app.workspace.setWebSearch('a', false)
    pendingSend = f.app.composer.requestSubmit('a')
  })
  expect(primary().getAttribute('aria-label')).toBe('取消发送')
  expect(primary().disabled).toBe(false)
  expect(f.el.querySelector('svg')?.classList.contains('tabler-icon-player-stop-filled')).toBe(true)

  // 点击取消发送：撤回本次准备、保留草稿，按钮立即恢复为可用的「发送」。
  await act(async () => primary().click())
  await act(async () => { write.resolve(); await writing })
  expect(await pendingSend).toBe(false)
  expect(f.services.chat.streamMessage).not.toHaveBeenCalled()
  expect(f.app.workspace.drafts.get('a').draft).toBe('统一改成2026年')
  expect(primary().getAttribute('aria-label')).toBe('发送')
  expect(primary().disabled).toBe(false)

  // 再次发送且宿主尚未确认 onAccepted：进入流式后空输入框显示「停止」，输入新草稿暂置灰，onAccepted 到达后无需再次输入即变黑可用。
  const accepted = deferred<void>(), finish = deferred<void>()
  f.services.chat.streamMessage.mockImplementationOnce(async function* (request) {
    await accepted.promise
    await request.onAccepted?.({ turnId: chatTurnId(request.sessionId, 1) })
    yield { type: 'turn-started', turnId: chatTurnId(request.sessionId, 1), operation: 'turn' }
    await finish.promise
    yield { type: 'done', messageId: 'done' }
  })
  let runningSend!: Promise<boolean>
  await act(async () => { runningSend = f.app.composer.requestSubmit('a') })
  expect(primary().getAttribute('aria-label')).toBe('停止')
  await act(async () => { f.app.composer.applyContent('a', '补充说明', []) })
  expect(primary().getAttribute('aria-label')).toBe('发送')
  expect(primary().disabled).toBe(true)
  await act(async () => accepted.resolve())
  await vi.waitFor(() => expect(primary().disabled).toBe(false))
  await act(async () => { finish.resolve(); await runningSend })
})

it('SendControls 订阅 followingEnabled 与默认模型选择：门禁恢复后无需再次编辑即解除置灰', async () => {
  const f = await fixture()
  await act(async () => {
    f.app.chat.setFollowingEnabled(false)
    f.events.models.emit({ providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }], defaultSelection: { providerName: 'p', model: 'm' } })
    f.app.composer.applyContent('a', '测试文本', [])
  })
  await f.render(h(SendControls, { sessionId: 'a' }))
  const send = () => f.el.querySelector<HTMLButtonElement>('button')!
  expect(send().disabled).toBe(true)
  await act(async () => f.app.chat.setFollowingEnabled(true))
  expect(send().disabled).toBe(false)

  // 未显式绑定会话模型时依赖 workspace.selection：默认选择从无效恢复为有效后，按钮立即同步变黑。
  await act(async () => f.app.workspace.store.setState({ selection: { providerName: 'missing', model: 'missing' } }))
  expect(send().disabled).toBe(true)
  await act(async () => f.app.workspace.store.setState({ selection: { providerName: 'p', model: 'm' } }))
  expect(send().disabled).toBe(false)
})

it('Composer 软折行时第 2 视觉行按上键不切历史，回到第 1 视觉行才回溯；历史项第 1 视觉行按下键不跳回，组合键不触发历史切换', async () => {
  const f = await fixture()
  const draft = '这是一段没有换行符但是自动折成两行的当前草稿文本'
  const prev = '这是一条同样没有换行符但是自动折成两行的历史消息'
  const wrapAt = 12
  await act(async () => {
    f.app.workspace.updateLocal('a', { draft, promptHistory: [prev] })
  })
  await f.render(h(Composer, { session: f.app.workspace.getSession('a')! }))
  const editorEl = f.el.querySelector<HTMLDivElement>('[data-composer-editor]')!
  const line1 = { top: 23, bottom: 40, left: 0, right: 100, x: 0, y: 23, width: 100, height: 17, toJSON: () => ({}) } as DOMRect
  const line2 = { top: 47, bottom: 64, left: 0, right: 100, x: 0, y: 47, width: 100, height: 17, toJSON: () => ({}) } as DOMRect
  const toList = (rects: DOMRect[]) => Object.assign([...rects], { item: (i: number) => rects[i] ?? null }) as unknown as DOMRectList
  const descriptor = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects')
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value(this: Range) {
      const offsetOf = (container: Node, offset: number) =>
        container === editorEl ? (offset === 0 ? 0 : (editorEl.textContent?.length ?? 0)) : offset
      if (this.collapsed) {
        const pos = offsetOf(this.startContainer, this.startOffset)
        return toList(pos === wrapAt ? [line1, line2] : [pos < wrapAt ? line1 : line2])
      }
      const start = offsetOf(this.startContainer, this.startOffset)
      const end = offsetOf(this.endContainer, this.endOffset)
      const rects: DOMRect[] = []
      if (start < wrapAt) rects.push(line1)
      if (end > wrapAt) rects.push(line2)
      return toList(rects)
    },
  })
  try {
    const placeCaret = (offset: number) => {
      const text = editorEl.firstChild!
      const range = document.createRange()
      range.setStart(text, offset)
      range.collapse(true)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    }
    const press = (key: 'ArrowUp' | 'ArrowDown', init?: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
      editorEl.dispatchEvent(event)
      return event
    }

    // 光标在第 2 视觉行按 ArrowUp：不拦截，不切历史。
    placeCaret(18)
    let event!: KeyboardEvent
    await act(async () => { event = press('ArrowUp') })
    expect(event.defaultPrevented).toBe(false)
    expect(f.app.workspace.drafts.get('a').draft).toBe(draft)

    // 光标在第 1 视觉行按 Shift+ArrowUp：组合键不切历史。
    placeCaret(5)
    await act(async () => { event = press('ArrowUp', { shiftKey: true }) })
    expect(event.defaultPrevented).toBe(false)
    expect(f.app.workspace.drafts.get('a').draft).toBe(draft)

    // 光标在第 1 视觉行按 ArrowUp：拦截并回溯到上一条历史消息。
    await act(async () => { event = press('ArrowUp') })
    expect(event.defaultPrevented).toBe(true)
    expect(f.app.workspace.drafts.get('a').draft).toBe(prev)

    // 历史消息同样软折两行：光标移回第 1 视觉行按 ArrowDown 不跳回草稿；移到第 2 视觉行再按 ArrowDown 才恢复原草稿。
    placeCaret(4)
    await act(async () => { event = press('ArrowDown') })
    expect(event.defaultPrevented).toBe(false)
    expect(f.app.workspace.drafts.get('a').draft).toBe(prev)

    placeCaret(16)
    await act(async () => { event = press('ArrowDown') })
    expect(event.defaultPrevented).toBe(true)
    expect(f.app.workspace.drafts.get('a').draft).toBe(draft)
  } finally {
    if (descriptor) Object.defineProperty(Range.prototype, 'getClientRects', descriptor)
    else delete (Range.prototype as { getClientRects?: unknown }).getClientRects
  }
})
