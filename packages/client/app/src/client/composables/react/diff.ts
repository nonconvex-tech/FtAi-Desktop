import { diffWordsWithSpace } from 'diff'
import { layoutDiffLines, type ParsedDiffLine } from '@/lib/change-display'
import type { SyntaxToken } from '@/lib/syntax-highlight'
export interface WordSegment { text: string; changed: boolean }
/** 词级差异：与双栏的左右对齐同一套配对，没有对应行的只保留行级差异。 */
export function wordSegments(rows: readonly ParsedDiffLine[]) {
  const result = new Map<number, WordSegment[]>()
  for (const [left, right] of layoutDiffLines(rows, true)) {
    // 未改动的行两侧是同一行；说明行与折叠段只有一格
    if (left == null || right == null || left === right) continue
    const parts = diffWordsWithSpace(rows[left].text, rows[right].text)
    result.set(left, parts.filter(part => !part.added).map(part => ({ text: part.value, changed: !!part.removed })))
    result.set(right, parts.filter(part => !part.removed).map(part => ({ text: part.value, changed: !!part.added })))
  }
  return result
}
/** 按字符区间合并词级底色和语法前景色，不能用 innerHTML 绕过 React 转义。 */
export function mergeSegments(words: readonly WordSegment[], tokens: readonly SyntaxToken[]) {
  const result: (WordSegment & { className: string })[] = []
  let index = 0, offset = 0
  for (const word of words) {
    let remaining = word.text.length
    while (remaining > 0 && index < tokens.length) {
      const token = tokens[index], length = Math.min(token.text.length - offset, remaining)
      result.push({ text: token.text.slice(offset, offset+length), changed: word.changed, className: token.className })
      offset += length; remaining -= length
      if (offset >= token.text.length) { index++; offset = 0 }
    }
    if (remaining) result.push({ text: word.text.slice(word.text.length - remaining), changed: word.changed, className: '' })
  }
  return result
}
/** 把查找命中的文字单独切成段（不分大小写）；按整行找，命中可以跨过原来的几段。 */
export function markHits<T extends { text: string }>(segments: readonly T[], query: string): (T & { hit: boolean })[] {
  const needle = query.toLocaleLowerCase(), result: (T & { hit: boolean })[] = []
  const line = segments.map(segment => segment.text).join('').toLocaleLowerCase()
  let from = needle ? line.indexOf(needle) : -1, offset = 0
  for (const segment of segments) {
    const end = offset + segment.text.length
    for (let at = offset; at < end;) {
      if (from >= 0 && at >= from + needle.length) from = line.indexOf(needle, at)
      const hit = from >= 0 && at >= from
      const stop = from < 0 ? end : Math.min(end, hit ? from + needle.length : from)
      result.push({ ...segment, text: segment.text.slice(at - offset, stop - offset), hit })
      at = stop
    }
    offset = end
  }
  return result
}
