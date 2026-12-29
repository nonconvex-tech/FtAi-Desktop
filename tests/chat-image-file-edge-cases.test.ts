// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { MarkdownView, PluginMarkdown } from '@/components/react/chat/Markdown'
import { renderFixture } from './helpers/react-render'
const TARGET='https://target.example/'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const dispose of cleanup.splice(0)) await dispose()})
async function fixture(){const f=await renderFixture();cleanup.push(f.dispose);return f}

it('SDK 正文撤销后迟到的链接解析不再打开确认层',async()=>{
  const f=await fixture();let finish!:(value:{kind:'url';value:string})=>void;f.services.content.links.resolve.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  await f.render(h(MarkdownView,{source:`[proof](${TARGET})`}));await act(async()=>f.el.querySelector<HTMLAnchorElement>('a')!.click());await f.render(null);await act(async()=>finish({kind:'url',value:TARGET}));expect(f.app.content.store.getState().target).toBeNull()
})

it('表格操作只有一方插件的正文能打开，生成中不响应；两种正文都不读本机图片',async()=>{
  const f=await fixture(),source='| a | b |\n|---|---|\n| 1 | 2 |\n\n![shot](/tmp/shot.png)',copy=()=>f.el.querySelector<HTMLElement>('[data-table-action="copy"]')
  await f.render(h(MarkdownView,{source}));expect(f.el.querySelector('table')).not.toBeNull();expect(copy()).toBeNull()
  await f.render(h(PluginMarkdown,{source}));expect(copy()).toBeNull()
  const copyTable=vi.spyOn(f.app.content,'copyTable').mockResolvedValue(undefined)
  await f.render(h(PluginMarkdown,{source,tableActions:true,streaming:true}));await act(async()=>copy()!.click());expect(copyTable).not.toHaveBeenCalled()
  await f.render(h(PluginMarkdown,{source,tableActions:true}));await act(async()=>copy()!.click());expect(copyTable).toHaveBeenCalledOnce()
  expect(f.el.querySelector('img')).toBeNull()
})

it('一方插件的正文先把链接交给调用方：返回 true 时应用不再处理，其余照常',async()=>{
  const f=await fixture(),request=vi.spyOn(f.app.content,'requestLink').mockResolvedValue(undefined),seen:string[]=[]
  const onLinkClick=(href:string)=>{seen.push(href);return !/^https?:/.test(href)||undefined}
  await f.render(h(PluginMarkdown,{source:`[file](/tmp/a.txt) [web](${TARGET})`,onLinkClick}))
  const [file,web]=f.el.querySelectorAll<HTMLAnchorElement>('a')
  await act(async()=>file!.click());expect(seen).toEqual(['/tmp/a.txt']);expect(request).not.toHaveBeenCalled()
  await act(async()=>web!.click());expect(seen).toEqual(['/tmp/a.txt',TARGET]);expect(request.mock.calls.map(([href])=>href)).toEqual([TARGET])
})
