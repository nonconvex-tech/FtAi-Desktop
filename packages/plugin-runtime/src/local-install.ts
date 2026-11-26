/**
 * `ctx.localInstall`（SDK 2.2，类型在 `@ftai/plugin-host-api` 的 local-install.ts）：插件自己的数据目录、缓存目录与本机的 `ftai`。
 *
 * 宿主经环境变量给插件进程两项自己的东西：`FTAI_CLI`（`ftai` 的位置，crates/plugin-host 的 `run`）与 `FTAI_WEB_PORT`（对外端口）。
 * 两者读出后都从进程环境里摘掉，摘完剩下的 `FTAI_*` 就是后台服务启动时的那一份（宿主不让登录 shell 的 rc 改写 `FTAI_*`，
 * crates/host/src/shell_env.rs；应用进程用调用方的环境，而调用方的 `ftai` 能连上这个后台服务，说明它带的正是同一份）。
 * 插件拿它运行 `ftai` 时不会因为多了、少了某个 `FTAI_*` 被当成别的构建，替换掉在跑的后台服务（crates/host/src/daemon.rs 的 `build_id`）。
 * @module
 */
import { Service, type Context } from 'cordis'
import type { LocalCli, LocalInstall } from '@ftai/plugin-host-api'
import { ownerOf, type PluginDataPort } from './storage.js'

/** 宿主只给插件进程设的变量：读出后摘掉，不算后台服务的启动环境。 */
export interface HostGivenEnv {
  readonly cli: string | undefined
  readonly webPort: string | undefined
}

/** 读出宿主给插件进程的 `FTAI_CLI`、`FTAI_WEB_PORT` 并从 `env` 里摘掉，再记下剩下的 `FTAI_*`。要在插件代码跑之前调用。 */
export function takeHostGivenEnv(env: NodeJS.ProcessEnv): HostGivenEnv & { readonly cliEnv: Readonly<Record<string, string>> } {
  const given = { cli: nonEmpty(env.FTAI_CLI), webPort: nonEmpty(env.FTAI_WEB_PORT) }
  delete env.FTAI_CLI
  delete env.FTAI_WEB_PORT
  const cliEnv: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('FTAI_') && value !== undefined) cliEnv[name] = value
  }
  return { ...given, cliEnv: Object.freeze(cliEnv) }
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value === '' ? undefined : value
}

/** `ctx.localInstall` 的服务类：经服务访问时 `this.ctx` 是调用者的上下文，据此找到插件（同 storage.ts）。 */
/** 插件的两个目录由宿主给出（crates/plugin-host/src/data_dir.rs）。 */
export interface LocalInstallPort extends Pick<PluginDataPort, 'pluginOf' | 'dataDirOf'> {
  cacheDirOf(plugin: string): string
}

export function localInstallService(port: LocalInstallPort, cli: LocalCli | undefined): new (ctx: Context) => Service {
  return class LocalInstallService extends Service implements LocalInstall {
    constructor(ctx: Context) {
      super(ctx, 'localInstall')
    }

    get dataDir(): string {
      return port.dataDirOf(ownerOf(port, this.ctx, 'localInstall'))
    }

    get cacheDir(): string {
      return port.cacheDirOf(ownerOf(port, this.ctx, 'localInstall'))
    }

    get cli(): LocalCli | undefined {
      return cli
    }
  }
}
