// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { expect, it } from 'vitest'
import { DraftChips } from '@/components/react/chat/DraftChips'
import { chatImageDrag } from '@/lib/chat-image-drag'
import { renderFixture } from './helpers/react-render'
import type { Session, SessionDraft } from '@/types'

it('待发送图片显式不可拖动，人工 dragstart 也不登记来源',async()=>{
  const f=await renderFixture(); chatImageDrag.take()
  try {
    f.services.content.files.stat.mockResolvedValue({exists:true,isFile:true,isDirectory:false,sizeBytes:1})
    f.services.content.files.read.mockResolvedValue({exists:true,isFile:true,isDirectory:false,text:null,mimeType:'image/png',base64:'AAAA',tooLarge:false,sizeBytes:1})
    const session={id:'s',projectId:null,title:'',createdAt:1,updatedAt:1,permissionMode:'request'} as Session
    const draft:SessionDraft={draftAttachments:[{id:'draft',kind:'image',name:'draft.png',path:'/tmp/draft.png',canonicalPath:'/tmp/draft.png',mimeType:'image/png',createdAt:1}]}
    f.app.workspace.drafts.store.setState({drafts:new Map([['s',draft]])})
    await f.render(h(DraftChips,{session})); const image=f.el.querySelector('img')!
    expect(image).not.toBeNull(); expect(image.draggable).toBe(false)
    const event=new Event('dragstart',{bubbles:true,cancelable:true}); Object.defineProperty(event,'dataTransfer',{value:{setData(){},getData(){return ''},types:[]}})
    await act(async()=>image.dispatchEvent(event)); expect(chatImageDrag.peek()).toBeNull()
  } finally { await f.dispose(); chatImageDrag.take() }
})
