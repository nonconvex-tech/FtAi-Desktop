// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Workspace } from '@/components/react/chat/Workspace'
import { chatImageDrag } from '@/lib/chat-image-drag'
import { hostSession } from './helpers/react-application'
import { renderFixture, settleRender } from './helpers/react-render'
import type { ChatAttachment, Message } from '@/types'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const IMAGE_PATH = '/Users/demo/attachments/calendar_1109-1115.png'
const EXT_FILE_PATH = '/Users/demo/docs/report.pdf'
const disposers: (() => Promise<void>)[] = []

beforeEach(() => {
  chatImageDrag.take()
})

afterEach(async () => {
  for (const dispose of disposers.splice(0)) await dispose()
  chatImageDrag.take()
  vi.unstubAllGlobals()
})

interface FakeTransfer {
  effectAllowed: string
  dropEffect: string
  files: File[]
  readonly types: string[]
  setData(type: string, value: string): void
  getData(type: string): string
}

function createTransfer(extraTypes: string[] = [], files: File[] = []): FakeTransfer {
  const store = new Map<string, string>()
  return {
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    files,
    get types() {
      return [...new Set([...store.keys(), ...extraTypes])]
    },
    setData(type: string, value: string) {
      store.set(type.toLowerCase(), value)
    },
    getData(type: string) {
      return store.get(type.toLowerCase()) ?? ''
    },
  }
}

function dispatchDrag(
  target: EventTarget,
  type: 'dragstart' | 'dragenter' | 'dragover' | 'dragleave' | 'drop' | 'dragend',
  transfer: FakeTransfer,
  relatedTarget: EventTarget | null = null,
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, relatedTarget })
  Object.defineProperty(event, 'dataTransfer', { value: transfer })
  target.dispatchEvent(event)
  return event
}

function attachmentFor(path: string, kind: 'image' | 'file' = 'image'): ChatAttachment {
  const name = path.split('/').pop() ?? 'file'
  return {
    id: `att:${path}`,
    kind,
    name,
    path,
    canonicalPath: path,
    mimeType: kind === 'image' ? 'image/png' : 'application/pdf',
    createdAt: 1,
  }
}

async function setupWorkspace() {
  const f = await renderFixture()
  disposers.push(f.dispose)
  f.app.browserRuntime.setLayer(document.createElement('div'))
  f.services.content.files.stat.mockResolvedValue({ exists: true, isFile: true, isDirectory: false, sizeBytes: 12 })
  f.services.content.files.read.mockResolvedValue({
    exists: true,
    isFile: true,
    isDirectory: false,
    text: null,
    base64: 'iVBORw0KGgo=',
    mimeType: 'image/png',
    tooLarge: false,
    sizeBytes: 12,
  })
  f.services.composer.attachments.inspectPaths.mockImplementation(async (paths) => ({
    attachments: paths.map((path) => attachmentFor(path, path.endsWith('.png') ? 'image' : 'file')),
    directoryCount: 0,
    unavailableCount: 0,
  }))
  const historyMessages: Message[] = [
    {
      id: 'm1',
      sessionId: 'a',
      turnId: 'turn:1',
      role: 'user',
      content: '核验一下本期帖子中的信息和内容有没有问题',
      status: 'done',
      createdAt: 1,
      attachments: [attachmentFor(IMAGE_PATH, 'image')],
    },
    {
      id: 'm2',
      sessionId: 'a',
      turnId: 'turn:1',
      role: 'assistant',
      content: '核验结论',
      status: 'done',
      createdAt: 2,
    },
    {
      id: 'm3',
      sessionId: 'a',
      turnId: 'turn:2',
      role: 'user',
      content: '补充问题',
      status: 'done',
      createdAt: 3,
    },
  ]
  f.services.chat.loadHistory.mockImplementation(async (session) => (session.id === 'a' ? historyMessages : []))
  f.events.models.emit({
    providers: [{ name: 'p', displayName: 'P', models: [{ id: 'm', name: 'M', reasoningEfforts: [] }] }],
    defaultSelection: { providerName: 'p', model: 'm' },
  })
  f.events.sessions.emit({
    ready: true,
    sessions: [
      hostSession('a', { title: '核验本周市场大事件前瞻', model: { providerName: 'p', model: 'm' }, permissionMode: 'request' }),
      hostSession('b', { title: 'A股大盘晚报', model: { providerName: 'p', model: 'm' }, permissionMode: 'request' }),
    ],
    sideChats: [],
  })
  f.app.workspace.selectSession('a')
  await f.app.chat.ensureHistory('a')
  await f.render(h(Workspace, { application: f.app, features: f.features, active: true }))
  await settleRender()
  const overlayText = f.app.foundation.messages.t('chat.attachments.dropOverlay')
  const hasOverlay = () =>
    [...f.el.querySelectorAll('[role="status"]')].some((node) => node.textContent === overlayText)
  return { ...f, hasOverlay }
}

describe('对话内图片拖拽与外部文件拖放遮罩', () => {
  it('Windows 下拖动对话内图片（types 同时含 FtAi 标记与 Files）落到输入框：全程不弹整页遮罩，释放后正常返回对话并加入附件', async () => {
    const f = await setupWorkspace()
    const main = f.el.querySelector<HTMLElement>('[data-chat-main]')!
    const card = f.el.querySelector<HTMLElement>('.react-composer-card')!
    const image = f.el.querySelector<HTMLImageElement>('[data-chat-main] img')!
    expect(image).not.toBeNull()

    // 模拟 Windows Chromium 拖动 DOM <img>：start 写入 FtAi 标记，同时系统额外附带 Files
    const transfer = createTransfer(['Files', 'text/uri-list', 'text/html'])
    await act(async () => {
      dispatchDrag(image, 'dragstart', transfer)
    })
    expect(transfer.effectAllowed).toBe('copy')

    await act(async () => {
      dispatchDrag(main, 'dragenter', transfer)
      dispatchDrag(main, 'dragover', transfer)
    })
    expect(f.hasOverlay()).toBe(false)

    await act(async () => {
      dispatchDrag(card, 'dragenter', transfer)
      const over = dispatchDrag(card, 'dragover', transfer)
      expect(over.defaultPrevented).toBe(true)
    })
    expect(transfer.dropEffect).toBe('copy')
    expect(card.dataset.imageDropActive).toBe('true')
    expect(f.hasOverlay()).toBe(false)

    await act(async () => {
      dispatchDrag(card, 'drop', transfer)
      dispatchDrag(image, 'dragend', transfer)
    })
    await settleRender()

    expect(f.hasOverlay()).toBe(false)
    expect(card.dataset.imageDropActive).toBeUndefined()
    expect(f.services.composer.attachments.inspectPaths).toHaveBeenCalledWith([IMAGE_PATH])
    expect(f.app.workspace.drafts.get('a').draftAttachments?.map((item) => item.path)).toEqual([IMAGE_PATH])
  })

  it('外部系统文件拖入显示「释放以添加到对话」并设置 copy 光标，落到输入框后冒泡收起遮罩并添加文件', async () => {
    const f = await setupWorkspace()
    const main = f.el.querySelector<HTMLElement>('[data-chat-main]')!
    const card = f.el.querySelector<HTMLElement>('.react-composer-card')!
    const file = new File(['pdf'], 'report.pdf', { type: 'application/pdf' })
    f.services.composer.pathForFile.mockImplementation((candidate) => (candidate === file ? EXT_FILE_PATH : ''))

    const transfer = createTransfer(['Files'], [file])
    await act(async () => {
      dispatchDrag(main, 'dragenter', transfer)
      const over = dispatchDrag(main, 'dragover', transfer)
      expect(over.defaultPrevented).toBe(true)
    })
    expect(transfer.dropEffect).toBe('copy')
    expect(f.hasOverlay()).toBe(true)

    await act(async () => {
      dispatchDrag(card, 'drop', transfer)
    })
    await settleRender()

    expect(f.hasOverlay()).toBe(false)
    expect(f.app.workspace.drafts.get('a').draftAttachments?.map((item) => item.path)).toEqual([EXT_FILE_PATH])
  })

  it('兜底清理：即使整页遮罩已显示，子元素拦截 drop 冒泡、触发 dragend 或切换会话都会立即收起遮罩', async () => {
    const f = await setupWorkspace()
    const main = f.el.querySelector<HTMLElement>('[data-chat-main]')!
    const stopper = document.createElement('div')
    stopper.addEventListener('drop', (event) => {
      event.preventDefault()
      event.stopPropagation()
    })
    main.append(stopper)

    // 1. 子元素 stopPropagation 的 drop 仍由 window 捕获监听收起遮罩
    const transfer = createTransfer(['Files'])
    await act(async () => {
      dispatchDrag(main, 'dragenter', transfer)
    })
    expect(f.hasOverlay()).toBe(true)
    await act(async () => {
      dispatchDrag(stopper, 'drop', transfer)
    })
    expect(f.hasOverlay()).toBe(false)

    // 2. dragend 收起遮罩
    await act(async () => {
      dispatchDrag(main, 'dragenter', transfer)
    })
    expect(f.hasOverlay()).toBe(true)
    await act(async () => {
      dispatchDrag(main, 'dragend', transfer)
    })
    expect(f.hasOverlay()).toBe(false)

    // 3. 切换会话收起遮罩
    await act(async () => {
      dispatchDrag(main, 'dragenter', transfer)
    })
    expect(f.hasOverlay()).toBe(true)
    await act(async () => {
      f.app.workspace.selectSession('b')
    })
    expect(f.hasOverlay()).toBe(false)
  })

  it('Windows 下把对话内图片拖到消息行内编辑框（MentionEditor）：忽略图片且不冒泡触发外层文件落盘', async () => {
    const f = await setupWorkspace()
    const image = f.el.querySelector<HTMLImageElement>('[data-chat-main] img')!
    await act(async () => {
      expect(f.app.threads.beginEdit('a', 'm3')).toBe(true)
    })
    await settleRender()

    const mentionEditor = f.el.querySelector<HTMLElement>('.react-mention-editor')!
    expect(mentionEditor).not.toBeNull()

    const file = new File(['png'], 'virtual.png', { type: 'image/png' })
    f.services.composer.pathForFile.mockImplementation(() => EXT_FILE_PATH)
    const transfer = createTransfer(['Files', 'text/uri-list'], [file])
    transfer.setData('text/plain', 'https://example.com/x.png')

    await act(async () => {
      dispatchDrag(image, 'dragstart', transfer)
      dispatchDrag(mentionEditor, 'drop', transfer)
      dispatchDrag(image, 'dragend', transfer)
    })
    await settleRender()

    expect(f.hasOverlay()).toBe(false)
    expect(f.services.composer.attachments.inspectPaths).not.toHaveBeenCalled()
    expect(f.app.threads.store.getState().edits.get('a')?.draft.content).toBe('补充问题')
  })
})
