import { expect, it } from 'vitest'
import { pluginWebLink } from '@/lib/plugin-web-link'

it('插件可以在右栏打开 HTTP 和 HTTPS 网页，保留路径、查询和锚点', () => {
  expect(pluginWebLink('https://example.test/a b?q=1#part')).toBe('https://example.test/a%20b?q=1#part')
  expect(pluginWebLink('http://localhost:1420')).toBe('http://localhost:1420/')
})

it.each(['file:///tmp/proof', 'javascript:alert(1)', 'ftai-app://root', 'about:blank'])('右栏插件入口拒绝 %s', url => {
  expect(() => pluginWebLink(url)).toThrow('unsupported_protocol')
})
