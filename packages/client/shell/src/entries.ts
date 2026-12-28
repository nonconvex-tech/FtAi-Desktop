/**
 * 条目：启动图的每一行在页面上的实例（已登记的产物、物化的模块、激活的插件），按目标图对账。
 *
 * 换代按模块的依赖走：替换或移除一行时，引用它的行（图里声明的 `external` 与物化时实际 `require` 到的，取传递闭包）
 * 一并撤销、丢掉物化的模块与注入的样式，再按依赖顺序重新物化、激活，拿到的都是当前的导出。只依赖它服务而不引用它
 * 模块的插件，由插件宿主（Cordis）自己级联，这里不管。这样替换应用（SDK 界面接口的提供方）时，插件不会留着旧 SDK。
 *
 * 应用的挂载跟着对账走（{@link MountGate}）：一轮对账进行时提供的渲染器先不挂，等这一轮的行都激活之后再挂，应用挂上时
 * 恢复的右栏快照才认得插件注册的标签；要撤销的行里有渲染器的提供方时（替换应用），先卸载应用再撤销插件，否则还挂着的
 * 应用看到插件的功能被撤销，会把它们的标签删掉写回快照。
 *
 * 不依赖具体的插件框架与页面：插件宿主与页面由调用方给出（入口里是 Cordis 与浏览器，测试里是 Node 里的假页面）。
 */
import type { Graph, GraphRow } from './graph.ts'
import type { ModuleSystem } from './modules.ts'

/** 渲染器的服务名（`@ftai/client-app` 提供，0.14 换成 React 的）。 */
export const RENDERER_SERVICE = 'uiRenderer'

/**
 * 一轮对账等行激活的时限：插件的界面一半要等它注入的服务（remote 命名空间、应用的功能注册）都挂上后才激活。一方插件等得短：
 * 它的后端起不来时应用不跟着等，晚到的照样就地出现。
 */
const SETTLE_MS = { core: 30_000, bundled: 10_000 } as const

/** 一个激活了的插件。 */
export interface Activation {
  /** 还在等它要的服务，或拿到了、正在启动（插件拿到服务后的 apply 是异步的，晚于提供方激活）。 */
  pending(): boolean
  /** 这一行的插件提供着这个服务。 */
  provides(service: string): boolean
  /** 撤销插件，清理完成后结束。 */
  dispose(): Promise<void>
}

/** 挂载应用的一方（入口里是 cordis.ts 的 RendererMount）。 */
export interface MountGate {
  /** 一轮对账开始：其间提供的渲染器先不挂。 */
  hold(): void
  /** 一轮对账结束（这一轮的行都激活了）：没有别的对账在进行时，挂上等着的渲染器。 */
  release(): void
  /** 撤销这些行之前调用：其中有渲染器的提供方时先卸载应用。 */
  beforeDispose(activations: readonly Activation[]): void
}

/** 插件宿主：激活一行导出的插件。插件启动出错时先撤销它再拒绝，不留半截的实例。 */
export interface PluginHost {
  activate(id: string, plugin: unknown): Promise<Activation>
}

/** 页面：取产物、回收样式。 */
export interface Page {
  /** 加载并执行一个产物脚本（执行时向模块系统登记 factory）。 */
  loadScript(url: string): Promise<void>
  /** 移除这一行注入的样式（SDK 的预设给样式标上 `data-plugin`）。 */
  removeStyles(id: string): void
}

/** 一行没能加载或激活。 */
export interface EntryFailure {
  readonly id: string
  readonly role: GraphRow['role']
  readonly error: unknown
}

interface Entry {
  row: GraphRow
  /** 没在运行时（还没激活、激活失败或正被换代）为空。 */
  activation: Activation | undefined
}

export class Entries {
  private readonly entries = new Map<string, Entry>()
  /** 对账串行：两次变更交错会让同一行被撤销两次或用上半新半旧的依赖。 */
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: {
    readonly modules: ModuleSystem
    readonly host: PluginHost
    readonly page: Page
    readonly mount: MountGate
    /** 一轮对账等行激活的时限，默认见 {@link SETTLE_MS}。 */
    readonly settleMs?: { readonly core: number; readonly bundled: number }
  }) {}

  /** 当前的图（对账完成的）。 */
  graph(): Graph {
    return { rows: [...this.entries.values()].map(entry => entry.row) }
  }

  /** 还在等服务或正在启动的行。 */
  pending(): string[] {
    return [...this.entries].filter(([, entry]) => entry.activation?.pending() === true).map(([id]) => id)
  }

  /**
   * 对账到目标图：少了的行撤销并回收，多了的行加载并激活，产物版本变了的行与引用它们的行换代，再等这一轮的行都激活
   * （用户装的插件不等，到时限为止）。等前一次对账结束再开始。
   * @returns 这一次没能加载或激活的行，与到时仍在等服务的行；其余行照常。
   */
  sync(target: Graph): Promise<EntryFailure[]> {
    const run = this.queue.then(async () => {
      this.options.mount.hold()
      try {
        return await this.apply(target)
      } finally {
        this.options.mount.release()
      }
    })
    this.queue = run.catch(() => undefined)
    return run
  }

  private async apply(target: Graph): Promise<EntryFailure[]> {
    const { modules, page, mount } = this.options
    const failures: EntryFailure[] = []
    // 撤下的行已经不在目标图里，按原来的角色算
    const fail = (id: string, error: unknown): void => {
      const role = (wanted.get(id) ?? this.entries.get(id)?.row)?.role ?? 'installed'
      failures.push({ id, role, error })
    }
    const wanted = new Map(target.rows.map(row => [row.id, row]))
    const removed = [...this.entries.keys()].filter(id => !wanted.has(id))
    const fetched = target.rows.filter(row => {
      const current = this.entries.get(row.id)?.row
      return current === undefined || current.rev !== row.rev || current.url !== row.url
    })

    // 先取新产物再撤销旧的：下载失败时正在运行的插件保持原样。登记新 factory 不影响已物化的导出
    const arrived = new Set<string>()
    await Promise.all(fetched.map(async row => {
      const before = modules.registered(row.id)
      try {
        await page.loadScript(row.url)
        if (modules.registered(row.id) === before) throw new Error(`${row.url} did not register "${row.id}"`)
        arrived.add(row.id)
      } catch (error) {
        fail(row.id, error)
      }
    }))

    // 换代的范围：移除的、换了产物的，以及传递引用它们的已有行
    const replaced = fetched.filter(row => arrived.has(row.id) && this.entries.has(row.id)).map(row => row.id)
    const stale = this.dependents([...removed, ...replaced])
    const teardown = this.order([...stale]).reverse()
    mount.beforeDispose(teardown.flatMap(id => this.entries.get(id)?.activation ?? []))
    for (const id of teardown) {
      const entry = this.entries.get(id)
      const activation = entry?.activation
      if (entry === undefined || activation === undefined) continue
      entry.activation = undefined
      try {
        await activation.dispose()
      } catch (error) {
        fail(id, error)
      }
    }
    for (const id of teardown) {
      page.removeStyles(id)
      modules.forget(id)
    }
    for (const id of removed) {
      modules.remove(id)
      this.entries.delete(id)
    }

    // 取到产物的行换成目标图里的那一行；没取到的新行不记，换代的行留着旧版本，下次对账都会再取
    for (const row of target.rows) {
      if (!arrived.has(row.id)) continue
      const entry = this.entries.get(row.id)
      if (entry === undefined) this.entries.set(row.id, { row, activation: undefined })
      else entry.row = row
    }
    // 没在运行的行按依赖顺序激活：新行、换代的行，以及之前没能激活的行（每次对账都重试）。
    // 按顺序全部启动后再一起等：插件的 apply 可能在等排在后面的行提供的东西，逐个等会卡住
    const activate = this.order([...this.entries.keys()].filter(id => this.entries.get(id)?.activation === undefined))
    await Promise.all(activate.map(id => this.activate(id).catch((error: unknown) => {
      fail(id, error)
    })))
    for (const id of await this.settle()) fail(id, new Error('pending (waiting for services)'))
    return failures
  }

  /** 等还在等服务或正在启动的行都激活，或到各自的时限；返回到时仍在等的行。 */
  private async settle(): Promise<string[]> {
    const limits = this.options.settleMs ?? SETTLE_MS
    const started = Date.now()
    const waiting = (role: 'core' | 'bundled'): string[] => this.pending().filter(id => this.entries.get(id)?.row.role === role)
    const more = (role: 'core' | 'bundled'): boolean => Date.now() - started < limits[role] && waiting(role).length > 0
    while (more('core') || more('bundled')) await new Promise(resolve => setTimeout(resolve, 50))
    return [...waiting('core'), ...waiting('bundled')]
  }

  private async activate(id: string): Promise<void> {
    const entry = this.entries.get(id)
    if (entry === undefined) return
    const exports = this.options.modules.materialize(id) as { default?: unknown } | null | undefined
    // 同 Cordis Loader：插件是 `exports.default ?? exports`
    const plugin = exports?.default ?? exports
    const activation = await this.options.host.activate(id, plugin)
    entry.activation = activation
  }

  /** 这些行与传递引用它们的已有行。 */
  private dependents(roots: readonly string[]): Set<string> {
    const result = new Set(roots)
    let grew = true
    while (grew) {
      grew = false
      for (const id of this.entries.keys()) {
        if (result.has(id)) continue
        if ([...this.dependencies(id)].some(dependency => result.has(dependency))) {
          result.add(id)
          grew = true
        }
      }
    }
    return result
  }

  /** 一行依赖的行：图里声明的与物化时实际引用的。 */
  private dependencies(id: string): Set<string> {
    const declared = this.entries.get(id)?.row.external ?? []
    return new Set([...declared, ...this.options.modules.references(id)])
  }

  /** 按依赖排序（被依赖的在前），同层保持启动图的顺序；声明里有环时按图的顺序。 */
  private order(ids: readonly string[]): string[] {
    const set = new Set(ids)
    const graphOrder = [...this.entries.keys()].filter(id => set.has(id))
    const result: string[] = []
    const visiting = new Set<string>()
    const visit = (id: string): void => {
      if (result.includes(id) || visiting.has(id)) return
      visiting.add(id)
      for (const dependency of this.dependencies(id)) if (set.has(dependency)) visit(dependency)
      visiting.delete(id)
      result.push(id)
    }
    for (const id of graphOrder) visit(id)
    return result
  }
}
