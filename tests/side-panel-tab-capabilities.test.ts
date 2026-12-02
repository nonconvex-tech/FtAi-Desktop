// @vitest-environment jsdom
import {act,createElement as h} from 'react'
import {afterEach,expect,it,vi} from 'vitest'
import {TabsBar} from '@/components/react/panels/TabsBar'
import {workbenchFixture} from './helpers/react-workbench'
import {renderFixture} from './helpers/react-render'
import {hostSession} from './helpers/react-application'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const f of cleanup.splice(0))await f();vi.unstubAllGlobals();document.body.replaceChildren()})
async function fixture(){const ports=workbenchFixture(),f=await renderFixture({...ports,services:{...ports.services,workbench:ports.workbench}});cleanup.push(f.dispose);f.events.sessions.emit({ready:true,sessions:[hostSession('a',{cwd:'/repo'})],sideChats:[]});f.app.workspace.selectSession('a');f.shell.panels.setSize(1000,800);await f.render(h(TabsBar,{surface:'side'}));const menu=async(id:string,key='ContextMenu',shiftKey=false)=>{await act(async()=>document.getElementById('panel-tab-'+id)!.dispatchEvent(new KeyboardEvent('keydown',{key,shiftKey,bubbles:true})));return [...document.querySelectorAll<HTMLElement>('[role^=menuitem]')]};return {...f,ports,menu,t:f.app.foundation.messages.t}}
it('底部标签可移回左右窗格，完整视图提供两侧目标',async()=>{const f=await fixture();await act(async()=>{f.shell.panels.openBrowser('side',undefined,'https://example.test/');f.shell.panels.toggleFullView()});const id=f.shell.panels.current().side[0].id,items=await f.menu(id);expect(items.map(i=>i.textContent)).toContain(f.t('sidePanel.tabMenu.common.moveToRightPane'));expect(items.map(i=>i.textContent)).toContain(f.t('sidePanel.tabMenu.common.moveToLeftPane'));await act(async()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));f.shell.panels.move(id,'bottom')});await f.render(h(TabsBar,{surface:'bottom'}));const bottom=await f.menu(id);for(const key of ['moveToLeftPane','moveToRightPane'])expect(bottom.map(i=>i.textContent)).toContain(f.t('sidePanel.tabMenu.common.'+key));expect(bottom.map(i=>i.textContent)).not.toContain(f.t('sidePanel.tabMenu.common.moveToBottom'))})
