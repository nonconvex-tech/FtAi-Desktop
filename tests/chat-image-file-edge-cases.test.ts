// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, it } from 'vitest'
import { MarkdownView } from '@/components/react/chat/Markdown'
import { renderFixture } from './helpers/react-render'
const TARGET='https://target.example/'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const dispose of cleanup.splice(0)) await dispose()})
async function fixture(){const f=await renderFixture();cleanup.push(f.dispose);return f}

it('SDK 正文撤销后迟到的链接解析不再打开确认层',async()=>{
  const f=await fixture();let finish!:(value:{kind:'url';value:string})=>void;f.services.content.links.resolve.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve}))
  await f.render(h(MarkdownView,{source:`[proof](${TARGET})`}));await act(async()=>f.el.querySelector<HTMLAnchorElement>('a')!.click());await f.render(null);await act(async()=>finish({kind:'url',value:TARGET}));expect(f.app.content.store.getState().target).toBeNull()
})
