import {afterEach,expect,it,vi} from 'vitest'
import {genId} from '@/lib/utils'
import {panelsFixture} from './helpers/react-panels'
const cleanup:(()=>void)[]=[]
afterEach(()=>{cleanup.splice(0).reverse().forEach(f=>f());vi.unstubAllGlobals()})
async function restore(tabs:unknown[]){return panelsFixture(cleanup,{scopes:{'chat:a':{tabs,activeIndex:0}}})}
it('生成的浏览器 id 跨重启复用',async()=>{const ids=Array.from({length:20},()=>genId('browser:'));const f=await restore(ids.map(id=>({kind:'browser',id,url:'https://example.test/'})));expect(f.panels.current().side.map(t=>t.id)).toEqual(ids)})
it.each(['file-tab:1','browser:','browser:ABC123','browser:has space','browser:'+'a'.repeat(17),undefined,null,123,''])('拒绝畸形浏览器 id %s 并分配合法 id',async id=>{const f=await restore([{kind:'browser',id,url:'https://example.test/'}]);const actual=f.panels.current().side[0].id;expect(actual).not.toBe(id);expect(actual).toMatch(/^browser:[a-z0-9]{1,16}$/)})
it('同一快照中的重复 id 重新分配且不碰撞，其他合法 id 保留',async()=>{const f=await restore(['browser:abc123','browser:abc123','BROKEN',undefined].map(id=>({kind:'browser',id,url:'https://example.test/'})));const ids=f.panels.current().side.map(t=>t.id);expect(ids[0]).toBe('browser:abc123');expect(new Set(ids).size).toBe(4);expect(ids.every(id=>/^browser:[a-z0-9]{1,16}$/.test(id))).toBe(true)})
it('文件标签重分配 id',async()=>{const f=await restore([{kind:'file',id:'file-tab:999',path:'/repo/a.ts'}]);expect(f.panels.current().side[0]).toMatchObject({kind:'file',path:'/repo/a.ts'});expect(f.panels.current().side[0].id).not.toBe('file-tab:999')})
