import { act, createElement } from 'react'
import { vi } from 'vitest'
import { Markdown } from '@/components/react/chat/Markdown'
import { renderFixture, settleRender } from './react-render'
export const flush = settleRender
export function fileViewerStub() {
  return { read: vi.fn(async () => ({ exists: false, isFile: false, isDirectory: false, text: null, base64: null, mimeType: null, tooLarge: false, sizeBytes: 0 })),
    stat: vi.fn(async () => ({ exists: true, isDirectory: false, isFile: true, sizeBytes: 0 })) }
}
export const markdownView = (files: ReturnType<typeof fileViewerStub>) => files
export async function mount(files: ReturnType<typeof fileViewerStub>, props: { source: string; allowRemoteImages?: boolean; imageBaseDirectory?: string | null }) {
  const f = await renderFixture()
  f.services.content.files.read.mockImplementation(async path => ({ isFile: true, ...await files.read(path) }))
  f.services.content.files.stat.mockImplementation(files.stat)
  await f.render(createElement(Markdown, { source: props.source, trusted: props.allowRemoteImages, cwd: props.imageBaseDirectory ?? undefined }))
  return { root: f.el, app: { unmount: f.dispose }, fixture: f }
}
export const htmlOf = (root: HTMLElement) => [...root.querySelectorAll('.markdown-html')].map(el => el.innerHTML).join('\n')
export function dispatchMarkdownImageError(root: HTMLElement) {
  const image = root.querySelector('img')
  if (!image) throw new Error('Markdown 没有图片')
  act(() => image.dispatchEvent(new Event('error')))
}
