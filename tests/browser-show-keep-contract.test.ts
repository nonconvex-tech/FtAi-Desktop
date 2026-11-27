// @vitest-environment jsdom
/**
 * 跨边界的约定：显示 / 收起与「留下」标记这两个新工具，以及 `browser_open` 的 `visible`，参数在宿主声明（Rust 宿主
 * browser 插件的 browser.json），执行在界面（services/desktop/browser-tool）。两边各自的单测都绿、合起来是断的这种情况，
 * 只有同时加载两边才看得出来，所以这里取宿主声明里的参数名与取值去驱动界面的执行。
 *
 * 工具名本身由宿主的 `BrowserToolName` 生成界面的类型（apps/rust-host/plugins/browser/tests/typescript.rs 核对它与
 * browser.json 一致）；`browser_show_unavailable` 由宿主自己判定、不经界面（apps/rust-host/plugins/browser/tests/service.rs）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import definitions from '../apps/rust-host/plugins/browser/src/browser.json'
import { agentTabsApp, modelJson } from './helpers/browser-agent-turn'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose(); document.body.replaceChildren() })

type Schema = { properties: Record<string, { type?: string; enum?: string[] }>; required?: string[] }
const SETS = ['builtin', 'chrome'] as const
function declared(set: (typeof SETS)[number], name: string): Schema {
  const tool = (definitions.tools[set] as Array<{ name: string; parameters: unknown }>).find(item => item.name === name)
  expect(tool, `${set} 应声明 ${name}`).toBeDefined()
  return tool!.parameters as Schema
}
/** 模型要填的参数（display_title 是每个工具都有的动作短语，不参与执行）。 */
const actionParams = (schema: Schema) => Object.keys(schema.properties).filter(name => name !== 'display_title').sort()

describe('宿主声明的参数', () => {
  it.each(SETS)('%s：browser_open 多一个可选的布尔参数 visible', set => {
    const schema = declared(set, 'browser_open')
    expect(schema.properties.visible?.type).toBe('boolean')
    expect(schema.required ?? []).not.toContain('visible')
  })

  it.each(SETS)('%s：browser_show 要 tabId 与布尔的 visible，都必填', set => {
    const schema = declared(set, 'browser_show')
    expect(actionParams(schema)).toEqual(['tabId', 'visible'])
    expect(schema.properties.visible?.type).toBe('boolean')
    expect(schema.required).toEqual(expect.arrayContaining(['tabId', 'visible', 'display_title']))
  })

  it.each(SETS)('%s：browser_keep 要 tabId 与 purpose（deliverable / handoff），都必填', set => {
    const schema = declared(set, 'browser_keep')
    expect(actionParams(schema)).toEqual(['purpose', 'tabId'])
    expect([...(schema.properties.purpose?.enum ?? [])].sort()).toEqual(['deliverable', 'handoff'])
    expect(schema.required).toEqual(expect.arrayContaining(['tabId', 'purpose', 'display_title']))
  })
})

describe('界面按宿主声明的参数执行', () => {
  it('browser_show：只用声明过的参数名，visible 的两种取值界面都执行成功，结果带 visible 与 pending', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    const names = actionParams(declared('builtin', 'browser_show'))
    for (const visible of [true, false]) {
      const args = { tabId: tab.id, visible }
      expect(Object.keys(args).sort()).toEqual(names)
      const result = modelJson(await f.call('browser_show', args))
      expect(result).toMatchObject({ status: 'ok', visible })
      expect(typeof result.pending).toBe('boolean')
    }
  })

  it('browser_keep：声明的每个 purpose 取值界面都认', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    const names = actionParams(declared('builtin', 'browser_keep'))
    for (const purpose of declared('builtin', 'browser_keep').properties.purpose!.enum!) {
      const args = { tabId: tab.id, purpose }
      expect(Object.keys(args).sort()).toEqual(names)
      expect(modelJson(await f.call('browser_keep', args)), purpose).toMatchObject({ status: 'ok' })
    }
  })

  it('browser_keep：purpose 不是声明的取值，以参数不合法拒绝并指出 purpose', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.call('browser_keep', { tabId: tab.id, purpose: 'forever' }))).toMatchObject({
      status: 'error', code: 'browser_invalid_params', details: { field: 'purpose' },
    })
  })

  it('browser_show：visible 不是布尔，以参数不合法拒绝并指出 visible', async () => {
    const f = await agentTabsApp(cleanup)
    const { tab } = await f.open('a', 1)
    expect(modelJson(await f.call('browser_show', { tabId: tab.id, visible: 'yes' }))).toMatchObject({
      status: 'error', code: 'browser_invalid_params', details: { field: 'visible' },
    })
  })

  it('browser_open 的 visible：界面按它决定显示（true 展开右栏，false 不展开）', async () => {
    const f = await agentTabsApp(cleanup)
    expect(declared('builtin', 'browser_open').properties.visible).toBeDefined()
    await f.call('browser_open', { url: 'https://proof.test/quiet', visible: false })
    expect(f.panel().open).toBe(false)
    await f.call('browser_open', { url: 'https://proof.test/loud', visible: true })
    expect(f.panel().open).toBe(true)
    expect(f.panel().sideActive).toBe(f.lastTab().id)
  })
})
