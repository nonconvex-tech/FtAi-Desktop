/**
 * 模块系统：界面插件的产物是包在 `window.__ModuleLoader__.load({ id, factory })` 里的 CJS 代码（SDK 的 Vite 预设与
 * 0.12 的产物同一格式）。执行产物只登记 factory，物化时才执行它取得导出；factory 拿到的 `require` 只能解析平台模块与
 * 已登记的行，物化时记下实际引用了哪些行，换代时据此找出引用者。
 *
 * 一行可以另外登记几个模块名（`modules`），供共享一个运行时的多个说明符用，如 React 的 `react`、`react/jsx-runtime`：
 * `require` 这些名字取的是这一行导出里 `modules[名字]`，依赖边、换代与移除都记在这一行上，与 `require` 行本身一样。
 */
import { rowId } from './graph.ts'

/** factory 拿到的 `require`。 */
export interface ModuleRequire {
  (specifier: string): unknown
  /** 产物里的动态导入编译成它；只解析平台模块与其他行，不支持包内拆出的 chunk（SDK 的预设不拆）。 */
  async(specifier: string): Promise<unknown>
}

export type Factory = (require: ModuleRequire) => unknown

/** 页面上 `window.__ModuleLoader__` 的形状。 */
export interface ModuleLoader {
  load(registration: Registration): void
}

/** 一行产物的登记。 */
export interface Registration {
  readonly id: string
  readonly factory: Factory
  /** 这一行另外提供的模块名；导出里的 `modules` 按名字给出各自的导出。 */
  readonly modules?: readonly string[]
}

export class ModuleSystem {
  private readonly factories = new Map<string, Factory>()
  /** 每行登记过几次：加载脚本前后比较，确认脚本登记了要的那一行。 */
  private readonly registrations = new Map<string, number>()
  private readonly exports = new Map<string, unknown>()
  /** 物化时实际 `require` 到的行。 */
  private readonly edges = new Map<string, Set<string>>()
  /** 正在物化的行，用来发现循环引用：factory 形式的 CJS 给不出部分导出。 */
  private readonly materializing = new Set<string>()
  /** 行另外登记的模块名 → 这一行。 */
  private readonly owners = new Map<string, string>()

  /** @param platform - 启动壳自带、所有产物都能引用的模块，按模块名。 */
  constructor(private readonly platform: Readonly<Record<string, unknown>>) {}

  /** `window.__ModuleLoader__` 的实现。 */
  readonly loader: ModuleLoader = {
    load: ({ id, factory, modules }) => {
      this.register(id, factory, modules)
    },
  }

  /**
   * 登记一行的 factory 与它另外提供的模块名。同一行再登记即换成新的（模块名以这一次的为准），已物化的导出留着，直到 `forget`。
   * 模块名已由别的行或平台模块占用时抛错、不登记：同一个名字有两个提供方，引用者拿到哪一份就说不清了。
   */
  register(id: string, factory: Factory, modules: readonly string[] = []): void {
    for (const name of modules) {
      const owner = this.owners.get(name)
      if (Object.hasOwn(this.platform, name)) throw new Error(`"${id}" registers module "${name}", which is a platform module`)
      if (owner !== undefined && owner !== id) throw new Error(`"${id}" registers module "${name}", which "${owner}" already provides`)
    }
    this.dropModules(id)
    for (const name of modules) this.owners.set(name, id)
    this.factories.set(id, factory)
    this.registrations.set(id, (this.registrations.get(id) ?? 0) + 1)
  }

  /** 这一行登记过几次。 */
  registered(id: string): number {
    return this.registrations.get(id) ?? 0
  }

  /** 物化一行：已物化的直接给出，否则执行 factory。factory 抛错时不留记录，下次物化重新执行。 */
  materialize(id: string): unknown {
    if (this.exports.has(id)) return this.exports.get(id)
    const factory = this.factories.get(id)
    if (factory === undefined) throw new Error(`module "${id}" is not loaded`)
    if (this.materializing.has(id)) throw new Error(`module "${id}" requires itself through ${[...this.materializing].join(' -> ')}`)
    const edges = new Set<string>()
    const require = ((specifier: string) => this.resolve(id, specifier, edges)) as ModuleRequire
    require.async = async specifier => this.resolve(id, specifier, edges)
    this.materializing.add(id)
    try {
      const value = factory(require)
      this.exports.set(id, value)
      this.edges.set(id, edges)
      return value
    } finally {
      this.materializing.delete(id)
    }
  }

  /** 已物化的行引用了哪些行；没物化时为空。 */
  references(id: string): ReadonlySet<string> {
    return this.edges.get(id) ?? new Set()
  }

  /** 丢掉一行物化的导出；factory 留着，再物化时重新执行，`require` 到的是各行当时的导出。 */
  forget(id: string): void {
    this.exports.delete(id)
    this.edges.delete(id)
  }

  /** 连 factory 与它登记的模块名一起丢掉（行被移出启动图）。 */
  remove(id: string): void {
    this.forget(id)
    this.factories.delete(id)
    this.dropModules(id)
  }

  private dropModules(id: string): void {
    for (const [name, owner] of this.owners) if (owner === id) this.owners.delete(name)
  }

  private resolve(requester: string, specifier: string, edges: Set<string>): unknown {
    if (Object.hasOwn(this.platform, specifier)) return this.platform[specifier]
    const owner = this.owners.get(specifier)
    if (owner !== undefined) {
      // 依赖记在提供它的行上：那一行换代时引用者一并换代
      edges.add(owner)
      const modules = (this.materialize(owner) as { modules?: Record<string, unknown> } | null | undefined)?.modules
      if (modules === undefined || !Object.hasOwn(modules, specifier)) {
        throw new Error(`"${owner}" registers module "${specifier}" but its exports do not provide modules["${specifier}"]`)
      }
      return modules[specifier]
    }
    const id = rowId(specifier)
    if (!this.factories.has(id)) {
      throw new Error(`"${requester}" requires "${specifier}", which is neither a platform module nor a loaded row`)
    }
    edges.add(id)
    return this.materialize(id)
  }
}
