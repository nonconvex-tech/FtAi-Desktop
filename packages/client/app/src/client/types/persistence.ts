/**
 * 偏好持久化接口。
 *
 * 接口放在基础层，lib 中需要读写偏好的纯逻辑（如浏览器快照）可以只依赖它而不引用服务层；
 * 实现在服务层：services/impl/persistence.service.electron.ts（无 Electron 宿主时降级 localStorage）。
 */
export interface PersistenceService {
  get<T>(key: string, fallback: T, options?: { requireDesktopCommit?: boolean }): Promise<T>
  set<T>(key: string, value: T, options?: { requireDesktopCommit?: boolean }): Promise<void>
  remove(key: string): Promise<void>
  keys(): Promise<string[]>
}
