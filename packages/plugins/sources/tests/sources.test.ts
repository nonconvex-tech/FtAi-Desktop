import { describe, expect, it, vi } from 'vitest'
import type { ChatSourceContext, ChatSourceProvider, SessionActivity } from '@ftai/plugin-sdk-internal/app'
import { deriveSources, linksIn } from '../src/client/sources.ts'

const tool = (name: string, args: unknown = {}, extra: Partial<Extract<SessionActivity, { kind: 'tool' }>> = {}): SessionActivity => ({ kind: 'tool', tool: name, arguments: args, status: 'completed', ...extra })
const message = (text: string, attachments: Extract<SessionActivity, { kind: 'message' }>['attachments'] = []): SessionActivity => ({ kind: 'message', text, attachments })
const stubContext: ChatSourceContext = {
  sessionId: 's1',
  locale: 'zh-CN',
  openFeatureTab: vi.fn(() => true),
  showNotice: vi.fn(),
}
const stubIcon = () => null

describe('linksIn', () => {
  it('取 Markdown 链接与裸网址，去掉结尾标点，不看代码里的网址', () => {
    expect(linksIn('看 [文档](https://a.test/x) 和 https://b.test/y。\n`https://c.test`\n```\nhttps://d.test\n```')).toEqual([
      { label: '文档', href: 'https://a.test/x' },
      { label: '', href: 'https://b.test/y' },
    ])
  })
})

describe('deriveSources', () => {
  it('按文件、链接、数据源、外部提供方、工具、网页搜索排序，每一类新的在前', () => {
    const providerA: ChatSourceProvider = {
      id: 'ext-a',
      order: 40,
      extract: () => [{ key: 'conv-1', label: 'A 来源', icon: stubIcon }],
    }
    const providerB: ChatSourceProvider = {
      id: 'ext-b',
      order: 41,
      extract: () => [{ key: 'conv-2', label: 'B 来源', icon: stubIcon }],
    }
    const sources = deriveSources([
      { kind: 'search', queries: ['q'], results: [] },
      tool('mcp__context7__query'),
      tool('data_query', { source_id: 'fin', node_id: 'n', display_title: '行情' }),
      message('[甲](https://a.test) [乙](https://b.test)'),
      message('', [{ kind: 'file', name: 'a.txt', path: '/a.txt' }]),
    ], { providers: [providerB, providerA], context: stubContext })
    expect(sources.map(source => source.kind === 'provider' ? source.providerId : source.kind)).toEqual([
      'file', 'link', 'link', 'data', 'ext-a', 'ext-b', 'tool', 'web',
    ])
  })

  it('internalOnly 的来源提供方仅对内部用户运行与展示', () => {
    const extract = vi.fn(() => [{ key: 'k', label: '内部来源', icon: stubIcon }])
    const provider: ChatSourceProvider = {
      id: 'internal-ext',
      internalOnly: true,
      extract,
    }
    expect(deriveSources([], { providers: [provider], context: stubContext, internal: false })).toEqual([])
    expect(extract).not.toHaveBeenCalled()

    const visible = deriveSources([], { providers: [provider], context: stubContext, internal: true })
    expect(extract).toHaveBeenCalledTimes(1)
    expect(visible).toHaveLength(1)
    expect(visible[0]).toMatchObject({ kind: 'provider', providerId: 'internal-ext', key: 'provider:internal-ext:k' })
  })

  it('附件按附件 id 去重，@ 引用还原成本机路径，目录也算', () => {
    const attachment = { kind: 'image' as const, name: 'shot.png', path: '', hostAttachment: { sessionId: 's', attachmentId: 'x' } }
    const sources = deriveSources([
      message('', [attachment]),
      message('', [attachment]),
      message('[src/](file:///repo/src/) [a b.ts](file:///repo/a%20b.ts) [盘](file:///C:/x.txt)'),
    ])
    expect(sources.map(source => source.kind === 'file' && [source.name, source.path, source.attached])).toEqual([
      ['src', '/repo/src', false],
      ['a b.ts', '/repo/a b.ts', false],
      ['x.txt', 'C:/x.txt', false],
      ['shot.png', '', true],
    ])
  })

  it('同一网址不重复：不看片段和结尾斜杠，带账号密码或非 http 的不算', () => {
    const sources = deriveSources([message('https://a.test/x/#top https://a.test/x https://u:p@b.test ftp://c.test')])
    expect(sources).toEqual([expect.objectContaining({ kind: 'link', url: 'https://a.test/x/#top', title: 'a.test/x/' })])
  })

  it('读过的网页并进网页搜索；用户给过的链接只算一次', () => {
    const sources = deriveSources([
      message('https://a.test'),
      tool('web_fetch', { url: 'https://a.test/' }),
      tool('browser_open', { url: 'https://b.test/' }),
      tool('browser_navigate', { url: 'about:blank' }),
      tool('browser_click', { url: 'https://c.test' }),
    ])
    expect(sources.map(source => source.kind)).toEqual(['link', 'web'])
    expect(sources[1]).toMatchObject({ searches: 0, pages: [{ url: 'https://b.test/' }] })
  })

  it('搜索记下查询词和结果', () => {
    expect(deriveSources([
      { kind: 'search', queries: ['a', 'b'], results: [{ url: 'https://r.test/1', title: '结果' }, { url: 'https://r.test/2' }] },
      { kind: 'search', queries: ['a'], results: [{ url: 'https://r.test/1/', title: '重复' }] },
    ])).toEqual([expect.objectContaining({
      kind: 'web', searches: 3, queries: ['a', 'b'],
      results: [{ url: 'https://r.test/1/', title: '重复' }, { url: 'https://r.test/2', title: 'r.test/2' }],
    })])
  })

  it('打开过的网页优先用搜索结果的标题', () => {
    expect(deriveSources([
      { kind: 'search', queries: ['a'], results: [{ url: 'https://r.test/1', title: '结果' }] },
      tool('web_fetch', { url: 'https://r.test/1' }),
      tool('web_fetch', { url: 'https://r.test/2' }),
    ])).toEqual([expect.objectContaining({ pages: [{ url: 'https://r.test/2', title: 'r.test/2' }, { url: 'https://r.test/1', title: '结果' }] })])
  })

  it('失败和进行中的调用不算，只读目录也不算', () => {
    expect(deriveSources([
      tool('mcp__a__b', {}, { status: 'failed' }),
      tool('data_query', { source_id: 'x' }, { status: 'inProgress' }),
      tool('data_list', { source_id: 'x' }),
      tool('web_fetch', { url: 'https://a.test' }, { status: 'failed' }),
    ])).toEqual([])
  })

  it('MCP 按服务器合并，统计每个工具的调用次数', () => {
    expect(deriveSources([tool('mcp__fin__a'), tool('mcp__fin__a'), tool('mcp__fin__b'), tool('mcp__other__c')])).toEqual([
      expect.objectContaining({ kind: 'tool', server: 'other', tools: [{ name: 'c', calls: 1 }] }),
      expect.objectContaining({ kind: 'tool', server: 'fin', tools: [{ name: 'b', calls: 1 }, { name: 'a', calls: 2 }] }),
    ])
  })

  it('数据源按条目统计次数，没有条目的单独一行', () => {
    expect(deriveSources([
      tool('data_read', { source_id: 'fin', node_id: 'n', display_title: '读格式' }),
      tool('data_query', { source_id: 'fin', node_id: 'n', display_title: '查数据' }),
      tool('data_query', { source_id: 'fin' }),
    ])).toEqual([expect.objectContaining({
      kind: 'data', sourceId: 'fin',
      nodes: [{ id: '', title: null, calls: 1 }, { id: 'n', title: '查数据', calls: 2 }],
    })])
  })
})
