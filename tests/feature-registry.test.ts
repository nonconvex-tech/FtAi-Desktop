// @vitest-environment jsdom
import { act, createElement as h } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { composerSessionOf } from '@/lib/composer-session'
import { FeatureSlot } from '@/components/react/FeatureSlot'
import { FeatureComposerToolbar, FeatureChatOverlay } from '@/components/react/chat/FeatureComposer'
import { SendStatus } from '@/components/react/chat/SendControls'
import { renderFixture } from './helpers/react-render'
import { hostSession } from './helpers/react-application'
import { featureMeta, viewFeature } from './helpers/view-feature'
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })
async function fixture() { const f = await renderFixture(); cleanup.push(f.dispose); return f }
test('一级视图插槽只渲染已声明视图，普通功能不能借入口打开', async () => {
  const f = await fixture(), component = () => h('span', { 'data-feature-view': true }, 'Watchlist')
  f.registry.register(viewFeature('watchlist', {component})); f.registry.register(featureMeta('announcement'))
  await f.render(h(FeatureSlot,{host:f.features,kind:'view'}))
  expect(f.el.querySelectorAll('[data-feature-view]')).toHaveLength(1)
  expect(f.features.openView('watchlist')).toBe(true); expect(f.features.openView('announcement')).toBe(false); expect(f.features.openView('missing')).toBe(false)
})
test('命令 key 按功能隔离，不可用的命令不执行', async () => {
  const f = await fixture(), sendA = vi.fn(), sendB = vi.fn(); let signedIn = false
  f.registry.register({...featureMeta('a'),commands:[{id:'send',label:()=>'A',run:sendA,available:()=>signedIn}]})
  f.registry.register({...featureMeta('b'),commands:[{id:'send',label:()=>'B',run:sendB}]})
  expect(f.registry.store.getState().commands.map(command=>command.key)).toEqual(['feature:a:send','feature:b:send'])
  f.app.foundation.keybindings.run('feature:a:send'); expect(sendA).not.toHaveBeenCalled()
  signedIn = true; f.app.foundation.keybindings.run('feature:a:send'); f.app.foundation.keybindings.run('feature:missing:send')
  expect(sendA).toHaveBeenCalledOnce(); expect(sendB).not.toHaveBeenCalled()
})
test('输入工具条和状态区的插件行按注册顺序渲染，状态可见性用同一份会话快照，visible 抛错只隐藏该行', async () => {
  const f = await fixture(), Toolbar = ({session}:{session:{sessionId:string}}) => h('span',{'data-toolbar':true},session.sessionId), Row = ({session}:{session:{sessionId:string}}) => h('span',{'data-status':true},session.sessionId), visible = vi.fn(()=>true)
  f.events.sessions.emit({ ready: true, sessions: [hostSession('a')], sideChats: [] })
  f.registry.register({...featureMeta('a'),composer:{toolbar:Toolbar}}); f.registry.register(featureMeta('plain')); f.registry.register({...featureMeta('b'),composer:{toolbar:Toolbar,status:{component:Row,visible}}})
  f.registry.register({...featureMeta('c'),composer:{status:{component:Row,visible:()=>{ throw new Error('broken') }}}})
  await f.render(h('div',null,h(FeatureComposerToolbar,{session:{id:'s',pending:true}}),h(SendStatus,{sessionId:'a'})))
  expect([...f.el.querySelectorAll('[data-toolbar]')].map(el=>el.textContent)).toEqual(['s','s'])
  expect([...f.el.querySelectorAll('[data-status]')].map(el=>el.textContent)).toEqual(['a']); expect(visible).toHaveBeenCalledWith({sessionId:'a',isNew:false,isSideChat:false})
})
test('聊天区浮层按注册顺序渲染，撤销后即时移除且不混入全局浮层', async () => {
  const f = await fixture(), Overlay = ({sessionId}:{sessionId:string}) => h('span',{'data-chat-overlay':true},sessionId)
  const remove = f.registry.register({...featureMeta('a'),chatOverlay:Overlay}); f.registry.register({...featureMeta('plain'),overlay:()=>h('span',{'data-global':true})}); f.registry.register({...featureMeta('b'),chatOverlay:Overlay})
  await f.render(h(FeatureChatOverlay,{sessionId:'s',blocked:false})); expect(f.el.querySelectorAll('[data-chat-overlay]')).toHaveLength(2); expect(f.el.querySelector('[data-global]')).toBeNull()
  await act(async()=>remove()); expect(f.el.querySelectorAll('[data-chat-overlay]')).toHaveLength(1)
})
test('输入框会话：新对话按 pending、侧聊按 ephemeralKind 认出', () => {
  expect(composerSessionOf({id:'s1',pending:true})).toEqual({sessionId:'s1',isNew:true,isSideChat:false})
  expect(composerSessionOf({id:'s2'})).toEqual({sessionId:'s2',isNew:false,isSideChat:false})
  expect(composerSessionOf({id:'s3',ephemeralKind:'sideChat'})).toEqual({sessionId:'s3',isNew:false,isSideChat:true})
})
