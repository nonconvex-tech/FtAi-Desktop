/**
 * `ctx.localInstall`（SDK 2.2，类型在 `@ftai/plugin-host-api` 的 local-install.ts）：插件自己的数据目录、缓存目录与本机的 `ftai`。
 *
 * `ftai` 的位置随连上宿主时的 `welcome` 来（host-link.ts）。进程环境里的 `FTAI_*` 就是宿主启动时的那一份（宿主不让登录 shell 的
 * rc 改写 `FTAI_*`，crates/host/src/shell_env.rs；应用进程用调用方的环境，而调用方的 `ftai` 能连上这个宿主，说明它带的正是同一份），
 * 插件拿它运行 `ftai`，连到的就是同一个数据目录上的宿主。
 * @module
 */
import { Service, type Context } from 'cordis'
import type { LocalCli, LocalInstall } from '@ftai/plugin-host-api'
import { ownerOf, type PluginDataPort } from './storage.js'

/** 进程环境里的 `FTAI_*`：运行 `ftai` 时要带上的。 */
export function hostEnvironment(env: NodeJS.ProcessEnv): Readonly<Record<string, string>> {
  const given: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith('FTAI_') && value !== undefined) given[name] = value
  }
  return Object.freeze(given)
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
