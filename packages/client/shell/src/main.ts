/**
 * 页面入口：先装上应用自己，再按 Rust 宿主说的加载界面插件、在根上下文里激活，都激活后把 `#root` 交给渲染器；之后跟随图的变化
 * （插件开关、装卸、开发时的重建）就地换代，页面不刷新。启动结果告诉主进程，失败时由它显示生命线页（apps/electron/main/lifeline/lifeline.ts）。
 */
import * as cordis from 'cordis'
import { cordisHost, RendererMount } from './cordis.ts'
import { coreGraph, composeGraph, loadBundled, watchBundled } from './bundled.ts'
import { Entries, type EntryFailure } from './entries.ts'
import { ModuleSystem } from './modules.ts'
import { browserPage } from './page.ts'
import { watchEngineRows, type EngineRow } from './rust-source.ts'

/** preload 暴露的启动接口（apps/electron/preload/index.ts）。 */
interface DesktopBoot {
  ready(): Promise<void>
  failed(message: string): Promise<void>
  /** 应用起来了，少了几个一方插件。 */
  degraded(message: string): Promise<void>
}

/** 所有产物都能直接 `require` 的模块：插件与应用共用的那一份 Cordis：第二份会让作用域分裂。 */
const PLATFORM_MODULES: Readonly<Record<string, unknown>> = {
  cordis,
}

function describe(failures: readonly EntryFailure[]): string[] {
  return failures.map(({ id, error }) => `${id}: ${error instanceof Error ? error.message : String(error)}`)
}

async function start(container: HTMLElement, desktop: DesktopBoot): Promise<void> {
  const globals = globalThis as unknown as Record<string, unknown>
  const modules = new ModuleSystem(PLATFORM_MODULES)
  globals.__ModuleLoader__ = modules.loader
  const root = new cordis.Context()
  const mount = new RendererMount(root, container)
  const entries = new Entries({ modules, host: cordisHost(root), page: browserPage(document), mount })

  // 应用自己的行缺了就没有界面，算启动失败；别的行坏了只少那一个，一方插件的另外告诉主进程上报
  const settle = (failures: readonly EntryFailure[], missing: readonly string[] = []): void => {
    const core = failures.filter(failure => failure.role === 'core')
    if (core.length > 0) throw new Error(`the application did not start\n${describe(core).join('\n')}`)
    for (const line of describe(failures)) console.error(`shell: ${line}`)
    const lines = [
      ...describe(failures.filter(failure => failure.role === 'bundled')),
      ...missing.map(id => `${id}: not in the application`),
    ]
    if (lines.length > 0) desktop.degraded(lines.join('\n')).catch(console.error)
  }

  let bundled = await loadBundled()
  let engine: EngineRow[] | undefined
  // 启动之后的变更：应用已经挂上，出错只记下来，不拿走整个页面；下一次变更会重试没激活的行。对账是串行的
  const reconcile = (): void => {
    if (engine === undefined) return
    const { graph, missing } = composeGraph(bundled, engine)
    entries.sync(graph).then(failures => { settle(failures, missing) }).catch(console.error)
  }
  let started = false
  const first = new Promise<EngineRow[]>(resolve => {
    watchEngineRows(rows => {
      engine = rows
      resolve(rows)
      if (started) reconcile()
    })
  })

  // 应用自己的行先装，不等宿主给出插件
  settle(await entries.sync(coreGraph(bundled)))
  await first
  // 等的时候宿主又给过新的，以最后一份为准；从这里起的变更各自对账，排在这一次后面
  started = true
  const { graph, missing } = composeGraph(bundled, engine ?? [])
  settle(await entries.sync(graph), missing)
  mount.release()

  if (bundled.watch) {
    watchBundled(next => {
      bundled = next
      reconcile()
    })
  }
}

const desktop = (globalThis as { desktopBoot?: DesktopBoot }).desktopBoot
const container = document.getElementById('root')
if (desktop === undefined || container === null) {
  throw new Error('shell: the page must be the desktop entry page with #root')
}
start(container, desktop).then(() => desktop.ready()).catch((error: unknown) => {
  console.error(error)
  desktop.failed(error instanceof Error ? error.message : String(error)).catch(console.error)
})
