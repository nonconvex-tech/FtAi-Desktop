/**
 * 页面入口：按 Rust 宿主给出的启动图加载界面插件、在根上下文里激活，全部激活后把 `#root` 交给渲染器；之后跟随图的变化
 * （插件开关、装卸、开发时的重建）就地换代，页面不刷新。启动结果告诉主进程，失败时由它显示生命线页（apps/electron/main/lifeline/lifeline.ts）。
 */
import * as cordis from 'cordis'
import { cordisHost, RendererMount } from './cordis.ts'
import { Entries, type EntryFailure } from './entries.ts'
import { optionalRows, type Graph } from './graph.ts'
import { ModuleSystem } from './modules.ts'
import { browserPage } from './page.ts'
import { watchRustGraph } from './rust-source.ts'

/** preload 暴露的启动接口（apps/electron/preload/index.ts）。 */
interface DesktopBoot {
  ready(): Promise<void>
  failed(message: string): Promise<void>
}

/** 所有产物都能直接 `require` 的模块：插件与应用共用的那一份 Cordis：第二份会让作用域分裂。 */
const PLATFORM_MODULES: Readonly<Record<string, unknown>> = {
  cordis,
}

function describe(failures: readonly EntryFailure[]): string[] {
  return failures.map(({ id, error }) => `${id}: ${error instanceof Error ? error.message : String(error)}`)
}

async function start(container: HTMLElement): Promise<void> {
  const globals = globalThis as unknown as Record<string, unknown>
  const modules = new ModuleSystem(PLATFORM_MODULES)
  globals.__ModuleLoader__ = modules.loader
  const root = new cordis.Context()
  const mount = new RendererMount(root, container)
  const entries = new Entries({ modules, host: cordisHost(root), page: browserPage(document), mount })

  // 启动之后的变更只记日志：应用已经挂上，个别插件失败不该拿走整个页面；下一次变更会重试没激活的行。
  // 对账是串行的，启动途中到的变更排在启动的对账之后
  const reconcile = (graph: Graph): void => {
    void entries.sync(graph).then(failures => {
      for (const line of describe(failures)) console.error(`shell: ${line}`)
    })
  }
  // 等宿主的第一份图到了才对账
  const graph = await new Promise<Graph>(resolve => {
    let first = true
    watchRustGraph(next => {
      if (first) {
        first = false
        resolve(next)
      } else {
        reconcile(next)
      }
    })
  })

  const optional = optionalRows(graph)
  const failures = await entries.sync(graph)
  const problems = describe(failures.filter(failure => !optional.has(failure.id)))
  for (const line of describe(failures.filter(failure => optional.has(failure.id)))) console.error(`shell: ${line}`)
  if (problems.length > 0) throw new Error(`${String(problems.length)} plugin(s) did not activate\n${problems.join('\n')}`)
  mount.release()
}

const desktop = (globalThis as { desktopBoot?: DesktopBoot }).desktopBoot
const container = document.getElementById('root')
if (desktop === undefined || container === null) {
  throw new Error('shell: the page must be the desktop entry page with #root')
}
start(container).then(() => desktop.ready()).catch((error: unknown) => {
  console.error(error)
  desktop.failed(error instanceof Error ? error.message : String(error)).catch(console.error)
})
