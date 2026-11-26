// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Markdown, MarkdownView } from '@/components/react/chat/Markdown'
import { Tool } from '@/components/react/chat/Blocks'
import { renderFixture } from './helpers/react-render'
import type { ChatItem } from '@/types'
const REMOTE='https://example.com/a.png', TARGET='https://target.example/', IMAGE='https://img.example/a.png'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const dispose of cleanup.splice(0)) await dispose()})
async function fixture(){const f=await renderFixture();cleanup.push(f.dispose);return f}
const send:ChatItem={type:'dynamicToolCall',id:'send',namespace:'ftai_app',tool:'send_file',arguments:{paths:['/tmp/proof.pdf']},status:'completed',success:true,durationMs:1,contentItems:null}
it('远程工具图与正文链接使用相同确认端口，保留全文网址且不创建 img',async()=>{
  const f=await fixture();await f.render(h(Markdown,{source:`[正文](${REMOTE})`}));await act(async()=>f.el.querySelector<HTMLAnchorElement>('a')!.click());const baseline=f.services.content.links.resolve.mock.calls.at(-1);expect(baseline).toEqual([REMOTE,undefined]);f.app.content.close()
  await f.render(h(Tool,{item:{...send,namespace:'proof',tool:'remote',contentItems:[{type:'inputImage',imageUrl:REMOTE}]}}));await act(async()=>f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!.click())
  const link=f.el.querySelector<HTMLAnchorElement>('a[data-resource-href]')!;expect(link.textContent).toContain('图片：工具返回的图片');expect(link.title).toBe(REMOTE);expect(f.el.querySelector('img')).toBeNull()
  await act(async()=>link.click());expect(f.services.content.links.resolve.mock.calls).toEqual([baseline,baseline])
})
it('路径存在但不是普通文件时只显示灰色占位，不读取管道内容',async()=>{
  const f=await fixture();f.services.content.files.stat.mockResolvedValue({exists:true,isFile:false,isDirectory:false,sizeBytes:0});await f.render(h(Markdown,{source:'![pipe](/tmp/pipe.png)'}));expect(f.el.querySelector('img')).toBeNull();expect(f.el.textContent).toContain('图片无法显示：pipe');expect(f.services.content.files.read).not.toHaveBeenCalled()
})
it('系统动作与文件主体并列，Enter/Space 不冒泡激活预览',async()=>{
  const f=await fixture();f.services.content.files.stat.mockResolvedValue({exists:true,isFile:true,isDirectory:false,sizeBytes:2048});const preview=vi.spyOn(f.app.content,'previewFile').mockResolvedValue();await f.render(h(Tool,{item:send}));const card=f.el.querySelector('[data-send-file-card]')!, system=card.querySelector<HTMLButtonElement>('[data-send-file-action="open-system"]')!, reveal=card.querySelector<HTMLButtonElement>('[data-send-file-action="reveal"]')!
  expect(system.closest('button')).toBe(system);expect(system.parentElement!.closest('button')).toBeNull()
  for(const key of ['Enter',' ']){await act(async()=>{system.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));system.click()});await act(async()=>{reveal.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));reveal.click()})}
  expect(preview).not.toHaveBeenCalled();expect(f.services.content.links.open).toHaveBeenCalledTimes(2);expect(f.services.content.links.reveal).toHaveBeenCalledTimes(2)
})
it('两份相同图片内容的灯箱控制 id 各自独立，没有重复 React key 告警',async()=>{
  const f=await fixture(), error=vi.spyOn(console,'error').mockImplementation(()=>{});try{
    const item:ChatItem={...send,tool:'browser_screenshot',namespace:'ftai_browser',contentItems:[{type:'inputImage',imageUrl:'data:image/png;base64,AAAA'}]};await f.render(h('div',null,h(Tool,{item}),h(Tool,{item})))
    const triggers=[...f.el.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="dialog"]')];expect(triggers).toHaveLength(2);const ids:string[]=[]
    for(const trigger of triggers){await act(async()=>trigger.click());const dialog=document.querySelector<HTMLElement>('[role="dialog"]')!;ids.push(dialog.id);await act(async()=>dialog.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click())}
    expect(ids.every(Boolean)).toBe(true);expect(new Set(ids).size).toBe(2);expect(error.mock.calls.flat().map(String).filter(text=>/same key|unique.*key|duplicate keys/i.test(text))).toEqual([])
  }finally{error.mockRestore()}
})
it.each([Markdown,MarkdownView])('图片内嵌于链接时，悬停保留图片网址、点击交给外层链接（%#）',async Component=>{
  const f=await fixture();await f.render(h(Component,{source:`[![图](${IMAGE})](${TARGET})`}));const image=f.el.querySelector<HTMLElement>('.markdown-image-remote')!;expect(image.title).toBe(IMAGE)
  await act(async()=>image.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true})));expect(f.services.content.links.resolve).toHaveBeenCalledWith(TARGET,undefined)
})

it('SDK 正文撤销后迟到的链接解析不再打开确认层',async()=>{
  const f=await fixture();let finish!:(value:{kind:'url';value:string})=>void;f.services.content.links.resolve.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  await f.render(h(MarkdownView,{source:`[proof](${TARGET})`}));await act(async()=>f.el.querySelector<HTMLAnchorElement>('a')!.click());await f.render(null);await act(async()=>finish({kind:'url',value:TARGET}));expect(f.app.content.store.getState().target).toBeNull()
})
