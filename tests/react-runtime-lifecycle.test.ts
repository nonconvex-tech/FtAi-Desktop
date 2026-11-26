// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { build } from 'vite'
import { defineClientConfig } from '../packages/plugin-sdk/src/vite.ts'
import { transformReactDomEvents } from '../packages/client/react/react-dom-events.ts'

type Runtime = typeof import('../packages/client/react/src/client/index.ts')
type NativeEntry = { target: EventTarget; type: string; listener: EventListenerOrEventListenerObject; capture: boolean }
const directory = mkdtempSync(join(tmpdir(), 'ftai-react-runtime-'))
const packageDir = resolve('packages/client/react')
const artifacts = new Map<string, string>()

beforeAll(async () => {
  for (const mode of ['development', 'production', 'control']) {
    const output = join(directory, mode)
    const preset = defineClientConfig(packageDir)({ command: 'build', mode: 'development' })
    // control 使用同一个运行时入口，只去掉构建适配，保留一个真实 ReactDOM 的负例。
    await build(mode === 'control'
      ? { ...preset, configFile: false, logLevel: 'silent', build: { ...preset.build, outDir: output } }
      : { configFile: join(packageDir, 'vite.config.ts'), mode, logLevel: 'silent', build: { outDir: output } })
    artifacts.set(mode, readFileSync(join(output, 'client.js'), 'utf8'))
  }
}, 30_000)
afterAll(() => { rmSync(directory, { recursive: true, force: true }) })

/** 记录 Chromium 同一类的原生登记；不替换 callback，真实 DOM 事件仍交给 ReactDOM。 */
function nativeEvents(targets: EventTarget[]) {
  const tracked = new Set(targets), entries: NativeEntry[] = []
  const add = EventTarget.prototype.addEventListener, remove = EventTarget.prototype.removeEventListener
  const capture = (options?: boolean | EventListenerOptions) => typeof options === 'boolean' ? options : !!options?.capture
  const addSpy = vi.spyOn(EventTarget.prototype, 'addEventListener').mockImplementation(function (this: EventTarget, type, listener, options) {
    if (tracked.has(this) && listener && !entries.some(e => e.target === this && e.type === type && e.listener === listener && e.capture === capture(options))) entries.push({ target: this, type, listener, capture: capture(options) })
    add.call(this, type, listener, options)
  })
  const removeSpy = vi.spyOn(EventTarget.prototype, 'removeEventListener').mockImplementation(function (this: EventTarget, type, listener, options) {
    const at = entries.findIndex(e => e.target === this && e.type === type && e.listener === listener && e.capture === capture(options))
    if (at >= 0) entries.splice(at, 1)
    remove.call(this, type, listener, options)
  })
  return {
    entries,
    restore() {
      // 负例故意保留 ReactDOM 委托，用原始 remove 收尾，避免污染其他用例。
      for (const e of entries) remove.call(e.target, e.type, e.listener, e.capture)
      addSpy.mockRestore(); removeSpy.mockRestore()
    },
  }
}

/** 同启动壳：每次物化重新执行整份提供方，根与 Portal 的 DOM 容器保持不变。 */
function materialize(mode: string) {
  let factory: ((require: (id: string) => unknown) => Runtime) | undefined
  const globals = window as unknown as { __ModuleLoader__: unknown }
  globals.__ModuleLoader__ = { load(value: { factory: typeof factory }) { factory = value.factory } }
  new Function(artifacts.get(mode)!)()
  const runtime = factory!(() => { throw new Error('unexpected external') })
  const cleanups: (() => void)[] = []
  runtime.default.apply({ effect(setup: () => () => void) { cleanups.push(setup()) } } as never)
  return { runtime, dispose() { for (const release of cleanups.splice(0).reverse()) release() } }
}

it.each(['development', 'production'])('%s 产物十轮物化：根与 Portal 的委托随提供方释放，Context、点击和 StrictMode 保持', mode => {
  const rootNode = document.createElement('div'), portalNode = document.createElement('div')
  document.body.append(rootNode, portalNode)
  const recorder = nativeEvents([rootNode, portalNode, document, window])
  let setups = 0, cleanups = 0
  try {
    for (let cycle = 0; cycle < 10; cycle++) {
      const loaded = materialize(mode), { react: React, 'react-dom': DOM, 'react-dom/client': Client } = loaded.runtime.modules
      const Context = React.createContext('missing')
      function Counter() {
        const [count, setCount] = React.useState(0), value = React.useContext(Context)
        React.useEffect(() => { setups++; return () => { cleanups++ } }, [])
        return React.createElement('div', { onClick: () => setCount(n => n + 1) },
          React.createElement('button', null, `${value}:${count}`),
          DOM.createPortal(React.createElement('button', null, 'portal'), portalNode))
      }
      const root = Client.createRoot(rootNode)
      DOM.flushSync(() => root.render(React.createElement(React.StrictMode, null, React.createElement(Context.Provider, { value: 'current' }, React.createElement(Counter)))))
      DOM.flushSync(() => rootNode.querySelector('button')!.click())
      DOM.flushSync(() => portalNode.querySelector('button')!.click())
      expect(rootNode.textContent).toBe('current:2')
      expect(recorder.entries.some(e => e.target === document && e.type === 'selectionchange')).toBe(true)
      root.unmount()
      loaded.dispose(); loaded.dispose()
      expect(recorder.entries).toEqual([])
      expect(() => Client.createRoot(rootNode)).toThrow(/released/)
      expect(rootNode.children).toHaveLength(0)
      expect(portalNode.children).toHaveLength(0)
    }
    expect(setups).toBe(mode === 'development' ? 20 : 10)
    expect(cleanups).toBe(setups)
  } finally { recorder.restore(); rootNode.remove(); portalNode.remove() }
})

it('未接构建适配的真实 ReactDOM 负例：unmount 加提供方撤销仍留下原生监听', () => {
  const node = document.createElement('div'); document.body.append(node)
  const recorder = nativeEvents([node, document])
  const loaded = materialize('control')
  try {
    const { react: React, 'react-dom': DOM, 'react-dom/client': Client } = loaded.runtime.modules
    const root = Client.createRoot(node)
    DOM.flushSync(() => root.render(React.createElement('button', null, 'control')))
    root.unmount(); loaded.dispose()
    expect(recorder.entries.filter(e => e.target === node).length).toBeGreaterThan(100)
    expect(recorder.entries.filter(e => e.target === document && e.type === 'selectionchange')).toHaveLength(1)
  } finally { loaded.dispose(); recorder.restore(); node.remove() }
})

it('同代多根和同一容器重挂继续处理事件；释放不撤销别的所有者的监听', () => {
  const first = document.createElement('div'), second = document.createElement('div')
  document.body.append(first, second)
  const recorder = nativeEvents([first, second, document]), userClick = vi.fn()
  first.addEventListener('click', userClick)
  const loaded = materialize('production')
  try {
    const { react: React, 'react-dom': DOM, 'react-dom/client': Client } = loaded.runtime.modules
    function Counter() {
      const [count, set] = React.useState(0)
      return React.createElement('button', { onClick: () => set(n => n + 1) }, String(count))
    }
    const other = Client.createRoot(second)
    DOM.flushSync(() => other.render(React.createElement(Counter)))
    for (let mount = 0; mount < 2; mount++) {
      const root = Client.createRoot(first)
      DOM.flushSync(() => root.render(React.createElement(Counter)))
      DOM.flushSync(() => first.querySelector('button')!.click())
      expect(first.textContent).toBe('1')
      expect(recorder.entries.filter(e => e.target === document && e.type === 'selectionchange')).toHaveLength(1)
      root.unmount()
    }
    other.unmount(); loaded.dispose()
    expect(recorder.entries).toEqual([{ target: first, type: 'click', listener: userClick, capture: false }])
    first.dispatchEvent(new Event('click'))
    expect(userClick).toHaveBeenCalledTimes(3)
  } finally { loaded.dispose(); recorder.restore(); first.remove(); second.remove() }
})

it('构建适配只处理锁定的 ReactDOM 原生事件调用，源结构变化时失败', () => {
  expect(transformReactDomEvents('node.addEventListener("click", fn)', '/application.js')).toBeNull()
  expect(() => transformReactDomEvents('node.addEventListener("click", fn)', '/react-dom/cjs/react-dom.development.js')).toThrow(/calls changed/)
  const entry = createRequire(import.meta.url).resolve('react-dom/package.json')
  for (const mode of ['development', 'production.min']) {
    const id = join(entry, '..', 'cjs', `react-dom.${mode}.js`), original = readFileSync(id, 'utf8')
    const result = transformReactDomEvents(original, id)!
    expect(result.code.indexOf("'use strict'")).toBeLessThan(result.code.indexOf('var __ftaiReactDomEvents'))
    expect(result.map.sourcesContent).toEqual([original])
  }
})
