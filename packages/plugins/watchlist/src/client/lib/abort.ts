/** 主动取消（切换标的、离开页面）是正常控制流，不报错也不记日志。 */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}
