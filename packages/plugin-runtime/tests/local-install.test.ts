/** `ctx.localInstall`：宿主给插件进程的变量读出后摘掉，剩下的 `FTAI_*` 原样作 `ftai` 的环境；数据目录按调用者所属的插件给。 */
import { join } from 'node:path'
import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import type { LocalInstall } from '@ftai/plugin-host-api'
import { localInstallService, takeHostGivenEnv } from '../src/local-install.ts'

describe('takeHostGivenEnv', () => {
  it('takes what the host gave this process and keeps the rest of FTAI_* as the service environment', () => {
    const env: NodeJS.ProcessEnv = {
      FTAI_CLI: '/app/binaries/ftai',
      FTAI_WEB_PORT: '4567',
      FTAI_HOST_HOME: '/tmp/home',
      FTAI_DESKTOP_USER_DATA: '/tmp/user-data',
      PATH: '/usr/bin',
    }
    const given = takeHostGivenEnv(env)
    expect(given.cli).toBe('/app/binaries/ftai')
    expect(given.webPort).toBe('4567')
    expect(given.cliEnv).toEqual({ FTAI_HOST_HOME: '/tmp/home', FTAI_DESKTOP_USER_DATA: '/tmp/user-data' })
    expect(Object.isFrozen(given.cliEnv)).toBe(true)
    // 摘掉之后插件自己起的子进程不会带着它们
    expect(env).toEqual({ FTAI_HOST_HOME: '/tmp/home', FTAI_DESKTOP_USER_DATA: '/tmp/user-data', PATH: '/usr/bin' })
  })

  it('treats empty values as not given', () => {
    const given = takeHostGivenEnv({ FTAI_CLI: '', FTAI_WEB_PORT: '' })
    expect(given.cli).toBeUndefined()
    expect(given.webPort).toBeUndefined()
    expect(given.cliEnv).toEqual({})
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
