// @vitest-environment jsdom
import { createElement as h, createRef } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { Message } from '@/components/react/chat/Message'
import { FilePanel } from '@/components/react/panels/FilePanel'
import { ReviewFileBody } from '@/components/react/panels/ReviewFileBody'
import { SkillDetail } from '@/components/react/capabilities/Details'
import { normalizeChangeViewOptions } from '@/lib/change-view-options'
import { createCommentDrafts } from '@/stores/react/comment-drafts'
import { createReview } from '@/stores/react/review'
import type { Message as ChatMessage } from '@/types'
import { renderFixture, settleRender } from './helpers/react-render'
import { applicationFixture, hostSession } from './helpers/react-application'
import { capabilitiesFixture, testSkill } from './helpers/react-capabilities'
import { workbenchFixture } from './helpers/react-workbench'
vi.mock('@/components/react/panels/DocumentPreview',()=>({DocumentPreview:()=>null}))
const REMOTE='https://cdn.example/guard.png', MARKDOWN=`![公告图](${REMOTE})`
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const dispose of cleanup.splice(0)) await dispose()})
const message=(changes:Partial<ChatMessage>={}):ChatMessage=>({id:'m',sessionId:'a',role:'user',content:MARKDOWN,status:'done',createdAt:1,...changes})
const entry=(message:ChatMessage)=>({message,turnContinues:false})
async function fixture(){const f=await renderFixture();cleanup.push(f.dispose);return f}
it('用户消息的网络图片继续按可信正文内联',async()=>{
  const f=await fixture();await f.render(h(Message,{entry:entry(message())}));expect(f.el.querySelector(`img[src="${REMOTE}"]`)).not.toBeNull()
})
it('用户 Skill 正文保留网络图',async()=>{
  const ports=capabilitiesFixture();ports.capabilities.skills.readDocument.mockResolvedValue(MARKDOWN)
  const f=await renderFixture(ports);cleanup.push(f.dispose);await f.render(h(SkillDetail,{skill:testSkill()}));expect(f.el.querySelector(`img[src="${REMOTE}"]`)).not.toBeNull()
})
it('用户文件预览保留网络图，普通文件仍经生产 workbench 读取',async()=>{
  const w=workbenchFixture(), scenario={...w,services:{...w.services,workbench:w.workbench}}
  w.mocks.files.read.mockResolvedValue({exists:true,isFile:true,isDirectory:false,text:MARKDOWN,base64:null,mimeType:'text/markdown',tooLarge:false,sizeBytes:1})
  const f=await renderFixture(scenario);cleanup.push(f.dispose)
  f.events.sessions.emit({ready:true,sessions:[hostSession('a',{cwd:'/Users/demo/work'})],sideChats:[]});f.app.workspace.selectSession('a')
  await f.render(h(FilePanel,{tab:{id:'file:a',kind:'file',ownerId:'a',path:'/Users/demo/work/readme.md'},visible:true}))
  expect(f.el.querySelector(`img[src="${REMOTE}"]`)).not.toBeNull()
})
it('审阅的 Markdown 富预览保留用户文件网络图',async()=>{
  const f=await fixture(), side=(text:string)=>({exists:true,text,base64:null,mimeType:null,tooLarge:false})
  const git={probe:async()=>({available:true,canInitialize:false,repoRoot:'/Users/demo/work',watchPaths:[],reason:null,reasonCode:null}),comparisonStatusPage:async()=>({repoRoot:'/Users/demo/work',branch:'main',reference:'HEAD',message:null,changes:[{path:'readme.md',oldPath:null,status:'M'}],total:1,nextOffset:null}),comparisonDiff:async()=>'',fileVersions:async()=>({old:side(''),new:side(MARKDOWN)})}
  const review=createReview({git:git as never,changes:{} as never,watch:{watch:async()=>()=>{}} as never},{cwd:'/Users/demo/work',scope:'uncommitted'},createCommentDrafts().within(''),{showWhitespace:false})
  review.setVisible(true);await settleRender()
  await f.render(h(ReviewFileBody,{entry:review.store.getState().entries[0]!,review,ownerId:'a',scroller:createRef<HTMLElement>(),visible:true,options:normalizeChangeViewOptions(null),searchQuery:''}));await settleRender()
  expect(f.el.querySelector(`img[src="${REMOTE}"]`)).not.toBeNull();review.setVisible(false)
})
it('历史消息相对图片按所属会话 cwd，不能读取前台另一个会话目录',async()=>{
  const f=await fixture();f.events.sessions.emit({ready:true,sessions:[hostSession('a',{cwd:'/Users/demo/history'}),hostSession('b',{cwd:'/Users/demo/current'})],sideChats:[]});f.app.workspace.selectSession('b')
  f.services.content.files.stat.mockResolvedValue({exists:true,isFile:true,isDirectory:false,sizeBytes:1});f.services.content.files.read.mockResolvedValue({exists:true,isFile:true,isDirectory:false,text:null,base64:'AAAA',mimeType:'image/png',tooLarge:false,sizeBytes:1})
  await f.render(h(Message,{entry:entry(message({role:'assistant',content:'![历史图](shots/a.png)'}))}))
  expect(f.services.content.files.read).toHaveBeenCalledWith('/Users/demo/history/shots/a.png');expect(f.services.content.files.read).not.toHaveBeenCalledWith('/Users/demo/current/shots/a.png');expect(f.el.querySelector('img')?.src).toBe('data:image/png;base64,AAAA')
})
