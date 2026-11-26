/** 终端在浏览器存储里的键前缀，偏好、绑定与未完成的关闭请求都在它下面。 */
export const STORAGE_PREFIX = 'ftai.terminal.'

/**
 * 0.12 与 0.13.0 存在 `dsh.terminal.` 开头的键下。激活时搬一次：新键没有时把旧值搬过去，旧键删掉，之后只读写新键。
 * 装回 0.12 时这些记录（终端的恢复目标、没确认的关闭与 shell 偏好）读不到，终端照常可用。等不再支持从 0.13.0 直接
 * 升级时删掉。
 */
const LEGACY_PREFIX = 'dsh.terminal.'

export function migrateLegacyStorage(): void {
  try {
    if (typeof localStorage === 'undefined') return
    const legacy: string[] = []
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (key?.startsWith(LEGACY_PREFIX)) legacy.push(key)
    }
    for (const key of legacy) {
      const target = STORAGE_PREFIX + key.slice(LEGACY_PREFIX.length)
      const value = localStorage.getItem(key)
      if (value !== null && localStorage.getItem(target) === null) localStorage.setItem(target, value)
      localStorage.removeItem(key)
    }
  } catch (error) { console.error('Terminal storage migration failed:', error) }
}
