// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest'
import {panelsFixture} from './helpers/react-panels'
const cleanup:(()=>void)[]=[]
afterEach(()=>{cleanup.splice(0).reverse().forEach(f=>f());vi.unstubAllGlobals();document.body.replaceChildren()})
async function restored(tabs:unknown[]){return panelsFixture(cleanup,{scopes:{'chat:a':{tabs,activeIndex:0}}})}
it.each([42,{origin:'https://user.example'},['https://user.example'],'','ftp://user.example','file:///Users/me/report.html','javascript:alert(1)','not a url'])('坏用户站点 %j 不影响标签恢复，也不自动重算授权站点',async bad=>{const f=await restored([{kind:'browser',id:'browser:abc123',url:'https://user.example/inbox',userSiteOrigin:bad},{kind:'browser',id:'browser:def456',url:'https://other.example/'}]);expect(f.panels.current().side.map(t=>t.id)).toEqual(['browser:abc123','browser:def456']);expect(f.app.browserRuntime.store.getState().tabs.get('browser:abc123')?.userSiteOrigin).toBeUndefined()})
