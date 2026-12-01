import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ArtifactTypeDefinition } from '../../core/registry.ts'
import { parseDocJson, resolveOrderedSections } from './schema.ts'
import { validateDocumentWrite } from './validator.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
// 编译后位于 lib/types/document/index.js，docs 目录位于包根 docs/document
const DOCUMENT_DOCS_DIR = join(__dirname, '..', '..', '..', 'docs', 'document')

export const documentTypeDefinition: ArtifactTypeDefinition = {
  key: 'document',
  displayName: { zh: '文档', en: 'Document' },
  indexFile: 'project/doc.json',
  docsDir: DOCUMENT_DOCS_DIR,
  strictness: 'open',
  validateWrite: validateDocumentWrite,
  countItems(files) {
    const raw = files.get('project/doc.json')
    const parsed = raw ? parseDocJson(raw) : null
    const doc = parsed?.ok ? parsed.doc : null
    return resolveOrderedSections(doc, files).length
  },
  exporters: [
    { format: 'pdf', label: { zh: '导出 PDF', en: 'Export PDF' } },
    { format: 'docx', label: { zh: '导出 Word (.docx)', en: 'Export Word (.docx)' } },
    { format: 'markdown', label: { zh: '导出 Markdown (.md)', en: 'Export Markdown (.md)' } },
  ],
}
