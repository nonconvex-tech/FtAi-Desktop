/** 界面一半对公告响应的解析：顺序照旧，形状不对的条目丢掉，可选字段归一。 */
import { expect, it } from 'vitest'
import { parseAnnouncements } from '../src/client/announcement.ts'

const banner = {
  id: 'b1',
  title: '维护通知',
  content: '今晚 **22:00** 起维护',
  display_type: 'banner',
  severity: 'warning',
  cta_label: '详情',
  cta_url: 'https://ftai.chat/notice',
  dismissible: true,
  priority: 10,
  start_at: '2026-10-18T00:00:00Z',
}

it('保留服务端给的顺序，字段换成界面用的名字', () => {
  const modal = { ...banner, id: 'm1', display_type: 'modal', severity: 'info', cta_label: null, cta_url: null, dismissible: false }
  expect(parseAnnouncements([banner, modal])).toEqual([
    { id: 'b1', title: '维护通知', content: '今晚 **22:00** 起维护', displayType: 'banner', severity: 'warning', ctaLabel: '详情', ctaUrl: 'https://ftai.chat/notice', dismissible: true },
    { id: 'm1', title: '维护通知', content: '今晚 **22:00** 起维护', displayType: 'modal', severity: 'info', ctaLabel: null, ctaUrl: null, dismissible: false },
  ])
})

it('形状不对的条目丢掉，其余照常', () => {
  const broken = [
    null,
    'b1',
    [banner],
    { ...banner, id: '' },
    { ...banner, title: 1 },
    { ...banner, content: null },
    { ...banner, display_type: 'toast' },
    { ...banner, severity: 'fatal' },
  ]
  expect(parseAnnouncements([...broken, banner]).map((item) => item.id)).toEqual(['b1'])
})

it('响应不是数组时没有公告', () => {
  expect(parseAnnouncements({ data: [banner] })).toEqual([])
  expect(parseAnnouncements(null)).toEqual([])
})

it('空的按钮文字与链接按没有处理；dismissible 不是 true 就不能关', () => {
  const [item] = parseAnnouncements([{ ...banner, cta_label: '', cta_url: 3, dismissible: 'yes' }])
  expect(item).toMatchObject({ ctaLabel: null, ctaUrl: null, dismissible: false })
})
