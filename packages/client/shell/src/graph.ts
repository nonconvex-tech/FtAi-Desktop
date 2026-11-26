/**
 * 启动图：页面要加载的界面插件，每行一个包，最前面是应用的两行。图由 Rust 宿主给出（rust-source.ts）；启动壳按它加载、激活，
 * 图变了就对账（插件开关、装卸、开发时的重建）。
 */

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
  /** 可以缺的行（第三方插件的界面一半）：激活失败或一直等不到服务只记日志，不算启动失败，第三方插件出错不挡住应用。 */
  readonly optional?: boolean
}

/** 启动图，行的顺序即宿主给出的顺序。 */
export interface Graph {
  readonly rows: readonly GraphRow[]
}

/** 图里可以缺的行（见 {@link GraphRow.optional}）。 */
export function optionalRows(graph: Graph): ReadonlySet<string> {
  return new Set(graph.rows.filter(row => row.optional === true).map(row => row.id))
}

/** `<id>/client` 与包名指向同一行（与 SDK 的 Vite 预设相同的约定，沿用自 0.12 的模块系统）。 */
export function rowId(specifier: string): string {
  return specifier.endsWith('/client') ? specifier.slice(0, -'/client'.length) : specifier
}
