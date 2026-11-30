import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ArtifactError, assertValidReferenceName } from './security.ts'

export interface ValidationIssue {
  readonly severity: 'error' | 'warning'
  readonly code: string
  readonly path?: string
  readonly message: string
}

export interface ValidationResult {
  readonly ok: boolean
  readonly errors: readonly ValidationIssue[]
  readonly warnings: readonly ValidationIssue[]
}

export interface ValidateWriteContext {
  readonly artifactId: string
  readonly strictness: 'open' | 'constrained'
  /** 本次写入合并后的完整 `project/` 文件内容视图（已删除的文件不含在内）。 */
  readonly nextFiles: ReadonlyMap<string, string>
  /** 本次新增或修改的文件路径。 */
  readonly changedPaths: readonly string[]
  /** 本次删除的文件路径。 */
  readonly removedPaths: readonly string[]
  /** 检查某个 `/_blob/<sha>.<ext>` 资产是否在实例资产库中真实存在。 */
  readonly hasBlobUri: (uri: string) => boolean
}

export interface ArtifactExporter {
  readonly format: string
  readonly label: { readonly zh: string; readonly en: string }
}

/** 通用文档产物类型定义接口：未来新增 Docs / Design / Sheets 仅需实现并注册该接口。 */
export interface ArtifactTypeDefinition {
  readonly key: string
  readonly displayName: { readonly zh: string; readonly en: string }
  readonly indexFile: string
  /** SKILL.md 与 reference/*.md 所在目录（绝对路径）。 */
  readonly docsDir: string
  /** 一期默认 `'open'`，预留 `'constrained'` 档位供后续按实测结果按需收敛。 */
  readonly strictness: 'open' | 'constrained'
  validateWrite(ctx: ValidateWriteContext): Promise<ValidationResult> | ValidationResult
  /** 可选：从已落盘项目文件计算产物子项计数（如 Slides 页数），用于列表摘要与事件推送。 */
  countItems?(files: ReadonlyMap<string, string>): number
  readonly exporters?: readonly ArtifactExporter[]
}

export interface DescribedArtifactDoc {
  readonly type: string
  readonly ref?: string
  readonly content: string
  readonly references: readonly string[]
}

/** 产物类型注册表：统一管理类型定义与按需文档拉取（`artifact_describe`）。 */
export class ArtifactTypeRegistry {
  private readonly types = new Map<string, ArtifactTypeDefinition>()

  register(definition: ArtifactTypeDefinition): void {
    if (this.types.has(definition.key)) {
      throw new ArtifactError('duplicate_artifact_type', `Artifact type already registered: "${definition.key}"`)
    }
    this.types.set(definition.key, definition)
  }

  get(key: string): ArtifactTypeDefinition | undefined {
    return this.types.get(key)
  }

  require(key: string): ArtifactTypeDefinition {
    const found = this.types.get(key)
    if (!found) {
      throw new ArtifactError('unknown_artifact_type', `Unknown artifact type: "${key}"`, {
        type: key,
        available: this.keys(),
      })
    }
    return found
  }

  keys(): string[] {
    return [...this.types.keys()].sort()
  }

  describe(typeKey: string, ref?: string): DescribedArtifactDoc {
    const def = this.require(typeKey)
    const refDir = join(def.docsDir, 'reference')
    let references: string[] = []
    try {
      references = readdirSync(refDir)
        .filter((name) => name.endsWith('.md'))
        .sort()
    } catch {
      references = []
    }

    if (ref === undefined || ref.trim() === '') {
      const skillPath = join(def.docsDir, 'SKILL.md')
      try {
        const content = readFileSync(skillPath, 'utf8')
        return { type: def.key, content, references }
      } catch {
        throw new ArtifactError('docs_unavailable', `Missing SKILL.md for artifact type "${def.key}"`, { type: def.key })
      }
    }

    const safeRef = assertValidReferenceName(ref)
    if (!references.includes(safeRef)) {
      throw new ArtifactError('reference_not_found', `Reference "${safeRef}" not found for type "${def.key}"`, {
        type: def.key,
        ref: safeRef,
        available: references,
      })
    }
    const content = readFileSync(join(refDir, safeRef), 'utf8')
    return { type: def.key, ref: safeRef, content, references }
  }
}
