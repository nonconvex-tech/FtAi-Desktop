import type { ArtifactStore } from '../../core/store.ts'
import type { ArtifactMarkdownExport } from '../../types.ts'
import { parseDocJson, resolveOrderedSections } from './schema.ts'

/**
 * 将托管的 Document 产物按 `doc.json` 的章节顺序无损拼接为单份标准 Markdown：
 * - 若第一章尚未包含一级标题，则自动在文首补齐标题、副标题、作者与日期元信息；
 * - 完整保留表格、公式、Callout、KPI、ECharts/Mermaid 代码块与图片引用，供导出 `.md` 或一键复制使用。
 */
export function buildCombinedDocumentMarkdown(
  store: ArtifactStore,
  artifactId: string,
): ArtifactMarkdownExport {
  const { meta, files } = store.readAllProjectFiles(artifactId)
  const docRaw = files.get('project/doc.json')
  const parsed = docRaw ? parseDocJson(docRaw) : null
  const doc = parsed?.ok ? parsed.doc : null
  const sections = resolveOrderedSections(doc, files).filter((section) => section.exists)

  const title = doc?.title || meta.title
  const parts: string[] = []

  const firstMarkdown = sections[0]?.markdown.trimStart() ?? ''
  const firstStartsWithH1 = /^#\s+/.test(firstMarkdown)

  if (!firstStartsWithH1) {
    const headerLines: string[] = [`# ${title}`]
    if (doc?.subtitle) headerLines.push('', `> ${doc.subtitle}`)
    const metaLine = [doc?.author, doc?.date].filter(Boolean).join(' · ')
    if (metaLine) headerLines.push('', `*${metaLine}*`)
    parts.push(headerLines.join('\n'))
  }

  for (const section of sections) {
    const trimmed = section.markdown.replace(/\r\n/g, '\n').trim()
    if (trimmed) {
      parts.push(trimmed)
    }
  }

  return {
    title,
    markdown: `${parts.join('\n\n')}\n`,
  }
}
