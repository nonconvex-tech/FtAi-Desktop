// @vitest-environment jsdom
import { expect, it } from 'vitest'
import { matchRanges, textSegments } from '@/lib/chat-reveal'

function element(html: string): HTMLElement {
  const root = document.createElement('div')
  root.innerHTML = html
  return root
}

it('关键词跨过加粗、链接等行内标记也找得到，按先后给出', () => {
  const ranges = matchRanges([element('看<b>贵州茅</b>台与 <a>Deep</a>Seek，再看茅台')], ['茅台', 'deepseek'])
  expect(ranges.map(range => range.toString())).toEqual(['茅台', 'DeepSeek', '茅台'])
  expect(matchRanges([element('没有')], ['茅台'])).toEqual([])
})

it('只在命中的那一段正文里找，段号不按前缀混淆', () => {
  const message = element('<p data-quote-segment-id="text-1:a">茅台一</p><p data-quote-segment-id="text-1:b">茅台二</p><p data-quote-segment-id="text-10:a">茅台三</p>')
  expect(textSegments(message, 1).map(node => node.textContent)).toEqual(['茅台一', '茅台二'])
  expect(textSegments(message, 0)).toEqual([])
})
