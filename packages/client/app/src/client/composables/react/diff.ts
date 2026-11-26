import { diffWordsWithSpace } from 'diff'
import type { ParsedDiffLine } from '@/lib/change-display'
import type { SyntaxToken } from '@/lib/syntax-highlight'
export interface WordSegment { text: string; changed: boolean }
/** 与原 InlineDiff 同口径配对删除/新增行，无法配对时只保留行级差异。 */
export function wordSegments(rows: readonly ParsedDiffLine[]) {
  const result = new Map<number, WordSegment[]>()
  let index = 0
  while (index < rows.length) {
    if (rows[index]?.kind !== 'remove') { index++; continue }
    const remove = index
    while (rows[index]?.kind === 'remove') index++
    const add = index
    while (rows[index]?.kind === 'add') index++
    for (let offset = 0; offset < Math.min(add - remove, index - add); offset++) {
      const parts = diffWordsWithSpace(rows[remove+offset].text, rows[add+offset].text)
      result.set(remove+offset, parts.filter(part => !part.added).map(part => ({ text: part.value, changed: !!part.removed })))
      result.set(add+offset, parts.filter(part => !part.removed).map(part => ({ text: part.value, changed: !!part.added })))
    }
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
