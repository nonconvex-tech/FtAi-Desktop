import { useEffect, useMemo, useState } from 'react'
import { collapseUnchangedRows, createDisplayDiff, parseUnifiedDiff, type ParsedDiffLine } from '@/lib/change-display'
import type { SyntaxToken } from '@/lib/syntax-highlight'

const CACHE_LIMIT = 16
/** 最近用过的若干份派生结果。文件滚出屏幕就卸载，滚回来时不重算；同一份内容通常是同一个字符串对象，比较几乎不花时间。 */
function lruCache<K extends Record<string, unknown>, V>() {
  const entries: { key: K; value: V }[] = []
  const matches = (a: K, b: K) => Object.keys(a).every(field => a[field] === b[field])
  return {
    get(key: K): V | undefined {
      const index = entries.findIndex(entry => matches(entry.key, key))
      if (index < 0) return undefined
      const [entry] = entries.splice(index, 1)
      entries.unshift(entry!)
      return entry!.value
    },
    set(key: K, value: V) {
      entries.unshift({ key, value })
      entries.length = Math.min(entries.length, CACHE_LIMIT)
    },
  }
}

type DiffSource = {
  path: string
  /** 两侧全文；没有这一侧，或内容是二进制、超限时为 null。 */
  before: string | null
  after: string | null
  /** 只带少量上下文的差异，凑不齐两侧全文时用。 */
  diff: string
}
const parsedDiffs = lruCache<DiffSource & { showWhitespace: boolean; loadFullFiles: boolean }, { display: string; parsed: ParsedDiffLine[] }>()

/** 要展示的差异与它的各行。两侧全文都在时按全文生成，没改动的大段收起、可以展开。 */
export function useParsedDiff({ path, before, after, diff }: DiffSource, { showWhitespace, loadFullFiles }: { showWhitespace: boolean; loadFullFiles: boolean }) {
  return useMemo(() => {
    const key = { path, before, after, diff, showWhitespace, loadFullFiles }, hit = parsedDiffs.get(key)
    if (hit) return hit
    const complete = loadFullFiles && before !== null && after !== null
    const display = complete ? createDisplayDiff(path, before, after, showWhitespace, Number.MAX_SAFE_INTEGER) : diff
    const rows = parseUnifiedDiff(display), value = { display, parsed: complete ? collapseUnchangedRows(rows) : rows }
    parsedDiffs.set(key, value)
    return value
  }, [path, before, after, diff, showWhitespace, loadFullFiles])
}

/** 行数过多时不着色，避免阻塞。 */
const SYNTAX_MAX_ROWS = 2000
const syntaxTokens = lruCache<{ path: string; text: string }, SyntaxToken[][]>()

/** 逐行着色：差异里新旧两侧混排，只能每行独立高亮。着色好之前、或语言不认识时为 null。 */
export function useDiffSyntax(path: string, rows: readonly ParsedDiffLine[]) {
  // 同一份内容着色过就同步取回，不先画一遍无着色再整表重画
  const text = useMemo(() => (rows.length <= SYNTAX_MAX_ROWS ? rows.map(row => row.text).join('\n') : ''), [rows])
  const cached = text ? syntaxTokens.get({ path, text }) : undefined
  const [loaded, setLoaded] = useState<{ text: string; tokens: SyntaxToken[][] | null } | null>(null)
  useEffect(() => {
    if (!text || syntaxTokens.get({ path, text })) return
    let active = true
    void import('@/lib/syntax-highlight')
      .then(module => module.tokenizeLines(text.split('\n'), module.languageForPath(path) ?? ''))
      .then(tokens => {
        if (tokens) syntaxTokens.set({ path, text }, tokens)
        if (active) setLoaded({ text, tokens })
      })
      .catch(() => {})
    return () => { active = false }
  }, [path, text])
  return cached ?? (loaded?.text === text ? loaded.tokens : null)
}
