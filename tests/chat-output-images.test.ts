// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it } from 'vitest'
import { Tool, Blocks } from '@/components/react/chat/Blocks'
import { Outputs } from '@/components/react/chat/Outputs'
import { Message } from '@/components/react/chat/Message'
import { renderFixture } from './helpers/react-render'
import type { Message as ChatMessage, ChatBlock, ChatItem } from '@/types'
const REMOTE='https://evil.example/track.png', MARKDOWN=`![泄露内容](${REMOTE})`
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const dispose of cleanup.splice(0)) await dispose()})
async function fixture(){const f=await renderFixture();cleanup.push(f.dispose);return f}
it('助手 blocks 正文网络图转换成待确认链接',async()=>{
  const f=await fixture();await f.render(h(Blocks,{blocks:[{type:'text',text:MARKDOWN}]}));expect(f.el.querySelector('img')).toBeNull();expect(f.el.textContent).toContain('图片：泄露内容')
})
it('思考过程和展开后的纯思考轨迹同样按模型输出处理',async()=>{
  const f=await fixture();const block:ChatBlock={type:'reasoning',text:MARKDOWN,startedAt:1,endedAt:2}
  await f.render(h(Blocks,{blocks:[block]}));await act(async()=>f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!.click());expect(f.el.querySelector('img')).toBeNull();expect(f.el.textContent).toContain('图片：泄露内容')
  f.app.workspace.store.setState({showReasoning:true})
  const message:ChatMessage={id:'m',sessionId:'a',role:'assistant',content:'',blocks:[block],status:'done',createdAt:1,endedAt:2}
  await f.render(h(Message,{entry:{message,turnHistory:[],turnContinues:false,turnProgressAnchor:false}}))
  const toggle=f.el.querySelector<HTMLButtonElement>('.chat-turn-header');if(toggle) await act(async()=>toggle.click());const reasoning=f.el.querySelector<HTMLButtonElement>('.transcript-row-button[aria-expanded]');if(reasoning) await act(async()=>reasoning.click())
  expect(f.el.querySelector('img')).toBeNull();expect(f.el.textContent).toContain('图片：泄露内容')
})
it('报告正文也不渲染模型网络图片',async()=>{
  const f=await fixture();const message:ChatMessage={id:'m',sessionId:'a',role:'assistant',content:'',status:'done',createdAt:1,report:{title:'proof',markdown:MARKDOWN}}
  await f.render(h(Outputs,{message,history:[]}));expect(f.el.querySelector('img')).toBeNull();expect(f.el.textContent).toContain('图片：泄露内容')
})
it('动态工具返回的网络缩略图变成图片链接，不发图片读取',async()=>{
  const f=await fixture();const item:ChatItem={type:'dynamicToolCall',id:'tool',namespace:'proof',tool:'remote',arguments:{},status:'completed',success:true,durationMs:1,contentItems:[{type:'inputImage',imageUrl:REMOTE}]}
  await f.render(h(Tool,{item}));await act(async()=>f.el.querySelector<HTMLButtonElement>('.transcript-row-button')!.click())
  expect(f.el.querySelector('img')).toBeNull();expect(f.el.textContent).toContain('图片：工具返回的图片');expect(f.services.content.files.read).not.toHaveBeenCalled()
})
