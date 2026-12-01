import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ArtifactCommentStore } from '../src/core/comments.ts'
import { ArtifactTypeRegistry } from '../src/core/registry.ts'
import { ArtifactStore } from '../src/core/store.ts'
import { ARTIFACT_SYSTEM_PROMPT, ARTIFACT_TOOLS, createArtifactTools } from '../src/core/tools.ts'
import { documentTypeDefinition } from '../src/types/document/index.ts'
import { slidesTypeDefinition } from '../src/types/slides/index.ts'

const FORBIDDEN = ['dsh', 'harness', 'rollout', 'codex', 'claude'] as const
const TOOL_BUDGET = 4_000
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function findForbidden(text: string): string[] {
  const lower = text.toLowerCase()
  const hits: string[] = []
  for (const word of FORBIDDEN) {
    let from = 0
    while (from <= lower.length - word.length) {
      const idx = lower.indexOf(word, from)
      if (idx === -1) break
      const prev = idx > 0 ? lower.charAt(idx - 1) : ''
      if (!/^[a-z]$/u.test(prev)) {
        hits.push(`${word}: ${text.slice(Math.max(0, idx - 20), idx + word.length + 20)}`)
      }
      from = idx + 1
    }
  }
  return hits
}

describe('@ftai/plugin-artifacts 模型可见文本守卫', () => {
  it('系统提示词、工具定义与 Slides 规范文档无禁用词且单个工具不超 4000 字符', () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'ftai-artifacts-mv-'))
    tempDirs.push(rootDir)
    const registry = new ArtifactTypeRegistry()
    registry.register(slidesTypeDefinition)
    registry.register(documentTypeDefinition)
    const store = new ArtifactStore(rootDir, registry)
    const comments = new ArtifactCommentStore(store)
    const tools = createArtifactTools({ ctx: {} as never, store, comments, registry })

    expect(tools.map((tool) => tool.name)).toEqual(Object.values(ARTIFACT_TOOLS))

    const allTexts: string[] = [ARTIFACT_SYSTEM_PROMPT]
    for (const tool of tools) {
      const serialized = JSON.stringify({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      })
      expect(Array.from(serialized).length, `${tool.name} exceeds budget`).toBeLessThanOrEqual(TOOL_BUDGET)
      allTexts.push(serialized)
    }

    for (const typeKey of ['slides', 'document'] as const) {
      const skill = registry.describe(typeKey)
      allTexts.push(skill.content)
      for (const ref of skill.references) {
        allTexts.push(registry.describe(typeKey, ref).content)
      }
    }

    const hits = allTexts.flatMap(findForbidden)
    expect(hits).toEqual([])
  })
})
