// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Tool } from '@/components/react/chat/Blocks'
import { Message } from '@/components/react/chat/Message'
import { chatImageDrag, FTAI_IMAGE_DRAG_TYPE } from '@/lib/chat-image-drag'
import { renderFixture } from './helpers/react-render'
import type { ChatItem, Message as ChatMessage } from '@/types'
const DATA = 'data:image/png;base64,iVBORw0KGgo='
const FILE = '/Users/demo/attachments/photo.png'
const cleanup: (()=>Promise<void>)[] = []
beforeEach(()=>chatImageDrag.take())
afterEach(async()=>{ for (const dispose of cleanup.splice(0)) await dispose(); chatImageDrag.take() })
function imageDataTransfer() {
  const values = new Map<string,string>()
  return { effectAllowed:'uninitialized',setData:(key:string,value:string)=>{values.set(key,value)},getData:(key:string)=>values.get(key)??'',get types(){return [...values.keys()]} }
}
function drag(image: Element, type: 'dragstart'|'dragend') { const data = imageDataTransfer(), event = new Event(type,{bubbles:true,cancelable:true}); Object.defineProperty(event,'dataTransfer',{value:data}); image.dispatchEvent(event); return data }
async function fixture(kind: 'screenshot'|'attachment'|'read'|'dynamicImage') {
  const f = await renderFixture(); cleanup.push(f.dispose)
  f.services.content.files.stat.mockResolvedValue({exists:true,isFile:true,isDirectory:false,sizeBytes:1})
  f.services.content.files.read.mockResolvedValue({exists:true,isFile:true,isDirectory:false,text:null,base64:'iVBORw0KGgo=',mimeType:'image/png',tooLarge:false,sizeBytes:1})
  if (kind==='attachment') {
    const message: ChatMessage = {id:'u',sessionId:'s',role:'user',content:'',status:'done',createdAt:1,attachments:[{id:'image',kind:'image',name:'photo.png',path:FILE,canonicalPath:FILE,mimeType:'image/png',createdAt:1}]}
    await f.render(h(Message,{entry:{message,turnHistory:[],turnContinues:false,turnProgressAnchor:false}}))
  } else {
    const item: ChatItem = kind==='screenshot' ? {type:'dynamicToolCall',id:'shot',namespace:'ftai_browser',tool:'browser_screenshot',arguments:{},status:'completed',success:true,durationMs:1,contentItems:[{type:'inputImage',imageUrl:DATA}]}
      : kind==='dynamicImage' ? {type:'dynamicToolCall',id:'dyn',namespace:'custom',tool:'render_chart',arguments:{},status:'completed',success:true,durationMs:1,contentItems:[{type:'inputImage',imageUrl:DATA}]}
      : {type:'toolCall',id:'read',tool:'read',arguments:{path:'assets/chart.png',type:'image'},status:'completed',output:null,error:null,durationMs:1}
    await f.render(h(Tool,{item,cwd:'/Users/demo/project'}))
    if (kind==='read'||kind==='dynamicImage') await act(async()=>f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!.click())
  }
  expect(f.el.querySelector('img')).not.toBeNull()
  return f
}
describe.each(['screenshot','attachment','read','dynamicImage'] as const)('%s 图片拖拽', kind=>{
  it('只写一次性编号，来源保留 data URL 或解析后的原路径',async()=>{
    const f = await fixture(kind), image = f.el.querySelector('img')!
    const transfer = drag(image,'dragstart'), active = chatImageDrag.peek()
    expect(transfer.getData(FTAI_IMAGE_DRAG_TYPE)).toBe(active?.dragId)
    expect(active?.source).toEqual(kind==='screenshot'||kind==='dynamicImage' ? {kind:'dataUrl',dataUrl:DATA} : {kind:'path',path:kind==='attachment'?FILE:'/Users/demo/project/assets/chart.png'})
    expect(transfer.getData(FTAI_IMAGE_DRAG_TYPE)).not.toContain('/Users/')
  })
  it('结束或取消拖拽即作废来源，不能重放',async()=>{
    const f = await fixture(kind), image = f.el.querySelector('img')!; drag(image,'dragstart'); drag(image,'dragend'); expect(chatImageDrag.peek()).toBeNull()
  })
})
