/** rename 之后目录 fsync 失败：新值已在盘上，写入照常成功（不抛错，调用方就不会回滚内存）。 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    // 只有目录用 'r' 打开（写文件用 'wx'）
    open: async (path: string, flags: string, mode?: number) => {
      if (flags === 'r') throw new Error('EIO')
      return actual.open(path, flags, mode)
    },
  }
})

const { writeAtomic } = await import('../src/storage-json.ts')

let dir: string | undefined
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('writeAtomic', () => {
  it('does not fail when only the directory fsync after rename fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    dir = mkdtempSync(join(tmpdir(), 'ftai-fsync-'))
    const path = join(dir, 'a.json')
    await writeAtomic(path, '{"v":1}')
    expect(readFileSync(path, 'utf8')).toBe('{"v":1}')
  })
})
