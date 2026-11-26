// @vitest-environment jsdom
import {act,createElement as h} from 'react'
import {afterEach,expect,it,vi} from 'vitest'
import {DropdownMenu,DropdownMenuTrigger,DropdownMenuContent,DropdownMenuItem} from '@/components/react/ui/DropdownMenu'
import {ContextMenu,ContextMenuTrigger,ContextMenuContent,ContextMenuItem} from '@/components/react/ui/ContextMenu'
import {Select} from '@/components/react/ui/Select'
import {renderFixture} from './helpers/react-render'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const f of cleanup.splice(0))await f();vi.unstubAllGlobals();document.body.replaceChildren()})
it('公共下拉菜单的真实节点保留288px与可用高度的较小值、内部滚动及属性转发',async()=>{const f=await renderFixture();cleanup.push(f.dispose);const key=vi.fn();await f.render(h(DropdownMenu,{defaultOpen:true},h(DropdownMenuTrigger,null,'open'),h(DropdownMenuContent,{'data-proof':'forwarded',onKeyDown:key},h(DropdownMenuItem,null,'item'))));const menu=document.querySelector<HTMLElement>('[role=menu]')!;expect(menu.dataset.proof).toBe('forwarded');expect(menu.className).toContain('max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))]');expect(menu.classList.contains('overflow-y-auto')).toBe(true);expect(menu.classList.contains('overscroll-contain')).toBe(true);await act(async()=>menu.dispatchEvent(new KeyboardEvent('keydown',{key:'x',bubbles:true})));expect(key).toHaveBeenCalledOnce()})
it('右键菜单同样限制高度和滚动，下拉选择转发属性并显示默认值',async()=>{const f=await renderFixture();cleanup.push(f.dispose);await f.render(h(ContextMenu,null,h(ContextMenuTrigger,{'data-open':true},'open'),h(ContextMenuContent,{'data-proof':'context'},h(ContextMenuItem,null,'item'))));await act(async()=>{f.el.querySelector('[data-open]')!.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:10,clientY:10}));await new Promise(requestAnimationFrame)});const menu=document.querySelector<HTMLElement>('[role=menu]')!;expect(menu.className).toContain('max-h-[min(18rem,var(--radix-context-menu-content-available-height))]');expect(menu.classList.contains('overscroll-contain')).toBe(true);await f.render(h(Select,{'aria-label':'choice',options:[{value:'a',label:'A'},{value:'b',label:'B'}],defaultValue:'b'}));const select=f.el.querySelector<HTMLButtonElement>('[role=combobox]')!;expect(select.textContent).toBe('B');expect(select.getAttribute('aria-label')).toBe('choice')})
it('右键菜单推迟一帧打开、关闭即时，卸载时取消还没执行的打开',async()=>{
  const frames=new Map<number,FrameRequestCallback>()
  let nextFrame=0
  vi.stubGlobal('requestAnimationFrame',(cb:FrameRequestCallback)=>{frames.set(++nextFrame,cb);return nextFrame})
  vi.stubGlobal('cancelAnimationFrame',(id:number)=>{frames.delete(id)})
  const flushFrame=()=>act(async()=>{const pending=[...frames.values()];frames.clear();for(const cb of pending)cb(performance.now())})
  const f=await renderFixture();cleanup.push(f.dispose)
  const change=vi.fn()
  const menu=()=>document.querySelector<HTMLElement>('[role=menu]')
  const right=()=>act(async()=>{f.el.querySelector('[data-open]')!.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:40,clientY:30}))})
  await f.render(h(ContextMenu,{onOpenChange:change},h(ContextMenuTrigger,{'data-open':true},'open'),h(ContextMenuContent,null,h(ContextMenuItem,null,'item'))))
  // 同一帧里还没打开：内容要等锚点换到点击处之后才挂载。
  await right();expect(menu()).toBeNull();expect(change).not.toHaveBeenCalled()
  await flushFrame();expect(menu()).not.toBeNull();expect(change).toHaveBeenLastCalledWith(true)
  // 关闭不等帧。
  await act(async()=>{menu()!.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))});expect(change).toHaveBeenLastCalledWith(false);expect(menu()).toBeNull()
  // 右键后同一帧内卸载：等待中的打开被取消，不再回调。
  change.mockClear();await right();await f.render(h('div'));await flushFrame()
  expect(change).not.toHaveBeenCalled()
})
