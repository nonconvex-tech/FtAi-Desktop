// @vitest-environment jsdom
import {act,createElement as h} from 'react'
import {afterEach,expect,it,vi} from 'vitest'
import {TabsBar} from '@/components/react/panels/TabsBar'
import {revealInFileManagerKey} from '@/lib/reveal-label'
import {workbenchFixture} from './helpers/react-workbench'
import {renderFixture} from './helpers/react-render'
import {hostSession} from './helpers/react-application'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const f of cleanup.splice(0))await f();vi.unstubAllGlobals();document.body.replaceChildren()})
async function fixture(){const ports=workbenchFixture(),f=await renderFixture({...ports,services:{...ports.services,workbench:ports.workbench}});cleanup.push(f.dispose);f.events.sessions.emit({ready:true,sessions:[hostSession('a',{cwd:'/repo'})],sideChats:[]});f.app.workspace.selectSession('a');f.shell.panels.setSize(1000,800);await f.render(h(TabsBar,{surface:'side'}));const menu=async(id:string,key='ContextMenu',shiftKey=false)=>{await act(async()=>document.getElementById('panel-tab-'+id)!.dispatchEvent(new KeyboardEvent('keydown',{key,shiftKey,bubbles:true})));return [...document.querySelectorAll<HTMLElement>('[role^=menuitem]')]};return {...f,ports,menu,t:f.app.foundation.messages.t}}
/** 菜单项的文案，不含行尾的快捷键键帽。 */
const label=(item:HTMLElement)=>[...item.childNodes].filter(node=>node.nodeName!=='KBD').map(node=>node.textContent).join('')
it('文件菜单保留四种文件动作和窗格/批量关闭，空文件只显示通用关闭，MCP 另有移到另一侧窗格',async()=>{const f=await fixture();await act(async()=>f.shell.panels.openFile('/repo/a.ts'));const id=f.shell.panels.current().side[0].id;const items=await f.menu(id);for(const key of ['file.openInDefault','file.openWith','file.copyPath','common.moveToLeftPane','common.moveToBottom','common.close','common.closeOthers','common.closeRight'])expect(items.map(label)).toContain(f.t('sidePanel.tabMenu.'+key));expect(items.map(label)).toContain(f.t(revealInFileManagerKey()));expect(items.map(label)).not.toContain('复制文件内容');expect(items.find(i=>label(i)===f.t('sidePanel.tabMenu.common.close'))!.querySelector('kbd')).not.toBeNull();expect(items.find(i=>label(i)===f.t('sidePanel.tabMenu.common.closeOthers'))!.querySelector('kbd')).not.toBeNull();f.ports.workbench.launcher.targets.mockResolvedValue([{id:'vscode',label:'Visual Studio Code',kind:'editor'}]);await act(async()=>items.find(i=>i.textContent===f.t('sidePanel.tabMenu.file.openWith'))!.click());const target=[...document.querySelectorAll<HTMLElement>('[role^=menuitem]')].find(i=>i.textContent==='Visual Studio Code')!;expect(target).toBeDefined();expect(target.closest('[role=menu]')?.className).toContain('max-h-[min(18rem');await act(async()=>{target.click();await new Promise(resolve=>setTimeout(resolve,160))});expect(f.ports.workbench.launcher.file).toHaveBeenCalledWith('/repo/a.ts','vscode');expect(f.ports.workbench.preferences.writeFileOpenTarget).toHaveBeenCalledWith('vscode');expect(f.ports.workbench.preferences.writeWorkspaceOpenTarget).not.toHaveBeenCalled();expect(document.querySelector('[role=menu]')).toBeNull();const reopened=await f.menu(id);await act(async()=>reopened.find(i=>label(i)===f.t('sidePanel.tabMenu.file.copyPath'))!.click());await vi.waitFor(()=>expect(f.services.content.report.copyMarkdown).toHaveBeenCalledWith('/repo/a.ts'));await act(async()=>f.shell.panels.openFile());const empty=f.shell.panels.current().side.find(t=>t.kind==='file'&&!t.path)!;let common=await f.menu(empty.id);expect(common.map(label)).toEqual(['common.close','common.closeOthers','common.closeRight'].map(k=>f.t('sidePanel.tabMenu.'+k)));await act(async()=>document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true})));await act(async()=>{f.app.mcpApps.ensure('a',{type:'mcpToolCall',id:'call',server:'maps',tool:'view',status:'completed',resourceUri:'ui://view',arguments:{},result:{content:[]},durationMs:1});f.app.mcpApps.setMode([...f.app.mcpApps.store.getState().entries.keys()][0],'fullscreen')});const mcp=f.shell.panels.current().side.find(t=>t.kind==='mcpApp')!;common=await f.menu(mcp.id);expect(common.map(label)).toEqual(['common.moveToLeftPane','common.close','common.closeOthers','common.closeRight'].map(k=>f.t('sidePanel.tabMenu.'+k)))})
it('菜单键只接受Menu或Shift+F10，右侧关闭严格按当前位置计算',async()=>{const f=await fixture();for(const path of ['/a','/b','/c'])await act(async()=>f.shell.panels.openFile(path));const tabs=f.shell.panels.current().side;expect(tabs).toHaveLength(3);expect(await f.menu(tabs[1].id,'F10')).toHaveLength(0);const items=await f.menu(tabs[1].id,'F10',true);await act(async()=>items.find(i=>label(i)===f.t('sidePanel.tabMenu.common.closeRight'))!.click());await vi.waitFor(()=>expect(f.shell.panels.current().side.map(t=>t.id)).toEqual(tabs.slice(0,2).map(t=>t.id)));expect(f.shell.panels.find(tabs[2].id)).toBeUndefined()})
it('底部标签可移回左右窗格，完整视图提供两侧目标',async()=>{const f=await fixture();await act(async()=>{f.shell.panels.openBrowser('side',undefined,'https://example.test/');f.shell.panels.toggleFullView()});const id=f.shell.panels.current().side[0].id,items=await f.menu(id);expect(items.map(i=>i.textContent)).toContain(f.t('sidePanel.tabMenu.common.moveToRightPane'));expect(items.map(i=>i.textContent)).toContain(f.t('sidePanel.tabMenu.common.moveToLeftPane'));await act(async()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));f.shell.panels.move(id,'bottom')});await f.render(h(TabsBar,{surface:'bottom'}));const bottom=await f.menu(id);for(const key of ['moveToLeftPane','moveToRightPane'])expect(bottom.map(i=>i.textContent)).toContain(f.t('sidePanel.tabMenu.common.'+key));expect(bottom.map(i=>i.textContent)).not.toContain(f.t('sidePanel.tabMenu.common.moveToBottom'))})
it('完整视图的主视图标签在滚动轨道外，右键可移到分屏一侧；拖拽插入线按左右半区画', async () => {
  const f = await fixture()
  await act(async () => { f.shell.panels.openBrowser('side', undefined, 'https://example.test/a'); f.shell.panels.openBrowser('side', undefined, 'https://example.test/b'); f.shell.panels.toggleFullView() })
  const Icon = () => null
  await f.render(h(TabsBar, { surface: 'side', mainTab: { usage: 'session', mainTab: { title: 'Chat', icon: Icon } } }))
  const main = document.querySelector<HTMLElement>('[data-main-tab]')!
  expect(main.closest('[role=tablist]')).toBeNull()
  expect(document.querySelector('[role=tablist]')!.className).toContain('scrollbar-none')
  await act(async () => main.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  const left = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(i => i.textContent === f.t('sidePanel.tabMenu.common.moveToLeftPane'))!
  await act(async () => left.click())
  // 主视图摆到左侧，标签窗格在右侧分屏
  expect(f.shell.panels.store.getState().fullView).toBe(false)
  expect(f.shell.panels.store.getState().contentSide).toBe('right')
  const [a, b] = f.shell.panels.current().side
  await act(async () => f.shell.panels.beginDrag(a.id))
  const target = document.getElementById('panel-tab-' + b.id)!
  target.getBoundingClientRect = () => ({ left: 100, width: 100, right: 200, top: 0, bottom: 20, height: 20, x: 100, y: 0, toJSON() {} })
  const over = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent
  Object.assign(over, { clientX: 180, dataTransfer: { dropEffect: 'none', types: [] } })
  await act(async () => target.dispatchEvent(over))
  expect(target.classList.contains('drop-target-right')).toBe(true)
  await act(async () => f.shell.panels.endDrag())
  expect(target.classList.contains('drop-target-right')).toBe(false)
})
it('「＋」菜单依次是浏览器、侧聊、审阅、文件，带图标与快捷键，没有标签时不渲染', async () => {
  const f = await fixture()
  expect(document.querySelector('[data-side-panel-tab-add]')).toBeNull()
  await act(async () => f.shell.panels.openBrowser('side', undefined, 'https://example.test/a'))
  const add = document.querySelector<HTMLElement>('[data-side-panel-tab-add]')!
  await act(async () => add.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })))
  const items = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')]
  expect(items.map(label)).toEqual(['sidePanel.actions.browser', 'sidePanel.actions.sideChat', 'sidePanel.actions.review', 'sidePanel.actions.file'].map(k => f.t(k)))
  expect(items[0].querySelector('svg')).not.toBeNull()
  expect(items[0].querySelector('kbd')).not.toBeNull()
})
