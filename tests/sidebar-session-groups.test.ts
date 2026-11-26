// @vitest-environment jsdom
import {act,createElement as h} from 'react'
import {afterEach,expect,it,vi} from 'vitest'
import {Sidebar} from '@/components/react/sidebar/Sidebar'
import {renderFixture} from './helpers/react-render'
import {hostSession} from './helpers/react-application'
import type {FeatureDefinition,FeatureSessionGroup} from '@ftai/plugin-sdk/features'
const cleanup:(()=>Promise<void>)[]=[]
afterEach(async()=>{for(const f of cleanup.splice(0))await f();vi.unstubAllGlobals();document.body.replaceChildren()})
function feature(id:string,groups:Record<string,FeatureSessionGroup>):FeatureDefinition{return {id,name:()=>id,description:()=>'',sessionGroups:{load:async()=>{},groupOf:s=>groups[s.split('-')[0]]??null,orderSessions:(_id,s)=>[...s].reverse(),defaultOpen:()=>true,row:({groupId})=>h('button',{'data-proof-group':id+':'+groupId},groupId)}}}
async function fixture(ids:string[],definitions:FeatureDefinition[]){const f=await renderFixture();cleanup.push(f.dispose);f.events.projects.emit({ready:true,projects:[{id:'repo',name:'Repo',folderPath:'/repo',createdAt:1,updatedAt:1}]});f.events.sessions.emit({ready:true,sessions:ids.map(id=>hostSession(id,{title:id,projectId:'repo'})),sideChats:[]});for(const definition of definitions)await act(async()=>f.registry.register(definition));await f.render(h(Sidebar,{application:f.app,shell:f.shell}));return {...f,groups:()=>[...f.el.querySelectorAll<HTMLElement>('[data-proof-group]')].map(row=>[row.dataset.proofGroup,[...row.parentElement!.parentElement!.querySelectorAll<HTMLElement>('[data-session-row]')].map(n=>n.dataset.sessionRow)])}}
it('组按新到旧，组内由功能排序，散落会话保持目录顺序',async()=>{const f=await fixture(['old-a','x','new-a','old-b','y','new-b'],[feature('probe',{old:{id:'g1',createdAt:1},new:{id:'g2',createdAt:2}})]);expect(f.groups()).toEqual([['probe:g2',['new-b','new-a']],['probe:g1',['old-b','old-a']]]);const loose=[...f.el.querySelectorAll<HTMLElement>('[data-session-row]')].filter(n=>['x','y'].includes(n.dataset.sessionRow!));expect(loose.map(n=>n.dataset.sessionRow)).toEqual(['x','y'])})
it('多功能认领取清单首项，同名组不合并',async()=>{const f=await fixture(['a-1','b-1'],[feature('first',{a:{id:'g1',createdAt:1}}),feature('second',{a:{id:'g9',createdAt:9},b:{id:'g1',createdAt:2}})]);expect(f.groups()).toEqual([['second:g1',['b-1']],['first:g1',['a-1']]])})
