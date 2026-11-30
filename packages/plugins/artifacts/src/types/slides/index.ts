import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { ArtifactTypeDefinition } from '../../core/registry.ts'
import { parseDeckJson, resolveOrderedSlides } from './schema.ts'
import { validateSlidesWrite } from './validator.ts'

function resolveSlidesDocsDir(): string {
  // 编译后在 lib/types/slides/index.js，源码态在 src/types/slides/index.ts，两者上溯 4 级均为包根目录。
  const fromPkgRoot = fileURLToPath(new URL('../../../../docs/slides', import.meta.url))
  if (existsSync(fromPkgRoot)) return fromPkgRoot
  return fileURLToPath(new URL('../../../docs/slides', import.meta.url))
}

export const slidesTypeDefinition: ArtifactTypeDefinition = {
  key: 'slides',
  displayName: { zh: '幻灯片', en: 'Slides' },
  indexFile: 'project/deck.json',
  docsDir: resolveSlidesDocsDir(),
  strictness: 'open',
  validateWrite: validateSlidesWrite,
  countItems(files) {
    const deckRaw = files.get('project/deck.json')
    const parsed = deckRaw ? parseDeckJson(deckRaw) : null
    const deck = parsed?.ok ? parsed.deck : null
    return resolveOrderedSlides(deck, files).filter((item) => item.exists).length
  },
  exporters: [
    { format: 'pdf', label: { zh: '导出 PDF', en: 'Export PDF' } },
    { format: 'html', label: { zh: '导出独立 HTML', en: 'Export Standalone HTML' } },
  ],
}
