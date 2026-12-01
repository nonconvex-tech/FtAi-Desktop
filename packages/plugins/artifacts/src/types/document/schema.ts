import type {
  DocumentConfig,
  DocumentHeadingInfo,
  DocumentPaper,
  DocumentSectionInfo,
  DocumentTheme,
} from '../../types.ts'

export const SECTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export const DOCUMENT_THEMES: readonly DocumentTheme[] = ['editorial', 'business', 'research', 'minimal']
export const DOCUMENT_PAPERS: readonly DocumentPaper[] = ['a4', 'letter']

export interface ParsedDocResult {
  readonly ok: true
  readonly doc: DocumentConfig
}

export interface ParsedDocFailure {
  readonly ok: false
  readonly error: string
}

function isDocumentTheme(value: unknown): value is DocumentTheme {
  return typeof value === 'string' && (DOCUMENT_THEMES as readonly string[]).includes(value)
}

function isDocumentPaper(value: unknown): value is DocumentPaper {
  return typeof value === 'string' && (DOCUMENT_PAPERS as readonly string[]).includes(value)
}

function optionalTrimmedString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed.slice(0, maxLen) : undefined
}

/** 解析并规范化 `project/doc.json`，缺省字段填充合理默认值（A4 / research 主题 / 开启页码）。 */
export function parseDocJson(raw: string): ParsedDocResult | ParsedDocFailure {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { ok: false, error: `Invalid JSON in project/doc.json: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'project/doc.json must be a JSON object' }
  }
  const obj = parsed as Record<string, unknown>

  const title = optionalTrimmedString(obj.title, 200) ?? 'Untitled Document'
  const subtitle = optionalTrimmedString(obj.subtitle, 300)
  const author = optionalTrimmedString(obj.author, 120)
  const date = optionalTrimmedString(obj.date, 64)

  if (obj.theme !== undefined && !isDocumentTheme(obj.theme)) {
    return { ok: false, error: `project/doc.json "theme" must be one of: ${DOCUMENT_THEMES.join(', ')}` }
  }
  const theme: DocumentTheme = isDocumentTheme(obj.theme) ? obj.theme : 'research'

  if (obj.paper !== undefined && !isDocumentPaper(obj.paper)) {
    return { ok: false, error: `project/doc.json "paper" must be one of: ${DOCUMENT_PAPERS.join(', ')}` }
  }
  const paper: DocumentPaper = isDocumentPaper(obj.paper) ? obj.paper : 'a4'

  const toc = typeof obj.toc === 'boolean' ? obj.toc : true
  const cover = typeof obj.cover === 'boolean' ? obj.cover : false
  const pageNumbers = typeof obj.pageNumbers === 'boolean' ? obj.pageNumbers : true

  if (!Array.isArray(obj.order)) {
    return { ok: false, error: 'project/doc.json requires an "order" string array of section IDs' }
  }

  const order: string[] = []
  const seen = new Set<string>()
  for (const item of obj.order) {
    if (typeof item !== 'string' || !SECTION_ID_PATTERN.test(item)) {
      return {
        ok: false,
        error: `Invalid section ID in order: ${JSON.stringify(item)} (must match ${SECTION_ID_PATTERN.source})`,
      }
    }
    if (!seen.has(item)) {
      seen.add(item)
      order.push(item)
    }
  }

  return {
    ok: true,
    doc: {
      v: 1,
      title,
      ...(subtitle ? { subtitle } : {}),
      ...(author ? { author } : {}),
      ...(date ? { date } : {}),
      theme,
      paper,
      toc,
      cover,
      pageNumbers,
      order,
    },
  }
}

/** 清理 Markdown 行内修饰，提取用于大纲目录与章节标题的纯文本。 */
function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 从单章 Markdown 提取 H1–H4 标题目录（跳过围栏代码块与自定义容器头）。 */
export function extractHeadingsFromMarkdown(sectionId: string, markdown: string): DocumentHeadingInfo[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  const headings: DocumentHeadingInfo[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
    if (fenceMatch) {
      const marker = fenceMatch[1]!
      if (!inFence) {
        inFence = true
        fenceChar = marker[0]!
        fenceLen = marker.length
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === '') {
        inFence = false
      }
      continue
    }
    if (inFence) continue

    const headingMatch = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(rawLine.trimStart())
    if (!headingMatch) continue
    const level = headingMatch[1]!.length
    const text = stripInlineMarkdown(headingMatch[2]!)
    if (!text) continue
    headings.push({
      id: `sec-${sectionId}-h-${String(headings.length)}`,
      level,
      text,
      sectionId,
    })
  }
  return headings
}

/** 统计中英文混排字数（汉字按字计数、拉丁/数字按词计数，忽略围栏图表配置与 HTML 注释）。 */
export function countDocumentWords(markdown: string): number {
  const stripped = markdown
    .replace(/\r\n/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/```(?:echarts|mermaid)[\s\S]*?```/gi, ' ')
    .replace(/```[^\n]*\n([\s\S]*?)```/g, ' $1 ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, ' $1 ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, ' $1 ')
    .replace(/[#>*_`~|:-]+/g, ' ')

  const cjkMatches = stripped.match(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const nonCjk = stripped.replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' ')
  const latinMatches = nonCjk.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g)
  const latinCount = latinMatches ? latinMatches.length : 0
  return cjkCount + latinCount
}

/** 从项目文件集合中按 `doc.json` 顺序解析完整章节列表；未列入 `order` 的章节文件自动追加到末尾。 */
export function resolveOrderedSections(
  doc: DocumentConfig | null,
  files: ReadonlyMap<string, string>,
  updatedAtByPath?: ReadonlyMap<string, string>,
): DocumentSectionInfo[] {
  const discoveredIds: string[] = []
  const contentById = new Map<string, { path: string; markdown: string }>()

  for (const [path, content] of files.entries()) {
    const match = /^project\/sections\/([A-Za-z0-9_-]{1,64})\.md$/.exec(path)
    if (match) {
      const id = match[1]!
      discoveredIds.push(id)
      contentById.set(id, { path, markdown: content })
    }
  }
  discoveredIds.sort()

  // 兜底兼容模型直接写入单文件 project/document.md 的情况
  if (contentById.size === 0 && files.has('project/document.md')) {
    contentById.set('document', { path: 'project/document.md', markdown: files.get('project/document.md')! })
    discoveredIds.push('document')
  }

  const orderedIds: string[] = []
  const seen = new Set<string>()
  for (const id of doc?.order ?? []) {
    if (!seen.has(id)) {
      seen.add(id)
      orderedIds.push(id)
    }
  }
  for (const id of discoveredIds) {
    if (!seen.has(id)) {
      seen.add(id)
      orderedIds.push(id)
    }
  }

  return orderedIds.map((id) => {
    const found = contentById.get(id)
    const markdown = found?.markdown ?? ''
    const headings = found ? extractHeadingsFromMarkdown(id, markdown) : []
    const title = headings[0]?.text ?? id
    const wordCount = found ? countDocumentWords(markdown) : 0
    const updatedAt = found ? updatedAtByPath?.get(found.path) : undefined
    return {
      id,
      exists: found !== undefined,
      title,
      wordCount,
      headings,
      markdown,
      ...(updatedAt ? { updatedAt } : {}),
    }
  })
}
