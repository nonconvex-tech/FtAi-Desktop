// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CORE_KEYBINDINGS, formatShortcut, toNativeAccelerator } from '@/lib/keybinding-utils'
import { applicationFixture } from './helpers/react-application'
import { renderFixture } from './helpers/react-render'
import { featureMeta } from './helpers/view-feature'
const cleanup: (()=>Promise<void>)[] = []
afterEach(async()=>{ for (const dispose of cleanup.splice(0)) await dispose() })
async function fixture(saved: Record<string,string> = {}) {
  const f = applicationFixture(); f.services.foundation.persistence.get.mockImplementation(async(key,fallback)=> key === 'settings:keybindings' ? saved : fallback)
  const view = await renderFixture(f); cleanup.push(view.dispose); return {...view, keys:view.app.foundation.keybindings}
}
it('功能命令的快捷键排在核心之后，无默认键且无覆盖的菜单项不占键', async()=>{
  const f = await fixture()
  f.registry.register({...featureMeta('probe'),commands:[{id:'open',label:()=>'Open probe',run:vi.fn(),shortcut:{mac:'ctrl+shift+p',other:'mod+shift+p'}},{id:'menuOnly',label:()=>'Menu only',run:vi.fn()}]})
  const ids = [...f.keys.store.getState().effective.keys()]
  expect(ids.slice(0,CORE_KEYBINDINGS.length)).toEqual(CORE_KEYBINDINGS.map(binding=>binding.id)); expect(ids.slice(CORE_KEYBINDINGS.length)).toEqual(['feature:probe:open'])
  const combo = f.keys.store.getState().effective.get('feature:probe:open')!; expect(['ctrl+shift+p','mod+shift+p']).toContain(combo); expect(f.keys.store.getState().byCombo.get(combo)).toBe('feature:probe:open')
  expect(f.registry.store.getState().commands.find(command=>command.id==='open')?.label()).toBe('Open probe')
})
describe('反引号组合的解析与展示',()=>{
  it('展示与原生 accelerator 支持反引号',()=>{ expect(formatShortcut('mod+j')).toMatch(/(⌘J|Ctrl\+J)/); expect(formatShortcut('ctrl+`')).toMatch(/(⌃`|Ctrl\+`)/); expect(toNativeAccelerator('mod+`')).toContain('Backquote') })
})
describe('核心默认快捷键契约',()=>{
  it('归档当前对话避开截图热键 mod+shift+a，且核心默认键与别名互不冲突',()=>{
    const archive = CORE_KEYBINDINGS.find(binding => binding.id === 'archiveSession')
    expect(archive?.defaultKeys).toBe('mod+shift+e')
    const seen = new Set<string>()
    for (const binding of CORE_KEYBINDINGS) {
      expect(binding.defaultKeys).not.toBe('mod+shift+a')
      expect(seen.has(binding.defaultKeys)).toBe(false)
      seen.add(binding.defaultKeys)
      for (const alias of binding.aliasKeys ?? []) {
        expect(seen.has(alias)).toBe(false)
        seen.add(alias)
      }
    }
  })
})
