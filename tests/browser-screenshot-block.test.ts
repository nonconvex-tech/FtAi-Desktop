// @vitest-environment jsdom
import {act,createElement as h} from 'react'
import {afterEach,expect,it,vi} from 'vitest'
import {Tool,Blocks} from '@/components/react/chat/Blocks'
import {Message} from '@/components/react/chat/Message'
import type {ChatBlock,ChatItem,Message as ChatMessage} from '@/types'
import {browserScreenshotAttachmentUrl} from '@/lib/chat-browser-activity'
import {renderFixture,settleRender} from './helpers/react-render'
import {deferred} from './helpers/react-application'
const dataA='data:image/png;base64,AAAA',dataB='data:image/png;base64,BBBB',cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const f of cleanup.splice(0))await f();vi.unstubAllGlobals();document.body.replaceChildren()})
function item(url=dataA,title?:string,id='call-1'):ChatItem{return {type:'dynamicToolCall',id,namespace:'ftai_browser',tool:'browser_screenshot',arguments:title?{display_title:title}:{},status:'completed',success:true,contentItems:[{type:'inputImage',imageUrl:url}],durationMs:1} as ChatItem}
async function fixture(){const f=await renderFixture();cleanup.push(f.dispose);return f}

it('截图工具行收起时右侧显示缩略图且点击直开灯箱不展开行；展开行后隐藏小缩略图并显示详情大图',async()=>{
  const f=await fixture()
  await f.render(h(Tool,{item:item()}))
  const toggle=f.el.querySelector<HTMLButtonElement>('.transcript-row-button[aria-expanded=false]')!
  expect(toggle.textContent).toBe(f.app.foundation.messages.t('chat.browserScreenshot.label'))
  expect(f.el.querySelector('.transcript-item-details')).toBeNull()
  const thumb=f.el.querySelector<HTMLImageElement>('.transcript-thumbs img')!
  expect(thumb.src).toBe(dataA)
  await act(async()=>thumb.closest('button')!.click())
  expect(document.querySelector('[role=dialog]')).not.toBeNull()
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  const download=[...document.querySelectorAll<HTMLButtonElement>('button')].find(b=>b.getAttribute('aria-label')===f.app.foundation.messages.t('common.lightbox.download'))!
  await act(async()=>download.click())
  expect(f.services.content.attachments.downloadImageDataUrl).toHaveBeenCalledWith(dataA,'screenshot')
  await act(async()=>document.querySelector<HTMLElement>('[role=dialog] [data-lightbox-backdrop]')!.click())
  expect(document.querySelector('[role=dialog]')).toBeNull()
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  await act(async()=>toggle.click())
  expect(f.el.querySelector('.transcript-thumbs')).toBeNull()
  expect(f.el.querySelector<HTMLImageElement>('.transcript-item-details img')?.src).toBe(dataA)
})

it('完成态消息把多次截图折进轨迹：整轮折叠头不展示缩略图，展开后收起的活动组头与步骤行逐级下移并排缩略图，正文前不漏截图大图',async()=>{
  const f=await fixture()
  const shot1=item(dataA,'查看登录弹窗','shot-1'),shot2=item(dataB,'查看登录页当前状态','shot-2')
  const message:ChatMessage={id:'m1',sessionId:'s1',role:'assistant',content:'',status:'done',createdAt:1000,endedAt:5000,blocks:[{type:'tool',item:shot1},{type:'tool',item:shot2},{type:'text',text:'最终报告正文',itemId:'ans',phase:'final_answer'}]}
  await f.render(h(Message,{entry:{message,turnHistory:[],turnContinues:false,turnProgressAnchor:false}}))
  expect(f.el.querySelector('.chat-turn-divider')).not.toBeNull()
  expect(f.el.textContent).not.toContain('查看登录弹窗')
  expect(f.el.textContent).toContain('最终报告正文')
  // 1) 整轮折叠态：「用时 / 已处理」行保持纯文字头，不展示缩略图（隐藏区里的活动组不作为可见缩略图出现在头部）
  expect(f.el.querySelector('button.chat-turn-header')?.parentElement?.querySelector('.transcript-thumbs')).toBeNull()
  // 2) 展开整轮：收起的活动组头右侧并排展示两张缩略图
  await act(async()=>f.el.querySelector<HTMLButtonElement>('.chat-turn-header')!.click())
  const group=f.el.querySelector('[data-activity-group]')!
  expect([...group.querySelectorAll<HTMLImageElement>(':scope > .transcript-thumbs img')].map(img=>img.src)).toEqual([dataA,dataB])
  expect(f.el.querySelectorAll('.transcript-thumbs img')).toHaveLength(2)
  // 3) 展开活动组：组头缩略图收起，下移到两条截图步骤行右侧
  await act(async()=>group.querySelector<HTMLButtonElement>(':scope > button')!.click())
  expect(f.el.textContent).toContain('查看登录弹窗')
  expect(f.el.textContent).toContain('查看登录页当前状态')
  expect(group.querySelector(':scope > .transcript-thumbs')).toBeNull()
  expect([...group.querySelectorAll<HTMLImageElement>('[data-tool-id] .transcript-thumbs img')].map(img=>img.src)).toEqual([dataA,dataB])
})

it('轨迹缩略图悬停 300ms 后在上方浮出预览卡与说明，点开灯箱时收起；键盘聚焦不弹预览，灯箱底栏写同一说明',async()=>{
  const f=await fixture(),wait=()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,350))})
  await f.render(h(Tool,{item:item()}))
  const button=f.el.querySelector<HTMLButtonElement>('.transcript-thumbs button')!,alt=f.app.foundation.messages.t('chat.browserScreenshot.alt')
  expect(button.className).toContain('image-zoom-in')
  await act(async()=>button.focus());await wait()
  expect(document.querySelector('.image-peek')).toBeNull()
  await act(async()=>{button.dispatchEvent(new MouseEvent('pointerover',{bubbles:true}))});await wait()
  const peek=document.querySelector('.image-peek')!
  expect(peek.querySelector('img')?.getAttribute('src')).toBe(dataA)
  expect(peek.textContent).toBe(alt)
  await act(async()=>button.click())
  expect(document.querySelector('.image-peek')).toBeNull()
  expect(document.querySelector('[role=dialog] h2')?.textContent).toBe(alt)
})

it('宿主截图附件读取完成前不占位、不伪造图片，读取完成后显示缩略图',async()=>{
  const f=await fixture(),read=deferred<string>()
  f.services.content.chat.readImageAttachment.mockReturnValue(read.promise)
  await f.render(h(Tool,{item:item(browserScreenshotAttachmentUrl('session-1','att-1'))}))
  expect(f.services.content.chat.readImageAttachment).toHaveBeenCalledWith('session-1','att-1')
  expect(f.el.querySelector('img')).toBeNull()
  await act(async()=>read.resolve(dataA))
  expect(f.el.querySelector<HTMLImageElement>('.transcript-thumbs img')?.src).toBe(dataA)
})

it('有标题时展开详情同时展示文字结果与截图；超过 4 张图时单行最多显示 4 张并标 +N，灯箱保留全部图片',async()=>{
  const f=await fixture(),titled=item(dataA,'当前画面') as Extract<ChatItem,{type:'dynamicToolCall'}>
  await f.render(h(Tool,{item:{...titled,contentItems:[{type:'inputText',text:'{"status":"ok","path":"/tmp/screenshot.png"}'},...titled.contentItems!]}}))
  const toggle=f.el.querySelector<HTMLButtonElement>('[aria-expanded=false]')!
  expect(toggle.textContent).toContain('当前画面')
  await act(async()=>toggle.click())
  const details=f.el.querySelector('.transcript-item-details')!
  expect(details.textContent).toContain('/tmp/screenshot.png')
  expect(details.querySelector('img')?.getAttribute('src')).toBe(dataA)
  await f.render(h(Tool,{item:{...titled,contentItems:[]}}))
  expect(f.el.querySelector('.transcript-row-button')).toBeNull()
  expect(f.el.querySelector('.transcript-row-static')?.textContent).toContain('当前画面')

  const blocks:ChatBlock[]=Array.from({length:6},(_,i)=>({type:'tool',item:item(`data:image/png;base64,IMG${i}`,`第 ${i+1} 张`,`shot-${i}`)}))
  await f.render(h(Blocks,{blocks}))
  const thumbs=[...f.el.querySelectorAll<HTMLButtonElement>('[data-activity-group] > .transcript-thumbs .transcript-thumb')]
  expect(thumbs).toHaveLength(4)
  expect(thumbs[3]?.querySelector('.transcript-thumb-more')?.textContent).toBe('+2')
  await act(async()=>thumbs[3]!.click())
  expect(document.querySelector('[role=dialog]')?.textContent).toContain('第 4 项，共 6 项')
})

it('无标题截图不并入无标题浏览器子组但一起参与活动分组；远程地址不进img也不触发外链解析',async()=>{
  const f=await fixture()
  await f.render(h(Blocks,{blocks:[{type:'tool',item:{...item(),id:'click',tool:'browser_click',arguments:{tabId:'browser:a'},contentItems:null} as ChatItem},{type:'tool',item:item()}]}))
  const group=f.el.querySelector('[data-activity-group]')!
  expect(group.querySelectorAll(':scope > .transcript-thumbs img')).toHaveLength(1)
  await act(async()=>group.querySelector<HTMLButtonElement>(':scope > button')!.click())
  expect(group.querySelectorAll('.transcript-detail-list .transcript-group-row')).toHaveLength(1)
  expect(group.querySelectorAll('.transcript-detail-list .transcript-item-row')).toHaveLength(1)
  await f.render(h(Tool,{item:item('https://example.invalid/image.png')}))
  await settleRender()
  expect(f.el.querySelector('.transcript-row-button')).toBeNull()
  expect(f.el.querySelector('img')).toBeNull()
  expect(f.services.content.links.resolve).not.toHaveBeenCalled()
})
