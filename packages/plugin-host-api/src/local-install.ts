/**
 * 插件进程所在的本机安装（SDK 2.2）：插件自己的数据目录与缓存目录，与连上同一个后台服务的命令行 `ftai`。实现在插件进程里。
 *
 * 给要在本机落大文件、或要拉起外部应用的插件用：例如插件下载一个运行包放进自己的缓存目录，再由那个应用经 `ftai app` 连回
 * FtAi（docs/rust-host/cli.md「外部应用」）。
 * @module
 */

/** 本机的 `ftai`。 */
export interface LocalCli {
  /** 可执行文件的绝对路径。 */
  readonly path: string
  /**
   * 运行它时要带上的环境变量：后台服务启动时的全部 `FTAI_*`，不多不少。`ftai` 环境里的 `FTAI_*` 与在跑的后台服务不同时，
   * 它会按「构建不同」替换掉那个后台服务，所以原样带上这一份，别的 `FTAI_*` 不要加。`ctx.subprocess` 会去掉 `FTAI_*`，
   * 要经它的 `env` 显式交回去；交给外部应用时，也要让它把这一份原样交给它起的 `ftai`。
   */
  readonly env: Readonly<Record<string, string>>
}

export interface LocalInstall {
  /**
   * 这个插件自己的数据目录（绝对路径），放用户的数据，可能还不存在，用时自己建。`ctx.storageDomain` 与 `ctx.settings` 的文件
   * 也在这里（`storages/` 与 `settings.json`），插件自己的文件放在别的子目录里。卸载插件时默认留下，重装后接着用；用户在卸载
   * 确认里勾选删除时连同整个目录删掉。
   */
  readonly dataDir: string
  /**
   * 这个插件自己的缓存目录（绝对路径），放能重新得到的内容，如下载的运行包，可能还不存在，用时自己建。插件没在运行时宿主可能
   * 清空它，插件要能自己重新下载；卸载插件时一定删掉。用户的数据不要放在这里。
   */
  readonly cacheDir: string
  /** 本机的 `ftai`；宿主旁边没有时为 undefined（如测试）。 */
  readonly cli: LocalCli | undefined
}

declare module 'cordis' {
  interface Context {
    readonly localInstall: LocalInstall
  }
}
