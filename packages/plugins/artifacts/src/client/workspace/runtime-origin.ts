/**
 * 宿主与产物沙箱页之间 postMessage 的两端源。两种产物都按它双向校验来信、定向发信：
 * 宿主只收发给 `ftai-artifact://<id>`，沙箱页从 `hostOrigin` 查询参数得知宿主源，只收发给宿主。
 */

/** 产物沙箱页的源。 */
export function artifactOrigin(artifactId: string): string {
  return `ftai-artifact://${artifactId}`
}

/** 宿主页的源，作为 `hostOrigin` 查询参数交给沙箱页。 */
export function currentHostOrigin(): string {
  return typeof window !== 'undefined' ? window.location.origin : ''
}
