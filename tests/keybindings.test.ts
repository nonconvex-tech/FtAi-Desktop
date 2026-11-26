// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CORE_KEYBINDINGS, comboFromEvent, formatShortcut, toNativeAccelerator } from '@/lib/keybinding-utils'
import { applicationFixture } from './helpers/react-application'
import { renderFixture } from './helpers/react-render'
import { featureMeta } from './helpers/view-feature'
const cleanup: (()=>Promise<void>)[] = []
afterEach(async()=>{ for (const dispose of cleanup.splice(0)) await dispose() })
async function fixture(saved: Record<string,string> = {}) {
  const f = applicationFixture(); f.services.foundation.persistence.get.mockImplementation(async(key,fallback)=> key === 'settings:keybindings' ? saved : fallback)
  const view = await renderFixture(f); cleanup.push(view.dispose); return {...view, keys:view.app.foundation.keybindings}
}
it('默认键与别名覆盖 mod+j 与反引号，指向同一底部面板动作', async()=>{
  const f = await fixture(), binding = CORE_KEYBINDINGS.find(entry=>entry.id==='toggleBottomDock')!
  expect(binding.category).toBe('general'); expect(binding.defaultKeys).toMatch(/mod\+(j|`)/); expect(binding.aliasKeys!.length).toBeGreaterThan(0)
  expect(f.keys.store.getState().byCombo.get(f.keys.store.getState().effective.get('toggleBottomDock')!)).toBe('toggleBottomDock')
  for (const alias of binding.aliasKeys??[]) expect(f.keys.store.getState().byCombo.get(alias)).toBe('toggleBottomDock')
})
it('动作名称随当前应用语言切换', async()=>{
  const f = await fixture(), binding = CORE_KEYBINDINGS.find(entry=>entry.id==='toggleBottomDock')!
  await f.app.foundation.preferences.setLocale('zh-CN'); expect(f.app.foundation.messages.t(binding.labelKey)).toBe('展开/收起底部面板')
  await f.app.foundation.preferences.setLocale('en-US'); expect(f.app.foundation.messages.t(binding.labelKey)).toBe('Toggle bottom panel')
})
it('沿用旧 toggleTerminal 自定义键位', async()=>{
  const f = await fixture({toggleTerminal:'mod+shift+j'})
  expect(f.keys.store.getState().effective.get('toggleBottomDock')).toBe('mod+shift+j'); expect(f.keys.store.getState().byCombo.get('mod+shift+j')).toBe('toggleBottomDock')
})
it('功能命令的快捷键排在核心之后，无默认键且无覆盖的菜单项不占键', async()=>{
  const f = await fixture()
  f.registry.register({...featureMeta('probe'),commands:[{id:'open',label:()=>'Open probe',run:vi.fn(),shortcut:{mac:'ctrl+shift+p',other:'mod+shift+p'}},{id:'menuOnly',label:()=>'Menu only',run:vi.fn()}]})
  const ids = [...f.keys.store.getState().effective.keys()]
  expect(ids.slice(0,CORE_KEYBINDINGS.length)).toEqual(CORE_KEYBINDINGS.map(binding=>binding.id)); expect(ids.slice(CORE_KEYBINDINGS.length)).toEqual(['feature:probe:open'])
  const combo = f.keys.store.getState().effective.get('feature:probe:open')!; expect(['ctrl+shift+p','mod+shift+p']).toContain(combo); expect(f.keys.store.getState().byCombo.get(combo)).toBe('feature:probe:open')
  expect(f.registry.store.getState().commands.find(command=>command.id==='open')?.label()).toBe('Open probe')
})
it('停用功能保留自定义而不占键，晚注册恢复，撤销后立即释放', async()=>{
  const f = await fixture({'feature:late:open':'mod+shift+g',newChat:'mod+shift+n',unknownCore:'mod+shift+u'})
  expect(f.keys.store.getState().overrides).toEqual({'feature:late:open':'mod+shift+g',newChat:'mod+shift+n'}); expect(f.keys.store.getState().byCombo.get('mod+shift+g')).toBe(CORE_KEYBINDINGS.find(binding=>binding.defaultKeys==='mod+shift+g')?.id)
  const remove = f.registry.register({...featureMeta('late'),commands:[{id:'open',label:()=>'Late',run:vi.fn(),shortcut:{mac:'mod+l',other:'mod+l'}}]})
  expect(f.keys.store.getState().effective.get('feature:late:open')).toBe('mod+shift+g'); expect(f.keys.store.getState().byCombo.get('mod+shift+g')).toBe('feature:late:open')
  remove(); expect(f.keys.store.getState().effective.has('feature:late:open')).toBe(false); expect(f.keys.store.getState().byCombo.get('mod+shift+g')).toBe(CORE_KEYBINDINGS.find(binding=>binding.defaultKeys==='mod+shift+g')?.id)
})
describe('反引号组合的解析与展示',()=>{
  it('解析 Backquote 与 J 键',()=>{ expect(comboFromEvent({code:'Backquote',key:'`',ctrlKey:true,metaKey:false,altKey:false,shiftKey:false} as KeyboardEvent)).toBeTruthy(); expect(comboFromEvent({code:'KeyJ',key:'j',ctrlKey:false,metaKey:true,altKey:false,shiftKey:false} as KeyboardEvent)).toBeTruthy() })
  it('展示与原生 accelerator 支持反引号',()=>{ expect(formatShortcut('mod+j')).toMatch(/(⌘J|Ctrl\+J)/); expect(formatShortcut('ctrl+`')).toMatch(/(⌃`|Ctrl\+`)/); expect(toNativeAccelerator('mod+`')).toContain('Backquote') })
})
