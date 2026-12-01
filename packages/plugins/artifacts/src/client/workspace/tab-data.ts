/** 产物标签的数据：Document 与 Slides 共用，按 `type` 分发到对应面板。 */
export interface ArtifactTabData {
  readonly artifactId: string
  readonly type: string
  readonly title?: string
}
