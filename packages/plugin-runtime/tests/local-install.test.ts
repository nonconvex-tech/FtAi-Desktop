/** `ctx.localInstall`：进程环境里的 `FTAI_*` 作 `ftai` 的环境；数据目录按调用者所属的插件给。 */
import { join } from 'node:path'
import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import type { LocalInstall } from '@ftai/plugin-host-api'
import { localInstallService, hostEnvironment } from '../src/local-install.ts'

describe('hostEnvironment', () => {
  it('keeps only FTAI_* and is frozen', () => {
    const given = hostEnvironment({ FTAI_HOST_HOME: '/tmp/home', FTAI_DESKTOP_USER_DATA: '/tmp/user-data', PATH: '/usr/bin' })
    expect(given).toEqual({ FTAI_HOST_HOME: '/tmp/home', FTAI_DESKTOP_USER_DATA: '/tmp/user-data' })
    expect(Object.isFrozen(given)).toBe(true)
  })
})

describe('ctx.localInstall', () => {
  async function pluginSees(cli: LocalInstall['cli']): Promise<{ a: LocalInstall; b: LocalInstall }> {
    const root = new Context()
    await root.plugin(localInstallService({
      pluginOf: (ctx) => (ctx.fiber.runtime === null ? undefined : ctx.fiber.name),
      dataDirOf: (plugin) => join('/data', plugin),
      cacheDirOf: (plugin) => join('/cache', plugin),
    }, cli))
    const seen: Record<string, LocalInstall> = {}
    for (const name of ['a', 'b']) {
      await root.plugin({
        name,
        inject: ['localInstall'],
        apply(ctx: Context) {
          seen[name] = { dataDir: ctx.localInstall.dataDir, cacheDir: ctx.localInstall.cacheDir, cli: ctx.localInstall.cli }
        },
      })
    }
    return { a: seen['a']!, b: seen['b']! }
  }

  it('gives each plugin its own data and cache directories and the same cli', async () => {
    const cli = Object.freeze({ path: '/app/binaries/ftai', env: Object.freeze({ FTAI_HOST_HOME: '/tmp/home' }) })
    const { a, b } = await pluginSees(cli)
    expect(a.dataDir).toBe(join('/data', 'a'))
    expect(b.dataDir).toBe(join('/data', 'b'))
    expect(a.cacheDir).toBe(join('/cache', 'a'))
    expect(b.cacheDir).toBe(join('/cache', 'b'))
    expect(a.cli).toBe(cli)
    expect(b.cli).toBe(cli)
  })

  it('has no cli when the host has none beside it', async () => {
    const { a } = await pluginSees(undefined)
    expect(a.cli).toBeUndefined()
  })
})
