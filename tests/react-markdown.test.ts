// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createMarkdown } from '@/composables/react/markdown'
import { createMessages } from '@/i18n/react'
import { deferred } from './helpers/react-application'

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
it('Markdown 禁止 HTML/脚本，表格、CJK 强调、公式和转义代码保持可用，所有链接只留确认占位', async () => {
  const messages = createMessages('zh-CN'), parser = createMarkdown(messages.t)
  const nodes = await parser.render('<img src=x onerror=alert(1)>\n\n**加粗。**后续\n\n[外部](https://example.test/path)\n\n| A | B |\n| - | - |\n| 1 | 2 |\n\n$E=mc^2$\n\n```js\nconst x = "<script>";\n```', { readImage: vi.fn(async () => undefined) })
  const html = nodes.map(node => node.html).join('')
  expect(html).not.toContain('<img src='); expect(html).toContain('&lt;img'); expect(html).toContain('<strong>加粗。</strong>'); expect(html).toContain('<table>'); expect(html).toContain('katex'); expect(html).not.toContain('<math'); expect(html).toContain('data-resource-href="https://example.test/path"'); expect(html).toContain('href="#"'); expect(html).toContain('code-block-card'); expect(html).not.toContain('<script>')
  messages.dispose()
})
it('模型网络图片转换成链接；本机图片只经注入读取，未闭合或嵌套围栏不变成插件卡片', async () => {
  const messages = createMessages('en-US'), parser = createMarkdown(messages.t), read = vi.fn(async () => 'data:image/png;base64,cHJvb2Y=')
  const nodes = await parser.render('![remote](https://evil.test/collect.png)\n\n![local](./proof.png)\n\n```proof\n{"v":1}\n```\n\n> ```proof\n> nested\n> ```\n\n```proof\npartial', { cwd: '/tmp', readImage: read })
  const html = nodes.map(node => node.html).join('')
  expect(html).not.toContain('src="https://'); expect(html).toContain('data-resource-href="https://evil.test/collect.png"'); expect(html).toContain('src="data:image/png;base64,'); expect(read).toHaveBeenCalledExactlyOnceWith('/tmp/proof.png')
  expect(nodes.filter(node => node.type === 'fence')).toHaveLength(1)
  const trusted = await parser.render('![user](https://example.test/p.png)', { readImage: read, allowRemoteImages: true })
  expect(trusted[0]?.html).toContain('src="https://example.test/p.png"')
  messages.dispose()
})
it('准备文档不启动 IO，本机图片占位安全；图片完成后链接和高亮不丢失', async () => {
  const messages = createMessages('en-US'), parser = createMarkdown(messages.t), image = deferred<string | undefined>(), readImage = vi.fn(() => image.promise)
  const prepared = parser.prepare('[target](https://example.test/proof)\n\n![local](./proof.png)\n\n```ts\nconst x = 1\n```', { cwd: '/tmp', readImage })
  expect(readImage).not.toHaveBeenCalled()
  expect(prepared.nodes.map(node => node.html).join('')).not.toContain('src="./proof.png"')
  const resolved = prepared.resolve!()
  expect(readImage).toHaveBeenCalledExactlyOnceWith('/tmp/proof.png')
  image.resolve('data:image/png;base64,cHJvb2Y=')
  const html = (await resolved).map(node => node.html).join('')
  expect(html).toContain('data-resource-href="https://example.test/proof"')
  expect(html).toContain('src="data:image/png;base64,cHJvb2Y="')
  expect(html).toContain('hljs-keyword')
  messages.dispose()
})
