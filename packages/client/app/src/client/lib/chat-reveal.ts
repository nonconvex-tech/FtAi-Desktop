import { termRanges } from '@/lib/session-search'

/** 助手消息里第 `textIndex` 段正文画出来的各个块；段落标识是 `text-<段>:<块>`（见 Message 的 textScope）。 */
export function textSegments(message: Element, textIndex: number): HTMLElement[] {
  return [...message.querySelectorAll<HTMLElement>('[data-quote-segment-id]')]
    .filter(node => node.dataset.quoteSegmentId!.startsWith(`text-${textIndex}:`))
}

/** 关键词在这些元素里的位置。逐个元素把文字连起来找，跨过加粗、链接等行内标记的也找得到。 */
export function matchRanges(roots: readonly Element[], terms: readonly string[]): Range[] {
  const ranges: Range[] = []
  for (const root of roots) {
    const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes: { node: Text; start: number }[] = []
    let text = ''
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      nodes.push({ node, start: text.length })
      text += node.data
    }
    let index = 0
    // 范围按先后排好、互不重叠，节点只需往后走一遍
    for (const [start, end] of termRanges(text, terms)) {
      while (index + 1 < nodes.length && nodes[index + 1]!.start <= start) index += 1
      const first = nodes[index]!
      while (index + 1 < nodes.length && nodes[index + 1]!.start < end) index += 1
      const last = nodes[index]!
      const range = root.ownerDocument.createRange()
      range.setStart(first.node, start - first.start)
      range.setEnd(last.node, end - last.start)
      ranges.push(range)
    }
  }
  return ranges
}
