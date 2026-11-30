/** 前后端共享的文档产物公开 DTO 类型（纯 JSON 可序列化，不含 Node 依赖）。 */

export type ArtifactTypeKey = 'slides' | (string & {})

export type SlideAspect = '16:9' | '4:3'

export interface ArtifactMeta {
  readonly schemaVersion: 1
  readonly id: string
  readonly type: string
  readonly title: string
  readonly version: number
  readonly sessionId?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface ArtifactSummary {
  readonly id: string
  readonly type: string
  readonly title: string
  readonly version: number
  readonly slideCount: number
  readonly sessionId?: string
  readonly updatedAt: string
}

export interface ArtifactFileEntry {
  readonly path: string
  readonly size: number
  readonly updatedAt: string
}

export interface ArtifactAssetEntry {
  readonly uri: string
  readonly sha256: string
  readonly ext: string
  readonly mime: string
  readonly name: string
  readonly size: number
  readonly createdAt: string
}

export interface SlideSectionGroup {
  readonly id: string
  readonly title: string
  readonly start: string
}

export interface SlidesDeckConfig {
  readonly v: 1
  readonly title: string
  readonly aspect: SlideAspect
  readonly order: readonly string[]
  readonly cover?: string
  readonly sections: readonly SlideSectionGroup[]
}

export interface SlideItemInfo {
  readonly id: string
  readonly exists: boolean
  readonly notes: string
  readonly sectionTitle?: string
  readonly updatedAt?: string
}

export interface SlidesSnapshot {
  readonly meta: ArtifactMeta
  readonly deck: SlidesDeckConfig | null
  readonly slides: readonly SlideItemInfo[]
  readonly hasDeckCss: boolean
}

export type ArtifactEvent =
  | {
      readonly kind: 'artifact/created'
      readonly artifact: ArtifactMeta
      readonly slideCount: number
    }
  | {
      readonly kind: 'artifact/updated'
      readonly artifact: ArtifactMeta
      readonly changedPaths: readonly string[]
      readonly removedPaths: readonly string[]
      readonly slideCount: number
    }
  | {
      readonly kind: 'artifact/renamed'
      readonly artifact: ArtifactMeta
      readonly slideCount: number
    }
  | {
      readonly kind: 'artifact/deleted'
      readonly artifactId: string
      readonly sessionId?: string
    }

export interface ArtifactHtmlExport {
  readonly title: string
  readonly html: string
}

/** 沙箱运行时采集的客观质量观测信号（不拦截渲染，用于后续评估收敛需求）。 */
export interface SlideRuntimeDiagnostic {
  readonly artifactId: string
  readonly slideId: string
  readonly kind: 'overflow' | 'script_error' | 'asset_error'
  readonly detail: string
}
