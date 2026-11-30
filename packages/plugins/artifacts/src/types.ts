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

export type ArtifactCommentStatus = 'draft' | 'open' | 'resolved'

export interface AnchorElementSnapshot {
  readonly tag: string
  readonly selector?: string
  readonly excerpt?: string
  readonly outerHtmlSnippet?: string
}

export type ArtifactCommentAnchor =
  | {
      readonly kind: 'slide'
      readonly slideId: string
    }
  | {
      readonly kind: 'point'
      readonly slideId: string
      readonly x: number
      readonly y: number
      readonly element?: AnchorElementSnapshot
    }
  | {
      readonly kind: 'area'
      readonly slideId: string
      readonly x: number
      readonly y: number
      readonly w: number
      readonly h: number
      readonly elements?: readonly AnchorElementSnapshot[]
    }

export interface ArtifactCommentMessage {
  readonly id: string
  readonly author: 'user' | 'assistant'
  readonly body: string
  readonly createdAt: string
  readonly resolvedAtVersion?: number
}

export interface ArtifactCommentThread {
  readonly id: string
  readonly number: number
  readonly status: ArtifactCommentStatus
  readonly anchor: ArtifactCommentAnchor
  readonly messages: readonly ArtifactCommentMessage[]
  readonly createdAt: string
  readonly updatedAt: string
}

export interface CreateArtifactCommentInput {
  readonly anchor: ArtifactCommentAnchor
  readonly body: string
  readonly status?: 'draft' | 'open'
}

export interface ArtifactTextPatchResult {
  readonly meta: ArtifactMeta
  readonly slideId: string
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
  | {
      readonly kind: 'artifact/comments-changed'
      readonly artifactId: string
      readonly sessionId?: string
      readonly unresolvedCount: number
      readonly draftCount: number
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
