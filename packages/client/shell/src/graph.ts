/**
 * 启动图：页面要加载的界面插件，每行一个包，最前面是应用的两行。应用与一方插件的产物随应用分发（bundled.ts），启用哪些、
 * 装了哪些第三方插件由 Rust 宿主说（rust-source.ts）；启动壳按它加载、激活，图变了就对账（插件开关、装卸、开发时的重建）。
 */

/**
 * 一行缺了会怎样：
 * - `core`：应用自己，没有它就没有界面，算启动失败；
 * - `bundled`：一方插件，挂上应用之前先等它一会儿，等不到或坏了就先不要它，应用照常；
 * - `installed`：用户装的插件，不等。
 */
export type RowRole = 'core' | 'bundled' | 'installed'

/** 启动图的一行。 */
export interface GraphRow {
  /** 包名，也是模块系统里这一行的模块名。 */
  readonly id: string
  /** 产物地址，相对页面。 */
  readonly url: string
  /** 产物的版本；变了就是重建过，要换代。 */
  readonly rev: string
  /** 它的产物 `require` 的其他行（已去掉 `/client` 后缀）。替换某行时，引用它的行一并换代。 */
  readonly external: readonly string[]
  readonly role: RowRole
}

/** 启动图，行的顺序即宿主给出的顺序。 */
export interface Graph {
  readonly rows: readonly GraphRow[]
}

/** `<id>/client` 与包名指向同一行（与 SDK 的 Vite 预设相同的约定，沿用自 0.12 的模块系统）。 */
export function rowId(specifier: string): string {
  return specifier.endsWith('/client') ? specifier.slice(0, -'/client'.length) : specifier
}
